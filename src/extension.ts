import { localizeReason, t, tr } from './l10n';
import * as fs from 'fs';
import { ReviewComments } from './reviewComments';
import { withReviewNavigation } from './reviewNavigation';
import { displayFileName } from './utils/displayPath';
import * as vscode from 'vscode';
import { ActionResult, BatchActionResult, DiffTracker, LargeFileReminderToken, MixedBatchActionResult, OpaqueReviewToken, ReviewToken, UnknownReviewToken, TrackChangesEvent } from './diffTracker';
import { DecorationManager } from './decorationManager';
import { DiffTreeDataProvider } from './diffTreeView';
import { DiffHoverProvider } from './hoverProvider';
import { StatusBarManager } from './statusBarManager';
import { OriginalContentProvider } from './originalContentProvider';
import { InlineContentProvider } from './inlineContentProvider';
import { DiffCodeLensProvider } from './codeLensProvider';
import { SettingsTreeDataProvider } from './settingsTreeView';
import { WebviewDiffPanel } from './webviewDiffPanel';
import { WatchExcludePanel } from './watchExcludePanel';
import { createInlineDiffUri } from './utils/inlineDiffUri';
import { GitContextEvent, GitContextMonitor, GitContextSnapshot } from './gitContext';
import { MonitoringScopeController } from './monitoringScopeController';
import { MonitoringNotifications } from './monitoringNotifications';
import { ReviewStorage } from './reviewStorage';
import { NativeReviewAdapter } from './nativeReviewAdapter';

let diffTracker: DiffTracker;
let decorationManager: DecorationManager;
let statusBarManager: StatusBarManager;
let originalContentProvider: OriginalContentProvider;
let inlineContentProvider: InlineContentProvider;
let codeLensProvider: DiffCodeLensProvider;
let settingsTreeDataProvider: SettingsTreeDataProvider;
let diffTreeDataProvider: DiffTreeDataProvider;
let changesTreeView: vscode.TreeView<any> | undefined;
let gitContextMonitor: GitContextMonitor | undefined;
// Await the most recent workspace notification write before extension-host shutdown.
let pendingGitPromptWrites: Promise<void> = Promise.resolve();

type DefaultOpenMode = 'webview' | 'nativeReview' | 'inline' | 'sideBySide' | 'original' | 'splitOriginalWebview';

function extractFilePath(filePathOrItem: string | any): string | undefined {
    if (typeof filePathOrItem === 'string') {
        return filePathOrItem;
    }

    if (filePathOrItem instanceof vscode.Uri) {
        return filePathOrItem.fsPath;
    }

    return filePathOrItem?.filePath;
}

function extractIsDeleted(filePathOrItem: string | any): boolean | undefined {
    if (!filePathOrItem || typeof filePathOrItem === 'string') {
        return undefined;
    }
    return filePathOrItem?.isDeleted === true;
}

function getDefaultOpenMode(): DefaultOpenMode {
    const config = vscode.workspace.getConfiguration('diffTracker');
    const mode = config.get<string>('defaultOpenMode', 'webview');
    if (mode === 'nativeReview' || mode === 'inline' || mode === 'sideBySide' || mode === 'original' || mode === 'splitOriginalWebview' || mode === 'webview') {
        return mode;
    }
    return 'webview';
}

function isDeletedReview(filePath: string, filePathOrItem: string | any): boolean {
    const tracked = diffTracker.getTrackedChanges().find(change => change.filePath === filePath);
    return tracked ? tracked.isDeleted === true : extractIsDeleted(filePathOrItem) === true;
}

