import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Worker } from 'node:worker_threads';
import { JsonSessionStore, type SessionStoreContext, type WriteOptions } from './jsonSessionStore';
import type { SessionHeader } from './sessionChanges';
import { fencePrefix, hasSwitchTrace, names, storeDirectory } from './sessionFiles';
import type { CleanupAvailability, CleanupPreview, CleanupResult, CoverageOwner, LegacyImport, RepairPreview,
    StorageProgress, StorageReporter } from './sessionMigration';
import { SessionProjection, type SessionRows } from './sessionProjection';
import { monotonicMs } from './sessionRecovery';
import type { StorageRequest } from './sessionWorker';
import type { PersistedTrackerState } from './sessionState';
import { materialize, type SavedSession } from './sqliteSession';

interface PendingRequest {
    resolve(value: unknown): void;
    reject(error: Error): void;
    authorize?: () => boolean;
    report?: StorageReporter;
    error?: Error;
}

class StorageWorker {
    private readonly worker: Worker;
    private readonly requests = new Map<number, PendingRequest>();
    private sequence = 0;
    private failure?: Error;
    private readonly exited: Promise<void>;
    private grantedHead?: string;

    public get stopped(): boolean { return !!this.failure; }

    public constructor(
        private readonly root: string, private readonly context: SessionStoreContext, onStopped?: () => void
    ) {
        this.worker = new Worker(path.join(__dirname, 'sessionWorker.js'), {
            workerData: { root, limits: context.limits() }, execArgv: []
        });
        this.worker.on('message', ({ id, ready, expiresAt, operation, value, error, progress }: {
            id: number; ready?: Int32Array; expiresAt?: number; operation?: string; value?: unknown; error?: string;
            progress?: StorageProgress
        }) => {
            const pending = this.requests.get(id);
            if (ready) {
                // This is the sole authorization point. The worker already
                // staged both copies and will only commit on a positive signal.
                let approved = false;
                // A delayed message or a slow live check must not authorize
                // after expiry, even if the waiting writer hasn't run yet.
                const open = () => expiresAt !== undefined && monotonicMs() < expiresAt && Atomics.load(ready, 0) === 0;
                try { approved = open() && pending?.authorize?.() === true && open(); }
                catch (cause) {
                    if (pending) { pending.error = cause instanceof Error ? cause : new Error('Review check failed'); }
                }
                const previous = Atomics.compareExchange(ready, 0, 0, approved ? 1 : -1);
                if (previous === 0 && approved && operation) { this.grantedHead = operation; }
                Atomics.notify(ready, 0);
                return;
            }
            if (!pending) { return; }
            if (progress) {
                try { pending.report?.(progress); } catch { /* a closed view must not interrupt storage */ }
                return;
            }
            this.requests.delete(id);
            if (error || pending.error) { pending.reject(pending.error ?? new Error(error)); }
            else { pending.resolve(value); }
        });
        const fail = (error: Error) => {
            if (this.failure) { return; }
            this.failure = error;
            for (const request of this.requests.values()) { request.reject(error); }
            this.requests.clear();
            onStopped?.();
        };
        this.worker.on('error', fail);
        this.exited = new Promise(resolve => this.worker.once('exit', () => {
            fail(new Error('Review storage worker exited'));
            resolve();
        }));
    }

    public request<T>(request: StorageRequest, authorize?: () => boolean, report?: StorageReporter): Promise<T> {
        if (this.failure) { return Promise.reject(this.failure); }
        if (request.type === 'save' || request.type === 'archive' || request.type === 'discard') {
            // Archive uses an ownership check rather than a host decision gate.
            this.grantedHead = request.type === 'archive' ? request.operation : undefined;
        }
        const id = ++this.sequence;
        return new Promise<T>((resolve, reject) => {
            this.requests.set(id, { resolve: value => resolve(value as T), reject, authorize, report });
            try { this.worker.postMessage({ request, id }); }
            catch (error) { this.requests.delete(id); reject(error); }
        });
    }

