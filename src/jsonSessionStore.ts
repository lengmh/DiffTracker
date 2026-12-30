import * as fs from 'fs';
import * as vscode from 'vscode';
import { createHash } from 'crypto';
import type { PersistedTrackerState } from './sessionState';

import { names, rollbackFiles } from './sessionFiles';

type IntentKind = keyof typeof rollbackFiles;
type WriteFileSystem = Pick<vscode.FileSystem, 'createDirectory' | 'writeFile' | 'rename' | 'copy' | 'delete'>;

export interface SessionBackup {
    payload: Uint8Array;
    digest: string;
}

export interface SessionStoreContext {
    storageUri(): vscode.Uri | undefined;
    limits(): { maxPersistedSnapshots: number; maxPersistedBytes: number };
    parse(raw: unknown): PersistedTrackerState | undefined;
}

export interface WriteOptions {
    retainFailureMarker: boolean;
    extensionHostShutdown: boolean;
    synchronousPublication: boolean;
    current(): boolean;
    // A stale candidate must not report a session-wide failure, but its
    // transaction still needs to distinguish invalid input from cancellation.
    onInvalidCandidate?(): void;
    authorize?(): boolean;
    published(): void;
    failed(message: string, error?: unknown): void;
}

export function isFileNotFound(error: unknown): boolean {
    const code = (error as { code?: string } | undefined)?.code;
    return code === 'FileNotFound' || code === 'ENOENT';
}

async function removeFile(uri: vscode.Uri, fileSystem: Pick<vscode.FileSystem, 'delete'> = vscode.workspace.fs): Promise<void> {
    try {
        await fileSystem.delete(uri, { recursive: false, useTrash: false });
    } catch (error) {
        if (!isFileNotFound(error)) { throw error; }
    }
}

function removeLocalMarker(uri: vscode.Uri): void {
    if (uri.scheme !== 'file') { throw new Error('Creation baseline requires local durable commit'); }
    try { fs.unlinkSync(uri.fsPath); }
    catch (error) { if (!isFileNotFound(error)) { throw error; } }
}

/** JSON V1–V5 storage for a single extension-host workspace. The tracker owns
 * serialization of operations, live authorization and event reconciliation. */
export class JsonSessionStore {
    constructor(protected readonly context: SessionStoreContext) {}

    private file(name: string): vscode.Uri | undefined {
        const root = this.context.storageUri();
        return root && vscode.Uri.joinPath(root, name);
    }

    private requiredFile(name: string): vscode.Uri {
        const uri = this.file(name);
        if (!uri) { throw new Error('Extension storage is unavailable.'); }
        return uri;
    }

    public ensureDirectory(): Thenable<void> {
        const root = this.context.storageUri();
        if (!root) { throw new Error('Extension storage is unavailable.'); }
        return vscode.workspace.fs.createDirectory(root);
    }

    private async readCandidate(uri: vscode.Uri, requireScopedState = false): Promise<
        { kind: 'absent' } | { kind: 'invalid'; reason: string } | { kind: 'valid'; state: PersistedTrackerState; digest: string }
    > {
        try {
            const payload = await vscode.workspace.fs.readFile(uri);
            const { maxPersistedBytes } = this.context.limits();
            if (payload.byteLength > maxPersistedBytes) {
                return { kind: 'invalid', reason: `state exceeds ${maxPersistedBytes} bytes` };
            }
            const raw = new TextDecoder('utf-8', { fatal: true }).decode(payload);
            const parsed: unknown = JSON.parse(raw);
            if (requireScopedState && (!parsed || typeof parsed !== 'object' || !([4, 5] as unknown[]).includes((parsed as { version?: unknown }).version))) {
                return { kind: 'invalid', reason: 'Archive restore requires a complete Session V4 or V5 file' };
            }
            const state = this.context.parse(parsed);
            return state ? { kind: 'valid', state, digest: createHash('sha256').update(payload).digest('hex') } : { kind: 'invalid', reason: 'schema or invariant validation failed' };
        } catch (error) {
            if (isFileNotFound(error)) { return { kind: 'absent' }; }
            return { kind: 'invalid', reason: error instanceof Error ? error.message : 'read failed' };
        }
    }

    public async load(): Promise<
        | { kind: 'absent' }
        | { kind: 'blocked'; reason: string }
        | { kind: 'primary'; state: PersistedTrackerState; digest: string }
        | { kind: 'recovered'; state: PersistedTrackerState; digest: string }
    > {
        const targetUri = this.file(names.primary);
        const backupUri = this.file(names.lastGood);
        if (!targetUri || !backupUri) { return { kind: 'absent' }; }
        const primary = await this.readCandidate(targetUri);
        if (primary.kind === 'valid') { return { kind: 'primary', state: primary.state, digest: primary.digest }; }
        const backup = await this.readCandidate(backupUri);
        if (backup.kind === 'valid') { return { kind: 'recovered', state: backup.state, digest: backup.digest }; }
        if (primary.kind === 'absent' && backup.kind === 'absent') { return { kind: 'absent' }; }
        return {
            kind: 'blocked',
            reason: `Code Diff Tracker session recovery is blocked: primary ${primary.kind === 'invalid' ? primary.reason : 'is absent'}; last-good ${backup.kind === 'invalid' ? backup.reason : 'is absent'}.`
        };
    }