export async function activate(context: vscode.ExtensionContext) {
    const runningExtensionTests = context.extensionMode === vscode.ExtensionMode.Test;

    // Test-only observability for the command context published by this extension.
    // This does not change the production context-key contract; it only records
    // the value passed through the same setContext call so Host regressions can
    // compare UI projection with backend recording state.
    let testRecordingContext: boolean | undefined;
    const setRecordingContext = (value: boolean): void => {
        if (runningExtensionTests) { testRecordingContext = value; }
        void vscode.commands.executeCommand('setContext', 'diffTracker.isRecording', value);
    };

    // Initialize services
    const migrate = vscode.workspace.getConfiguration('diffTracker').get<boolean>('useSQLiteStorage', false);
    diffTracker = new DiffTracker(context.storageUri, migrate ? 'sqlite' : 'existing');
    // Install requested-scope gating before restoration so a pending explicit
    // exclusion cannot be read while V4/V3 state is being reconciled.
    const monitoringScopeController = new MonitoringScopeController(context, diffTracker);
    context.subscriptions.push(monitoringScopeController);
    const monitoringNotifications = new MonitoringNotifications(diffTracker, monitoringScopeController);
    diffTracker.setMonitoringNoticeHandler((reason, preferred) => { void monitoringNotifications.warn(reason, preferred); });
    context.subscriptions.push(monitoringNotifications);
    // Commands and restored review views must never precede Git reconciliation.
    diffTracker.setGitContextPending(true);
    // Re-read authoritative Git state for every Keep validation, including
    // immediately before committing a new review baseline.
    diffTracker.setGitContextProvider(() => gitContextMonitor?.isReady()
        ? gitContextMonitor.getVerifiedSnapshots() : undefined);
    const reviewStorage = new ReviewStorage(diffTracker, monitoringScopeController);
    context.subscriptions.push(reviewStorage);
    const restoreOutcome = await reviewStorage.trackRestore(report => diffTracker.restorePersistedState(report));
    if (diffTracker.isSqliteUnavailable()) {
        void vscode.window.showWarningMessage(t('SQLite is unavailable in this extension host. Unmigrated review data will continue to use JSON.'));
    }
    monitoringScopeController.reconcileRequestedScope();
    decorationManager = new DecorationManager(diffTracker);
    statusBarManager = new StatusBarManager(diffTracker);
    originalContentProvider = new OriginalContentProvider(diffTracker);
    inlineContentProvider = new InlineContentProvider(diffTracker);
    codeLensProvider = new DiffCodeLensProvider(diffTracker, decorationManager);
    settingsTreeDataProvider = new SettingsTreeDataProvider(diffTracker, reviewStorage);
    // A fresh workspace with no legacy Global rules can safely adopt the default
    // Rules scope before recording starts. Restored V1/V2/V3 sessions remain in
    // compatibility mode until the user explicitly migrates/applies them.
    if (restoreOutcome === 'absent' && monitoringScopeController.getLegacyWatchRules().length === 0) {
        await monitoringScopeController.applyPendingScope();
    }

    // Register tree view provider for activity bar
    diffTreeDataProvider = new DiffTreeDataProvider(diffTracker);
    changesTreeView = vscode.window.createTreeView('diffTracker.changesView', {
        treeDataProvider: diffTreeDataProvider,
        showCollapseAll: false
    });
    // The view is already owned by this extension at activation. Keep its
    // visible heading consistent with the runtime locale even if an older
    // workbench manifest cache is still being refreshed. Native command
    // titles continue to use VS Code's package.nls catalogs.
    changesTreeView.title = t('Change Recording');
    context.subscriptions.push(changesTreeView);

    if (context.storageUri?.scheme === 'file' && vscode.workspace.isTrusted) {
        const directory = vscode.Uri.joinPath(context.storageUri, 'review-comments');
        context.subscriptions.push(new ReviewComments(directory.fsPath, diffTracker, context.workspaceState));
    }

    // Register settings tree view
    context.subscriptions.push(
        vscode.window.registerTreeDataProvider('diffTracker.settingsView', settingsTreeDataProvider)
    );

    const refreshChangesTree = () => {
        diffTreeDataProvider.refresh();

        if (!changesTreeView) {
            return;
        }

        const count = diffTracker.getTrackedChanges().length;
        if (count > 0) {
            changesTreeView.badge = {
                value: count,
                tooltip: tr`${count} changed file(s)`
            };
        } else {
            changesTreeView.badge = undefined;
        }
    };

    let recordingRequest = 0;
    let savedSessionRecoveryAction = false;
    const reviewSavedSessionRecovery = async (stillCurrent: () => boolean): Promise<void> => {
        const lifecycle = diffTracker.getMonitoringLifecycleStatus();
        const choice = await vscode.window.showErrorMessage(
            lifecycle.blocker?.reason ?? t('The saved review session needs recovery. Monitoring preferences and before-images remain preserved.'),
            ...(lifecycle.recoveryRequiresReload
                ? [t('Open Monitoring Scope'),t('Discard Saved Session…')]
                : [t('Retry Saved Review Recovery'),t('Open Monitoring Scope'),t('Discard Saved Session…')])
        );
        if (!stillCurrent()) { return; }
        if (choice === t('Retry Saved Review Recovery')) { await vscode.commands.executeCommand('diffTracker.retrySavedSessionRecovery'); }
        else if (choice === t('Open Monitoring Scope')) { await vscode.commands.executeCommand('diffTracker.manageMonitoringScope'); }
        else if (choice === t('Discard Saved Session…')) { await vscode.commands.executeCommand('diffTracker.discardSavedSessionRecovery'); }
    };

    const startRecordingFlow = async (): Promise<boolean> => {
        const initialLifecycle = diffTracker.getMonitoringLifecycleStatus();
        if (initialLifecycle.disposed || initialLifecycle.recoveryRetryActive) {
            void vscode.window.showWarningMessage(localizeReason(initialLifecycle.blocker?.reason) ?? t('Saved review recovery is in progress.'));
            return false;
        }
        if (diffTracker.getIsRecording() && !initialLifecycle.recoveryBlocked) { return true; }
        const request = ++recordingRequest;
        // Empty windows have no supported monitoring scope or baseline to recover.
        if (!vscode.workspace.workspaceFolders?.some(folder => folder.uri.scheme === 'file')) { return false; }
        // Establish Git identity before capturing a fresh baseline; never adopt
        // a late context onto snapshots that might predate a checkout.
        if (gitContextMonitor && !await gitContextMonitor.whenReady()) { return false; }
        if (request !== recordingRequest) { return false; }
        const lifecycle = diffTracker.getMonitoringLifecycleStatus();
        if (lifecycle.blocker && !['recovery-blocked','recovery-reload-required'].includes(lifecycle.blocker.code)) {
            void vscode.window.showWarningMessage(localizeReason(lifecycle.blocker.reason));
            return false;
        }
        // Recovery diagnostics must remain reachable even when a saved
        // Workspace request differs from the recovered effective scope.
        if (diffTracker.isRecoveryBlocked()) {
            await reviewSavedSessionRecovery(() => request === recordingRequest);
            return false;
        }
        const scopeStatus = monitoringScopeController.getStatus();
        if (!scopeStatus.requested.ok) {
            diffTracker.notifyMonitoringIssue(t('Code Diff Tracker: The requested monitoring scope is invalid. Recording remains paused until the Workspace settings are corrected or the effective scope configuration is restored.'));
            return false;
        }
        if (scopeStatus.expansionReasons.length > 0 && !scopeStatus.consented) {
            diffTracker.notifyMonitoringIssue(t('Code Diff Tracker: The requested monitoring scope expands local access and is not authorized on this host. Apply it from Manage Monitoring Scope before starting recording.'));
            return false;
        }
        const requestedScope = scopeStatus.requested.scope;
        const checkedScopeRevision = requestedScope?.scopeRevision;
        const requestedMatchesEffective = requestedScope &&
            scopeStatus.effective.kind === 'configured' &&
            requestedScope.scopeRevision === scopeStatus.effective.scopeRevision;
        const configuredScopeMismatch = scopeStatus.effective.kind === 'configured' && !requestedMatchesEffective;
        const explicitPendingScope = scopeStatus.workspaceRequestPresent && !requestedMatchesEffective;
        if (configuredScopeMismatch || explicitPendingScope) {
            diffTracker.notifyMonitoringIssue(t('Code Diff Tracker: The requested monitoring scope differs from the effective scope. Apply the request (or restore the effective configuration) before rebuilding the recording baseline.'));
            return false;
        }
        if (!diffTracker.getIsRecording() && diffTracker.getBaselineState() === 'building') {
            const answer = await vscode.window.showWarningMessage(
                t('Code Diff Tracker recovered an incomplete or different-workspace baseline. Starting will discard that review and build a new baseline.'),
                { modal: true },
                t('Rebuild Baseline')
            );
            if (request !== recordingRequest || answer !== t('Rebuild Baseline')) { return false; }
        } else if (diffTracker.getTrackedChanges().length > 0) {
            const answer = await vscode.window.showWarningMessage(
                t('Starting a new recording replaces the stopped review with a new baseline. Keep or revert pending changes first if you need this review.'),
                { modal: true }, t('Replace Review and Start')
            );
            if (request !== recordingRequest || answer !== t('Replace Review and Start')) { return false; }
        }

        // A recovery/rebuild confirmation can remain open while Workspace
        // Settings change. Never let approval for the earlier state rebuild a
        // baseline under a different or newly pending scope revision.
        const latestScopeStatus = monitoringScopeController.getStatus();
        const latestRequestedScope = latestScopeStatus.requested.scope;
        const latestRequestedMatchesEffective = latestRequestedScope &&
            latestScopeStatus.effective.kind === 'configured' &&
            latestRequestedScope.scopeRevision === latestScopeStatus.effective.scopeRevision;
        if (!latestScopeStatus.requested.ok ||
            latestRequestedScope?.scopeRevision !== checkedScopeRevision ||
            (latestScopeStatus.expansionReasons.length > 0 && !latestScopeStatus.consented) ||
            (!latestRequestedMatchesEffective &&
                (latestScopeStatus.effective.kind === 'configured' || latestScopeStatus.workspaceRequestPresent))) {
            diffTracker.notifyMonitoringIssue(t('Code Diff Tracker: Monitoring scope changed while recording confirmation was open. Review and apply the current scope before starting.'));
            return false;
        }

        if (diffTracker.getIsRecording()) { return true; }
        return startRecordingAfterPrechecks();
    };

    const startRecordingAfterPrechecks = (): boolean => {
        const started = diffTracker.startRecording();
        if (!started) { return false; }
        if (gitContextMonitor?.isReady()) {
            diffTracker.setBaselineGitContexts(gitContextMonitor.getSnapshots());
        }
        gitContextMonitor?.setObserving(true);
        setRecordingContext(started);
        return started;
    };

    const stopRecordingFlow = () => {
        ++recordingRequest;
        gitContextMonitor?.setObserving(false);
        diffTracker.stopRecording();
        setRecordingContext(false);
    };

    // Register toggle setting command
    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.toggleSetting', async (settingKey: string) => {
            await settingsTreeDataProvider.toggleSetting(settingKey);
            // Refresh decorations after setting change
            vscode.window.visibleTextEditors.forEach(editor => {
                decorationManager.updateDecorations(editor);
            });
            codeLensProvider.refresh();
        })
    );

    // Register hover provider to show diff details
    context.subscriptions.push(
        vscode.languages.registerHoverProvider('*', new DiffHoverProvider(diffTracker))
    );

    // Register CodeLens provider for block-wise actions
    context.subscriptions.push(
        vscode.languages.registerCodeLensProvider('*', codeLensProvider)
    );

    // Register virtual document provider for original content
    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider('diff-tracker-original', originalContentProvider)
    );

    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider('diff-tracker-inline', inlineContentProvider)
    );

    const refreshReview = () => {
        codeLensProvider.refresh();
        refreshChangesTree();
        vscode.window.visibleTextEditors.forEach(editor => decorationManager.updateDecorations(editor));
    };

    const reportAction = (result: ActionResult): ActionResult => {
        refreshReview();
        if (result.status !== 'success') {
            const message = `${displayFileName(result.filePath)}: ${localizeReason(result.reason ?? result.status)}`;
            if (result.monitoringRecovery) { diffTracker.notifyMonitoringIssue(message, result.monitoringRecovery); }
            else { void vscode.window.showWarningMessage(message); }
        }
        return result;
    };

    context.subscriptions.push(new NativeReviewAdapter(diffTracker, reportAction));

    // A Keep does not create an editor edit. Give its *next* Undo a narrow
    // binding on the original file, including a return from a read-only view.
    // Any typing or leaving that editor returns the key to VS Code.
    let keepPath: string | undefined;
    let keepEditor: { document: vscode.TextDocument; version: number } | undefined;
    const clearKeepKey = () => {
        keepPath = undefined;
        keepEditor = undefined;
        void vscode.commands.executeCommand('setContext', 'diffTracker.undoKeepPaths', []);
    };
    const focusKeepTarget = (editor: vscode.TextEditor | undefined) => {
        if (!keepPath) { return; }
        const document = editor?.document;
        if (keepEditor && document !== keepEditor.document) { clearKeepKey(); return; }
        if (document?.uri.scheme !== 'file' || document.uri.fsPath !== keepPath || document.isDirty) { return; }
        keepEditor = { document, version: document.version };
        void vscode.commands.executeCommand('setContext', 'diffTracker.undoKeepPaths', [keepPath]);
    };
    const undoKeep = async () => {
        clearKeepKey();
        const result = await diffTracker.undoLastKeep();
        if (result) { return reportAction(result); }
        void vscode.window.showInformationMessage(t('Code Diff Tracker: No recent Keep is available to undo.'));
        return undefined;
    };
    context.subscriptions.push(
        diffTracker.onDidChangeUndoKeep(filePath => {
            clearKeepKey();
            if (filePath) {
                keepPath = vscode.Uri.file(filePath).fsPath;
                focusKeepTarget(vscode.window.activeTextEditor);
            }
        }),
        vscode.window.onDidChangeActiveTextEditor(focusKeepTarget),
        vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
            if (keepPath && document.uri.scheme === 'file' && document.uri.fsPath === keepPath &&
                (contentChanges.length || document.isDirty)) { clearKeepKey(); }
        }),
        vscode.workspace.onDidCloseTextDocument(document => {
            if (document === keepEditor?.document) { clearKeepKey(); }
        }),
        vscode.commands.registerCommand('diffTracker.undoLastKeep', undoKeep),
        vscode.commands.registerCommand('diffTracker.undoKeepInEditor', () => {
            const document = vscode.window.activeTextEditor?.document;
            if (!keepEditor || document !== keepEditor.document || document.isDirty || document.isClosed ||
                document.version !== keepEditor.version || diffTracker.getUndoKeepTarget() !== document.uri.fsPath) {
                clearKeepKey();
                return;
            }
            return undoKeep();
        })
    );

    const reportBatch = (verb: string, result: BatchActionResult): BatchActionResult => {
        refreshReview();
        const summary = tr`${t(verb)} ${result.succeeded} file(s); ${result.failed} not completed.`;
        const failures = result.results.filter(item => item.status !== 'success');
        if (failures.length > 0 || result.persistenceIssue) {
            const details = failures.map(item =>
                `${displayFileName(item.filePath)}: ${localizeReason(item.reason ?? item.status)}`
            ).join('; ');
            const message = [summary, localizeReason(result.persistenceIssue), details].filter(Boolean).join(' ');
            const recovery = failures.some(item => item.monitoringRecovery === 'manage') ? 'manage'
                : failures.some(item => item.monitoringRecovery === 'check') ? 'check' : undefined;
            if (recovery) { diffTracker.notifyMonitoringIssue(message, recovery); }
            else { void vscode.window.showWarningMessage(message); }
        } else {
            void vscode.window.showInformationMessage(summary);
        }
        return result;
    };

    const reportMixedBatch = (verb: string, result: MixedBatchActionResult): MixedBatchActionResult => {
        refreshReview();
        const parts = [
            result.accepted ? tr`${result.accepted} accepted` : '',
            result.acknowledged ? tr`${result.acknowledged} acknowledged` : '',
            result.reverted ? tr`${result.reverted} reverted` : '',
            result.needsConfirmation ? tr`${result.needsConfirmation} need confirmation` : '',
            result.needsAttention ? tr`${result.needsAttention} need attention` : '',
            result.failures ? tr`${result.failures} failed` : '',
            result.conflicts ? tr`${result.conflicts} conflict` : '',
            result.cancelled ? tr`${result.cancelled} cancelled` : ''
        ].filter(Boolean).join(' · ');
        const message = tr`Code Diff Tracker: ${t(verb)}: ${parts || t('no pending items')}.`;
        if (result.failures || result.conflicts || result.needsAttention || result.needsConfirmation) {
            void vscode.window.showWarningMessage(message);
        } else {
            void vscode.window.showInformationMessage(message);
        }
        return result;
    };

    const missingReview = (filePath: string): ActionResult => reportAction({
        filePath, status: 'conflict', reason: 'Review version is unavailable; reopen or refresh the review before acting'
    });

    const gitPromptInFlight = new Set<string>();
    // An in-flight guard alone is activation-local; retain acknowledged pause
    // notifications across extension-host reloads on the same workspace.
    const gitPromptStateKey = 'diffTracker.gitPausePromptShown.v1';
    const persistedGitPromptShown = context.workspaceState.get<Array<[string, string]>>(gitPromptStateKey, []);
    const gitPromptShown = new Map<string, string>(
        Array.isArray(persistedGitPromptShown)
            ? persistedGitPromptShown.filter((entry): entry is [string, string] =>
                Array.isArray(entry) && entry.length === 2 &&
                typeof entry[0] === 'string' && typeof entry[1] === 'string')
            : []
    );
    let gitPromptWriteQueue: Promise<void> = Promise.resolve();
    const persistGitPromptShown = (): void => {
        const snapshot = [...gitPromptShown];
        // Serialize writes so a new-baseline reset cannot be overwritten by
        // a slower save from an earlier pause notification.
        gitPromptWriteQueue = gitPromptWriteQueue.catch(() => undefined)
            .then(() => context.workspaceState.update(gitPromptStateKey, snapshot));
        pendingGitPromptWrites = gitPromptWriteQueue;
        void gitPromptWriteQueue.catch(error => console.warn(t('Code Diff Tracker: Cannot save Git pause notification state'), error));
    };
    const resetGitPromptOnBaselineChanged = (event: TrackChangesEvent): void => {
        if (event.baselineChanged && gitPromptShown.size > 0 &&
            diffTracker.getPausedGitRepositories().length === 0) {
            gitPromptShown.clear();
            persistGitPromptShown();
        }
    };
    const rebuildGitBaseline = async (
        repoRoot: string,
        contextSnapshot?: GitContextSnapshot,
        confirmed = false
    ): Promise<boolean> => {
        if (!diffTracker.getIsRecording()) {
            void vscode.window.showWarningMessage(t('Code Diff Tracker: Start recording before rebuilding a baseline. The stopped review is preserved.'));
            return false;
        }
        const request = recordingRequest;
        const snapshot = contextSnapshot ?? gitContextMonitor?.getSnapshot(repoRoot);
        if (!snapshot) {
            void vscode.window.showWarningMessage(t('Code Diff Tracker: The Git repository is unavailable; its preserved review remains paused.'));
            return false;
        }
        if (snapshot.inProgress) {
            void vscode.window.showWarningMessage(t('Code Diff Tracker: Finish or abort the Git merge/rebase before rebuilding this repository baseline.'));
            return false;
        }
        if (!confirmed) {
            const answer = await vscode.window.showWarningMessage(
                t('Archive the current review and rebuild only this repository from disk? Pause automation and save or close dirty editors first.'),
                { modal: true, detail: repoRoot },
                t('Archive and Rebuild')
            );
            if (answer !== t('Archive and Rebuild')) { return false; }
        }
        if (request !== recordingRequest || !diffTracker.getIsRecording()) { return false; }
        const currentSnapshot = gitContextMonitor?.getSnapshot(repoRoot);
        if (!currentSnapshot || currentSnapshot.inProgress) { return false; }
        const rebuilt = await diffTracker.rebuildRepositoryBaseline(repoRoot, currentSnapshot);
        if (rebuilt) {
            if (gitPromptShown.delete(repoRoot)) { persistGitPromptShown(); }
            refreshReview();
            void vscode.window.showInformationMessage(t('Code Diff Tracker: The repository review was archived and its baseline rebuilt.'));
        } else {
            void vscode.window.showWarningMessage(
                t('Code Diff Tracker did not rebuild the repository. Its review remains paused; save dirty editors, wait for Git to become stable, and try again.')
            );
        }
        return rebuilt;
    };

    const handleGitContextEvent = async (event: GitContextEvent): Promise<void> => {
        if (event.kind === 'ready') {
            if (diffTracker.getIsRecording() || restoreOutcome === 'restored' || restoreOutcome === 'recovered' || restoreOutcome === 'incomplete') {
                diffTracker.reconcileRestoredGitContexts(event.contexts);
            }
            diffTracker.setGitContextPending(false);
            return;
        }
        if (!diffTracker.getIsRecording()) { return; }
        const repoRoot = event.kind === 'changed' ? event.context.repoRoot : event.repoRoot;
        const reason = event.kind === 'changed'
            ? diffTracker.observeGitContext(event.context)
            : diffTracker.observeGitRepositoryRemoved(event.repoRoot);
        if (!reason) {
            if (!diffTracker.getPausedGitRepositories().some(item => item.repoRoot === repoRoot) &&
                gitPromptShown.delete(repoRoot)) { persistGitPromptShown(); }
            return;
        }
        if (!vscode.workspace.getConfiguration('diffTracker').get<boolean>('promptOnGitBranchChange', false)) { return; }
        if (runningExtensionTests || gitPromptInFlight.has(repoRoot) || gitPromptShown.get(repoRoot) === reason) { return; }
        const request = recordingRequest;
        gitPromptInFlight.add(repoRoot);
        gitPromptShown.set(repoRoot, reason);
        persistGitPromptShown();
        try {
            const branchChanged = reason.startsWith('Git branch changed from ');
            // Git events can precede the text-review scan. Explain the policy
            // without treating an empty eligible-token count as a blanket block.
            const displayedReason = branchChanged
                ? localizeReason(reason.replace(/; review actions for this repository are paused$/, '')) + t('; Revert and other workspace-writing actions remain blocked')
                : localizeReason(reason);
            const answer = await vscode.window.showWarningMessage(
                tr`Code Diff Tracker: ${displayedReason}`,
                { modal: true, detail: branchChanged
                    ? t('The existing review is preserved. Verified text Keep / Accept can remain available on a stable named branch without changing workspace files. Unsafe or unverified Git contexts stay blocked. Revert remains blocked until the Git context is restored or the baseline rebuilt.')
                    : t('The existing review is preserved. Closing this message keeps it paused. Keep / Accept and Revert remain blocked for unsafe Git contexts.') },
                t('Archive and Rebuild')
            );
            if (answer === t('Archive and Rebuild') && request === recordingRequest && diffTracker.getIsRecording() &&
                vscode.workspace.getConfiguration('diffTracker').get<boolean>('promptOnGitBranchChange', false)) {
                await rebuildGitBaseline(repoRoot, event.kind === 'changed' ? event.context : undefined, true);
                if (!diffTracker.getPausedGitRepositories().some(item => item.repoRoot === repoRoot) &&
                    gitPromptShown.delete(repoRoot)) { persistGitPromptShown(); }
            }
        } finally {
            gitPromptInFlight.delete(repoRoot);
        }
    };

    // Register commands
    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.toggleRecording', () => {
            if (diffTracker.getIsRecording()) {
                stopRecordingFlow();
            } else {
                return startRecordingFlow();
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.cleanupLegacyReviewData', async () => {
            const blocked = t('Cleanup requires a successful restart with both review databases verified and no pending recovery or scope changes.');
            if (diffTracker.getReviewStorageStatus().backend === 'offline') {
                void vscode.window.showWarningMessage(reviewStorage.snapshot().detail);
                return false;
            }
            if (savedSessionRecoveryAction || monitoringScopeController.hasActiveScopeAction()) {
                void vscode.window.showInformationMessage(blocked);
                return false;
            }
            if (!reviewStorage.beginCleanup()) { return false; }
            let summary = t('Cleanup could not be confirmed. Open the preview again to check the remaining files.');
            try {
                const { sessionEpoch } = diffTracker.getMonitoringLifecycleStatus();
                const version = monitoringScopeController.getRequestVersion();
                const current = () => !savedSessionRecoveryAction && !monitoringScopeController.hasActiveScopeAction()
                    && monitoringScopeController.getRequestVersion() === version;
                const preview = await diffTracker.previewLegacyCleanup();
                if (!preview || !current()) {
                    summary = blocked;
                    void vscode.window.showInformationMessage(summary);
                    return false;
                }
                const kept = preview.retained.length
                    ? tr`These copies will be kept because they could not be verified as migrated: ${preview.retained.join(', ')}`
                    : '';
                if (!preview.files.length) {
                    summary = kept || t('There are no legacy review copies to clean up in this workspace.');
                    void vscode.window.showInformationMessage(summary);
                    return false;
                }
                const bytes = preview.files.reduce((total, item) => total + item.bytes, 0);
                const detail = [
                    tr`This workspace has ${preview.files.length} verified legacy copies. Estimated space to free: ${bytes.toLocaleString()} bytes.`,
                    preview.files.map(item => tr`${item.name} (${item.bytes.toLocaleString()} bytes)`).join('\n'),
                    kept,
                    t('Deleting these files removes the listed rollback copies for older versions. Current reviews, Undo, archives, comments and workspace files are preserved.')
                ].filter(Boolean).join('\n\n');
                const remove = t('Delete Listed Copies');
                reviewStorage.awaitConfirmation();
                const choice = await vscode.window.showWarningMessage(
                    t('Clean up legacy review data for this workspace?'),
                    { modal: true, detail }, t('Keep All Copies'), remove
                );
                if (choice !== remove) {
                    summary = t('Cleanup canceled. All copies were kept.');
                    return false;
                }
                if (!current()) { throw new Error('Review action in progress'); }
                reviewStorage.reportCleanup({ phase: 'cleanup', completed: 0, total: preview.files.length });
                const result = await diffTracker.cleanupLegacyCopies(preview.token, sessionEpoch, current, reviewStorage.reportCleanup);
                const removedBytes = preview.files.reduce((sum, file) =>
                    result.removed.includes(file.name) ? sum + file.bytes : sum, 0);
                summary = tr`Deleted ${result.removed.length} legacy copies. Kept ${result.retained.length}.`
                    + ' ' + tr`Removed file size: ${removedBytes.toLocaleString()} bytes.`;
                if (result.retained.length) {
                    void vscode.window.showWarningMessage(
                        [summary, result.retained.join('\n'), t('Open the cleanup preview again to check the remaining files.')].join('\n')
                    );
                } else { void vscode.window.showInformationMessage(summary); }
                return result;
            } catch {
                if (diffTracker.getReviewStorageStatus().backend === 'offline') {
                    summary = t('Cleanup could not be confirmed. Reload the window to check the remaining copies.');
                }
                void vscode.window.showWarningMessage(summary);
                return false;
            } finally { reviewStorage.finishCleanup(summary); }
        }),
        vscode.commands.registerCommand('diffTracker.retrySavedSessionRecovery', async () => {
            if (savedSessionRecoveryAction) { return {status:'conflict',reason:'A saved review recovery action is already in progress.'}; }
            savedSessionRecoveryAction = true;
            try {
                if (monitoringScopeController.hasActiveScopeAction()) {
                    void vscode.window.showWarningMessage(t('A scope action or settings write is pending. Wait before retrying saved review recovery.'));
                    return {status:'conflict',reason:'A monitoring scope action is pending.'};
                }
                if (gitContextMonitor && !await gitContextMonitor.whenReady()) {
                    return {status:'conflict',reason:'Git identity is not ready for saved review reconciliation.'};
                }
                const version = monitoringScopeController.getRequestVersion();
                const preview = await diffTracker.previewStorageRepair();
                const current = () => !monitoringScopeController.hasActiveScopeAction() &&
                    monitoringScopeController.getRequestVersion() === version;
                if (preview) {
                    const repair = t('Repair Missing Marker');
                    const choice = await vscode.window.showWarningMessage(
                        t('Repair a missing review storage marker?'),
                        { modal: true, detail: [
                            tr`Missing file: ${preview.name}`,
                            t('Both databases and the migration records agree. Recreate only this missing file, then retry recovery in paused mode. No existing file will be replaced.')
                        ].join('\n\n') }, t('Leave Unchanged'), repair
                    );
                    if (choice !== repair) { return { status: 'blocked' }; }
                    if (!current() || diffTracker.getMonitoringLifecycleStatus().sessionEpoch !== preview.epoch) {
                        void vscode.window.showWarningMessage(t('Recovery state or monitoring settings changed during confirmation. Saved review and newer settings are preserved; review the current status again.'));
                        return { status: 'conflict' };
                    }
                }
                const outcome = await reviewStorage.trackRestore(report =>
                    diffTracker.retrySavedSessionRecovery(preview && { ...preview, current }, report));
                if (['restored','recovered','incomplete'].includes(outcome.status) && gitContextMonitor?.isReady()) {
                    diffTracker.reconcileRestoredGitContexts(gitContextMonitor.getSnapshots());
                }
                monitoringScopeController.reconcileRequestedScope();
                refreshReview();
                if (outcome.status === 'restored' || outcome.status === 'recovered' || outcome.status === 'incomplete') {
                    void vscode.window.showInformationMessage(tr`Code Diff Tracker: ${localizeReason(outcome.reason)}`);
                } else { diffTracker.notifyMonitoringIssue(tr`Code Diff Tracker: ${localizeReason(outcome.reason ?? outcome.status)}`); }
                return outcome;
            } finally { savedSessionRecoveryAction = false; }
        }),
        vscode.commands.registerCommand('diffTracker.discardSavedSessionRecovery', async () => {
            if (savedSessionRecoveryAction) { return false; }
            savedSessionRecoveryAction = true;
            try {
                const lifecycle = diffTracker.getMonitoringLifecycleStatus();
                if (lifecycle.recording) {
                    void vscode.window.showWarningMessage(t('Stop recording before discarding saved recovery files. The loaded review remains preserved.'));
                    return false;
                }
                if (!lifecycle.recoveryBlocked || lifecycle.disposed || lifecycle.baselineTransactionActive || lifecycle.recoveryRetryActive ||
                    monitoringScopeController.hasActiveScopeAction()) {
                    void vscode.window.showWarningMessage(localizeReason(lifecycle.blocker?.reason) ?? t('Saved session discard is unavailable while another action is active.'));
                    return false;
                }
                const requestVersion = monitoringScopeController.getRequestVersion();
                const answer = await vscode.window.showWarningMessage(
                    t('Permanently discard the saved review recovery files?'),
                    {modal:true,detail:t('This deletes stored session baselines, pending review and Undo recovery files, including interrupted baseline/archived-review recovery records. Copy extension storage first if you may need it. Workspace files and monitoring preferences are not changed. Any loaded review is not replaced; rebuilding a baseline is a separate action.')},
                    t('Discard Saved Session')
                );
                const latest = diffTracker.getMonitoringLifecycleStatus();
                if (answer !== t('Discard Saved Session')) { return false; }
                if (!latest.recoveryBlocked || latest.sessionEpoch !== lifecycle.sessionEpoch || latest.persistenceIssue !== lifecycle.persistenceIssue ||
                    latest.disposed || latest.recording || latest.baselineTransactionActive || latest.recoveryRetryActive ||
                    monitoringScopeController.hasActiveScopeAction() || monitoringScopeController.getRequestVersion() !== requestVersion) {
                    void vscode.window.showWarningMessage(t('Recovery state or monitoring settings changed during confirmation. Saved review and newer settings are preserved; review the current status again.'));
                    return false;
                }
                const discarded = await diffTracker.discardRecoveryState();
                if (discarded) {
                    monitoringScopeController.reconcileRequestedScope();
                    refreshReview();
                    void vscode.window.showInformationMessage(t('Saved recovery files were discarded. Recording remains stopped. Review and apply the current monitoring request before starting a new baseline.'));
                } else { void vscode.window.showWarningMessage(t('Saved recovery files could not be discarded completely. Preserve extension storage and inspect Monitoring Scope Status.')); }
                return discarded;
            } finally { savedSessionRecoveryAction = false; }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.startRecording', () => {
            return startRecordingFlow();
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.stopRecording', () => {
            stopRecordingFlow();
        })
    );

    if (runningExtensionTests) {
        context.subscriptions.push(
            vscode.commands.registerCommand('diffTracker._testState', () => ({
                isRecording: diffTracker.getIsRecording(),
                recordingContext: testRecordingContext,
                baselineState: diffTracker.getBaselineState(),
                reviewTokens: diffTracker.getReviewTokens(),
                opaqueReviewTokens: diffTracker.getOpaqueReviewTokens(),
                unknownReviewPaths: diffTracker.getUnknownReviewPaths(),
                trackedChanges: diffTracker.getTrackedChanges(),
                gitPauses: diffTracker.getPausedGitRepositories(),
                effectiveMonitoringScope: diffTracker.getEffectiveMonitoringScope(),
                retainedReviewPaths: diffTracker.getRetainedReviewPaths(),
                coverageGaps: diffTracker.getCoverageGaps(),
                subtreeCoverageGaps: diffTracker.getSubtreeCoverageGaps(),
                policyFingerprint: diffTracker.getPolicyFingerprint(),
                coverageGeneration: diffTracker.getCoverageGeneration()
            })),
            vscode.commands.registerCommand('diffTracker._testOriginalContent', (filePath: string) =>
                diffTracker.getOriginalContent(filePath)
            ),
            vscode.commands.registerCommand('diffTracker._testRevertFile', (filePath: string) => {
                const token = diffTracker.getReviewToken(filePath);
                return token ? diffTracker.revertFile(filePath, token) : undefined;
            }),
            vscode.commands.registerCommand('diffTracker._testRevertBlock', (filePath: string) => {
                const token = diffTracker.getReviewToken(filePath);
                const block = diffTracker.getChangeBlocks(filePath)[0];
                return token && block ? diffTracker.revertBlock(filePath, block.blockId, token) : undefined;
            }),
            vscode.commands.registerCommand('diffTracker._testKeepBlock', (filePath: string) => {
                const token = diffTracker.getReviewToken(filePath);
                const block = diffTracker.getChangeBlocks(filePath)[0];
                return token && block ? diffTracker.keepBlock(filePath, block.blockId, token) : undefined;
            }),
            vscode.commands.registerCommand('diffTracker._testRevertAll', () => {
                return diffTracker.revertAllChanges(diffTracker.getReviewTokens());
            }),
            vscode.commands.registerCommand('diffTracker._testAcknowledgeOpaque', (filePath: string) => {
                const token = diffTracker.getOpaqueReviewToken(filePath);
                return token ? diffTracker.acknowledgeOpaqueChange(filePath, token) : undefined;
            }),
            vscode.commands.registerCommand('diffTracker._testAcceptAllPending', () =>
                diffTracker.acceptAllPendingChanges()
            ),
            vscode.commands.registerCommand('diffTracker._testRevertAllPending', () =>
                diffTracker.revertAllPendingChanges()
            ),
            vscode.commands.registerCommand('diffTracker._testUndoLastRevert', () => diffTracker.undoLastRevert()),
            vscode.commands.registerCommand('diffTracker._testClearDiffs', () => diffTracker.resetBaselineToCurrentState()),
            vscode.commands.registerCommand('diffTracker._testRebuildGitBaseline', (repoRoot: string) => {
                const snapshot = gitContextMonitor?.getSnapshot(repoRoot);
                return snapshot ? diffTracker.rebuildRepositoryBaseline(repoRoot, snapshot) : false;
            }),
            vscode.commands.registerCommand('diffTracker._testMonitoringScopeStatus', () =>
                monitoringScopeController.getStatus()
            ),
            vscode.commands.registerCommand('diffTracker._testApplyMonitoringScope', (options?: { grantConsent?: boolean; discardExplicitlyExcludedReviews?: boolean }) =>
                monitoringScopeController.applyPendingScope(options)
            ),
            vscode.commands.registerCommand('diffTracker._testSaveAndApplyScope', (request: Parameters<MonitoringScopeController['saveAndApplyScope']>[0]) =>
                monitoringScopeController.saveAndApplyScope(request,async()=>true)
            ),
            vscode.commands.registerCommand('diffTracker._testRestoreEffectiveScope', () =>
                monitoringScopeController.restoreEffectiveScopeConfiguration()
            ),
            vscode.commands.registerCommand('diffTracker._testMigrateLegacyScope', () =>
                monitoringScopeController.migrateLegacyWatchRules()
            ),
            vscode.commands.registerCommand('diffTracker._testStartRecordingAfterPrechecks', () =>
                startRecordingAfterPrechecks()
            )
        );
    }

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.beginAutomationSession', (target?: unknown) => {
            return diffTracker.beginAutomationSession(target);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.endAutomationSession', (target?: unknown) => {
            diffTracker.endAutomationSession(target);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.showInlineDiff', async (filePathOrItem: string | any, canOpen?: () => boolean) => {
            if (canOpen && !canOpen()) { return; }
            const filePath = extractFilePath(filePathOrItem);

            if (!filePath) {
                return;
            }

            const inlineUri = createInlineDiffUri(filePath);
            const doc = await vscode.workspace.openTextDocument(inlineUri);
            if (canOpen && !canOpen()) { return; }
            const editor = await vscode.window.showTextDocument(doc);
            decorationManager.updateDecorations(editor);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.showSideBySideDiff', async (filePathOrItem: string | any, canOpen?: () => boolean) => {
            if (canOpen && !canOpen()) { return; }
            const filePath = extractFilePath(filePathOrItem);

            if (!filePath) {
                return;
            }

            // Stopped reviews must display the captured version on both sides.
            // Native Review already owns token-bound, read-only snapshots and
            // the safe Webview fallback for opaque or unknown pending changes.
            if (!diffTracker.getIsRecording()) {
                return vscode.commands.executeCommand('diffTracker.nativeReview.openFile', filePath, ...(canOpen ? [canOpen] : []));
            }

            // Show side-by-side diff using VS Code's built-in diff editor
            const currentUri = vscode.Uri.file(filePath);
            const originalUri = currentUri.with({ scheme: 'diff-tracker-original' });

            const fileName = displayFileName(filePath);
            if (canOpen) {
                await Promise.all([vscode.workspace.openTextDocument(originalUri), vscode.workspace.openTextDocument(currentUri)]);
                if (!canOpen()) { return; }
            }

            await vscode.commands.executeCommand('vscode.diff',
                originalUri,
                currentUri,
                tr`Original  ↔  Live File: ${fileName}`
            );
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.showSideBySideDiffActive', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor || editor.document.uri.scheme !== 'file') {
                return;
            }

            await vscode.commands.executeCommand('diffTracker.showSideBySideDiff', editor.document.uri.fsPath);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.showDiffs', async () => {
            // Update decorations for current editor
            if (vscode.window.activeTextEditor) {
                decorationManager.updateDecorations(vscode.window.activeTextEditor);
            }
            vscode.window.showInformationMessage(t('Diff highlighting applied to editor'));
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.revertAllChanges', async (reviewTokens?: ReviewToken[]) => {
            // Explicit token callers retain the legacy text-only contract.
            if (reviewTokens) {
                if (reviewTokens.length === 0) { return { results: [], succeeded: 0, failed: 0 } satisfies BatchActionResult; }
                const answer = await vscode.window.showWarningMessage(
                    tr`Revert ${reviewTokens.length} text-reviewable file(s) to their original state?`,
                    { modal: true, detail: t('Read-only and unknown reviews are not part of this explicit text-only request.') },
                    t('Revert Text Changes'),
                    t('Cancel')
                );
                return answer === t('Revert Text Changes')
                    ? reportBatch('Reverted', await diffTracker.revertAllChanges(reviewTokens))
                    : { results: reviewTokens.map(token => ({ filePath: token.filePath, status: 'cancelled', reason: 'Revert cancelled' } as ActionResult)), succeeded: 0, failed: reviewTokens.length };
            }

            const textTokens = diffTracker.getReviewTokens();
            const opaquePaths = diffTracker.getOpaqueReviewTokens().map(token => token.filePath);
            const unknownPaths = diffTracker.getUnknownReviewPaths();
            if (textTokens.length === 0) {
                const result = await diffTracker.revertAllPendingChanges([], opaquePaths, unknownPaths);
                if (opaquePaths.length || unknownPaths.length) {
                    void vscode.window.showInformationMessage(
                        tr`Code Diff Tracker: No text changes can be reverted. ${opaquePaths.length} read-only change(s) need acknowledgement and ${unknownPaths.length} unknown change(s) need attention.`
                    );
                }
                return result;
            }
            const answer = await vscode.window.showWarningMessage(
                tr`Revert ${textTokens.length} text file(s)? ${opaquePaths.length} read-only and ${unknownPaths.length} unknown item(s) will remain pending.`,
                { modal: true, detail: t('Only text resources with a reliable before-image are modified. Read-only and unknown resources are never written or deleted.') },
                t('Revert Text Changes'),
                t('Cancel')
            );
            if (answer !== t('Revert Text Changes')) {
                const result = await diffTracker.revertAllPendingChanges([], opaquePaths, unknownPaths);
                result.results.unshift(...textTokens.map(token => ({ filePath: token.filePath, status: 'cancelled', reason: 'Revert cancelled' } as ActionResult)));
                result.cancelled += textTokens.length;
                result.failed += textTokens.length;
                return reportMixedBatch(t('Revert cancelled'), result);
            }
            return reportMixedBatch(t('Revert result'), await diffTracker.revertAllPendingChanges(textTokens, opaquePaths, unknownPaths));
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.keepAllChanges', async (reviewTokens?: ReviewToken[]) => {
            // Explicit token callers retain the legacy text-only contract.
            if (reviewTokens) {
                if (reviewTokens.length === 0) { return { results: [], succeeded: 0, failed: 0 } satisfies BatchActionResult; }
                // Capture values before the modal: do not replace stale tokens
                // with a newer review after the user confirms.
                const tokens = reviewTokens.map(token => ({ ...token }));
                const crossBranchCount = diffTracker.getCrossBranchKeepCount(tokens);
                if (crossBranchCount > 0) {
                    const answer = await vscode.window.showWarningMessage(
                        tr`Accept ${tokens.length} text file(s), including ${crossBranchCount} eligible text file(s) across Git branches?`,
                        { modal: true, detail: t('Keep advances the selected review baselines without changing workspace files. Revert across branches remains blocked.') },
                        t('Accept Text Changes'),
                        t('Cancel')
                    );
                    if (answer !== t('Accept Text Changes')) {
                        return { results: tokens.map(token => ({ filePath: token.filePath, status: 'cancelled', reason: 'Accept cancelled' } as ActionResult)), succeeded: 0, failed: tokens.length } satisfies BatchActionResult;
                    }
                }
                return reportBatch('Accepted', await diffTracker.keepAllChanges(tokens));
            }

            const textTokens = diffTracker.getReviewTokens().map(token => ({ ...token }));
            const opaqueTokens = diffTracker.getOpaqueReviewTokens().map(token => ({ ...token }));
            const unknownPaths = [...diffTracker.getUnknownReviewPaths()];
            const crossBranchCount = diffTracker.getCrossBranchKeepCount(textTokens);
            if (textTokens.length === 0 && opaqueTokens.length === 0 && unknownPaths.length === 0) {
                return {
                    results: [], succeeded: 0, failed: 0,
                    accepted: 0, acknowledged: 0, reverted: 0,
                    needsConfirmation: 0, needsAttention: 0,
                    failures: 0, conflicts: 0, cancelled: 0
                } satisfies MixedBatchActionResult;
            }
            if (crossBranchCount > 0 || opaqueTokens.length > 0 || unknownPaths.length > 0) {
                const answer = await vscode.window.showWarningMessage(
                    tr`Accept ${textTokens.length} text file(s) and acknowledge ${opaqueTokens.length} read-only file(s)? ${unknownPaths.length} unknown item(s) will remain pending.${crossBranchCount > 0 ? tr` Includes ${crossBranchCount} eligible text file(s) across Git branches.` : ''}`,
                    { modal: true, detail: t('Acknowledge advances only the saved file identity. It does not write, delete, restore, or copy read-only file content.') + (crossBranchCount > 0 ? t(' Keep advances text review baselines without changing workspace files. Revert across branches remains blocked.') : '') },
                    t('Accept / Acknowledge'),
                    t('Cancel')
                );
                if (answer !== t('Accept / Acknowledge')) {
                    const results: ActionResult[] = [
                        ...textTokens.map(token => ({ filePath: token.filePath, status: 'cancelled', reason: 'Accept cancelled' } as ActionResult)),
                        ...opaqueTokens.map(token => ({ filePath: token.filePath, status: 'cancelled', reason: 'Acknowledge cancelled' } as ActionResult)),
                        ...unknownPaths.map(filePath => ({ filePath, status: 'needsAttention', reason: 'Review evidence is incomplete' } as ActionResult))
                    ];
                    return reportMixedBatch(t('Accept cancelled'), {
                        results, succeeded: 0, failed: results.length,
                        accepted: 0, acknowledged: 0, reverted: 0,
                        needsConfirmation: 0, needsAttention: unknownPaths.length,
                        failures: 0, conflicts: 0, cancelled: textTokens.length + opaqueTokens.length
                    });
                }
            }
            return reportMixedBatch(t('Accept result'), await diffTracker.acceptAllPendingChanges(textTokens, opaqueTokens, unknownPaths));
        })
    );

    type FolderReviewSelection = { reviewEntries?: Array<{
        filePath: string;
        reviewToken?: ReviewToken;
        opaqueReviewToken?: OpaqueReviewToken;
    }> };
    const folderReviews = (item: FolderReviewSelection | undefined) => item?.reviewEntries ?? [];

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.acceptFile', async (
            filePathOrItem: string | { filePath?: string; reviewToken?: ReviewToken },
            token?: ReviewToken
        ) => {
            const filePath = extractFilePath(filePathOrItem);
            if (!filePath) { return; }
            const captured = token ?? (typeof filePathOrItem === 'string'
                ? diffTracker.getReviewToken(filePath) : filePathOrItem.reviewToken);
            if (!captured) { return missingReview(filePath); }
            return reportAction(await withReviewNavigation(diffTracker, filePath, () => diffTracker.keepAllChangesInFile(filePath, captured)));
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.acceptFolderText', async (item?: FolderReviewSelection) => {
            const tokens = folderReviews(item).flatMap(entry => entry.reviewToken ? [{ ...entry.reviewToken }] : []);
            if (!tokens.length) {
                void vscode.window.showInformationMessage(t('Code Diff Tracker: No text reviews in this folder.'));
                return;
            }
            const crossBranchCount = diffTracker.getCrossBranchKeepCount(tokens);
            const answer = await vscode.window.showWarningMessage(
                tr`Accept ${tokens.length} text file(s) in this folder as their new baselines?${crossBranchCount > 0 ? tr` Includes ${crossBranchCount} eligible text file(s) across Git branches.` : ''}`,
                { modal: true, detail: t('Read-only and unknown entries are left untouched.') + (crossBranchCount > 0 ? t(' Keep does not change workspace files. Revert across branches remains blocked.') : '') },
                t('Accept Text Changes')
            );
            if (answer !== t('Accept Text Changes')) { return; }
            return reportBatch('Accepted', await diffTracker.keepAllChanges(tokens));
        }),
        vscode.commands.registerCommand('diffTracker.revertFolderText', async (item?: FolderReviewSelection) => {
            const tokens = folderReviews(item).flatMap(entry => entry.reviewToken ? [entry.reviewToken] : []);
            if (!tokens.length) {
                void vscode.window.showInformationMessage(t('Code Diff Tracker: No text reviews in this folder.'));
                return;
            }
            // Reuse the existing confirmed batch revert, including its durable
            // recovery record and token-based stale-review protection.
            return vscode.commands.executeCommand('diffTracker.revertAllChanges', tokens);
        }),
        vscode.commands.registerCommand('diffTracker.acknowledgeFolderOpaque', async (item?: FolderReviewSelection) => {
            const tokens = folderReviews(item).flatMap(entry => entry.opaqueReviewToken ? [entry.opaqueReviewToken] : []);
            if (!tokens.length) {
                void vscode.window.showInformationMessage(t('Code Diff Tracker: No read-only reviews in this folder.'));
                return;
            }
            const answer = await vscode.window.showWarningMessage(
                tr`Acknowledge ${tokens.length} read-only file(s) in this folder?`,
                { modal: true, detail: t('Advances only saved file identities; does not modify, delete or restore file contents. Unknown items are unchanged.') },
                t('Acknowledge Read-only Changes')
            );
            if (answer !== t('Acknowledge Read-only Changes')) { return; }
            const results: ActionResult[] = [];
            for (const token of tokens) {
                try { results.push(await diffTracker.acknowledgeOpaqueChange(token.filePath, token)); }
                catch { results.push({ filePath: token.filePath, status: 'failed', reason: 'Acknowledge failed; pending review retained' }); }
            }
            return reportBatch('Acknowledged', {
                results,
                succeeded: results.filter(result => result.status === 'success').length,
                failed: results.filter(result => result.status !== 'success').length
            });
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.resetUnknownBaseline', async (
            filePathOrItem?: string | { filePath?: string; unknownReviewToken?: UnknownReviewToken },
            token?: UnknownReviewToken
        ) => {
            const filePath = extractFilePath(filePathOrItem);
            if (!filePath) { return; }
            const captured = token ?? (typeof filePathOrItem === 'string'
                ? diffTracker.getUnknownReviewToken(filePath) : filePathOrItem?.unknownReviewToken);
            if (!captured) { return missingReview(filePath); }
            const answer = await vscode.window.showWarningMessage(
                tr`Reset the unknown baseline for ${displayFileName(filePath)} using its current disk state?`,
                { modal: true, detail: t('Abandons this file’s unverified history only after the new baseline is safely persisted. Never writes to or removes a workspace file.') },
                t('Reset Unknown Baseline')
            );
            if (answer !== t('Reset Unknown Baseline')) { return; }
            return reportAction(await diffTracker.resetUnknownBaseline(filePath, captured));
        }),
        vscode.commands.registerCommand('diffTracker.resetAllUnknownBaselines', async (
            tokens?: UnknownReviewToken[]
        ) => {
            const captured = tokens ?? diffTracker.getUnknownReviewTokens();
            if (!captured.length) {
                void vscode.window.showInformationMessage(t('Code Diff Tracker: No unknown reviews to reset.'));
                return;
            }
            const answer = await vscode.window.showWarningMessage(
                tr`Reset up to ${captured.length} Unknown baseline(s) from current disk state?`,
                { modal: true, detail: t('Each file must be independently verified. Unreadable, dirty, changed or unsaved targets stay Unknown; unrelated reviews and all disk contents are preserved.') },
                t('Reset Unknown Baselines')
            );
            if (answer !== t('Reset Unknown Baselines')) { return; }
            return reportBatch(t('Reset Unknown baselines for'), await diffTracker.resetAllUnknownBaselines(captured));
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.acknowledgeOpaqueChange', async (
            filePathOrItem: string | any,
            opaqueToken?: OpaqueReviewToken
        ) => {
            const filePath = extractFilePath(filePathOrItem);
            if (!filePath) { return; }
            const token = opaqueToken ?? (typeof filePathOrItem === 'string'
                ? diffTracker.getOpaqueReviewToken(filePath)
                : filePathOrItem?.opaqueReviewToken);
            if (!token) { return missingReview(filePath); }
            return reportAction(await diffTracker.acknowledgeOpaqueChange(filePath, token, { allowCrossBranch: true }));
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.acknowledgeLargeFileReminder', async (
            filePathOrItem: string | { filePath?: string; largeFileReminderToken?: LargeFileReminderToken },
            reminderToken?: LargeFileReminderToken
        ) => {
            const filePath = extractFilePath(filePathOrItem);
            if (!filePath) { return; }
            const token = reminderToken ?? (typeof filePathOrItem === 'string'
                ? diffTracker.getLargeFileReminderToken(filePath) : filePathOrItem?.largeFileReminderToken);
            if (!token) { return missingReview(filePath); }
            return reportAction(await diffTracker.acknowledgeLargeFileReminder(filePath, token));
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.undoLastRevert', async () => {
            const result = await diffTracker.undoLastRevert();
            if (result.results.length === 0) {
                void vscode.window.showInformationMessage(t('Code Diff Tracker: No recent Revert is available to undo.'));
                return result;
            }
            return reportBatch('Restored', result);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.rebuildGitBaseline', async () => {
            const paused = diffTracker.getPausedGitRepositories();
            if (paused.length === 0) {
                void vscode.window.showInformationMessage(t('Code Diff Tracker: No Git repository review is paused.'));
                return false;
            }
            const selected = paused.length === 1
                ? paused[0]
                : await vscode.window.showQuickPick(
                    paused.map(item => ({
                        label: displayFileName(item.repoRoot),
                        description: localizeReason(item.reason),
                        detail: item.repoRoot,
                        value: item
                    })),
                    { placeHolder: t('Choose the paused repository to archive and rebuild') }
                ).then(item => item?.value);
            return selected ? rebuildGitBaseline(selected.repoRoot) : false;
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.restoreArchivedGitReview', async () => {
            // Query the extension-host Git monitor again before preview and after
            // confirmation; never change branches or access a Windows-side file.
            if (!gitContextMonitor?.isReady()) {
                void vscode.window.showWarningMessage(t('Code Diff Tracker: Wait for Git context initialization before restoring an archive.'));
                return false;
            }
            diffTracker.reconcileRestoredGitContexts(gitContextMonitor.getSnapshots());
            const preview = await diffTracker.previewArchivedGitReview();
            if (preview.status !== 'ready') {
                void vscode.window.showWarningMessage(tr`Code Diff Tracker: ${localizeReason(preview.reason)}`);
                return false;
            }
            const archive = preview.archive;
            const git = archive.gitContext;
            const detail = [
                tr`Repository: ${git.repoRoot} (${git.kind})`,
                tr`Branch: ${git.headName ?? t('(detached HEAD)')}; HEAD: ${git.headCommit ?? '(unborn)'}`,
                tr`Workspace roots: ${archive.workspaceRoots.join(', ')}`,
                tr`Saved recording state: ${archive.isRecording ? 'recording' : 'stopped'}.`,
                tr`Saved evidence: ${archive.textBaselines} text baseline(s), ${archive.opaqueBaselines} read-only baseline(s), ${archive.unknownBaselines} unknown before-image(s), ${archive.recoveryRecords} recovery record(s).`,
                t('Pending changes are recalculated against current files; saved evidence is not a historical pending-change count.'),
                t('The entire current DiffTracker review state will be replaced and first saved in a separate pre-restore safety backup. On-disk files and Git history are unaffected.'),
                t('Only the most recent Archive and Rebuild archive is available. The next rebuild overwrites it; this is not per-branch history.'),
                t('Storage belongs to this extension host. With Remote-WSL it is WSL-side workspace storage. Pause external automation before continuing.')
            ].join('\n\n');
            const answer = await vscode.window.showWarningMessage(
                t('Replace the current DiffTracker review state with the archived Git review?'),
                { modal: true, detail }, t('Restore Archived Review')
            );
            if (answer !== t('Restore Archived Review')) { return false; }
            diffTracker.reconcileRestoredGitContexts(gitContextMonitor.getSnapshots());
            const result = await diffTracker.restoreArchivedGitReview(preview.token);
            refreshReview();
            if (result.status === 'restored') {
                void vscode.window.showInformationMessage(t('Code Diff Tracker: Archived review restored and saved. Current files and Git history were not changed; the previous review is separately backed up.'));
                return true;
            }
            void vscode.window.showWarningMessage(tr`Code Diff Tracker: ${localizeReason(result.reason ?? result.status)}`);
            return false;
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.revertFile', async (filePathOrItem: string | any, reviewToken?: ReviewToken) => {
            const filePath = typeof filePathOrItem === 'string'
                ? filePathOrItem
                : filePathOrItem?.filePath;

            if (!filePath) {
                return;
            }

            // Tree items carry the version shown; direct command invocations capture
            // their target before opening the modal and never recapture afterward.
            const token = reviewToken ?? (typeof filePathOrItem === 'string'
                ? diffTracker.getReviewToken(filePath) : filePathOrItem.reviewToken);
            if (!token) { return missingReview(filePath); }

            return withReviewNavigation(diffTracker, filePath, async () => {
                const answer = await vscode.window.showWarningMessage(
                    tr`Revert changes for ${displayFileName(filePath)}? Review pending changes and save any dirty editors first.`,
                    { modal: true },
                    t('Revert'),
                    t('Cancel')
                );

                if (answer !== t('Revert')) {
                    return { status: 'cancelled', filePath, reason: 'Revert cancelled' } satisfies ActionResult;
                }

                const result = reportAction(await diffTracker.revertFile(filePath, token));
                if (result.status === 'success') {
                    void vscode.window.showInformationMessage(t('File reverted to original content'));
                }
                return result;
            });
        })
    );

    // Open the original file (not the diff view)
    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.openOriginalFile', async (filePathOrItem: string | any, canOpen?: () => boolean) => {
            if (canOpen && !canOpen()) { return; }
            const filePath = extractFilePath(filePathOrItem);

            if (!filePath) {
                return;
            }

            const uri = vscode.Uri.file(filePath);
            const doc = await vscode.workspace.openTextDocument(uri);
            if (canOpen && !canOpen()) { return; }
            await vscode.window.showTextDocument(doc);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.openDiffDefault', async (filePathOrItem: string | any, canOpen?: () => boolean) => {
            if (canOpen && !canOpen()) { return; }
            const filePath = extractFilePath(filePathOrItem);
            if (!filePath) {
                return;
            }

            const isDeleted = isDeletedReview(filePath, filePathOrItem);
            const defaultMode = getDefaultOpenMode();

            if (isDeleted && (defaultMode === 'original' || defaultMode === 'splitOriginalWebview')) {
                await vscode.commands.executeCommand('diffTracker.showWebviewDiff', filePath, ...(canOpen ? [canOpen] : []));
                return;
            }

            switch (defaultMode) {
                case 'nativeReview':
                    // Preserve URI schemes and snapshot provenance for the adapter.
                    await vscode.commands.executeCommand('diffTracker.nativeReview.openFile', filePathOrItem, ...(canOpen ? [canOpen] : []));
                    break;
                case 'inline':
                    await vscode.commands.executeCommand('diffTracker.showInlineDiff', filePath, ...(canOpen ? [canOpen] : []));
                    break;
                case 'sideBySide':
                    await vscode.commands.executeCommand('diffTracker.showSideBySideDiff', filePath, ...(canOpen ? [canOpen] : []));
                    break;
                case 'original':
                    await vscode.commands.executeCommand('diffTracker.openOriginalFile', filePath, ...(canOpen ? [canOpen] : []));
                    break;
                case 'splitOriginalWebview':
                    await vscode.commands.executeCommand('diffTracker.showOriginalAndWebviewSplit', filePath, ...(canOpen ? [canOpen] : []));
                    break;
                case 'webview':
                default:
                    await vscode.commands.executeCommand('diffTracker.showWebviewDiff', filePath, ...(canOpen ? [canOpen] : []));
                    break;
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.clearDiffs', async () => {
            const wasRecording = diffTracker.getIsRecording();
            const answer = await vscode.window.showWarningMessage(
                wasRecording
                    ? t('Clear pending diffs by rebuilding the review baseline from the current workspace state?')
                    : t('Clear the saved review baseline, pending diffs and review recovery history while keeping recording stopped?'),
                {
                    modal: true,
                    detail: wasRecording
                        ? t('This discards pending diffs, review evidence and Undo/recovery history only after the replacement baseline is durably saved. Workspace files and observation coverage are unchanged.')
                        : t('This only discards saved pending diffs and review history. Workspace files and monitoring scope are unchanged; recording remains stopped. This does not guarantee secure erasure of prior backup or filesystem remnants.')
                },
                t('Clear Diffs'),
                t('Cancel')
            );
            if (answer !== t('Clear Diffs')) { return false; }
            if (diffTracker.getIsRecording() !== wasRecording) {
                void vscode.window.showWarningMessage(
                    t('Code Diff Tracker: Recording state changed while Clear Diffs was awaiting confirmation; nothing was cleared.')
                );
                return false;
            }
            // Confirmation commits the Clear intent. Cancel older Start prechecks
            // now, not after reset: a later Start owns its own newer request.
            ++recordingRequest;
            if (!await diffTracker.resetBaselineToCurrentState()) {
                diffTracker.notifyMonitoringIssue(t('Code Diff Tracker: Clear Diffs did not complete. The review remains unavailable or preserved according to the current baseline state; check persistence and coverage warnings.'), 'check');
                return false;
            }
            refreshChangesTree();
            decorationManager.clearAllDecorations();
            vscode.window.showInformationMessage(wasRecording
                ? t('Code Diff Tracker: Review baseline rebuilt from the current workspace state; workspace files were not modified.')
                : t('Code Diff Tracker: Saved baseline, pending review, and recovery history cleared; recording remains stopped.'));
            return true;
        })
    );

    // Block-wise revert command
    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.revertBlock', async (filePath: string, blockRef: string | number, token?: ReviewToken, origin?: 'webview') => {
            if (!token) { return missingReview(filePath); }
            return reportAction(await withReviewNavigation(diffTracker, filePath, () => diffTracker.revertBlock(filePath, blockRef, token),
                origin === 'webview' ? undefined : { ref: blockRef, token, action: 'revert' }));
        })
    );

    // Block-wise keep command
    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.keepBlock', async (filePath: string, blockRef: string | number, token?: ReviewToken, origin?: 'webview') => {
            if (!token) { return missingReview(filePath); }
            return reportAction(await withReviewNavigation(diffTracker, filePath, () => diffTracker.keepBlock(filePath, blockRef, token),
                origin === 'webview' ? undefined : { ref: blockRef, token, action: 'keep' }));
        })
    );

    // Navigate to block
    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.goToBlock', async (filePath: string, blockRef: string | number) => {
            const blocks = diffTracker.getChangeBlocks(filePath);
            if (blocks.length === 0) {
                return;
            }

            let block;
            if (typeof blockRef === 'number') {
                if (blockRef < 0 || blockRef >= blocks.length) {
                    return;
                }
                block = blocks[blockRef];
            } else {
                block = blocks.find(item => item.blockId === blockRef);
                if (!block) {
                    return;
                }
            }

            const uri = vscode.Uri.file(filePath);
            const doc = await vscode.workspace.openTextDocument(uri);
            const editor = await vscode.window.showTextDocument(doc);
            const line = Math.max(0, block.startLine - 1);
            const position = new vscode.Position(line, 0);
            editor.selection = new vscode.Selection(position, position);
            editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
        })
    );

    // Revert all blocks in a file
    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.revertAllBlocksInFile', async (filePath: string, token?: ReviewToken) => {
            if (!token) { return missingReview(filePath); }
            return reportAction(await withReviewNavigation(diffTracker, filePath, () => diffTracker.revertFile(filePath, token)));
        })
    );

    // Keep all blocks in a file (accept all changes)
    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.keepAllBlocksInFile', async (filePath: string, token?: ReviewToken) => {
            if (!token) { return missingReview(filePath); }
            return reportAction(await withReviewNavigation(diffTracker, filePath, () => diffTracker.keepAllChangesInFile(filePath, token)));
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.showInlineDiffActive', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor || editor.document.uri.scheme !== 'file') {
                return;
            }

            await vscode.commands.executeCommand('diffTracker.showInlineDiff', editor.document.uri.fsPath);
        })
    );

    // Webview-based diff commands
    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.showWebviewDiff', async (filePathOrItem: string | any, canOpen?: () => boolean) => {
            if (canOpen && !canOpen()) { return; }
            const filePath = extractFilePath(filePathOrItem);

            if (!filePath) {
                return;
            }

            WebviewDiffPanel.createOrShow(context.extensionUri, diffTracker, filePath);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.showOriginalAndWebviewSplit', async (filePathOrItem: string | any, canOpen?: () => boolean) => {
            if (canOpen && !canOpen()) { return; }
            const filePath = extractFilePath(filePathOrItem);
            if (!filePath) {
                return;
            }

            if (isDeletedReview(filePath, filePathOrItem)) {
                await vscode.commands.executeCommand('diffTracker.showWebviewDiff', filePath, ...(canOpen ? [canOpen] : []));
                return;
            }

            const uri = vscode.Uri.file(filePath);
            const doc = await vscode.workspace.openTextDocument(uri);
            if (canOpen && !canOpen()) { return; }
            await vscode.window.showTextDocument(doc, {
                viewColumn: vscode.ViewColumn.One,
                preserveFocus: true,
                preview: false
            });

            if (canOpen && !canOpen()) { return; }
            WebviewDiffPanel.createOrShow(
                context.extensionUri,
                diffTracker,
                filePath,
                vscode.ViewColumn.Two
            );
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.selectDefaultOpenMode', async () => {
            const config = vscode.workspace.getConfiguration('diffTracker');
            const current = getDefaultOpenMode();
            const items: Array<{ label: string; description: string; value: DefaultOpenMode }> = [
                { label: t('Webview'), description: t('Interactive diff panel'), value: 'webview' },
                { label: t('Inline (read-only)'), description: t('Virtual inline diff document'), value: 'inline' },
                { label: t('Side-by-Side'), description: t('VS Code built-in diff editor'), value: 'sideBySide' },
                { label: t('Original'), description: t('Open original file directly'), value: 'original' },
                { label: t('Split: Original | Webview'), description: t('Left original file, right webview diff'), value: 'splitOriginalWebview' },
                { label: t('Native Review'), description: t('Version-bound text snapshots; other resources use Webview'), value: 'nativeReview' }
            ];

            const selected = await vscode.window.showQuickPick(
                items.map(item => ({
                    label: item.value === current ? `$(check) ${item.label}` : item.label,
                    description: item.description,
                    value: item.value
                })),
                { placeHolder: t('Select default open mode when clicking a changed file') }
            );

            if (!selected) {
                return;
            }

            await config.update('defaultOpenMode', selected.value, vscode.ConfigurationTarget.Global);
            settingsTreeDataProvider.refresh();
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.selectWebviewDiffStyle', async () => {
            const config = vscode.workspace.getConfiguration('diffTracker');
            const current = config.get<string>('webviewDiffStyle', 'split');
            const items = [
                { label: t('Split'), description: t('Original and current lines side by side'), value: 'split' },
                { label: t('Unified'), description: t('Original and current lines in one column'), value: 'unified' }
            ];
            const selected = await vscode.window.showQuickPick(
                items.map(item => ({ ...item, label: item.value === current ? `$(check) ${item.label}` : item.label })),
                { placeHolder: t('Default layout for new WebView panels (close and reopen to apply)') }
            );
            if (!selected) { return; }
            const target = config.inspect('webviewDiffStyle')?.workspaceValue !== undefined
                ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
            await config.update('webviewDiffStyle', selected.value, target);
            settingsTreeDataProvider.refresh();
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.showWebviewDiffActive', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor || editor.document.uri.scheme !== 'file') {
                return;
            }

            WebviewDiffPanel.createOrShow(context.extensionUri, diffTracker, editor.document.uri.fsPath);
        })
    );

    const openMonitoringScopeManager = () => {
        // Do not capture a draft from settings while a queued scope write is
        // pending, even if the editor that started that write has closed.
        if (monitoringScopeController.hasActiveScopeAction()) {
            void vscode.window.showWarningMessage(
                tr`Code Diff Tracker: ${localizeReason(monitoringScopeController.getScopeSettingsWriteBlocker()) ?? t('Wait for the monitoring-scope action (including quick exclusion confirmation and settings save) to finish before opening Manage Monitoring Scope.')}`
            );
            return undefined;
        }
        return WatchExcludePanel.createOrShow(context.extensionUri, diffTracker, monitoringScopeController, reviewStorage);
    };

    const excludeFromChanges = async (target: string, directory: boolean, requireCoverage: boolean) => {
        const scopePanel = WatchExcludePanel.currentPanel;
        const lease = scopePanel ? await scopePanel.acquireQuickExclusion() : undefined;
        const offerRetry = (reason: string) => {
            void Promise.resolve(vscode.window.showWarningMessage(tr`Code Diff Tracker: ${localizeReason(reason)}`, t('Retry Exclusion')))
                .then(answer => { if (answer === t('Retry Exclusion')) { return excludeFromChanges(target, directory, requireCoverage); } });
        };
        if (scopePanel && !lease) {
            offerRetry(t('The scope editor is busy or did not respond. Your draft is preserved. Retry after the editor finishes loading or its current action completes.'));
            return undefined;
        }
        let committed = false;
        try {
            const kind = directory ? t('folder') : t('file');
            const outcome = await monitoringScopeController.excludeResource(target, directory, async (paths, draftConflict) => {
                const action = paths.length ? t('Discard Reviews and Stop Recording') : t('Stop Recording This Path');
                const answer = await vscode.window.showWarningMessage(
                    paths.length ? tr`Stop recording this ${kind} and discard ${paths.length} pending review item(s)?`
                        : tr`Stop recording this ${kind} and leave the draft unchanged?`,
                    { modal: true, detail: [
                        target,
                        ...(draftConflict ? [localizeReason(draftConflict), t('Only this exclusion will be applied. The draft stays unsaved and will require review before saving.')] : []),
                        t('Workspace files will not be modified. Other reviews and baselines are preserved.'),
                        ...paths.slice(0, 20)
                    ].join('\n\n') },
                    action
                );
                return answer === action;
            }, requireCoverage, lease?.current, lease?.prepare);
            committed = 'scopeCommitted' in outcome && outcome.scopeCommitted === true;
            if (outcome.status === 'applied' || outcome.status === 'alreadyExcluded') {
                void vscode.window.showInformationMessage(tr`Code Diff Tracker: ${localizeReason(outcome.reason) ?? (outcome.status === 'alreadyExcluded'
                    ? t('This path is already excluded by the effective monitoring scope.')
                    : t('Stopped recording the selected path. Workspace files and unrelated reviews are unchanged.'))}`);
            } else if (outcome.status !== 'cancelled') {
                const reason = outcome.reason ?? t('The exclusion did not complete.');
                if (outcome.status === 'conflict' || (outcome.status === 'failed' && !committed)) {
                    offerRetry(reason);
                } else {
                    void Promise.resolve(vscode.window.showWarningMessage(tr`Code Diff Tracker: ${localizeReason(reason)}`, t('Manage Monitoring Scope')))
                        .then(answer => { if (answer === t('Manage Monitoring Scope')) { openMonitoringScopeManager(); } });
                }
            }
            settingsTreeDataProvider.refresh();
            return outcome;
        } finally {
            await lease?.release(committed);
        }
    };

    context.subscriptions.push(
        vscode.commands.registerCommand('diffTracker.excludeResource', async (item?: vscode.Uri | { filePath?: string; exclusionPath?: string }) => {
            const target = item instanceof vscode.Uri ? (item.scheme === 'file' ? item.fsPath : undefined)
                : item?.exclusionPath ?? item?.filePath;
            if (!target) { return; }
            let directory = !!(item && !(item instanceof vscode.Uri) && item.exclusionPath);
            try { directory = fs.lstatSync(target).isDirectory(); } catch { /* Deleted review files remain valid scope targets. */ }
            return excludeFromChanges(target, directory, false);
        }),
        vscode.commands.registerCommand('diffTracker.excludeCoverageSubtree', async (item?: string | { coveragePath?: string }) => {
            const target = typeof item === 'string' ? item : item?.coveragePath;
            return target ? excludeFromChanges(target, true, true) : undefined;
        }),
        vscode.commands.registerCommand('diffTracker.manageMonitoringScope', openMonitoringScopeManager),
        // Compatibility alias retained for existing keybindings/scripts.
        vscode.commands.registerCommand('diffTracker.editWatchExcludes', openMonitoringScopeManager),
        vscode.commands.registerCommand('diffTracker.applyPendingScope', async () => {
            const panel = openMonitoringScopeManager();
            await panel?.applyInteractively();
        }),
        vscode.commands.registerCommand('diffTracker.retryScopePreparation', async () => {
            const panel = openMonitoringScopeManager();
            await panel?.applyInteractively();
        }),
        vscode.commands.registerCommand('diffTracker.recheckObservationCoverage', async () => {
            const outcome = await monitoringScopeController.recheckObservationCoverage();
            if (outcome.status === 'rechecked') {
                void vscode.window.showInformationMessage(t('Code Diff Tracker: Observation coverage checked. Original review baselines, pending diffs and Undo are unchanged.'));
            } else {
                diffTracker.notifyMonitoringIssue(tr`Code Diff Tracker: ${localizeReason(outcome.reason ?? outcome.status)}`, 'rebuild');
            }
            settingsTreeDataProvider.refresh();
            return outcome;
        }),
        vscode.commands.registerCommand('diffTracker.rebuildObservationCoverage', async () => {
            const outcome = await monitoringScopeController.rebuildObservationCoverage();
            if (outcome.status === 'rechecked') {
                void vscode.window.showInformationMessage(t('Code Diff Tracker: Observation coverage rebuilt. Original review baselines, pending diffs and Undo are unchanged.'));
            } else {
                diffTracker.notifyMonitoringIssue(tr`Code Diff Tracker: ${localizeReason(outcome.reason ?? outcome.status)}`);
            }
            settingsTreeDataProvider.refresh();
            return outcome;
        }),
        vscode.commands.registerCommand('diffTracker.migrateLegacyWatchRules', async () => {
            const outcome = await monitoringScopeController.migrateLegacyWatchRules();
            if (outcome.status === 'migrated') {
                void vscode.window.showInformationMessage(t('Code Diff Tracker: Legacy Global watch rules migrated into this workspace request.'));
            } else {
                void vscode.window.showWarningMessage(tr`Code Diff Tracker: ${localizeReason(outcome.reason ?? outcome.status)}`);
                openMonitoringScopeManager();
            }
            settingsTreeDataProvider.refresh();
            return outcome;
        }),
        vscode.commands.registerCommand('diffTracker.restoreEffectiveScopeConfiguration', async () => {
            const expectedRequestVersion = monitoringScopeController.getRequestVersion();
            const expectedScopeRevision = diffTracker.getEffectiveMonitoringScope().scopeRevision;
            const answer = await vscode.window.showWarningMessage(
                t('Restore Workspace Settings to the currently effective DiffTracker monitoring scope?'),
                { modal: true },
                t('Restore Effective Scope')
            );
            if (answer === t('Restore Effective Scope')) {
                const outcome = await monitoringScopeController.restoreEffectiveScopeConfiguration({expectedRequestVersion,expectedScopeRevision});
                if (outcome.status === 'restored') {
                    void vscode.window.showInformationMessage(tr`Code Diff Tracker: ${localizeReason(outcome.reason) ?? t('Effective configuration restored and observation coverage verified.')}`);
                } else {
                    void vscode.window.showWarningMessage(tr`Code Diff Tracker: ${localizeReason(outcome.reason) ?? t('Configuration Restore did not complete.')}`);
                }
                settingsTreeDataProvider.refresh();
                return outcome.status === 'restored';
            }
            return false;
        })
    );

    // Update decorations when switching editors
    context.subscriptions.push(
        vscode.workspace.onDidChangeTextDocument(({ document }) => {
            if (document.uri.scheme !== 'diff-tracker-inline') { return; }
            for (const editor of vscode.window.visibleTextEditors) {
                if (editor.document === document) { decorationManager.updateDecorations(editor); }
            }
            codeLensProvider.refresh();
        }),
        vscode.window.onDidChangeActiveTextEditor(editor => {
            if (editor) {
                decorationManager.updateDecorations(editor);
            }
        })
    );

    const updateVisibleDecorations = (affectedFiles?: Set<string>) => {
        vscode.window.visibleTextEditors.forEach(editor => {
            if (
                affectedFiles &&
                editor.document.uri.scheme === 'file' &&
                !affectedFiles.has(editor.document.uri.fsPath)
            ) {
                return;
            }
            decorationManager.updateDecorations(editor);
        });
    };

    // Update decorations when changes are tracked
    context.subscriptions.push(
        diffTracker.onDidTrackChanges((event: TrackChangesEvent) => {
            resetGitPromptOnBaselineChanged(event);
            refreshChangesTree();

            if (event.fullRefresh) {
                updateVisibleDecorations();
                return;
            }

            const affectedFiles = new Set<string>([
                ...event.changedFiles,
                ...event.removedFiles
            ]);
            if (affectedFiles.size === 0) {
                return;
            }

            updateVisibleDecorations(affectedFiles);
        })
    );

    context.subscriptions.push(
        diffTracker.onDidChangeBaselineState(() => {
            refreshChangesTree();
            // Baseline startup/recovery can fail asynchronously after Start
            // returned. Keep command visibility projected from the backend's
            // current state rather than from the user's earlier intent.
            gitContextMonitor?.setObserving(diffTracker.getIsRecording());
            setRecordingContext(diffTracker.getIsRecording());
        })
    );

    context.subscriptions.push(diffTracker.onDidChangeRecordingState(recording => {
        gitContextMonitor?.setObserving(recording);
        setRecordingContext(recording);
    }));

    gitContextMonitor = new GitContextMonitor(event => { void handleGitContextEvent(event); });
    gitContextMonitor.setObserving(diffTracker.getIsRecording());
    context.subscriptions.push(gitContextMonitor);
    const gitContextAvailable = await gitContextMonitor.start();
    if (gitContextAvailable && gitContextMonitor.isReady()) {
        if (restoreOutcome === 'restored' || restoreOutcome === 'recovered' || restoreOutcome === 'incomplete') {
            diffTracker.reconcileRestoredGitContexts(gitContextMonitor.getSnapshots());
        }
        diffTracker.setGitContextPending(false);
    } else if (!gitContextAvailable) {
        diffTracker.setGitContextPending(false);
    }
    if (!gitContextAvailable && diffTracker.getIsRecording() && !runningExtensionTests &&
        vscode.workspace.workspaceFolders?.some(folder => folder.uri.scheme === 'file')) {
        void vscode.window.showWarningMessage(
            t('Code Diff Tracker: Git context monitoring is unavailable. Ordinary review continues, but branch/worktree safety detection is disabled.')
        );
    }

    refreshChangesTree();
    setRecordingContext(diffTracker.getIsRecording());

    if (restoreOutcome === 'restored' || restoreOutcome === 'recovered' || restoreOutcome === 'incomplete') {
        updateVisibleDecorations();
        if (restoreOutcome === 'recovered') {
            diffTracker.notifyMonitoringIssue(localizeReason(diffTracker.getPersistenceIssue()) ?? t('Code Diff Tracker restored the last-good review session.'));
        } else if (restoreOutcome === 'incomplete') {
            diffTracker.notifyMonitoringIssue(localizeReason(diffTracker.getPersistenceIssue()) ?? t('Code Diff Tracker restored the review in paused mode. Rebuild the baseline before review actions.'));
        }
    } else if (restoreOutcome === 'absent' &&
        vscode.workspace.getConfiguration('diffTracker').get<boolean>('autoStartRecording', false)) {
        void startRecordingFlow();
    }

    if (restoreOutcome === 'restored' || restoreOutcome === 'absent') {
        void offerLegacyReviewCleanup().catch(error => console.warn('Could not check for legacy review copies.', error));
    }

    // Register disposables
    context.subscriptions.push(statusBarManager);
    context.subscriptions.push(originalContentProvider);
}