    public async retainPause(owner: CoverageOwner, head: string, current: () => boolean): Promise<void> {
        try { return await this.request({ type: 'markFailure' }); }
        catch (error) {
            // Never retry an ownership rejection from a live worker.
            if (!this.failure || error !== this.failure) { throw error; }
            await this.exited;
            if (!current()) { return; }
            const guard = new StorageWorker(this.root, this.context);
            const heads = this.grantedHead ? [head, this.grantedHead] : [head];
            try { await guard.request({ type: 'markAfterExit', owner, heads }, current); }
            finally { await guard.close(); }
        }
    }

    public async close(): Promise<void> {
        if (!this.failure) { await this.request({ type: 'close' }); }
    }
}

/** JSON remains the legacy recovery adapter. After migration, none of its
 * intent, backup, failure or delete methods may touch the old entry points. */
export class WorkspaceSessionStore extends JsonSessionStore {
    private worker?: StorageWorker;
    private projection?: SessionProjection;
    private head?: string;
    private coverageOwner?: CoverageOwner;
    private unavailable = false;
    private unsupported = false;
    private legacyCopies: CleanupAvailability = 'none';
    public constructor(context: SessionStoreContext, private readonly onStorageStopped?: () => void) {
        super(context);
    }

    public get workerLost(): boolean { return this.incremental && !!this.worker?.stopped; }
    public get cleanupAvailability(): CleanupAvailability { return this.legacyCopies; }
    public get incremental(): boolean { return !!this.projection; }
    public get blocked(): boolean { return this.unavailable; }
    public get driverUnavailable(): boolean { return this.unsupported; }

    public async initialize(migrate: boolean, report?: StorageReporter): Promise<void> {
        const uri = this.context.storageUri();
        if (uri?.scheme !== 'file') { return; }
        await this.close();
        this.unavailable = true;
        this.unsupported = false;
        const home = path.join(uri.fsPath, storeDirectory);
        const directory = fs.lstatSync(home, { throwIfNoEntry: false });
        if (directory && !directory.isDirectory()) { throw new Error('Invalid review storage directory'); }
        const selected = directory && ['current.json', 'handoff.json', 'activated', 'activation.json'].some(
            file => fs.lstatSync(path.join(home, file), { throwIfNoEntry: false })
        );
        if (!selected) {
            const fence = path.join(uri.fsPath, names.failure);
            const stat = fs.lstatSync(fence, { throwIfNoEntry: false });
            if ((directory && hasSwitchTrace(home)) || (stat && (!stat.isFile() || stat.size > 64 * 1024 ||
                fs.readFileSync(fence, 'utf8').startsWith(fencePrefix)))) {
                throw new Error('Review storage or activation record is missing');
            }
            if (!migrate) { this.unavailable = false; return; }
        }
        const worker = new StorageWorker(uri.fsPath, this.context, () => {
            if (worker === this.worker && this.incremental) { this.onStorageStopped?.(); }
        });
        this.worker = worker;
        const mode = await worker.request<'legacy' | 'import' | 'active' | 'unsupported'>({ type: 'open' }, undefined, report);
        if (selected && mode !== 'active') { throw new Error('Missing SQLite activation record'); }
        if (mode === 'legacy' || mode === 'unsupported' || (mode === 'import' && !migrate)) {
            // Existing interrupted operations must run through the old
            // recovery rules before we can inventory a stable source.
            this.unavailable = false;
            this.unsupported = mode === 'unsupported';
            return;
        }
        if (mode === 'import') {
            const session = await super.load();
            if (session.kind === 'blocked') {
                this.unavailable = false;
                return;
            }
            const archive = await super.readArchive();
            if (archive.kind === 'invalid') { throw new Error('The saved review archive cannot be verified'); }
            const input: LegacyImport = {
                session: session.kind === 'absent' ? undefined : {
                    state: session.state, digest: session.digest, recovered: session.kind === 'recovered'
                },
                archive: archive.kind === 'valid' ? { state: archive.state, digest: archive.digest } : undefined
            };
            await worker.request({ type: 'migrate', input }, undefined, report);
        }
        this.projection = new SessionProjection();
        this.unavailable = false;
    }

