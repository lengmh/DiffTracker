import * as fs from 'node:fs';
import * as path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { SessionMigration, type CoverageOwner, type LegacyImport, type StorageReporter } from './sessionMigration';
import { storeDirectory } from './sessionFiles';
import { monotonicMs, recoveryDelay, recoveryQuietMs, RecoveryTimer, RecoveryTurn } from './sessionRecovery';
import { hasSqlite, regularFile } from './sqliteDatabase';
import type { SessionDelta, SqliteSession } from './sqliteSession';
import type { SessionLimits } from './sessionProjection';

export type StorageRequest =
    | { type: 'open' | 'load' | 'readArchive' | 'discard' | 'close' }
    | { type: 'archive'; operation: string }
    | { type: 'markFailure' | 'clearFailure' | 'offer' | 'preview' | 'previewRepair' }
    | { type: 'markAfterExit'; owner: CoverageOwner; heads: string[] }
    | { type: 'migrate'; input: LegacyImport }
    | { type: 'save'; delta: SessionDelta; parent: string; retainFailure: boolean }
    | { type: 'cleanup' | 'repairControl'; token: string };

const port = parentPort!;
const { root, limits } = workerData as { root: string; limits: SessionLimits };
let storage: SessionMigration;
let active = false;
let closing = false;
let maintenanceFailure: unknown;
let queue = Promise.resolve();
interface QueuedRequest {
    request: StorageRequest;
    id: number;
    result?: { saved: boolean; head: string };
}
const queued: QueuedRequest[] = [];
let due: RecoveryTurn | undefined;
let lastRequest = 0;
const checkpointOrder = ['recovery', 'main'] as const;
let nextCheckpoint = 0;

// Both FULL commits still run together. Large physical checkpoints compete
// for the same disk, so offer them separate idle turns before the fold.
// Return the queue to the foreground while SQLite is doing the I/O.
function startWriteback(session: SqliteSession): boolean {
    while (nextCheckpoint < checkpointOrder.length) {
        const task = session.startCheckpoint(checkpointOrder[nextCheckpoint++]);
        if (!task) { continue; }
        void task.then(() => {
            queue = queue.then(schedule).catch(error => { maintenanceFailure = error; });
        });
        return true;
    }
    return false;
}

const timer = new RecoveryTimer(() => {
    queue = queue.then(async () => {
        if (!active || closing || maintenanceFailure || regularFile(storage.failure)) { return; }
        const session = storage.session;
        if (recoveryDelay(session.window(), Date.now()) !== 0) { schedule(); return; }
        const now = monotonicMs();
        const turn = due ??= new RecoveryTurn(now);
        const forced = now >= turn.deadline;
        const quiet = !queued.length && now >= turn.readyAt(lastRequest);
        if (forced || quiet) {
            // Optional writeback must never extend the deferral budget.
            if (!forced && (session.checkpointRunning || startWriteback(session))) {
                schedule();
                return;
            }
            let waiting: QueuedRequest | undefined;
            const saved = await session.maintain(() => {
                storage.checkActive();
                return queued.length > 0 && turn.yieldToRequest(now, monotonicMs());
            }, () => {
                // The queue cannot advance while this turn is running. Only
                // consume its first ordinary save, never a barrier or a retry.
                storage.checkActive();
                const next = queued[0];
                if (!next || next.result || next.request.type !== 'save' ||
                    next.request.retainFailure || regularFile(storage.failure)) { return; }
                waiting = next;
                return {
                    parent: next.request.parent,
                    delta: next.request.delta,
                    authorize: (gate, operation) => {
                        storage.checkActive();
                        return !regularFile(storage.failure) && authorize(next.id, gate, operation);
                    }
                };
            });
            if (waiting && saved !== undefined) {
                waiting.result = { saved, head: session.head };
                // Both old windows were folded. Even a first delta large
                // enough to trigger the next fold gets its own quiet budget.
                due = undefined;
                nextCheckpoint = 0;
            }
        }
        schedule();
    }).catch(error => { maintenanceFailure = error; });
});

function schedule(): void {
    if (active && !closing && !maintenanceFailure && !regularFile(storage.failure)) {
        const session = storage.session;
        const state = session.window();
        const now = monotonicMs();
        if (recoveryDelay(state, Date.now()) === 0) {
            due ??= new RecoveryTurn(now);
        } else {
            due = undefined;
            nextCheckpoint = 0;
        }
        const earliest = due && session.checkpointRunning ? due.deadline :
            due?.readyAt(lastRequest) ?? lastRequest + recoveryQuietMs;
        timer.schedule(state, now, earliest);
    }
}

