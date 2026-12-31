import * as vscode from 'vscode';
import type { DiffTracker } from './diffTracker';
import type { MonitoringScopeController } from './monitoringScopeController';
import type { StorageProgress, StorageReporter } from './sessionMigration';
import { t } from './l10n';

export interface StorageView {
    version: number;
    enabled: boolean;
    canToggle: boolean;
    canClean: boolean;
    backend: string;
    detail: string;
    progress?: { message: string; elapsedMs: number; completed?: number; total?: number };
    result?: string;
}

export interface StorageControls {
    readonly onDidChange: vscode.Event<void>;
    snapshot(): StorageView;
    setEnabled(enabled: boolean): Promise<void>;
}

type Stage = Omit<NonNullable<StorageView['progress']>, 'elapsedMs'>;
interface Operation {
    started: number;
    stage: Stage;
    timer?: ReturnType<typeof setTimeout>;
    notify?: vscode.Progress<{ message: string }>;
    close?: () => void;
}

function storageStage(progress: StorageProgress): Stage {
    switch (progress.phase) {
        case 'inventory': return { message: t('Checking existing JSON review data') };
        case 'initialize': return { message: t('Preparing SQLite databases') };
        case 'archive': return { message: t('Migrating the review archive') };
        case 'session': return { message: t('Migrating the saved review') };
        case 'verify': return { message: t('Verifying both SQLite databases') };
        case 'activate': return { message: t('Activating SQLite and restoring the workspace') };
        case 'handoff':
        case 'cleanup':
            return {
                message: progress.phase === 'handoff' ? t('Preserving old JSON copies') : t('Cleaning up old JSON copies'),
                completed: progress.completed, total: progress.total
            };
    }
}

/** One presentation of the device preference and the independently verified
 * workspace store. Reading it never offers, previews or authorizes cleanup. */
export class ReviewStorage implements StorageControls, vscode.Disposable {
    private readonly changed = new vscode.EventEmitter<void>();
    public readonly onDidChange = this.changed.event;
    private readonly listeners: vscode.Disposable[];
    private version = 0;
    private saving = false;
    private active?: Operation;
    private result?: string;

    constructor(private readonly tracker: DiffTracker, private readonly scope: MonitoringScopeController) {
        this.listeners = [
            scope.onDidChangeStatus(() => this.refresh()),
            vscode.workspace.onDidChangeConfiguration(event => {
                if (event.affectsConfiguration('diffTracker.useSQLiteStorage')) { this.refresh(); }
            })
        ];
    }

    private refresh(): void {
        this.version++;
        this.changed.fire();
    }

    public snapshot(): StorageView {
        const enabled = vscode.workspace.getConfiguration('diffTracker').get<boolean>('useSQLiteStorage', false);
        const { backend, cleanup } = this.tracker.getReviewStorageStatus();
        const busy = this.saving || !!this.active || this.scope.hasActiveScopeAction();
        let detail: string;
        if (backend === 'offline') {
            detail = t('Review storage stopped. Reload the window to verify the databases and remaining copies.');
        } else if (backend === 'blocked') {
            detail = t('Review recovery is blocked. Close other windows and retry recovery.');
        } else if (backend === 'unavailable') {
            detail = t('Open a workspace with local extension storage to use SQLite.');
        } else if (backend === 'json') {
            if (this.tracker.isSqliteUnavailable()) {
                detail = t('SQLite is unavailable in this extension host. Unmigrated review data will continue to use JSON.');
            } else {
                detail = enabled ? t('Close other windows for this workspace and reload to migrate to SQLite.')
                    : t('Enable SQLite to migrate workspaces on this device as you open them.');
            }
        } else if (cleanup === 'restart') {
            detail = t('Restart to verify both SQLite databases before cleaning up old JSON copies.');
        } else if (this.active) {
            detail = '';
        } else if (busy || cleanup === 'busy') {
            detail = t('Wait for the current operation to finish before cleanup.');
        } else {
            detail = cleanup === 'preview' ? t('Preview old JSON copies before deciding what to delete.')
                : t('There are no legacy review copies to clean up in this workspace.');
        }
        const labels = {
            sqlite: 'SQLite', json: 'JSON', blocked: t('Recovery blocked'),
            unavailable: t('Unavailable'), offline: t('SQLite offline')
        };
        return {
            version: this.version, enabled, backend: labels[backend], detail,
            canToggle: !busy, canClean: !busy && cleanup === 'preview',
            progress: this.active && { ...this.active.stage, elapsedMs: this.elapsed(this.active) },
            result: this.result
        };
    }