    public async close(): Promise<void> {
        const worker = this.worker;
        this.unavailable = true;
        this.worker = undefined;
        this.projection = undefined;
        this.legacyCopies = 'none';
        this.head = undefined;
        this.coverageOwner = undefined;
        await worker?.close();
    }

    public override async load(): ReturnType<JsonSessionStore['load']> {
        if (this.unavailable) { throw new Error('Review storage is unavailable'); }
        if (!this.incremental) { return super.load(); }
        const result = await this.worker!.request<{
            saved?: SavedSession; head: string; incomplete: boolean; recovered: boolean; owner: CoverageOwner;
            cleanup: CleanupAvailability
        }>({ type: 'load' });
        this.legacyCopies = result.cleanup;
        const { saved, recovered, incomplete, head } = result;
        this.coverageOwner = result.owner;
        this.head = head;
        if (incomplete) { return { kind: 'blocked', reason: 'The previous session could not be saved completely; preserve it before rebuilding.' }; }
        this.projection = new SessionProjection(saved?.edits, saved?.header);
        if (!saved?.header) { return { kind: 'absent' }; }
        const state = this.context.parse(materialize(saved));
        if (!state || saved.bytes > this.context.limits().maxPersistedBytes) {
            return { kind: 'blocked', reason: 'The saved review session does not satisfy recovery limits.' };
        }
        state.migratedFromV1 = saved.op.startsWith('import1:');
        return { kind: recovered ? 'recovered' : 'primary', state, digest: saved.op };
    }

    public prepareDelta(
        header: SessionHeader | undefined, rows: SessionRows | undefined, options: WriteOptions
    ): () => Promise<boolean> {
        const projection = this.projection!;
        const limits = this.context.limits();
        let capture;
        try { capture = projection.capture(header, rows, limits, this.context.parse); }
        catch (error) {
            return () => this.failedCapture(options, error);
        }
        const changes = projection.changes;
        return async () => {
            if (projection !== this.projection || this.unavailable || !options.current()) {
                changes.cancel(capture);
                return false;
            }
            const write = changes.prepare(capture, limits);
            if (write.exceedsLimit) {
                changes.cancel(capture);
                return this.failedCapture(options, new Error('Review session exceeds recovery limits'));
            }
            const parent = this.head;
            if (!parent) { throw new Error('Review storage was not restored'); }
            const delta = {
                header: capture.header, bytes: write.logicalBytes,
                snapshotCount: write.snapshotCount, edits: write.edits
            };
            try {
                const response = await this.worker!.request<{ saved: boolean; head: string }>({
                    type: 'save', delta, parent, retainFailure: options.retainFailureMarker
                }, options.authorize ?? options.current);
                if (!response.saved) { changes.cancel(capture); return false; }
                this.head = response.head;
                if (!changes.publish(write)) { throw new Error('Review acknowledgement no longer matches its parent'); }
                options.published();
                return true;
            } catch (error) {
                changes.invalidate();
                this.unavailable = true;
                options.failed('Review storage could not confirm the operation. Reload to reconcile both copies.', error);
                return false;
            }
        };
    }

    private async failedCapture(options: WriteOptions, error: unknown): Promise<boolean> {
        options.onInvalidCandidate?.();
        if (options.current()) {
            try { await this.worker!.request({ type: 'markFailure' }); }
            catch { this.unavailable = true; }
            options.failed('Failed to persist Code Diff Tracker session: state does not satisfy recovery schema and limits.', error);
        }
        return false;
    }