/** Wait only on the writer thread. A stalled or dead extension host cannot
 * authorize a transaction by timing out. Each request gets a fresh cell. */
function authorize(id: number, cell: Int32Array = new Int32Array(new SharedArrayBuffer(4)), operation?: string): boolean {
    const expiresAt = monotonicMs() + 60_000;
    port.postMessage({ id, ready: cell, expiresAt, operation });
    Atomics.wait(cell, 0, 0, Math.max(0, expiresAt - monotonicMs()));
    return Atomics.compareExchange(cell, 0, 0, -1) === 1;
}

async function execute(request: StorageRequest, id: number): Promise<unknown> {
    const report: StorageReporter = progress => {
        // Presentation is not a storage receipt or an authorization message.
        try { port.postMessage({ id, progress }); } catch { /* detached host */ }
    };
    if (request.type === 'close') {
        closing = true;
        timer.cancel();
        await storage?.close();
        return;
    }
    // A failed background operation blocks business writes, not the marker
    // that prevents an unsafe restart. markFailure checks the active lease.
    if (request.type === 'markFailure') { return storage.markFailure(); }
    if (maintenanceFailure) { throw maintenanceFailure; }
    if (request.type === 'offer' && !storage.canOffer()) { return false; }
    if (active && ['discard', 'preview', 'offer', 'cleanup'].includes(request.type)) {
        await storage.session.rejoin();
    }
    switch (request.type) {
        case 'open': {
            if (root.startsWith('\\\\') || !hasSqlite()) {
                if (fs.lstatSync(path.join(root, storeDirectory), { throwIfNoEntry: false })) {
                    throw new Error('SQLite is unavailable for a previously opened review store');
                }
                return 'unsupported';
            }
            storage = new SessionMigration(root, limits);
            const mode = await storage.open(true, report);
            active = mode === 'active';
            return mode;
        }
        case 'migrate':
            storage.migrate(request.input, report);
            active = true;
            return;
        case 'load': {
            const session = storage.session;
            return { saved: await session.readActive(), recovered: storage.recovered, head: session.head,
                incomplete: !!regularFile(storage.failure), owner: storage.coverageOwner,
                cleanup: storage.cleanupAvailability };
        }
        case 'markAfterExit':
            if (storage) { throw new Error('A marker-only request requires a fresh worker'); }
            return SessionMigration.markAfterExit(root, limits, request.owner, request.heads, () => authorize(id));
        case 'clearFailure': return storage.clearFailure();
        case 'save': {
            const session = storage.session;
            if (request.parent !== session.head) { throw new Error('Stale review publication'); }
            if (request.retainFailure) { storage.markFailure(request.parent); }
            const saved = await session.publish(request.delta, (gate, operation) => {
                storage.checkActive();
                return authorize(id, gate, operation);
            });
            if (saved && !request.retainFailure && regularFile(storage.failure)) { storage.clearFailure(); }
            return { saved, head: session.head };
        }
        case 'archive': {
            const session = storage.session;
            await session.archiveActive(() => storage.checkActive(), request.operation);
            return session.head;
        }
        case 'readArchive': return storage.session.readActiveArchive();
        case 'discard': {
            const session = storage.session;
            session.save({ bytes: 0, snapshotCount: 0, edits: [] }, () => true, 'clear');
            storage.clearFailure();
            return session.head;
        }
        case 'offer': return storage.offer();
        case 'preview': return storage.preview();
        case 'cleanup': return storage.cleanup(request.token, () => authorize(id), report);
        case 'previewRepair': return active ? undefined : storage?.previewRepair();
        case 'repairControl':
            if (active || !storage) { throw new Error('No blocked review storage to repair'); }
            return storage.repairControl(request.token, () => authorize(id));
    }
}

port.on('message', ({ request, id }: { request: StorageRequest; id: number }) => {
    const entry: QueuedRequest = { request, id };
    queued.push(entry);
    lastRequest = monotonicMs();
    queue = queue.then(async () => {
        queued.shift();
        try {
            const value = entry.result ?? await execute(request, id);
            if (active && ['load', 'offer', 'archive', 'readArchive', 'preview', 'cleanup'].includes(request.type) &&
                !regularFile(storage.failure)) {
                await storage.session.separate();
            }
            port.postMessage({ id, value });
            // Measure the quiet interval from completion, not the start of a
            // slow FULL commit. The first deadline still caps total deferral.
            lastRequest = monotonicMs();
            try { schedule(); } catch (error) { maintenanceFailure = error; }
        } catch (error) {
            port.postMessage({ id, error: error instanceof Error ? error.message : 'Review storage request failed' });
        } finally {
            if (closing) { port.close(); }
        }
    });
});
