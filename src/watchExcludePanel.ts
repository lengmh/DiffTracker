import * as vscode from 'vscode';
import { webviewText, webviewLanguage, webviewMeta, webviewReason, webviewDiagnostics } from './utils/webviewL10n';
import { DiffTracker } from './diffTracker';
import type { StorageControls } from './reviewStorage';
import { ignoredCacheDirectories } from './utils/cacheDirectories';
import { MonitoringScopeApplyOutcome, MonitoringScopeConfirmation, MonitoringScopeController, QuickExclusionProposal, ScopeOperationReportToken } from './monitoringScopeController';
import { MonitoringScopeRequest } from './monitoringScope';
import { planQuickExclusionDraft, QuickExclusionDraftPlan, QuickExclusionDraftSnapshot } from './quickExclusionDraft';

type ScopeMessage = {
    command: string;
    mode?: unknown;
    includes?: unknown;
    excludes?: unknown;
    testPath?: string;
    baseVersion?: string;
    draftRevision?: number;
    actionId?: number;
    dirty?: boolean;
    leaseId?: number;
    ready?: boolean;
    snapshot?: QuickExclusionDraftSnapshot;
    enabled?: unknown;
    version?: unknown;
};

export class WatchExcludePanel {
    public static currentPanel: WatchExcludePanel | undefined;

    private readonly panel: vscode.WebviewPanel;
    private readonly extensionUri: vscode.Uri;
    private disposables: vscode.Disposable[] = [];
    private draftDirty = true;
    private draftKnown = false;
    private draftRevision = 0;
    private actionInProgress = false;
    private storageActionInProgress = false;
    private activeActionId?: number;
    private disposed = false;
    private nextLease = 0;
    private editorLease?: {id:number;resolve:(ack?:ScopeMessage)=>void;timer:ReturnType<typeof setTimeout>};

    private constructor(
        panel: vscode.WebviewPanel,
        extensionUri: vscode.Uri,
        private diffTracker: DiffTracker,
        private scopeController: MonitoringScopeController,
        private readonly storage: StorageControls
    ) {
        this.panel = panel;
        this.extensionUri = extensionUri;
        this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
        this.panel.webview.onDidReceiveMessage(async message => this.handleMessage(message), null, this.disposables);
        this.panel.webview.html = this.getHtmlContent();
        if (storage) {
            this.disposables.push(storage.onDidChange(() => this.postStorageStatus()),
                panel.onDidChangeViewState(({webviewPanel}) => {
                    if (webviewPanel.visible) { this.postStorageStatus(); }
                }));
        }
        this.disposables.push(this.scopeController.onDidChangeStatus(() => {
            if (!this.disposed) { void this.postStatus(); }
        }),this.scopeController.onDidChangeProgress(snapshot => {
            if (!this.disposed) { void this.postDisplayMessage({command:'scopeProgress',progress:snapshot}); }
        }));
    }