    public override async discardRecoveryState(): Promise<void> {
        if (this.unavailable) { throw new Error('Review ownership is unresolved'); }
        if (!this.incremental) { return super.discardRecoveryState(); }
        this.head = await this.worker!.request<string>({ type: 'discard' });
        this.projection = new SessionProjection();
    }
    public override async readArchive(): ReturnType<JsonSessionStore['readArchive']> {
        if (this.unavailable) { throw new Error('Review ownership is unresolved'); }
        if (!this.incremental) { return super.readArchive(); }
        const saved = await this.worker!.request<SavedSession | undefined>({ type: 'readArchive' });
        if (!saved?.header) { return { kind: 'absent' }; }
        const state = this.context.parse(materialize(saved));
        return state && saved.bytes <= this.context.limits().maxPersistedBytes
            ? { kind: 'valid', state, digest: saved.op }
            : { kind: 'invalid', reason: 'Archive contents could not be verified' };
    }
    public async verifyCurrent(state: PersistedTrackerState): Promise<boolean> {
        const { saved, head, incomplete } = await this.worker!.request<{
            saved?: SavedSession; head: string; incomplete: boolean
        }>({ type: 'load' });
        const expected = this.context.parse(state);
        return !!expected && !incomplete && this.head === head &&
            isDeepStrictEqual(this.context.parse(materialize(saved)), expected);
    }
    public override async archiveCurrent(): Promise<void> {
        if (!this.incremental) { return super.archiveCurrent(); }
        try {
            this.head = await this.worker!.request<string>({ type: 'archive', operation: `archive:${randomUUID()}` });
        } catch (error) {
            // The archive might already be the parent. Do not send even an
            // empty save against the old head until both copies are reopened.
            this.projection?.changes.invalidate();
            this.unavailable = true;
            throw error;
        }
    }
    public override async clearFailureMarker(): Promise<void> {
        if (!this.incremental) { return super.clearFailureMarker(); }
        await this.worker!.request({ type: 'clearFailure' });
    }
    public override async retainFailureMarker(message: string, current: () => boolean): Promise<boolean> {
        if (!this.incremental) {
            return !this.unavailable && super.retainFailureMarker(message, current);
        }
        // A lost publication receipt invalidates the projection, not the
        // writer's authority to fence this store against automatic recovery.
        if (!current() || !this.coverageOwner || !this.head) { return false; }
        const worker = this.worker!;
        const active = () => worker === this.worker && current();
        await worker.retainPause(this.coverageOwner, this.head, active);
        return active();
    }
    public override async readIntent(kind: 'keep' | 'restore'): ReturnType<JsonSessionStore['readIntent']> {
        return this.incremental ? { kind: 'absent' } : super.readIntent(kind);
    }
    public override cleanupResolvedKeepBackup(): void {
        if (!this.incremental && !this.unavailable) { super.cleanupResolvedKeepBackup(); }
    }
    public async offerCleanup(): Promise<boolean> {
        return this.incremental && !this.unavailable && this.worker!.request<boolean>({ type: 'offer' });
    }
    public async previewRepair(): Promise<RepairPreview | undefined> {
        if (!this.unavailable || !this.worker) { return undefined; }
        // A failed lease acquisition or a worker exit still permits an
        // ordinary retry. Neither grants permission to reconstruct anything.
        return this.worker.request<RepairPreview | undefined>({ type: 'previewRepair' }).catch(() => undefined);
    }
    public async repairControl(token: string, current: () => boolean): Promise<void> {
        if (!this.unavailable || !this.worker) { throw new Error('Review storage is not blocked'); }
        await this.worker.request({ type: 'repairControl', token }, current);
    }
    public async previewCleanup(): Promise<CleanupPreview | undefined> {
        if (!this.incremental || this.unavailable) { return undefined; }
        const preview = await this.worker!.request<CleanupPreview | undefined>({ type: 'preview' });
        if (preview && !preview.files.length && !preview.retained.length) { this.legacyCopies = 'none'; }
        return preview;
    }
    public async cleanup(token: string, current: () => boolean, report?: StorageReporter): Promise<CleanupResult> {
        if (!this.incremental || this.unavailable) { throw new Error('Review storage is unavailable'); }
        const result = await this.worker!.request<CleanupResult>({ type: 'cleanup', token }, current, report);
        if (!result.retained.length) { this.legacyCopies = 'none'; }
        return result;
    }
}