    public readArchive() {
        return this.readCandidate(this.requiredFile(names.archive), true);
    }

    public archiveCurrent(): Thenable<void> {
        return vscode.workspace.fs.copy(this.requiredFile(names.primary), this.requiredFile(names.archive), { overwrite: true });
    }

    public statFailureMarker(): Thenable<vscode.FileStat> {
        return vscode.workspace.fs.stat(this.requiredFile(names.failure));
    }

    public clearFailureMarker(): Promise<void> {
        return removeFile(this.requiredFile(names.failure));
    }

    public async retainFailureMarker(message: string, current: () => boolean): Promise<boolean> {
        const marker = this.requiredFile(names.failure);
        await this.ensureDirectory();
        if (!current()) { return false; }
        await vscode.workspace.fs.writeFile(marker, new TextEncoder().encode(message.slice(0, 1000)));
        return current();
    }

    public async discardRecoveryState(): Promise<void> {
        // The archive and pre-restore snapshot are independent recovery evidence.
        for (const name of [
            names.primary, names.temp, names.lastGood, names.failure,
            rollbackFiles.restore.intent, rollbackFiles.keep.intent, rollbackFiles.keep.backup
        ]) {
            await removeFile(this.requiredFile(name));
        }
    }

    public encodeBackup(state: PersistedTrackerState): SessionBackup {
        const payload = new TextEncoder().encode(JSON.stringify(state));
        return { payload, digest: createHash('sha256').update(payload).digest('hex') };
    }

    public writeBackup(kind: IntentKind, backup: SessionBackup): Thenable<void> {
        return vscode.workspace.fs.writeFile(this.requiredFile(rollbackFiles[kind].backup), backup.payload);
    }

    public readBackup(kind: IntentKind) {
        return this.readCandidate(this.requiredFile(rollbackFiles[kind].backup), true);
    }

    public writeIntent(kind: IntentKind, backupSha256: string): Thenable<void> {
        const bytes = new TextEncoder().encode(JSON.stringify({ version: 1, backupSha256 }));
        return vscode.workspace.fs.writeFile(this.requiredFile(rollbackFiles[kind].intent), bytes);
    }

    public clearIntent(kind: IntentKind): Promise<void> {
        return removeFile(this.requiredFile(rollbackFiles[kind].intent));
    }

    public async readIntent(kind: IntentKind): Promise<
        { kind: 'absent' } | { kind: 'invalid'; reason: string } |
        { kind: 'valid'; state: PersistedTrackerState }
    > {
        const files = rollbackFiles[kind];
        const intentUri = this.file(files.intent);
        const backupUri = this.file(files.backup);
        if (!intentUri || !backupUri) { return { kind: 'absent' }; }
        try {
            const bytes = await vscode.workspace.fs.readFile(intentUri);
            if (bytes.byteLength > 1024) { throw new Error('Invalid restore marker size'); }
            const intent = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
            if (intent?.version !== 1 || !/^[a-f0-9]{64}$/.test(intent.backupSha256)) {
                throw new Error('Invalid restore marker');
            }
            const backup = await this.readCandidate(backupUri, true);
            if (backup.kind !== 'valid' || backup.digest !== intent.backupSha256) {
                throw new Error('The complete pre-restore safety backup cannot be verified');
            }
            return { kind: 'valid', state: backup.state };
        } catch (error) {
            if (isFileNotFound(error)) { return { kind: 'absent' }; }
            return { kind: 'invalid', reason: `${files.operation} recovery is blocked; preserve extension storage: ${String(error)}` };
        }
    }

    public cleanupResolvedKeepBackup(): void {
        const intent = this.file(rollbackFiles.keep.intent);
        const backup = this.file(rollbackFiles.keep.backup);
        if (!intent || !backup || intent.scheme !== 'file' || backup.scheme !== 'file') { return; }
        try {
            try { fs.statSync(intent.fsPath); return; }
            catch (error) { if (!isFileNotFound(error)) { return; } }
            fs.unlinkSync(backup.fsPath);
        } catch (error) {
            // Cleanup is not part of the durable commit. An orphan without an
            // intent is inert and retried at startup; never undo a saved Keep.
            if (!isFileNotFound(error)) { console.warn('Could not remove resolved baseline acceptance backup.', error); }
        }
    }

    public supportsSynchronousCommit(): boolean {
        return this.file(rollbackFiles.keep.intent)?.scheme === 'file' &&
            this.file(rollbackFiles.keep.backup)?.scheme === 'file';
    }

