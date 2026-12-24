import * as vscode from 'vscode';
import { t, localizeReason } from './l10n';
import type { DiffTracker } from './diffTracker';
import type { MonitoringScopeController } from './monitoringScopeController';

export type MonitoringNoticeIntent = 'check' | 'rebuild' | 'manage';

const COMMANDS = {
    check: { title: 'Check Observation Coverage', id: 'diffTracker.recheckObservationCoverage' },
    rebuild: { title: 'Rebuild Observation Coverage', id: 'diffTracker.rebuildObservationCoverage' },
    manage: { title: 'Manage Monitoring Scope', id: 'diffTracker.manageMonitoringScope' }
} as const;

type NoticeTracker = Pick<DiffTracker, 'getMonitoringLifecycleStatus' | 'getCoverageGeneration' |
    'getEffectiveMonitoringScope' | 'getPendingMonitoringScope' | 'getObservationCoverageRecheckBlocker' |
    'getObservationCoverageRebuildBlocker'>;
type NoticeScope = Pick<MonitoringScopeController, 'hasActiveScopeAction' | 'getRequestedScope' | 'getRequestVersion'>;
type NoticeState = { identity: string; manage: boolean; check: boolean; rebuild: boolean; };

/** The notification is only a presentation of the existing recovery entry
 * points. It never authorizes a baseline reset, scope apply or file write. */
export class MonitoringNotifications implements vscode.Disposable {
    private disposed = false;
    private readonly openNotices = new Set<string>();

    constructor(private readonly tracker: NoticeTracker, private readonly scope: NoticeScope) { }

    private snapshot(): NoticeState | undefined {
        const lifecycle = this.tracker.getMonitoringLifecycleStatus();
        if (this.disposed || lifecycle.disposed) { return undefined; }
        const manage = !this.scope.hasActiveScopeAction();
        const effective = this.tracker.getEffectiveMonitoringScope();
        const generation = this.tracker.getCoverageGeneration();
        const requested = this.scope.getRequestedScope();
        const aligned = effective.kind === 'configured' && requested.ok &&
            requested.scope?.scopeRevision === effective.scopeRevision && !this.tracker.getPendingMonitoringScope();
        return {
            identity: JSON.stringify([lifecycle.sessionEpoch, generation, effective.scopeRevision, this.scope.getRequestVersion()]),
            manage,
            check: manage && aligned && !this.tracker.getObservationCoverageRecheckBlocker(),
            rebuild: manage && aligned && !this.tracker.getObservationCoverageRebuildBlocker()
        };
    }

    public async warn(reason: string, preferred: MonitoringNoticeIntent = 'manage'): Promise<void> {
        let key: string | undefined;
        try {
            let before: NoticeState | undefined;
            try { before = this.snapshot(); }
            catch {
                // Even if current configuration cannot be inspected, retain
                // the original reason without offering a recovery operation.
                if (!this.disposed) { void vscode.window.showWarningMessage(localizeReason(reason)); }
                return;
            }
            if (!before) { return; }
            const actions: MonitoringNoticeIntent[] = [];
            if (preferred !== 'manage' && before[preferred]) { actions.push(preferred); }
            if (before.manage) { actions.push('manage'); }
            key = JSON.stringify([before.identity, reason, preferred]);
            if (this.openNotices.has(key)) { key = undefined; return; }
            this.openNotices.add(key);
            const label = (action: MonitoringNoticeIntent) => t(COMMANDS[action].title);
            const choice = await vscode.window.showWarningMessage(localizeReason(reason), ...actions.map(label));
            const chosen = actions.find(action => label(action) === choice);
            if (!chosen) { return; }
            const now = this.snapshot();
            if (!now) { return; }
            if (chosen === 'manage') {
                if (now.manage) { await vscode.commands.executeCommand(COMMANDS.manage.id); }
                else { void vscode.window.showWarningMessage(t('Wait for the monitoring-scope action (including quick exclusion confirmation and settings save) to finish before opening Manage Monitoring Scope.')); }
                return;
            }
            if (now.identity !== before.identity || !now[chosen]) {
                // The old toast cannot approve an action for a different scope,
                // observer generation or newer settings. Offer a fresh, read-only
                // management entry once; never silently retry an old operation.
                const next = await vscode.window.showWarningMessage(
                    t('Monitoring state changed. Review the current scope before retrying.'),
                    ...(now.manage ? [label('manage')] : [])
                );
                if (next === label('manage') && this.snapshot()?.manage) {
                    await vscode.commands.executeCommand(COMMANDS.manage.id);
                }
                return;
            }
            await vscode.commands.executeCommand(COMMANDS[chosen].id);
        } catch {
            // Notices must never interrupt a tracker transaction.
            console.warn('Code Diff Tracker: Could not complete the monitoring notification action.');
        } finally {
            if (key) { this.openNotices.delete(key); }
        }
    }

    public dispose(): void {
        this.disposed = true;
        this.openNotices.clear();
    }
}