async function offerLegacyReviewCleanup(): Promise<void> {
    if (!await diffTracker.offerLegacyCleanup()) { return; }
    const preview = t('View Cleanup Preview');
    const answer = await vscode.window.showInformationMessage(
        t('Your review data reopened successfully. The previous JSON copies are still available.'), preview);
    if (answer === preview) { await vscode.commands.executeCommand('diffTracker.cleanupLegacyReviewData'); }
}

export async function deactivate(): Promise<void> {
    // Stop Git events and tracker callbacks before capturing the final receipt
    // queue. Otherwise a new prompt-state write can be enqueued while awaiting
    // an earlier write, and get lost when the extension host exits.
    if (gitContextMonitor) {
        gitContextMonitor.dispose();
    }
    if (diffTracker) {
        await diffTracker.dispose(true);
    }
    // Includes the final clear following a fresh recording baseline.
    try { await pendingGitPromptWrites; }
    catch (error) { console.warn(t('Code Diff Tracker: Git pause notification state could not be saved'), error); }
    if (decorationManager) {
        decorationManager.dispose();
    }
    if (statusBarManager) {
        statusBarManager.dispose();
    }
    if (originalContentProvider) {
        originalContentProvider.dispose();
    }
    if (inlineContentProvider) {
        inlineContentProvider.dispose();
    }
    if (codeLensProvider) {
        codeLensProvider.dispose();
    }
    if (settingsTreeDataProvider) {
        settingsTreeDataProvider.dispose();
    }
    if (diffTreeDataProvider) {
        diffTreeDataProvider.dispose();
    }
}