    public async setEnabled(enabled: boolean): Promise<void> {
        const current = this.snapshot();
        if (!current.canToggle || enabled === current.enabled) { return; }
        this.saving = true;
        this.refresh();
        try {
            await vscode.workspace.getConfiguration('diffTracker')
                .update('useSQLiteStorage', enabled, vscode.ConfigurationTarget.Global);
            if (this.snapshot().enabled !== enabled) { throw new Error('Setting was not applied'); }
            void vscode.window.showInformationMessage(enabled
                ? t('SQLite enabled on this device. Close other windows for this workspace and reload to apply.')
                : t('New migrations are off. Migrated workspaces continue to use SQLite.'));
        } catch {
            void vscode.window.showWarningMessage(t('Could not update SQLite storage. Check the user settings on this device.'));
        } finally {
            this.saving = false;
            this.refresh();
        }
    }

    private elapsed(operation: Operation): number {
        return Math.max(0, Date.now() - operation.started);
    }

    private publish(operation: Operation): void {
        const { message, completed, total } = operation.stage;
        const counts = total === undefined ? '' : ` ${completed}/${total}`;
        const seconds = Math.floor(this.elapsed(operation) / 1000);
        try { operation.notify?.report({ message: `${message}${counts} · ${seconds}s` }); }
        catch { operation.notify = undefined; }
        this.refresh();
    }

    // The notification observes the operation; dismissing it cannot cancel
    // a migration or prematurely acknowledge a storage request.
    private begin(title: string, stage: Stage): void {
        const operation: Operation = { started: Date.now(), stage };
        this.active = operation;
        this.result = undefined;
        const tick = () => {
            if (this.active !== operation) { return; }
            this.publish(operation);
            operation.timer = setTimeout(tick, 1000);
        };
        tick();
        void this.showProgress(title, operation);
    }

    private async showProgress(title: string, operation: Operation): Promise<void> {
        try {
            await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false },
                progress => new Promise<void>(resolve => {
                    if (this.active !== operation) { resolve(); return; }
                    operation.notify = progress;
                    operation.close = resolve;
                    this.publish(operation);
                }));
        } catch {
            // Both storage views remain usable without the notification.
            operation.notify = undefined;
        }
    }

    private update(stage: Stage): void {
        if (!this.active) { return; }
        this.active.stage = stage;
        this.publish(this.active);
    }

    private finish(message: string): void {
        const operation = this.active;
        if (!operation) { return; }
        this.active = undefined;
        clearTimeout(operation.timer);
        operation.close?.();
        this.result = `${message} · ${(this.elapsed(operation) / 1000).toFixed(1)}s`;
        this.refresh();
    }

    public async trackRestore<T>(restore: (report: StorageReporter) => Promise<T>): Promise<T> {
        let started = false;
        let complete = false;
        try {
            const outcome = await restore(progress => {
                if (!started) {
                    started = true;
                    this.begin(t('SQLite review storage'), storageStage(progress));
                } else { this.update(storageStage(progress)); }
            });
            complete = started && this.tracker.getReviewStorageStatus().backend === 'sqlite';
            return outcome;
        } finally {
            if (started) {
                this.finish(complete ? t('SQLite storage is active.')
                    : t('SQLite setup could not be confirmed. Check recovery before continuing.'));
            }
        }
    }

    public beginCleanup(): boolean {
        if (this.active || this.saving) { return false; }
        this.begin(t('Clean Up Legacy JSON…'), { message: t('Checking old JSON copies') });
        return true;
    }

    public awaitConfirmation(): void {
        this.update({ message: t('Waiting for cleanup confirmation') });
    }

    public readonly reportCleanup: StorageReporter = progress => this.update(storageStage(progress));

    public finishCleanup(message: string): void {
        this.finish(message);
    }

    public dispose(): void {
        this.finish('');
        for (const listener of this.listeners) { listener.dispose(); }
        this.changed.dispose();
    }
}