    public static createOrShow(
        extensionUri: vscode.Uri,
        diffTracker: DiffTracker,
        scopeController: MonitoringScopeController,
        storage: StorageControls
    ): WatchExcludePanel {
        const column = vscode.window.activeTextEditor?.viewColumn;
        if (WatchExcludePanel.currentPanel) {
            WatchExcludePanel.currentPanel.panel.reveal(column);
            WatchExcludePanel.currentPanel.postStorageStatus();
            void WatchExcludePanel.currentPanel.postStatus();
            return WatchExcludePanel.currentPanel;
        }

        const panel = vscode.window.createWebviewPanel(
            'diffTrackerMonitoringScope',
            webviewText('Code Diff Tracker: Manage Monitoring Scope'),
            column ?? vscode.ViewColumn.Active,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [extensionUri]
            }
        );
        WatchExcludePanel.currentPanel = new WatchExcludePanel(panel, extensionUri, diffTracker, scopeController, storage);
        return WatchExcludePanel.currentPanel;
    }

    private postStorageStatus(): void {
        if (this.disposed || !this.storage) { return; }
        void this.panel.webview.postMessage({command: 'storageStatus', state: this.storage.snapshot(), busy: this.storageActionInProgress});
    }

    private async handleMessage(message: ScopeMessage): Promise<void> {
        if (this.disposed) { return; }
        if (message.command === 'setStorageEnabled' || message.command === 'cleanupLegacyReviewData') {
            const state = this.storage?.snapshot();
            if (this.storageActionInProgress || !state || message.version !== state.version) {
                this.postStorageStatus();
                return;
            }
            this.storageActionInProgress = true;
            try {
                if (message.command === 'cleanupLegacyReviewData') {
                    if (state.canClean) { await vscode.commands.executeCommand('diffTracker.cleanupLegacyReviewData'); }
                } else if (state.canToggle && typeof message.enabled === 'boolean' && message.enabled !== state.enabled) {
                    await this.storage.setEnabled(message.enabled);
                }
            } finally {
                this.storageActionInProgress = false;
                this.postStorageStatus();
            }
            return;
        }
        if (message.command === 'draftLockAck') {
            const lease = this.editorLease;
            if (lease && lease.id === message.leaseId) {
                const current = typeof message.draftRevision === 'number' && message.draftRevision >= this.draftRevision;
                if (current) {
                    this.draftRevision = message.draftRevision!;
                    this.draftDirty = message.dirty !== false;
                    this.draftKnown = true;
                }
                clearTimeout(lease.timer);
                lease.resolve(current && message.ready === true ? message : undefined);
            }
            return;
        }
        if (message.command === 'draftChanged') {
            if (typeof message.draftRevision === 'number' && message.draftRevision >= this.draftRevision) {
                this.draftRevision = message.draftRevision;
                this.draftDirty = message.dirty !== false;
                this.draftKnown = true;
            }
            return;
        }
        if (message.command === 'retryRecovery' || message.command === 'discardRecovery') {
            if (this.actionInProgress) { return; }
            this.actionInProgress=true;
            try {
                await vscode.commands.executeCommand(message.command==='retryRecovery'
                    ? 'diffTracker.retrySavedSessionRecovery' : 'diffTracker.discardSavedSessionRecovery');
            } finally {this.actionInProgress=false;await this.postStatus();}
            return;
        }
        if (message.command === 'reload') {
            this.postStorageStatus();
            await this.postStatus();
            return;
        }
        if (message.command === 'editCacheDirectories') {
            await vscode.commands.executeCommand('workbench.action.openSettings', '@id:diffTracker.ignoredCacheDirectories');
            return;
        }
        // A redelivered UI action still belongs to its original invocation.
        // Do not let a duplicate consume that invocation's diagnostic lease.
        if (this.actionInProgress && message.command !== 'testPath' && message.actionId === this.activeActionId) { return; }
        const reportToken=['saveAndApply','saveRequest','apply','completeLegacyMigration','restoreEffective','discardDraft','reviewConflict'].includes(message.command)
            ? this.scopeController.captureOperationOutcomeToken() : undefined;
        const rejected=(reason:string):MonitoringScopeApplyOutcome=>{
            const outcome:MonitoringScopeApplyOutcome={status:'conflict',reason,settingsStatus:'unchanged',scopeCommitted:false,coverageStatus:'notRun'};
            if(reportToken){this.scopeController.recordUnchangedOperationOutcome(outcome,reportToken);}
            return outcome;
        };
        if (['saveAndApply','saveRequest','completeLegacyMigration'].includes(message.command) &&
            typeof message.draftRevision === 'number' && message.draftRevision < this.draftRevision) {
            void this.postDisplayMessage({command:'scopeOperation',actionId:message.actionId,
                outcome:rejected('A newer editor draft exists. The older save was not performed.')});
            await this.postStatus();
            return;
        }
        if (this.actionInProgress && message.command !== 'testPath') {
            if (message.actionId !== this.activeActionId) {
                void this.postDisplayMessage({command:'scopeOperation',actionId:message.actionId,
                    outcome:rejected('Another scope action is in progress; your draft is preserved.')});
                await this.postStatus();
            }
            return;
        }

        if (message.command === 'saveAndApply') {
            const revision = message.draftRevision;
            if (this.actionInProgress || typeof revision !== 'number' || revision < this.draftRevision || !message.baseVersion) {
                void this.postDisplayMessage({command:'scopeOperation',actionId:message.actionId,
                    outcome:rejected('The editor draft or another scope operation changed. Your draft is preserved.')});
                await this.postStatus();
                return;
            }
            this.draftRevision = revision;
            this.draftDirty = true;
            this.draftKnown = true;
            this.actionInProgress = true;
            this.activeActionId = message.actionId;
            let outcome: MonitoringScopeApplyOutcome;
            try {
                const request = {mode:message.mode,includes:message.includes,excludes:message.excludes} as MonitoringScopeRequest;
                outcome = await this.scopeController.saveAndApplyScope(request,
                    proposal=>this.confirmScopeProposal(proposal),message.baseVersion,
                    ()=>!this.disposed && this.draftRevision === revision);
            } catch (error) {
                outcome = {status:'failed',reason:`Scope operation interrupted: ${String(error)} Check the effective scope in Status; your draft is preserved.`};
            } finally { this.actionInProgress = false; this.activeActionId = undefined; }
            const acceptDraft = outcome.scopeCommitted === true && outcome.settingsStatus === 'saved' && this.draftRevision === revision;
            await this.finishEditorAction(message,outcome,acceptDraft,reportToken);
            return;
        }

        if (message.command === 'saveRequest') {
            const request = {mode:message.mode,includes:message.includes,excludes:message.excludes} as MonitoringScopeRequest;
            const revision = message.draftRevision ?? this.draftRevision;
            this.draftRevision = Math.max(this.draftRevision,revision);
            this.draftDirty = true;
            this.draftKnown = true;
            this.actionInProgress = true;
            this.activeActionId = message.actionId;
            let outcome: MonitoringScopeApplyOutcome;
            try {
                const result = message.baseVersion
                    ? await this.scopeController.saveRequestedScope(request,{expectedRequestVersion:message.baseVersion})
                    : {ok:false,errors:[{message:'Reload the saved settings before saving this draft.'}]};
                outcome = result.ok ? {status:'saved',settingsStatus:'saved',scopeCommitted:false,coverageStatus:'notRun',
                    reason:'Monitoring scope request saved only. It is pending until applied; excluded paths may pause reads.'}
                    : {status:'conflict',reason:result.errors.map(error=>error.message).join('; ')};
            } catch (error) {outcome={status:'failed',reason:`Request save did not complete: ${String(error)} Your draft is preserved.`};}
            finally {this.actionInProgress=false;this.activeActionId=undefined;}
            await this.finishEditorAction({...message,draftRevision:revision},outcome,outcome.status==='saved' && this.draftRevision===revision,reportToken);
            return;
        }

        if (message.command === 'apply') {
            let outcome: MonitoringScopeApplyOutcome;
            if(message.baseVersion && message.baseVersion!==this.scopeController.getRequestVersion()){
                outcome={status:'conflict',reason:'Saved settings changed after this editor loaded. Review the current settings; your draft is preserved.'};
                this.showOutcome(outcome,reportToken);
            }else{outcome=await this.applyInteractively(message.actionId);}
            void this.postDisplayMessage({command:'scopeOperation',actionId:message.actionId,
                draftRevision:message.draftRevision,acceptDraft:false,outcome});
            await this.postStatus();
            return;
        }

        if (message.command === 'migrateLegacy') {
            this.actionInProgress=true;this.activeActionId=message.actionId;
            try {
                const outcome = await this.scopeController.migrateLegacyWatchRules();
                if (outcome.status === 'migrated') {
                    void vscode.window.showInformationMessage(webviewText('Code Diff Tracker: Legacy Global watch rules migrated into this workspace request.'));
                } else {
                    void vscode.window.showWarningMessage(
                        webviewText('Code Diff Tracker: Legacy rule migration needs attention. {0}{1}', webviewReason(outcome.reason) ?? '', outcome.manual?.length ? ' ' + outcome.manual.join(', ') : '')
                    );
                }
            } finally {this.actionInProgress=false;this.activeActionId=undefined;}
            await this.postStatus();
            return;
        }

        if (message.command === 'completeLegacyMigration') {
            const expectedRequestVersion=message.baseVersion ?? this.scopeController.getRequestVersion();
            const revision=message.draftRevision ?? this.draftRevision;
            const current=()=>!this.disposed && this.draftRevision===revision;
            let outcome:MonitoringScopeApplyOutcome={status:'cancelled',settingsStatus:'unchanged',scopeCommitted:false,coverageStatus:'notRun'};
            if(expectedRequestVersion!==this.scopeController.getRequestVersion() || !current()){
                await this.finishEditorAction(message,rejected('Migration settings or draft changed. Review the current settings; your draft is preserved.'),false,reportToken);
                return;
            }
            this.actionInProgress=true;this.activeActionId=message.actionId;
            try {
                const request = {mode:message.mode,includes:message.includes,excludes:message.excludes} as MonitoringScopeRequest;
                const answer = await vscode.window.showWarningMessage(
                    webviewText('Save this editor target and mark the legacy monitoring migration as reviewed?'),
                    {
                        modal: true,
                        detail: webviewText('The exact editor target is validated and saved first, then migration evidence is bound to that Scope Revision. The committed legacy policy remains effective until Apply succeeds.')
                    },
                    webviewText('Save and Mark Migration Complete')
                );
                if (answer === webviewText('Save and Mark Migration Complete') &&
                    (!current() || expectedRequestVersion!==this.scopeController.getRequestVersion())) {
                    outcome=rejected('The migration draft or Workspace settings changed during confirmation; newer settings and your draft are preserved.');
                } else if (answer === webviewText('Save and Mark Migration Complete')) {
                    const result = await this.scopeController.completeLegacyMigrationUsingCurrentScope(request,expectedRequestVersion,current);
                    outcome=result.status==='completed'
                        ? {status:'saved',settingsStatus:'saved',scopeCommitted:false,coverageStatus:'notRun',reason:'Migration target saved and reviewed. The effective legacy scope remains unchanged until Apply succeeds.'}
                        : {status:result.status==='conflict'?'conflict':'invalid',reason:result.reason};
                }
            } catch(error) {
                outcome={status:'failed',reason:`Migration did not complete: ${String(error)} Check the saved request and effective scope; your draft is preserved.`};
            } finally {this.actionInProgress=false;this.activeActionId=undefined;}
            await this.finishEditorAction(message,outcome,outcome.status==='saved'&&current(),reportToken);
            return;
        }

        if (message.command === 'restoreEffective') {
            const expectedRequestVersion = this.scopeController.getRequestVersion();
            const expectedScopeRevision = this.diffTracker.getEffectiveMonitoringScope().scopeRevision;
            this.actionInProgress=true;
            this.activeActionId=message.actionId;
            let outcome: MonitoringScopeApplyOutcome = {status:'cancelled'};
            try {
                const answer = await vscode.window.showWarningMessage(
                    webviewText('Restore Workspace Settings to the currently effective DiffTracker monitoring scope?'),
                    { modal: true },
                    webviewText('Restore Effective Scope')
                );
                if (answer === webviewText('Restore Effective Scope')) {
                    outcome = await this.scopeController.restoreEffectiveScopeConfiguration({expectedRequestVersion,expectedScopeRevision});
                }
            } catch(error) {outcome={status:'failed',reason:`Restore did not complete: ${String(error)}`};}
            finally {this.actionInProgress=false;this.activeActionId=undefined;}
            await this.finishEditorAction(message,outcome,false,reportToken);
            return;
        }

        if (message.command === 'discardDraft') {
            const revision=this.draftRevision;
            this.actionInProgress=true;this.activeActionId=message.actionId;
            let outcome: MonitoringScopeApplyOutcome={status:'cancelled'};
            let acceptDraft=false;
            try {
                const answer=!this.draftDirty || await vscode.window.showWarningMessage(webviewText('Discard the unsaved monitoring-scope draft?'),
                    {modal:true,detail:webviewText('Only the editor draft will be replaced by current Workspace Settings. No settings, review or workspace files will be modified.')},
                    webviewText('Discard Draft and Reload'))===webviewText('Discard Draft and Reload');
                if(answer && this.draftRevision===revision && !this.disposed){
                    acceptDraft=true;
                    outcome={status:'restored',settingsStatus:'unchanged',scopeCommitted:false,coverageStatus:'notRun',
                        reason:'Unsaved draft discarded. Current Workspace settings reloaded.'};
                }else if(answer){outcome={status:'conflict',reason:'The draft changed during confirmation and has been preserved.'};}
            }finally{this.actionInProgress=false;this.activeActionId=undefined;}
            await this.finishEditorAction({...message,draftRevision:revision},outcome,acceptDraft,reportToken);
            return;
        }

        if (message.command === 'reviewConflict') {
            const revision=this.draftRevision;
            const version=this.scopeController.getRequestVersion();
            this.actionInProgress=true;this.activeActionId=message.actionId;
            let outcome: MonitoringScopeApplyOutcome={status:'cancelled'};
            try {
                const answer=await vscode.window.showWarningMessage(webviewText('Keep this draft and use the current settings as its reviewed base?'),
                    {modal:true,detail:webviewText('Current Workspace monitoring request:\n{0}\n\nYour editor text will be preserved. No settings or review will change. Save and Apply will validate this draft against this exact version before applying it.', JSON.stringify(this.scopeController.getRequestedRawScope(),null,2))},
                    webviewText('Keep Draft and Use Current Base'));
                if(answer===webviewText('Keep Draft and Use Current Base')){
                    if(!this.disposed && this.draftRevision===revision && this.scopeController.getRequestVersion()===version){
                        void this.panel.webview.postMessage({command:'draftBaseAccepted',actionId:message.actionId,draftRevision:revision,baseVersion:version});
                        outcome={status:'restored',settingsStatus:'unchanged',scopeCommitted:false,coverageStatus:'notRun',
                            reason:'Current settings reviewed. The draft is unchanged and can now be validated against this exact settings version.'};
                    }else{outcome={status:'conflict',reason:'Draft or settings changed during conflict review; the draft is preserved.'};}
                }
            }finally{this.actionInProgress=false;this.activeActionId=undefined;}
            await this.finishEditorAction({...message,draftRevision:revision},outcome,false,reportToken);
            return;
        }

        if (message.command === 'dismissConsent') {
            const requested = this.scopeController.getRequestedScope();
            if (requested.ok && requested.scope) {
                await this.scopeController.dismissConsent(requested.scope.scopeRevision);
            }
            await this.postStatus();
            return;
        }

        if (message.command === 'testPath') {
            const result = this.diffTracker.testIgnorePath(message.testPath);
            void this.postDisplayMessage({ command: 'testResult', ...result });
        }
    }

    /** Freeze the editor, including an unsaved draft, for one quick exclusion. */
    public async acquireQuickExclusion(allowHiddenWake = true): Promise<{
        current: () => boolean;
        prepare: (proposal: QuickExclusionProposal) => string | undefined;
        release: (committed?: boolean) => Promise<void>;
    } | undefined> {
        if (this.disposed || this.actionInProgress) { return undefined; }
        const id = ++this.nextLease;
        this.actionInProgress = true;
        const ack = await new Promise<ScopeMessage | undefined>(resolve => {
            const timer = setTimeout(() => resolve(undefined), 2000);
            this.editorLease = { id, resolve, timer };
            try {
                // A newly opened editor may not have sent its initial reload yet.
                if (!this.draftKnown) { void this.postStatus().catch(() => undefined); }
                Promise.resolve(this.panel.webview.postMessage({command:'lockDraft',leaseId:id}))
                    .then(sent => { if (sent === false) { resolve(undefined); } }, () => resolve(undefined));
            } catch { resolve(undefined); }
        });
        if (!ack || this.disposed || this.draftRevision !== ack.draftRevision) {
            await this.releaseQuickExclusion(id);
            if (!ack && allowHiddenWake && !this.disposed && this.panel.visible === false) {
                // On hosts that suspend a retained background renderer, wake
                // it once without stealing focus and keep the same command.
                try { this.panel.reveal(undefined, true); }
                catch { return undefined; }
                return this.acquireQuickExclusion(false);
            }
            return undefined;
        }
        const revision = ack.draftRevision;
        const snapshot = ack.snapshot;
        let plan: QuickExclusionDraftPlan | undefined;
        let expectedScopeRevision: string | undefined;
        const current = () => !this.disposed && this.editorLease?.id === id && this.draftRevision === revision;
        return {
            current,
            prepare: proposal => {
                expectedScopeRevision = proposal.scope.scopeRevision;
                plan = ack.dirty === false ? undefined : snapshot
                    ? planQuickExclusionDraft(snapshot, proposal, this.scopeController.getRequestVersion())
                    : { conflict: 'The unsaved scope editor draft could not be read safely.' };
                return plan && 'conflict' in plan ? plan.conflict : undefined;
            },
            release: committed => {
                let update;
                try {
                    if (committed && current() && plan && 'request' in plan) {
                        const saved = this.scopeController.getRequestedScope().scope;
                        if (saved && saved.scopeRevision === expectedScopeRevision) {
                            update = { ...plan, base: this.scopeController.getRequestedRawScope(),
                                baseRoots: saved.roots, baseVersion: this.scopeController.getRequestVersion(),
                                draftRevision: revision };
                        }
                    }
                } catch { /* No reliable saved base is available; preserve the draft. */ }
                return this.releaseQuickExclusion(id, update);
            }
        };
    }

    private async releaseQuickExclusion(id: number, update?: object): Promise<void> {
        const lease = this.editorLease;
        if (!lease || lease.id !== id) { return; }
        clearTimeout(lease.timer);
        lease.resolve();
        this.editorLease = undefined;
        try {
            if (!this.disposed) {
                await this.panel.webview.postMessage({command:'unlockDraft',leaseId:id,update});
                await this.postStatus();
            }
        } catch { /* Ownership is released even if the editor transport has closed. */ }
        finally { this.actionInProgress = false; }
    }

    private async finishEditorAction(message: ScopeMessage,outcome: MonitoringScopeApplyOutcome,acceptDraft=false,reportToken?:ScopeOperationReportToken): Promise<void> {
        if(reportToken){this.scopeController.recordUnchangedOperationOutcome(outcome,reportToken);}
        if (this.disposed) { return; }
        if (acceptDraft && this.draftRevision === message.draftRevision) {this.draftDirty=false;}
        this.showOutcome(outcome);
        void this.postDisplayMessage({command:'scopeOperation',actionId:message.actionId,
            draftRevision:message.draftRevision,acceptDraft,outcome});
        await this.postStatus();
    }

    private async confirmScopeProposal(proposal: MonitoringScopeConfirmation): Promise<boolean> {
        const detail = [
            ...(proposal.expansionReasons.length ? [webviewText('Expanded file access:'),...proposal.expansionReasons.map(reason => webviewReason(reason))] : []),
            ...(proposal.affectedReviewPaths.length ? [webviewText('Discard {0} pending review item(s):', proposal.affectedReviewPaths.length),
                ...proposal.affectedReviewPaths.slice(0,20)] : []),
            webviewText('Workspace files will not be modified. Other reviews and original baselines are preserved.')
        ].join('\n');
        const answer = await vscode.window.showWarningMessage(webviewText('Save and apply this monitoring scope?'),
            {modal:true,detail},webviewText('Confirm and Apply'));
        return answer === webviewText('Confirm and Apply');
    }

    private showOutcome(outcome: MonitoringScopeApplyOutcome,reportToken?:ScopeOperationReportToken): void {
        if(reportToken){this.scopeController.recordUnchangedOperationOutcome(outcome,reportToken);}
        if (outcome.status === 'cancelled') { return; }
        const text = `Code Diff Tracker: ${webviewReason(outcome.reason ?? (outcome.status === 'applied'
            ? 'Monitoring scope applied and observation coverage verified.' : outcome.status))}`;
        if (outcome.status === 'applied' || outcome.status === 'restored' || outcome.status === 'saved') { void vscode.window.showInformationMessage(text); }
        else { void vscode.window.showWarningMessage(text); }
    }

    public async applyInteractively(actionId?:number): Promise<MonitoringScopeApplyOutcome> {
        const reportToken=this.scopeController.captureOperationOutcomeToken();
        if (this.actionInProgress || (this.draftKnown && this.draftDirty)) {
            const outcome: MonitoringScopeApplyOutcome = {status:'conflict',
                reason:'An unsaved draft or another scope action is open. Use Save and Apply for this draft; it has been preserved.'};
            this.showOutcome(outcome,reportToken);
            return outcome;
        }
        const revision = this.draftRevision;
        this.actionInProgress = true;
        this.activeActionId=actionId;
        try {
            const outcome = await this.scopeController.saveAndApplyScope(
                this.scopeController.getRequestedRawScope() as MonitoringScopeRequest,
                proposal=>this.confirmScopeProposal(proposal),this.scopeController.getRequestVersion(),
                ()=>!this.disposed && this.draftRevision === revision);
            if (!this.disposed) { this.showOutcome(outcome); await this.postStatus(); }
            return outcome;
        } finally { this.actionInProgress = false; this.activeActionId=undefined; }
    }

    private async postStatus(): Promise<void> {
        const status = this.scopeController.getStatus();
        void this.postDisplayMessage({
            command: 'scopeStatus',
            ignoredCacheDirectories: ignoredCacheDirectories(),
            requestVersion: this.scopeController.getRequestVersion(),
            operationOutcome: status.operationOutcome,
            operationProgress: status.operationProgress,
            lifecycle: status.lifecycle,
            migration: status.migration,
            rawRequested: status.rawRequested,
            requestRoots: status.requested.scope?.roots,
            requested: {
                ok: status.requested.ok,
                errors: status.requested.errors,
                warnings: status.requested.warnings,
                scopeRevision: status.requested.scope?.scopeRevision
            },
            effective: status.effective,
            consented: status.consented,
            dismissed: status.dismissed,
            legacyMigrationComplete: status.legacyMigrationComplete,
            legacyGlobalRules: status.legacyGlobalRules,
            legacyCommittedRules: status.legacyCommittedRules,
            expansionReasons: status.expansionReasons,
            explicitlyExcludedPendingReviews: status.explicitlyExcludedPendingReviews,
            retainedReviewPaths: this.diffTracker.getRetainedReviewPaths(),
            coverageGaps: this.diffTracker.getCoverageGaps(),
            coverageGeneration: this.diffTracker.getCoverageGeneration(),
            policyFingerprint: this.diffTracker.getPolicyFingerprint()
        });
    }

    private postDisplayMessage(message: Record<string, unknown>): Thenable<boolean> {
        return this.panel.webview.postMessage(webviewDiagnostics(message));
    }

    private getHtmlContent(): string {
        const webview = this.panel.webview;
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'webview', 'watchExcludePanel.js'));
        return `<!DOCTYPE html>
<html lang="${webviewLanguage()}">
<head>
<meta charset="UTF-8">
<meta id="difftracker-webview-l10n" content="${webviewMeta()}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${webview.cspSource}; script-src ${webview.cspSource};">
<title>${webviewText('Manage Monitoring Scope')}</title>
<style>
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);margin:0;padding:16px}
h1,h2{font-size:14px;margin:0 0 8px} h2{margin-top:18px}
p,.hint{color:var(--vscode-descriptionForeground);font-size:12px}
label{display:block;font-size:12px;margin:8px 0 4px}
select,textarea,input{width:100%;box-sizing:border-box;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border);padding:7px;font-family:var(--vscode-editor-font-family)}
textarea{min-height:120px;resize:vertical}
fieldset{margin:12px 0;padding:8px 12px;border:1px solid var(--vscode-panel-border);min-width:0}
.suffix-presets{display:flex;gap:12px;flex-wrap:wrap}
.suffix-presets label{display:flex;align-items:center;gap:5px}
.suffix-presets input{width:auto}
#storage-enabled{width:auto;vertical-align:middle}
#storage-cleanup:disabled{opacity:.6;cursor:default}
#storage-detail,#storage-progress,#storage-result{overflow-wrap:anywhere;white-space:pre-wrap}
#storage-progress:empty,#storage-result:empty{display:none}
#storage-progress-bar{width:100%;height:8px;accent-color:var(--vscode-progressBar-background)}
.suffix-entry{display:flex;gap:8px;margin-top:6px}
.suffix-entry input,.suffix-entry select{flex:1;min-width:0}
.suffix-entry button{flex-shrink:0}
#suffix-status{color:var(--vscode-errorForeground)}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
#pending-scope{border-left:3px solid var(--vscode-editorWarning-foreground);padding:6px 10px}
button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;padding:6px 10px;cursor:pointer;border-radius:2px}
button.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}
pre{white-space:pre-wrap;word-break:break-word;background:var(--vscode-textCodeBlock-background);padding:8px;font-size:11px}
.test{display:flex;gap:8px;align-items:center}.test input{flex:1}.test span{font-size:12px}
</style>
</head>
<body>
<h1>${webviewText('Manage Monitoring Scope')}</h1>
<p id="pending-scope" role="status" hidden></p>
<fieldset>
<legend>${webviewText('Storage')}</legend>
<label><input type="checkbox" id="storage-enabled" aria-describedby="storage-detail" disabled> ${webviewText('Use SQLite (device)')}</label>
<div>${webviewText('Current workspace')}: <strong id="storage-backend"></strong></div>
<p id="storage-detail"></p>
<button id="storage-cleanup" class="secondary" aria-describedby="storage-detail" disabled>${webviewText('Clean Up Legacy JSON…')}</button>
<p id="storage-progress" role="status"></p>
<progress id="storage-progress-bar" aria-labelledby="storage-progress" hidden></progress>
<p id="storage-result" role="status"></p>
</fieldset>
<p>${webviewText('Save and Apply validates this draft, confirms expanded access and review discards together, and verifies the resulting observation state. Workspace files are not modified.')}</p>
<label for="mode">${webviewText('Requested mode')}</label>
<select id="mode"><option value="rules">${webviewText('Rules')}</option><option value="wholeWorkspace">${webviewText('Whole Workspace')}</option></select>
<fieldset>
<legend>${webviewText('Ignored cache directories in Rules')}</legend>
<code id="cache-directories"></code>
<p>${webviewText('Remove names in Settings to turn off individual defaults. Explicit includes override these defaults. Whole Workspace does not use them.')}</p>
<button id="edit-cache-directories" class="secondary">${webviewText('Edit cache directories in Settings')}</button>
</fieldset>
<label for="includes">${webviewText('Explicit includes (JSON array)')}</label>
<textarea id="includes" spellcheck="false"></textarea>
<fieldset>
<legend>${webviewText('Exclude by extension')}</legend>
<p class="hint">${webviewText('Checked extensions are excluded across all workspace roots. These draft controls use the same rules as Explicit excludes: a matching folder name also excludes its contents. Apply the draft to change recording.')}</p>
<div class="suffix-presets">
<label><input id="suffix-md" type="checkbox" disabled> .md</label>
<label><input id="suffix-txt" type="checkbox" disabled> .txt</label>
<label><input id="suffix-json" type="checkbox" disabled> .json</label>
<label><input id="suffix-log" type="checkbox" disabled> .log</label>
</div>
<label for="suffix-input">${webviewText('Custom extension')}</label>
<div class="suffix-entry"><input id="suffix-input" placeholder="${webviewText('e.g. .csv or .tar.gz')}" maxlength="65" disabled aria-describedby="suffix-status"><button id="suffix-add" class="secondary" disabled>${webviewText('Add')}</button></div>
<label for="suffix-custom">${webviewText('Custom extensions in this draft')}</label>
<div class="suffix-entry"><select id="suffix-custom" disabled></select><button id="suffix-remove" class="secondary" disabled>${webviewText('Remove')}</button></div>
<p id="suffix-status" role="status"></p>
</fieldset>
<label for="excludes">${webviewText('Explicit excludes (JSON array)')}</label>
<textarea id="excludes" spellcheck="false"></textarea>
<div class="actions">
<button id="save-apply">${webviewText('Save and Apply')}</button>
<button id="save" class="secondary">${webviewText('Save Request Only')}</button>
<button id="apply" class="secondary">${webviewText('Apply Saved Request')}</button>
<button id="reload" class="secondary">${webviewText('Reload')}</button>
<button id="discard-draft" class="secondary">${webviewText('Discard Draft and Reload')}</button>
<button id="review-conflict" class="secondary">${webviewText('Review Settings Conflict')}</button>
</div>
<p id="draft-state" role="status"></p>
<div id="scope-progress" hidden style="padding: 8px 0;">
  <strong id="scope-progress-phase" role="status"></strong>
  <progress id="scope-progress-bar" aria-label="${webviewText('Scope operation progress')}" style="width:100%;height:8px;margin:6px 0;accent-color:var(--vscode-progressBar-background);" ></progress>
  <div id="scope-progress-details" class="hint"></div>
</div>
<div class="actions">
<button id="migrate" class="secondary">${webviewText('Migrate Legacy Watch Rules')}</button>
<button id="complete-migration" class="secondary">${webviewText('Mark Manual Migration Complete')}</button>
<button id="restore" class="secondary">${webviewText('Restore Effective Configuration')}</button>
<button id="dismiss" class="secondary">${webviewText('Dismiss Consent Prompt')}</button>
</div>
<h2>${webviewText('Status')}</h2>
<p id="lifecycle-status" role="status"></p>
<p id="migration-status"></p>
<div class="actions">
<button id="retry-recovery" class="secondary">${webviewText('Retry Saved Review Recovery')}</button>
<button id="discard-recovery" class="secondary">${webviewText('Discard Saved Session…')}</button>
</div>
<pre id="status">${webviewText('Loading…')}</pre>
<h2>${webviewText('Test effective path')}</h2>
<div class="test"><input id="test-path" placeholder="${webviewText('e.g. src/app.ts')}"><button id="test-btn" class="secondary">${webviewText('Test')}</button><span id="test-result"></span></div>
<script src="${scriptUri}"></script>
</body>
</html>`;
    }

    public dispose(): void {
        if (this.disposed) { return; }
        this.disposed = true;
        if (this.editorLease) { void this.releaseQuickExclusion(this.editorLease.id); }
        WatchExcludePanel.currentPanel = undefined;
        this.panel.dispose();
        while (this.disposables.length) {
            this.disposables.pop()?.dispose();
        }
    }
}