    public commitAcceptance(current: () => boolean): boolean {
        const marker = this.file(names.failure);
        const intent = this.file(rollbackFiles.keep.intent);
        if (marker?.scheme !== 'file' || intent?.scheme !== 'file') { return false; }
        // The intent protects the previous state even after marker removal.
        // No await may separate the last live Git/content check from unlink.
        removeLocalMarker(marker);
        if (!current()) { return false; }
        fs.unlinkSync(intent.fsPath);
        return true;
    }

    /** Freeze bytes before the write enters the tracker's queue. In particular,
     * later edits cannot become part of a previously authorized publication. */
    public prepareWrite(state: PersistedTrackerState | undefined, options: WriteOptions): () => Promise<boolean> {
        const storageUri = this.context.storageUri();
        if (!storageUri) { throw new Error('Extension storage is unavailable.'); }
        const { maxPersistedSnapshots, maxPersistedBytes } = this.context.limits();
        let payload: Uint8Array | undefined;
        let limitError: string | undefined;
        if (state) {
            if (state.fileSnapshots.length > maxPersistedSnapshots) {
                limitError = `Failed to persist Code Diff Tracker session: snapshot count exceeds ${maxPersistedSnapshots}.`;
            } else if (!this.context.parse(state)) {
                limitError = 'Failed to persist Code Diff Tracker session: state does not satisfy recovery schema and limits.';
            }
            payload = new TextEncoder().encode(JSON.stringify(state));
            if (payload.byteLength > maxPersistedBytes) {
                limitError = `Failed to persist Code Diff Tracker session: state exceeds ${maxPersistedBytes} bytes.`;
            }
            if (limitError) { options.onInvalidCandidate?.(); }
        }

        // The extension host can invalidate workbench RPC proxies before
        // calling deactivate. Its own file-backed storage is still local to
        // this Node process. Use the same transaction and queue, but avoid
        // workbench RPC for the final shutdown write. Normal persistence and
        // non-file providers retain their existing filesystem semantics.
        const persistenceFs: WriteFileSystem =
            options.extensionHostShutdown && storageUri.scheme === 'file' ? {
                async createDirectory(uri) { await fs.promises.mkdir(uri.fsPath, { recursive: true }); },
                writeFile: (uri, content) => fs.promises.writeFile(uri.fsPath, content),
                // These two steps are always overwrite:true in this transaction.
                rename: (source, target) => fs.promises.rename(source.fsPath, target.fsPath),
                copy: (source, target) => fs.promises.copyFile(source.fsPath, target.fsPath),
                delete: uri => fs.promises.unlink(uri.fsPath)
            } : vscode.workspace.fs;

        return async () => {
            if (!options.current()) { return false; }
            const target = vscode.Uri.joinPath(storageUri, names.primary);
            const temp = vscode.Uri.joinPath(storageUri, names.temp);
            const backup = vscode.Uri.joinPath(storageUri, names.lastGood);
            const marker = vscode.Uri.joinPath(storageUri, names.failure);
            if (!payload) {
                try {
                    for (const uri of [target, temp, backup, marker]) {
                        await removeFile(uri, persistenceFs);
                    }
                    if (!options.current()) { return false; }
                    options.published();
                    return true;
                } catch (error) {
                    options.failed('Failed to clear Code Diff Tracker persisted session state.', error);
                    return false;
                }
            }

            try {
                await persistenceFs.createDirectory(storageUri);
                if (!options.current()) { return false; }
                // Even a capacity failure must leave a durable incomplete marker.
                await persistenceFs.writeFile(marker, new TextEncoder().encode('Session write incomplete'));
                if (!options.current()) { return false; }
                if (limitError) { options.failed(limitError); return false; }
                await persistenceFs.writeFile(temp, payload);
                if (!options.current()) { return false; }
                await persistenceFs.rename(temp, target, { overwrite: true });
                if (!options.current()) { return false; }
                await persistenceFs.copy(target, backup, { overwrite: true });
                if (!options.current()) { return false; }

                // Prepared scope and rollback operations release their marker
                // separately. A provisional creation instead needs synchronous
                // proof validation, marker removal and in-memory acceptance.
                if (!options.retainFailureMarker) {
                    if (options.synchronousPublication) { removeLocalMarker(marker); }
                    else { await removeFile(marker, persistenceFs); }
                }
                if (!options.current()) {
                    if (!options.retainFailureMarker) {
                        if (options.synchronousPublication) {
                            fs.writeFileSync(marker.fsPath, 'Session write interrupted');
                        } else {
                            await persistenceFs.writeFile(marker, new TextEncoder().encode('Session write interrupted'));
                        }
                    }
                    return false;
                }
                options.published();
                return true;
            } catch (error) {
                try { await removeFile(temp, persistenceFs); } catch { /* Retain the primary failure. */ }
                options.failed('Failed to persist Code Diff Tracker session state; the previous valid state was preserved.', error);
                return false;
            }
        };
    }
}
