import { displayFileName } from './utils/displayPath';
import { pendingReviewPaths } from './utils/reviewOrder';
import * as vscode from 'vscode';
import { webviewLanguage, webviewText, webviewReason, webviewDictionary } from './utils/webviewL10n';
import { ActionResult, BlockReviewUndoReceipt, ChangeBlock, CurrentTextEdit, DiffTracker, LargeFileReminderToken, OpaqueReviewToken, ReviewToken, TrackChangesEvent } from './diffTracker';

type WebviewChangeBlockPayload = {
    blockId: string;
    blockIndex: number;
    startLine: number;
    endLine: number;
    type: 'added' | 'modified' | 'deleted';
    originalStartLine: number;
    originalEndLine: number;
    currentLineNumbers: number[];
    originalLineNumbers: number[];
};

type WebviewInboundMessage = {
    command: string;
    requestId?: string;
    undoActionId?: string;
    filePath?: string;
    direction?: 'previous' | 'next';
    targetPath?: string;
    reviewToken?: ReviewToken;
    opaqueReviewToken?: OpaqueReviewToken;
    largeFileReminderToken?: LargeFileReminderToken;
    viewGeneration?: number;
    blockIndex?: number;
    lineNumber?: number;
    hunkIndex?: number;
    changeBlockIndex?: number;
    changeBlockId?: string;
    style?: string;
    wrap?: boolean;
    expandAll?: boolean;
    editId?: string;
    text?: string;
    save?: boolean;
};

type WebviewActionAck = {
    command: 'actionAck';
    requestId: string;
    filePath: string;
    viewGeneration: number;
    ok: boolean;
    status: ActionResult['status'];
    bufferChanged: boolean;
    completedReviewToken?: ReviewToken;
    undoAvailable: boolean;
    bufferNeedsSave: boolean;
    error?: string;
};

/**
 * Manages a WebviewPanel for displaying diffs using @pierre/diffs library
 */
export class WebviewDiffPanel {
    public static currentPanel: WebviewDiffPanel | undefined;
    private readonly panel: vscode.WebviewPanel;
    private readonly extensionUri: vscode.Uri;
    private disposables: vscode.Disposable[] = [];
    private filePath: string = '';
    private navigationAnchor?: { filePath: string; fileName: string };
    private currentStyle: 'split' | 'unified' = 'split';
    private currentWrap: boolean = false;
    private currentExpandAll: boolean = false;
    private isInitialized: boolean = false;
    private disposed = false;
    private viewGeneration = 0;
    private seenRequests = new Set<string>();
    private activeRequest: string | undefined;
    private settledActionAck?: WebviewActionAck;
    private lastBlockUndo?: {actionId:string;receipt:BlockReviewUndoReceipt};
    private undoFocusGeneration = 0;
    private currentEdit?: { id: string; draft: CurrentTextEdit };

    private constructor(
        panel: vscode.WebviewPanel,
        extensionUri: vscode.Uri,
        private diffTracker: DiffTracker
    ) {
        this.panel = panel;
        this.extensionUri = extensionUri;

        // Defaults are sampled once per panel, never over a toolbar choice on
        // refresh, file navigation, or a later configuration change.
        const config = vscode.workspace.getConfiguration('diffTracker');
        this.currentStyle = config.get<string>('webviewDiffStyle', 'split') === 'unified' ? 'unified' : 'split';
        this.currentWrap = config.get<boolean>('webviewWordWrap', false) === true;
        this.currentExpandAll = config.get<boolean>('webviewExpandUnchanged', false) === true;

        // Listen for panel disposal
        this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
        this.panel.onDidChangeViewState?.(event=>{
            if (!event.webviewPanel.active) {
                this.undoFocusGeneration++;
                this.lastBlockUndo=undefined;
            }
        },null,this.disposables);

        // Listen for theme changes
        this.disposables.push(
            vscode.window.onDidChangeActiveColorTheme(() => {
                this.updateTheme();
            })
        );

        // Listen for messages from webview
        this.panel.webview.onDidReceiveMessage(
            message => this.handleMessage(message),
            null,
            this.disposables
        );

        // Auto-refresh when diff changes (file edited, saved, etc.)
        this.disposables.push(
            vscode.workspace.onDidChangeConfiguration(event => {
                if (this.filePath && event.affectsConfiguration('diffTracker.autoRevealNextChange')) {
                    void this.panel.webview.postMessage({
                        command: 'updateReviewPreferences',
                        autoRevealNextChange: vscode.workspace.getConfiguration('diffTracker').get<boolean>('autoRevealNextChange', false)
                    });
                }
            }),
            this.diffTracker.onDidChangeRecordingState(() => {
                if (this.filePath) { this.sendDataUpdate(); }
            }),
            this.diffTracker.onDidTrackChanges((event: TrackChangesEvent) => {
                if (!this.filePath) {
                    return;
                }

                if (event.fullRefresh) {
                    this.update(this.filePath);
                    return;
                }

                const affectedFiles = new Set<string>([
                    ...event.changedFiles,
                    ...event.removedFiles
                ]);
                if (affectedFiles.has(this.filePath)) {
                    this.update(this.filePath);
                } else if (affectedFiles.size) {
                    this.sendNavigationUpdate();
                }
            })
        );
    }

    public static createOrShow(
        extensionUri: vscode.Uri,
        diffTracker: DiffTracker,
        filePath: string,
        revealColumn?: vscode.ViewColumn
    ): WebviewDiffPanel {
        const column = revealColumn ?? WebviewDiffPanel.getDefaultRevealColumn();

        // If panel exists and showing the same file, reveal it
        if (WebviewDiffPanel.currentPanel && WebviewDiffPanel.currentPanel.filePath === filePath) {
            WebviewDiffPanel.currentPanel.panel.reveal(column);
            return WebviewDiffPanel.currentPanel;
        }

        // If panel exists but for a different file, update it
        if (WebviewDiffPanel.currentPanel) {
            WebviewDiffPanel.currentPanel.update(filePath);
            WebviewDiffPanel.currentPanel.panel.reveal(column);
            return WebviewDiffPanel.currentPanel;
        }

        // Create a new panel
        const panel = vscode.window.createWebviewPanel(
            'diffTrackerWebview',
            webviewText('Diff View'),
            column ?? vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [
                    vscode.Uri.joinPath(extensionUri, 'out'),
                    vscode.Uri.joinPath(extensionUri, 'resources'),
                    vscode.Uri.joinPath(extensionUri, 'webview')
                ]
            }
        );

        WebviewDiffPanel.currentPanel = new WebviewDiffPanel(panel, extensionUri, diffTracker);
        WebviewDiffPanel.currentPanel.update(filePath);
        return WebviewDiffPanel.currentPanel;
    }

    private static getDefaultRevealColumn(): vscode.ViewColumn {
        const openBeside = vscode.workspace.getConfiguration('diffTracker').get<boolean>('openWebviewBeside', false);
        if (openBeside) {
            return vscode.ViewColumn.Beside;
        }

        return vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;
    }

    public update(filePath: string): void {
        if (this.disposed) { return; }
        if (filePath !== this.filePath) {
            if (this.currentEdit) {
                void this.panel.webview.postMessage({ command: 'editNotice', editId: this.currentEdit.id,
                    error: webviewText('Finish or discard this draft before switching files.') });
                return;
            }
            this.viewGeneration++;
            this.navigationAnchor = undefined;
            this.seenRequests.clear();
            this.activeRequest = undefined;
            this.settledActionAck = undefined;
            this.lastBlockUndo = undefined;
        }
        this.filePath = filePath;
        const fileName = displayFileName(filePath);
        this.panel.title = webviewText('Diff: ') + fileName;

        if (this.isInitialized) {
            // Send incremental update instead of regenerating HTML
            this.sendDataUpdate();
        } else {
            this.panel.webview.html = this.getHtmlContent();
            this.isInitialized = true;
        }
    }

    private fileNavigation(changes = this.diffTracker.getTrackedChanges()) {
        const current = changes.find(change => change.filePath === this.filePath);
        if (current) {
            this.navigationAnchor = { filePath: current.filePath, fileName: current.fileName };
        }
        // A completed file still has a position in sidebar order. Retain only
        // its sort keys and resolve both neighbors against the live queue.
        const paths = pendingReviewPaths(!current && this.navigationAnchor
            ? [...changes, this.navigationAnchor] : changes);
        const index = paths.indexOf(this.filePath);
        return {
            previous: index > 0 ? paths[index - 1] : undefined,
            next: index >= 0 ? paths[index + 1] : undefined
        };
    }

    private sendNavigationUpdate(): void {
        if (this.disposed) { return; }
        void this.panel.webview.postMessage({
            command: 'updateNavigation', filePath: this.filePath,
            viewGeneration: this.viewGeneration, navigation: this.fileNavigation()
        });
    }

    private sendDataUpdate(): void {
        if (this.disposed) { return; }
        const trackedChanges = this.diffTracker.getTrackedChanges();
        const fileChange = trackedChanges.find(c => c.filePath === this.filePath);
        const largeFileReminder = fileChange?.largeFileReminder;
        // A dismissed review is empty, not permission to read an open editor.
        const originalContent = !fileChange || largeFileReminder ? '' :
            fileChange?.originalContent ??
            this.diffTracker.getOriginalContent(this.filePath) ??
            '';
        // Try to get current content from: tracked changes > open document > original
        let currentContent = !fileChange || largeFileReminder ? '' : fileChange.currentContent;
        if (currentContent === undefined) {
            const doc = vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && d.uri.fsPath === this.filePath);
            currentContent = doc?.getText() ?? originalContent;
        }
        const logicalOriginalContent = this.toLogicalDiffContent(originalContent);
        const logicalCurrentContent = this.toLogicalDiffContent(currentContent);
        const changeBlocks = !fileChange || largeFileReminder ? [] : this.diffTracker.getChangeBlocks(this.filePath).map(block => this.serializeChangeBlock(block));
        const fileName = displayFileName(this.filePath);
        const lang = this.getLangForFileName(fileName);

        this.panel.webview.postMessage({
            command: 'updateData',
            navigation: this.fileNavigation(trackedChanges),
            filePath: this.filePath,
            viewGeneration: this.viewGeneration,
            reviewToken: this.diffTracker.getReviewToken(this.filePath),
            opaqueReviewToken: this.diffTracker.getOpaqueReviewToken(this.filePath),
            largeFileReminder,
            largeFileReminderToken: largeFileReminder ? this.diffTracker.getLargeFileReminderToken(this.filePath) : undefined,
            mutationBusy: !!this.activeRequest,
            settledActionAck: this.activeRequest ? undefined : this.settledActionAck,
            editingEnabled: !!vscode.workspace.isTrusted && this.diffTracker.getIsRecording(),
            autoRevealNextChange: vscode.workspace.getConfiguration('diffTracker').get<boolean>('autoRevealNextChange', false),
            fileName,
            hasFileChange: !!fileChange,
            isDeleted: fileChange?.isDeleted ?? false,
            reviewKind: fileChange?.reviewKind ?? (fileChange?.unavailableReason ? 'unknown' : 'text'),
            reviewReason: webviewReason(fileChange?.reviewReason),
            unavailableReason: webviewReason(fileChange?.unavailableReason),
            baselineExists: fileChange?.baselineExists,
            currentExists: fileChange?.currentExists,
            baselineSize: fileChange?.baselineSize,
            currentSize: fileChange?.currentSize,
            baselineFingerprint: fileChange?.baselineFingerprint,
            currentFingerprint: fileChange?.currentFingerprint,
            sourceNote: this.visibleSourceNote(fileChange?.sourceNote),
            lang,
            oldContents: logicalOriginalContent,
            newContents: logicalCurrentContent,
            changeBlocks,
            style: this.currentStyle,
            wrap: this.currentWrap,
            expandAll: this.currentExpandAll
        });
    }

    private async handleMessage(message: WebviewInboundMessage): Promise<void> {
        if (this.disposed) { return; }
        if (message.command === 'beginEdit' || message.command === 'applyEdit' || message.command === 'cancelEdit') {
            await this.handleTextEdit(message);
            return;
        }
        if (message.command === 'navigateFile') {
            if (message.viewGeneration !== this.viewGeneration || message.filePath !== this.filePath ||
                this.activeRequest || this.currentEdit || (message.direction !== 'previous' && message.direction !== 'next')) { return; }
            const target = this.fileNavigation()[message.direction];
            if (!target || target !== message.targetPath) {
                this.sendNavigationUpdate();
                return;
            }
            this.update(target);
            return;
        }
        if (message.command === 'undoBlockReview') {
            const generation=this.viewGeneration;
            if(message.viewGeneration!==generation||message.filePath!==this.filePath||!message.requestId||
                this.seenRequests.has(message.requestId)){return;}
            this.seenRequests.add(message.requestId);
            const undo=this.lastBlockUndo;
            const focusGeneration=this.undoFocusGeneration;
            if(this.activeRequest||this.currentEdit||this.panel.active===false||!undo||undo.actionId!==message.undoActionId){
                this.postActionAck(message.requestId,false,'This review is no longer available to undo');
                this.sendDataUpdate();
                return;
            }
            this.lastBlockUndo=undefined;
            this.activeRequest=message.requestId;
            const current=()=>!this.disposed&&generation===this.viewGeneration&&focusGeneration===this.undoFocusGeneration&&
                this.filePath===undo.receipt.token.filePath&&this.panel.active!==false;
            try{
                const result=await this.diffTracker.undoWebviewBlock(undo.receipt,current);
                if(this.disposed||generation!==this.viewGeneration){return;}
                this.postActionAck(message.requestId,result.status==='success',result.reason??'Action did not complete',result);
                if(result.status!=='success'&&result.reason){void vscode.window.showWarningMessage(webviewReason(result.reason));}
            }catch(error){
                if(!this.disposed&&generation===this.viewGeneration){this.postActionAck(message.requestId,false,error);}
            }finally{
                if(!this.disposed&&generation===this.viewGeneration){this.activeRequest=undefined;this.sendDataUpdate();}
            }
            return;
        }
        const mutationCommands: Record<string, string> = {
            revertBlock: 'diffTracker.revertBlock',
            keepBlock: 'diffTracker.keepBlock',
            keepAll: 'diffTracker.keepAllBlocksInFile',
            revertAll: 'diffTracker.revertAllBlocksInFile',
            acknowledge: 'diffTracker.acknowledgeOpaqueChange',
            acknowledgeReminder: 'diffTracker.acknowledgeLargeFileReminder'
        };
        const actionCommand = mutationCommands[message.command];
        if (Object.prototype.hasOwnProperty.call(mutationCommands, message.command)) {
            const generation = this.viewGeneration;
            const focusGeneration = this.undoFocusGeneration;
            // Scope request IDs to the view. They identify delivery only, never the
            // reviewed contents. The tracker validates the independent review token.
            if (message.viewGeneration !== generation || message.filePath !== this.filePath) { return; }
            if (!message.requestId || this.seenRequests.has(message.requestId)) { return; }
            this.seenRequests.add(message.requestId);
            if (this.activeRequest || this.currentEdit) {
                this.postActionAck(message.requestId, false, 'Another review action is in progress');
                return;
            }
            const blockRef = message.changeBlockId ?? message.changeBlockIndex;
            const isBlock = message.command === 'revertBlock' || message.command === 'keepBlock';
            const actionToken = message.command === 'acknowledgeReminder' ? message.largeFileReminderToken
                : message.command === 'acknowledge' ? message.opaqueReviewToken : message.reviewToken;
            if (!actionToken ||
                !this.diffTracker.getTrackedChanges().some(change => change.filePath === this.filePath) ||
                (isBlock && typeof blockRef !== 'string' && typeof blockRef !== 'number')) {
                this.postActionAck(message.requestId, false, 'Review target is unavailable; reopen the file');
                this.sendDataUpdate();
                return;
            }
            this.lastBlockUndo = undefined;
            this.activeRequest = message.requestId;
            try {
                const result = await vscode.commands.executeCommand<ActionResult>(
                    actionCommand, this.filePath, ...(isBlock ? [blockRef] : []), actionToken, ...(isBlock ? ['webview'] : [])
                );
                if (this.disposed || generation !== this.viewGeneration) { return; }
                if (isBlock && result?.status==='success' && result.completedReviewToken?.filePath===this.filePath &&
                    result.completedScopeRevision && focusGeneration===this.undoFocusGeneration &&
                    (message.command==='keepBlock'?result.completedKeepUndoId!==undefined:result.completedRevertRecordId!==undefined) &&
                    this.panel.active!==false) {
                    this.lastBlockUndo={actionId:message.requestId,receipt:{
                        kind:message.command==='keepBlock'?'keepBlock':'revertBlock',
                        token:result.completedReviewToken,scopeRevision:result.completedScopeRevision,
                        revertRecordId:result.completedRevertRecordId,keepUndoId:result.completedKeepUndoId
                    }};
                }
                this.postActionAck(message.requestId, result?.status === 'success', result?.reason ?? 'Action did not complete', result);
            } catch (error) {
                if (this.disposed || generation !== this.viewGeneration) { return; }
                this.postActionAck(message.requestId, false, error);
            } finally {
                if (!this.disposed && generation === this.viewGeneration) {
                    this.activeRequest = undefined;
                    this.sendDataUpdate();
                }
            }
            // Command events may arrive before their acknowledgement. Send the current
            // state after the acknowledgement too, so controls can leave their busy state.
            return;
        }
        switch (message.command) {
            case 'setStyle':
                if (message.style === 'split' || message.style === 'unified') {
                    this.currentStyle = message.style;
                }
                break;
            case 'setWrap':
                if (typeof message.wrap === 'boolean') {
                    this.currentWrap = message.wrap;
                }
                break;
            case 'setExpandAll':
                if (typeof message.expandAll === 'boolean') {
                    this.currentExpandAll = message.expandAll;
                }
                break;
        }
    }

    private async handleTextEdit(message: WebviewInboundMessage): Promise<void> {
        const { requestId, filePath, viewGeneration, editId } = message;
        const samePanel = () => !this.disposed && filePath === this.filePath && viewGeneration === this.viewGeneration;
        if (!samePanel() || this.activeRequest) { return; }
        if (message.command === 'cancelEdit') {
            if (this.currentEdit && editId === this.currentEdit.id) {
                this.currentEdit = undefined;
                this.sendDataUpdate();
            }
            return;
        }
        if (!requestId || this.seenRequests.has(requestId)) { return; }
        this.seenRequests.add(requestId);
        this.lastBlockUndo=undefined;
        const refuse = (reason: string) => {
            if (samePanel()) {
                void this.panel.webview.postMessage({ command: 'editError', requestId, editId,
                    error: webviewReason(reason) });
            }
        };
        this.activeRequest = requestId;
        try {
            if (message.command === 'beginEdit') {
                const token = message.reviewToken;
                const draft = !this.currentEdit && token && token.filePath === this.filePath
                    ? await this.diffTracker.prepareCurrentTextEdit(token) : undefined;
                if (!samePanel()) { return; }
                if (!draft) {
                    refuse('Open a saved, writable text change while recording to edit it here.');
                    return;
                }
                this.currentEdit = { id: requestId, draft };
                void this.panel.webview.postMessage({ command: 'editReady', requestId, editId: requestId,
                    content: draft.content, reviewToken: draft.review });
                return;
            }
            const current = this.currentEdit;
            if (!current || current.id !== editId || typeof message.save !== 'boolean' || typeof message.text !== 'string' ||
                message.text.length > 5 * 1024 * 1024) {
                refuse('The draft is unavailable or too large to apply.');
                return;
            }
            const result = await this.diffTracker.applyCurrentTextEdit(current.draft, message.text, message.save,
                () => samePanel() && this.currentEdit === current);
            if (!samePanel()) { return; }
            if (result.status !== 'success') {
                refuse(result.reason ?? 'Action did not complete');
                return;
            }
            if (!message.save) {
                await vscode.window.showTextDocument(current.draft.document, { preview: false });
            }
            if (!samePanel()) { return; }
            this.currentEdit = undefined;
            void this.panel.webview.postMessage({ command: 'editApplied', requestId, editId, saved: message.save });
        } catch {
            refuse('The edit could not be completed. Check the source editor and copy your draft.');
        } finally {
            if (samePanel()) {
                this.activeRequest = undefined;
                this.sendDataUpdate();
            }
        }
    }

    private postActionAck(requestId: string | undefined, ok: boolean, error?: unknown, result?: ActionResult): void {
        if (!requestId || this.disposed) {
            return;
        }

        const ack: WebviewActionAck = {
            command: 'actionAck',
            requestId,
            filePath: this.filePath,
            viewGeneration: this.viewGeneration,
            ok,
            status: result?.status ?? (ok ? 'success' : 'failed'),
            bufferChanged: result?.bufferChanged ?? false,
            completedReviewToken: ok ? result?.completedReviewToken : undefined,
            undoAvailable: ok && this.lastBlockUndo?.actionId===requestId,
            bufferNeedsSave: ok && result?.bufferNeedsSave === true,
            error: ok ? undefined : webviewReason(error instanceof Error ? error.message : String(error ?? 'Unknown error'))
        };
        // The final snapshot can recover an ACK that was delayed or missed.
        // An earlier idle snapshot does not prove that a newly sent request
        // settled; only this exact request receipt can unlock it.
        this.settledActionAck = ack;
        void this.panel.webview.postMessage(ack);
    }

    private updateTheme(): void {
        if (this.disposed) { return; }
        const themeKind = vscode.window.activeColorTheme.kind;
        const themeType = themeKind === vscode.ColorThemeKind.Light ? 'light' : 'dark';
        this.panel.webview.postMessage({ command: 'setTheme', themeType });
    }

    private getLangForFileName(fileName: string): string {
        const ext = fileName.split('.').pop()?.toLowerCase() || '';
        const langMap: Record<string, string> = {
            'ts': 'typescript',
            'tsx': 'tsx',
            'js': 'javascript',
            'jsx': 'jsx',
            'py': 'python',
            'rs': 'rust',
            'go': 'go',
            'java': 'java',
            'cpp': 'cpp',
            'c': 'c',
            'h': 'c',
            'hpp': 'cpp',
            'css': 'css',
            'scss': 'scss',
            'html': 'html',
            'json': 'json',
            'md': 'markdown',
            'yaml': 'yaml',
            'yml': 'yaml',
            'xml': 'xml',
            'sql': 'sql',
            'sh': 'bash',
            'bash': 'bash',
            'zsh': 'bash',
            'zig': 'zig',
        };
        return langMap[ext] || 'plaintext';
    }

    private visibleSourceNote(note?: string): string | undefined {
        return note && vscode.workspace.getConfiguration('diffTracker').get<boolean>('enableSourceTracking',false) ? webviewReason(note) : undefined;
    }

    private getHtmlContent(): string {
        const webview = this.panel.webview;
        const trackedChanges = this.diffTracker.getTrackedChanges();
        const fileChange = trackedChanges.find(c => c.filePath === this.filePath);
        const largeFileReminder = fileChange?.largeFileReminder;
        const originalContent = !fileChange || largeFileReminder ? '' : this.diffTracker.getOriginalContent(this.filePath) || '';
        const currentContent = !fileChange || largeFileReminder ? '' : fileChange.currentContent ?? originalContent;
        const logicalOriginalContent = this.toLogicalDiffContent(originalContent);
        const logicalCurrentContent = this.toLogicalDiffContent(currentContent);
        const fileName = displayFileName(this.filePath);
        const escapedFileName = this.escapeHtml(fileName);

        // Get change blocks from diffTracker - this is the source of truth for block indexing
        const changeBlocks = !fileChange || largeFileReminder ? [] : this.diffTracker.getChangeBlocks(this.filePath).map(block => this.serializeChangeBlock(block));

        // Detect language from file extension
        const lang = this.getLangForFileName(fileName);

        // Determine initial theme
        const themeKind = vscode.window.activeColorTheme.kind;
        const initialThemeType = themeKind === vscode.ColorThemeKind.Light ? 'light' : 'dark';
        const serializedFilePath = this.serializeForInlineScript(this.filePath);
        const serializedFileName = this.serializeForInlineScript(fileName);
        const serializedOriginalContent = this.serializeForInlineScript(logicalOriginalContent);
        const serializedCurrentContent = this.serializeForInlineScript(logicalCurrentContent);
        const serializedLang = this.serializeForInlineScript(lang);
        const serializedChangeBlocks = this.serializeForInlineScript(changeBlocks);
        const serializedInitialStyle = this.serializeForInlineScript(this.currentStyle);
        const serializedInitialWrap = this.serializeForInlineScript(this.currentWrap);
        const serializedInitialExpandAll = this.serializeForInlineScript(this.currentExpandAll);
        const diffsBundleUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, 'webview', 'diffs-bundle.js')
        );
        const textEditorUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, 'webview', 'currentTextEditor.js')
        );
        const cspSource = webview.cspSource;

        return /* html */ `<!DOCTYPE html>
<html lang="${webviewLanguage()}">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${cspSource}; script-src 'unsafe-inline' ${cspSource}; font-src ${cspSource};">
    <title>${webviewText('Diff View')}</title>
    <style>
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }
        body {
            font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif);
            background-color: var(--vscode-editor-background, #1e1e1e);
            color: var(--vscode-editor-foreground, #d4d4d4);
            overflow: hidden;
            height: 100vh;
            display: flex;
            flex-direction: column;
        }
        .toolbar {
            display: flex;
            align-items: center;
            flex-wrap: wrap;
            gap: 6px;
            padding: 8px 12px;
            background: var(--vscode-editorGroupHeader-tabsBackground, #252526);
            border-bottom: 1px solid var(--vscode-editorGroup-border, #444);
            flex-shrink: 0;
        }
        .toolbar button {
            padding: 4px 9px;
            background: var(--vscode-button-background, #0e639c);
            color: var(--vscode-button-foreground, #fff);
            border: none;
            border-radius: 2px;
            cursor: pointer;
            font-size: 12px;
        }
        .toolbar button:hover {
            background: var(--vscode-button-hoverBackground, #1177bb);
        }
        .toolbar button:disabled {
            opacity: 0.6;
            cursor: not-allowed;
        }
        .toolbar button.secondary {
            background: var(--vscode-button-secondaryBackground, #3a3d41);
            color: var(--vscode-button-secondaryForeground, #ccc);
        }
        .toolbar button.secondary:hover {
            background: var(--vscode-button-secondaryHoverBackground, #45494e);
        }
        .toolbar .btn-keep-all {
            background: #238636;
            color: #fff;
            border: 1px solid #238636;
        }
        .toolbar .btn-keep-all:hover {
            background: #2ea043;
        }
        .toolbar .btn-reject-all {
            background: var(--vscode-button-secondaryHoverBackground, #45494e);
            color: #fff;
            border: 1px solid var(--vscode-button-secondaryHoverBackground, #45494e);
        }
        .toolbar .btn-reject-all:hover {
            background: var(--vscode-button-secondaryHoverBackground, #4f5359);
        }
        .toolbar .spacer {
            flex: 1;
        }
        .toolbar .filename {
            min-width: 0;
            max-width: min(36vw, 40ch);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            font-size: 13px;
            font-weight: 500;
            color: var(--vscode-foreground, #ccc);
            align-self: center;
        }
        .file-navigation { display: flex; gap: 4px; margin-left: auto; }
        .edit-actions:not([hidden]) { display: flex; flex-wrap: wrap; gap: inherit; }
        .file-navigation button {
            background: #08766f;
            color: #fff;
            border: 1px solid var(--vscode-contrastBorder, transparent);
        }
        .file-navigation button:not(:disabled):hover { background: #096560; }
        .review-selection {
            color: var(--vscode-descriptionForeground, #888);
            font-size: 11px;
            white-space: nowrap;
        }
        button:focus-visible, .hunk-actions:focus, .hunk-actions.is-selected {
            outline: 2px solid var(--vscode-focusBorder, #007acc);
            outline-offset: 2px;
        }
        .hunk-actions .btn-prev-change, .hunk-actions .btn-next-change {
            background: var(--vscode-button-secondaryBackground, #3a3d41);
            color: var(--vscode-button-secondaryForeground, #ccc);
            justify-content: center;
            min-width: 36px;
            font-size: 14px;
            line-height: 1;
        }
        .hunk-actions button:not(:disabled):hover { filter: brightness(1.15); }
        @media (max-width: 780px) {
            .hunk-actions button .shortcut { display: none; }
            .hunk-actions .btn-prev-change, .hunk-actions .btn-next-change { min-width: 32px; }
            .toolbar .filename { order: -2; flex: 1; max-width: none; }
            .toolbar .file-navigation { order: -1; }
            .toolbar .spacer { flex-basis: 100%; height: 0; }
        }
        @media (max-width: 620px) {
            .toolbar { gap: 4px; padding: 6px; }
            .toolbar button { padding-inline: 6px; }
        }
        #review-body { flex: 1; min-height: 0; display: flex; }
        #edit-status:not(:empty) {
            padding: 6px 12px;
            color: var(--vscode-editorWarning-foreground, #cca700);
            background: var(--vscode-textBlockQuote-background, #272727);
        }
        #inline-editor:not([hidden]) {
            display: flex;
            flex: 1 1 0;
            min-width: 0;
            min-height: 0;
            --gutter: calc(var(--digits, 2) * 1ch + 20px);
            background: var(--vscode-editor-background, #1e1e1e);
            color: var(--vscode-editor-foreground, #d4d4d4);
            font: var(--vscode-editor-font-size, 13px)/1.55 var(--vscode-editor-font-family, monospace);
            font-variant-ligatures: none;
        }
        .code-column {
            position: relative;
            overflow: hidden;
            flex: 1 1 0;
        }
        .code-column + .code-column { border-left: 1px solid var(--vscode-editorGroup-border, #444); }
        .code-column textarea, .line-metrics {
            position: absolute;
            top: 0;
            left: var(--gutter);
            padding: 0 10px 0 0;
            border: 0;
            font: inherit;
            font-variant-ligatures: none;
            tab-size: 4;
            white-space: pre-wrap;
            overflow-wrap: break-word;
        }
        .line-metrics { visibility: hidden; pointer-events: none; }
        .code-column textarea {
            width: calc(100% - var(--gutter));
            height: 100%;
            padding-block: 8px 28px;
            resize: none;
            color: inherit;
            caret-color: var(--vscode-editorCursor-foreground, currentColor);
            background: transparent;
            outline: none;
        }
        .code-column textarea[wrap="off"] { white-space: pre; overflow-wrap: normal; }
        .code-column:focus-within { outline: 1px solid var(--vscode-focusBorder, #007acc); outline-offset: -1px; }
        .line-marks { position: absolute; inset: 0; pointer-events: none; user-select: none; }
        .line-marks > div {
            position: absolute;
            width: 100%;
            padding-right: calc(100% - var(--gutter) + 10px);
            color: var(--vscode-editorLineNumber-foreground, #858585);
            text-align: right;
        }
        .line-marks .added {
            box-shadow: inset 3px 0 var(--vscode-editorGutter-addedBackground, #238636);
            background: var(--vscode-diffEditor-insertedLineBackground, rgba(46, 160, 67, .18));
        }
        .line-marks .removed {
            box-shadow: inset 3px 0 var(--vscode-editorGutter-deletedBackground, #e5534b);
            background: var(--vscode-diffEditor-removedLineBackground, rgba(248, 81, 73, .18));
        }
        .deletion-above { box-shadow: inset 0 2px var(--vscode-editorGutter-deletedBackground, #e5534b); }
        .deletion-below { box-shadow: inset 0 -2px var(--vscode-editorGutter-deletedBackground, #e5534b); }
        #diff-container {
            flex: 1;
            min-width: 0;
            min-height: 0;
            overflow: auto;
            padding: 0;
            padding-bottom: 28px;
        }
        .loading {
            display: flex;
            align-items: center;
            justify-content: center;
            height: 100%;
            color: var(--vscode-descriptionForeground, #888);
        }
        .no-changes {
            display: flex;
            align-items: center;
            justify-content: center;
            height: 100%;
            color: var(--vscode-descriptionForeground, #888);
            flex-direction: column;
            gap: 8px;
        }
        .no-changes svg {
            width: 48px;
            height: 48px;
            opacity: 0.5;
        }
        /* Floating action buttons (Cursor-style) - right side of change block */
        .hunk-actions {
            position: absolute;
            white-space: nowrap;
            right: 8px;
            top: 0;
            display: flex;
            gap: 4px;
            z-index: 10;
        }
        .hunk-actions button {
            padding: 1px 6px;
            font-size: 11px;
            border: 1px solid rgba(255,255,255,0.3);
            border-radius: 3px;
            cursor: pointer;
            font-weight: 500;
            transition: all 0.15s;
            display: inline-flex;
            align-items: center;
            gap: 4px;
            line-height: 1.2;
            height: 18px;
        }
        .hunk-actions button:disabled {
            opacity: 0.6;
            cursor: not-allowed;
        }
        .hunk-actions.is-busy button {
            pointer-events: none;
        }
        .hunk-actions .btn-revert {
            background: var(--vscode-button-secondaryBackground);
            color: var(--vscode-button-secondaryForeground);
            border-color: var(--vscode-button-secondaryBackground);
        }
        .hunk-actions .btn-revert:hover {
            background: var(--vscode-button-secondaryHoverBackground, var(--vscode-button-secondaryBackground));
            color: var(--vscode-button-secondaryForeground);
        }
        .hunk-actions .btn-keep {
            background: #238636;
            color: #fff;
            border-color: #238636;
        }
        .hunk-actions .btn-keep:hover {
            background: #2ea043;
        }
        .hunk-actions .shortcut {
            opacity: 0.7;
            font-size: 9px;
            padding-left: 2px;
        }
        @media (max-width: 360px) {
            .hunk-actions { right: 4px; gap: 2px; }
            .hunk-actions button { padding-inline: 4px; }
        }
    </style>
</head>
<body>
    <div class="toolbar">
        <span id="filename" class="filename" title="${escapedFileName}">${escapedFileName}</span>
        <span id="review-selection" class="review-selection" role="status" aria-live="polite" hidden></span>
        <div class="spacer"></div>
        <button id="btn-split" class="secondary">${webviewText('Split')}</button>
        <button id="btn-unified" class="secondary">${webviewText('Unified')}</button>
        <button id="btn-wrap" class="secondary">${webviewText('Wrap')}</button>
        <button id="btn-expand" class="secondary">${webviewText('Expand')}</button>
        <button id="btn-edit-current" class="secondary" title="${webviewText('Double-click a current line to edit it here')}" hidden>${webviewText('Edit current')}</button>
        <div id="edit-actions" class="edit-actions" hidden>
            <button id="btn-preview-edit" class="secondary">${webviewText('Preview')}</button>
            <button id="btn-discard-edit" class="secondary">${webviewText('Discard draft')}</button>
            <button id="btn-apply-edit" class="secondary">${webviewText('Continue in editor')}</button>
            <button id="btn-save-edit">${webviewText('Save')}</button>
        </div>
        <button id="btn-keep-all" class="btn-keep-all">${webviewText('Keep All')}</button>
        <button id="btn-reject-all" class="btn-reject-all">${webviewText('Reject All')}</button>
        <div class="file-navigation">
            <button id="btn-prev-file" disabled>${webviewText('Previous')}</button>
            <button id="btn-next-file" disabled>${webviewText('Next')}</button>
        </div>
    </div>
    <div id="source-note" role="status" style="padding: 4px 12px;"></div>
    <div id="edit-status" role="status" aria-live="polite"></div>
    <div id="review-body">
        <div id="diff-container">
            <div class="loading">${webviewText('Loading diff...')}</div>
        </div>
        <div id="inline-editor" hidden>
            <div class="code-column">
                <div class="line-marks" aria-hidden="true"></div>
                <pre class="line-metrics" aria-hidden="true"></pre>
                <textarea id="original-text" wrap="off" spellcheck="false" aria-label="${webviewText('Original text')}" readonly></textarea>
            </div>
            <div class="code-column">
                <div class="line-marks" aria-hidden="true"></div>
                <pre class="line-metrics" aria-hidden="true"></pre>
                <textarea id="current-editor" wrap="off" spellcheck="false" autocapitalize="off" autocomplete="off" aria-label="${webviewText('Current text draft')}" aria-describedby="edit-status"></textarea>
            </div>
        </div>
    </div>

    <script src="${diffsBundleUri}"></script>
    <script src="${textEditorUri}"></script>
    <script>
        const messages = ${this.serializeForInlineScript(webviewDictionary())};
        const t = (key, ...args) => {
            const value = Object.prototype.hasOwnProperty.call(messages, key) ? messages[key] : key;
            return value.replace(/\\{(\\d+)\\}/g, (match, index) => Number(index) < args.length ? String(args[Number(index)]) : match);
        };
        const { FileDiff, parseDiffFromFile } = window.PierreDiffs || {};
        if (!FileDiff || !parseDiffFromFile) {
            throw new Error(t('Failed to load local @pierre/diffs bundle.'));
        }

        const vscode = acquireVsCodeApi();
        const container = document.getElementById('diff-container');
        const btnPrevFile = document.getElementById('btn-prev-file');
        const btnNextFile = document.getElementById('btn-next-file');
        const filename = document.getElementById('filename');
        const reviewSelection = document.getElementById('review-selection');
        const btnSplit = document.getElementById('btn-split');
        const btnUnified = document.getElementById('btn-unified');
        const btnWrap = document.getElementById('btn-wrap');
        const btnExpand = document.getElementById('btn-expand');
        const btnKeepAll = document.getElementById('btn-keep-all');
        const btnRejectAll = document.getElementById('btn-reject-all');
        const btnEdit = document.getElementById('btn-edit-current');
        const editSurface = document.getElementById('inline-editor');
        const editActions = document.getElementById('edit-actions');
        const btnPreview = document.getElementById('btn-preview-edit');
        const editStatus = document.getElementById('edit-status');
        const editor = document.getElementById('current-editor');
        const sourceEditor = window.createCurrentTextEditor(editSurface, document.getElementById('original-text'), editor);
        const btnDiscard = document.getElementById('btn-discard-edit');
        const btnApply = document.getElementById('btn-apply-edit');
        const btnSave = document.getElementById('btn-save-edit');

        let filePath = ${serializedFilePath};
        let navigation = ${this.serializeForInlineScript(this.fileNavigation(trackedChanges))};
        let currentRender;
        let renderedReviewIdentity;
        let selectedBlockId;
        let pendingAutoAdvance;
        let lastUndoReceipt;
        let focusEpoch = 0;
        // The Webview runs on the client, even when the extension host is remote.
        const clientPlatform = typeof navigator !== 'undefined' ? navigator.userAgentData?.platform || navigator.platform || '' : '';
        const shortcutModifier = /mac/i.test(clientPlatform) ? '⌥' : 'Alt+';
        const shortcutLabel = key => shortcutModifier + key;
        let viewGeneration = ${this.viewGeneration};
        let reviewToken = ${this.serializeForInlineScript(this.diffTracker.getReviewToken(this.filePath) ?? null)};
        let opaqueReviewToken = ${this.serializeForInlineScript(this.diffTracker.getOpaqueReviewToken(this.filePath) ?? null)};
        let largeFileReminder = ${this.serializeForInlineScript(largeFileReminder ?? null)};
        let largeFileReminderToken = ${this.serializeForInlineScript(largeFileReminder ? this.diffTracker.getLargeFileReminderToken(this.filePath) ?? null : null)};
        let hasFileChange = ${!!fileChange};
        let isDeleted = ${fileChange?.isDeleted ?? false};
        let reviewKind = ${this.serializeForInlineScript(fileChange?.reviewKind ?? (fileChange?.unavailableReason ? 'unknown' : 'text'))};
        let reviewReason = ${this.serializeForInlineScript(webviewReason(fileChange?.reviewReason) ?? '')};
        let unavailableReason = ${this.serializeForInlineScript(webviewReason(fileChange?.unavailableReason) ?? '')};
        let baselineExists = ${this.serializeForInlineScript(fileChange?.baselineExists ?? null)};
        let currentExists = ${this.serializeForInlineScript(fileChange?.currentExists ?? null)};
        let baselineSize = ${this.serializeForInlineScript(fileChange?.baselineSize ?? null)};
        let currentSize = ${this.serializeForInlineScript(fileChange?.currentSize ?? null)};
        let baselineFingerprint = ${this.serializeForInlineScript(fileChange?.baselineFingerprint ?? '')};
        let currentFingerprint = ${this.serializeForInlineScript(fileChange?.currentFingerprint ?? '')};
        let sourceNote = ${this.serializeForInlineScript(this.visibleSourceNote(fileChange?.sourceNote) ?? '')};

        const oldFile = {
            name: ${serializedFileName},
            contents: ${serializedOriginalContent},
            lang: ${serializedLang}
        };

        const newFile = {
            name: ${serializedFileName},
            contents: ${serializedCurrentContent},
            lang: ${serializedLang}
        };

        // Change blocks from diffTracker - source of truth for indexing
        let changeBlocks = ${serializedChangeBlocks};

        let currentStyle = ${serializedInitialStyle};
        let currentWrap = ${serializedInitialWrap};
        let currentExpandAll = ${serializedInitialExpandAll};
        let fileDiffInstance = null;
        let fileDiffMeta = null;
        let pendingMutationRequestId = null;
        let pendingGlobalActionRequestId = null;
        let waitingForRefresh = null;
        let serverMutationBusy = false;
        let editingEnabled = ${!!vscode.workspace.isTrusted && this.diffTracker.getIsRecording()};
        let autoRevealNextChange = ${vscode.workspace.getConfiguration('diffTracker').get<boolean>('autoRevealNextChange', false)};
        let editRequest = null;
        let editPosition;
        let pendingReveal;
        let draft = null;
        let previewTimer;
        let requestSequence = 0;
        const pendingBlockActions = new Set();
        const pendingRequests = new Map();

        const DEBUG_BLOCK_ANNOTATION = false;
        const DEBUG_ACTION_FLOW = false;

        function debugBlockAnnotation(message, data) {
            if (!DEBUG_BLOCK_ANNOTATION) {
                return;
            }
            console.debug('[diff-tracker][block-annotation]', message, data);
        }

        function debugActionFlow(message, data) {
            if (!DEBUG_ACTION_FLOW) {
                return;
            }
            console.debug('[diff-tracker][action-flow]', message, data);
        }

        function createRequestId(command, blockId) {
            requestSequence += 1;
            return command + ':' + (blockId || 'global') + ':' + Date.now() + ':' + requestSequence;
        }

        function isMutationLocked() {
            return !!draft || !!editRequest || pendingMutationRequestId !== null || waitingForRefresh !== null || serverMutationBusy;
        }

        function setToolbarButtonsDisabled(disabled) {
            btnKeepAll.disabled = disabled;
            btnRejectAll.disabled = disabled;
        }

        function updateNavigation() {
            const locked = isMutationLocked();
            btnPrevFile.disabled = locked || !navigation.previous;
            btnNextFile.disabled = locked || !navigation.next;
            btnPrevFile.title = navigation.previous || t('Previous');
            btnNextFile.title = navigation.next || t('Next');
        }

        function navigateFile(direction) {
            const targetPath = navigation[direction];
            if (!targetPath || isMutationLocked()) { return; }
            vscode.postMessage({ command: 'navigateFile', direction, targetPath, filePath, viewGeneration });
        }

        function updateToolbarMutationState() {
            updateNavigation();
            const locked = isMutationLocked() || !hasFileChange;
            const textReady = !locked && !largeFileReminder && reviewKind === 'text' && !!reviewToken && !unavailableReason;
            const opaqueReady = !locked && !largeFileReminder && reviewKind === 'opaque' && !!opaqueReviewToken && !unavailableReason;
            const reminderReady = !locked && largeFileReminder?.pending && !!largeFileReminderToken;
            btnEdit.hidden = !editingEnabled || !hasFileChange || isDeleted || currentExists === false ||
                !!largeFileReminder || reviewKind !== 'text' || !reviewToken || !!unavailableReason || !!draft;
            btnEdit.disabled = !textReady;
            editSurface.hidden = !draft || draft.preview;
            container.hidden = !editSurface.hidden;
            btnExpand.hidden = !editSurface.hidden;
            editActions.hidden = !draft;
            btnPreview.textContent = draft?.preview ? t('Resume editing') : t('Preview');
            btnPreview.disabled = !!editRequest || !!draft?.stale;
            editor.readOnly = !!editRequest || !!draft?.stale;
            btnSave.disabled = btnApply.disabled = !draft || editor.readOnly || serverMutationBusy;
            btnDiscard.disabled = !!editRequest;
            btnKeepAll.hidden = !!draft || (!!largeFileReminder && !largeFileReminder.pending);
            btnRejectAll.hidden = !!draft || !!largeFileReminder;
            btnKeepAll.textContent = largeFileReminder ? t('Acknowledge Reminder') : reviewKind === 'opaque' ? t('Acknowledge') : t('Keep All');
            btnKeepAll.title = largeFileReminder
                ? t('Dismiss this metadata reminder only; preserve prior review evidence and Undo')
                : reviewKind === 'opaque'
                ? t('Acknowledge this read-only file identity without modifying the workspace file')
                : t('Accept all text changes in this file');
            btnKeepAll.disabled = !(textReady || opaqueReady || reminderReady);
            btnRejectAll.disabled = !textReady;
            // The currently displayed block controls can outlive a busy-only
            // update. Do not rebuild their diff just to unlock them.
            for (const [blockId, wrapper] of currentRender?.controls ?? []) {
                setBlockWrapperBusy(wrapper, locked || pendingBlockActions.has(blockId));
            }
            updateBlockSelection();
        }

        function beginEdit(position) {
            if (draft?.preview && !draft.stale && !editRequest) {
                draft.preview = false;
                renderDiff(currentStyle);
                sourceEditor.focus(position);
                return;
            }
            if (btnEdit.hidden || btnEdit.disabled || isMutationLocked()) { return; }
            lastUndoReceipt=undefined;
            editPosition = position;
            editRequest = createRequestId('beginEdit');
            editStatus.textContent = '';
            updateToolbarMutationState();
            vscode.postMessage({ command: 'beginEdit', filePath, viewGeneration, reviewToken, requestId: editRequest });
        }

        btnEdit.addEventListener('click', () => beginEdit());
        container.addEventListener('click', event => {
            if (event.button !== 0 || event.defaultPrevented || event.ctrlKey || event.metaKey ||
                event.altKey || event.shiftKey || !canReviewBlocks()) { return; }
            const row = event.composedPath().find(node => node.hasAttribute?.('data-line'));
            const line = toPositiveInt(row?.dataset.line);
            const side = row?.dataset.lineType === 'change-deletion' ? 'originalLineNumbers' :
                row?.dataset.lineType === 'change-addition' ? 'currentLineNumbers' : undefined;
            const blocks = line && side ? changeBlocks.filter(block =>
                currentRender.positions.has(block.blockId) && block[side].includes(line)) : [];
            // A context line or an ambiguous mapping is not a review target.
            if (blocks.length === 1 && selectRenderedBlock(currentRender, blocks[0].blockId)) { return; }
            selectedBlockId = undefined;
            updateBlockSelection();
        });
        container.addEventListener('dblclick', event => {
            if (event.button !== 0 || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) { return; }
            const path = event.composedPath();
            const content = path.find(node => node.hasAttribute?.('data-column-content'));
            const row = content?.closest('[data-line]');
            const code = row?.closest('[data-code]');
            if (!code || code.hasAttribute('data-deletions') || row.dataset.lineType === 'change-deletion') { return; }
            const line = toPositiveInt(row.dataset.line);
            if (!line) { return; }
            // The renderer can split a word across nested highlighting spans.
            // Measure the selection relative to the row, never the line number.
            const selection = content.getRootNode().getSelection?.() ?? window.getSelection();
            const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
            let start = 0, end = 0;
            if (range && content.contains(range.startContainer) && content.contains(range.endContainer)) {
                const prefix = document.createRange();
                prefix.selectNodeContents(content);
                prefix.setEnd(range.startContainer, range.startOffset);
                start = prefix.toString().length;
                end = start + range.toString().length;
            }
            beginEdit({ line, start, end, top: row.getBoundingClientRect().top,
                left: code.scrollLeft });
        });

        function applyDraft(save) {
            if (!draft || editRequest || btnApply.disabled) { return; }
            editRequest = createRequestId('applyEdit');
            updateToolbarMutationState();
            vscode.postMessage({ command: 'applyEdit', filePath, viewGeneration, editId: draft.id,
                requestId: editRequest, text: editor.value, save });
        }

        function closeDraft() {
            if (previewTimer !== undefined) { clearTimeout(previewTimer); }
            if (!editSurface.hidden) { pendingReveal = sourceEditor.position(); }
            draft = null;
            editRequest = null;
            sourceEditor.reset();
            editStatus.textContent = '';
            renderDiff(currentStyle);
        }

        function openDraft(message) {
            const viewport = container.getBoundingClientRect?.();
            const visible = changeBlocks.find(block => {
                const rect = currentRender.controls.get(block.blockId)?.getBoundingClientRect?.();
                return rect && viewport && rect.bottom >= viewport.top && rect.top <= viewport.bottom;
            });
            const line = (visible || changeBlocks[0])?.startLine || 1;
            draft = { id: message.editId, reviewToken: message.reviewToken, baseline: oldFile.contents,
                stale: false, preview: false };
            editor.value = message.content.replace(/\\r\\n?/g, '\\n');
            renderDiff(currentStyle);
            sourceEditor.focus(editPosition ?? { line });
            editPosition = undefined;
        }

        btnPreview.addEventListener('click', () => {
            if (!draft || btnPreview.disabled) { return; }
            if (!draft.preview) { pendingReveal = sourceEditor.position(); }
            draft.preview = !draft.preview;
            renderDiff(currentStyle);
            if (!draft.preview) { editor.focus({ preventScroll: true }); }
        });
        btnSave.addEventListener('click', () => applyDraft(true));
        btnApply.addEventListener('click', () => applyDraft(false));
        btnDiscard.addEventListener('click', () => {
            if (!draft || editRequest) { return; }
            vscode.postMessage({ command: 'cancelEdit', filePath, viewGeneration, editId: draft.id });
            closeDraft();
            btnEdit.focus();
        });
        editor.addEventListener('keydown', event => {
            if (!draft || editor.readOnly || event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)) { return; }
            const key = event.key.toLowerCase();
            if (key === 'z' || (key === 'y' && !event.shiftKey)) {
                // Keep native textarea Undo/Redo local. Letting this bubble to
                // the Webview host cancels it and routes it through the workbench.
                event.stopPropagation();
            }
        });
        document.addEventListener('keydown', event => {
            if (draft && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey &&
                !event.isComposing && event.key.toLowerCase() === 's') {
                event.stopPropagation();
                event.preventDefault();
                applyDraft(true);
                return;
            }
            handleReviewKeydown(event);
        });
        window.addEventListener('blur', () => {
            focusEpoch++;
            pendingAutoAdvance = undefined;
            lastUndoReceipt = undefined;
        });
        function refreshEditedLines(event) {
            if (!draft || editor.readOnly || event?.isComposing) { return; }
            clearTimeout(previewTimer);
            previewTimer = setTimeout(() => {
                if (draft && !draft.stale && !draft.preview) { updateEditedLines(); }
            }, 100);
        }
        editor.addEventListener('input', refreshEditedLines);
        editor.addEventListener('compositionstart', () => clearTimeout(previewTimer));
        editor.addEventListener('compositionend', refreshEditedLines);

        function updateEditedLines() {
            const baseline = draft.baseline;
            const contents = editor.value;
            const meta = baseline === contents ? undefined :
                parseDiffFromFile({ ...oldFile, contents: baseline }, { ...newFile, contents });
            sourceEditor.update(baseline, meta, currentStyle, currentWrap);
        }

        function formatBytes(value) {
            if (!Number.isFinite(value)) return '';
            if (value < 1024) return value + ' B';
            if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KiB';
            return (value / (1024 * 1024)).toFixed(1) + ' MiB';
        }

        function identitySummary() {
            const baseline = baselineExists === false
                ? t('Baseline: missing')
                : t('Baseline: exists') + (Number.isFinite(baselineSize) ? ' (' + formatBytes(baselineSize) + ')' : '');
            const current = currentExists === false
                ? t('Current: missing')
                : t('Current: exists') + (Number.isFinite(currentSize) ? ' (' + formatBytes(currentSize) + ')' : '');
            const fingerprints = [
                baselineFingerprint ? t('Baseline SHA-256: ') + baselineFingerprint : '',
                currentFingerprint ? t('Current SHA-256: ') + currentFingerprint : ''
            ].filter(Boolean);
            return [baseline, current, ...fingerprints].join(' · ');
        }

        function setBlockWrapperBusy(wrapper, busy) {
            if (!wrapper) {
                return;
            }
            wrapper.classList.toggle('is-busy', busy);
            // Every direct child is a button. Preserve a disabled navigation
            // boundary when the mutation lock is released.
            for (const button of wrapper.children) {
                button.disabled = busy || button.classList.contains('is-navigation-boundary');
            }
        }

        function beginMutation(requestId, meta) {
            lastUndoReceipt=undefined;
            editStatus.textContent='';
            pendingMutationRequestId = requestId;
            pendingRequests.set(requestId, meta);
            if (meta.scope === 'block' && meta.blockId) {
                pendingBlockActions.add(meta.blockId);
            }
            if (meta.scope === 'global') {
                pendingGlobalActionRequestId = requestId;
            }
            updateToolbarMutationState();
            debugActionFlow('begin', {
                requestId,
                ...meta,
                changeBlocks: changeBlocks.length
            });
        }

        function toPositiveInt(value) {
            const num = Number(value);
            if (!Number.isFinite(num)) {
                return undefined;
            }
            const int = Math.trunc(num);
            return int > 0 ? int : undefined;
        }

        function uniqueSortedPositiveNumbers(values) {
            if (!Array.isArray(values)) {
                return [];
            }
            const unique = new Set();
            values.forEach(value => {
                const int = toPositiveInt(value);
                if (int !== undefined) {
                    unique.add(int);
                }
            });
            return [...unique].sort((a, b) => a - b);
        }

        function clampLineNumber(lineNumber, totalLines) {
            if (totalLines <= 0) {
                return 1;
            }
            const normalized = toPositiveInt(lineNumber) ?? 1;
            return Math.max(1, Math.min(normalized, totalLines));
        }

        function getSideLineCount(diffMeta, side) {
            const lines = side === 'additions' ? diffMeta?.newLines : diffMeta?.oldLines;
            return Array.isArray(lines) ? lines.length : 0;
        }

        function getHunkSideRange(hunk, side, sideLineCount) {
            if (!hunk || sideLineCount <= 0) {
                return undefined;
            }
            const start = toPositiveInt(side === 'additions' ? hunk.additionStart : hunk.deletionStart);
            const count = toPositiveInt(side === 'additions' ? hunk.additionCount : hunk.deletionCount);
            if (start === undefined || count === undefined) {
                return undefined;
            }
            const end = start + count - 1;
            if (end < 1 || start > sideLineCount) {
                return undefined;
            }
            return {
                start: clampLineNumber(start, sideLineCount),
                end: clampLineNumber(end, sideLineCount)
            };
        }

        function findHunkForBlock(block, diffMeta, side) {
            if (!diffMeta || !Array.isArray(diffMeta.hunks) || diffMeta.hunks.length === 0) {
                return undefined;
            }

            const rangeStart = toPositiveInt(
                side === 'additions'
                    ? block.startLine
                    : (block.originalStartLine ?? block.originalEndLine)
            );
            const rangeEnd = toPositiveInt(
                side === 'additions'
                    ? block.endLine
                    : (block.originalEndLine ?? block.originalStartLine)
            ) ?? rangeStart;

            if (rangeStart === undefined || rangeEnd === undefined) {
                return undefined;
            }

            return diffMeta.hunks.find(hunk => {
                const start = toPositiveInt(side === 'additions' ? hunk.additionStart : hunk.deletionStart);
                const count = toPositiveInt(side === 'additions' ? hunk.additionCount : hunk.deletionCount);
                if (start === undefined || count === undefined) {
                    return false;
                }
                const end = start + count - 1;
                return rangeStart <= end && rangeEnd >= start;
            });
        }

        function resolveBlockAnnotation(block, diffMeta) {
            if (!block || typeof block.blockId !== 'string') {
                return undefined;
            }

            const side = block.type === 'deleted' ? 'deletions' : 'additions';
            const currentLineNumbers = uniqueSortedPositiveNumbers(block.currentLineNumbers);
            const originalLineNumbers = uniqueSortedPositiveNumbers(block.originalLineNumbers);

            if (side === 'additions') {
                if (currentLineNumbers.length > 0) {
                    return {
                        side,
                        lineNumber: currentLineNumbers[currentLineNumbers.length - 1],
                        strategy: 'block.currentLineNumbers.last'
                    };
                }

                const fallbackLine = toPositiveInt(block.endLine) ?? toPositiveInt(block.startLine) ?? 1;
                return {
                    side,
                    lineNumber: fallbackLine,
                    strategy: 'block.endLine'
                };
            }

            if (originalLineNumbers.length > 0) {
                return {
                    side,
                    lineNumber: originalLineNumbers[originalLineNumbers.length - 1],
                    strategy: 'block.originalLineNumbers.last'
                };
            }

            const fallbackLine = toPositiveInt(block.originalEndLine)
                ?? toPositiveInt(block.originalStartLine)
                ?? 1;
            return {
                side,
                lineNumber: fallbackLine,
                strategy: 'block.originalEndLine'
            };
        }

        function validateAnnotationTarget(annotation, block, diffMeta) {
            if (!annotation) {
                return undefined;
            }

            const sideLineCount = getSideLineCount(diffMeta, annotation.side);
            if (sideLineCount <= 0) {
                return undefined;
            }

            const target = toPositiveInt(annotation.lineNumber);
            if (target !== undefined && target <= sideLineCount) {
                return {
                    ...annotation,
                    lineNumber: target,
                    strategy: annotation.strategy + ' -> direct'
                };
            }

            const hunk = findHunkForBlock(block, diffMeta, annotation.side);
            const hunkRange = getHunkSideRange(hunk, annotation.side, sideLineCount);
            if (hunkRange) {
                const base = target ?? hunkRange.end;
                const lineNumber = Math.max(hunkRange.start, Math.min(base, hunkRange.end));
                return {
                    ...annotation,
                    lineNumber,
                    strategy: annotation.strategy + ' -> hunk-range'
                };
            }

            const candidates = annotation.side === 'additions'
                ? uniqueSortedPositiveNumbers(block.currentLineNumbers)
                : uniqueSortedPositiveNumbers(block.originalLineNumbers);
            const inRangeCandidates = candidates.filter(line => line >= 1 && line <= sideLineCount);
            if (inRangeCandidates.length > 0) {
                return {
                    ...annotation,
                    lineNumber: inRangeCandidates[inRangeCandidates.length - 1],
                    strategy: annotation.strategy + ' -> block-candidate'
                };
            }

            return {
                ...annotation,
                lineNumber: clampLineNumber(target ?? 1, sideLineCount),
                strategy: annotation.strategy + ' -> global-clamp'
            };
        }

        // Create annotations based on diffTracker blocks, not diffs.com ChangeContent
        function getBlockAnnotations(diffMeta) {
            const annotations = [];
            const seenBlockIds = new Set();
            
            changeBlocks.forEach((block) => {
                if (!block || typeof block.blockId !== 'string' || seenBlockIds.has(block.blockId)) {
                    return;
                }
                seenBlockIds.add(block.blockId);

                const resolved = resolveBlockAnnotation(block, diffMeta);
                if (!resolved) {
                    debugBlockAnnotation('resolve failed', { blockId: block.blockId });
                    return;
                }

                const validated = validateAnnotationTarget(resolved, block, diffMeta);
                if (!validated) {
                    debugBlockAnnotation('validate failed', {
                        blockId: block.blockId,
                        resolved
                    });
                    return;
                }

                debugBlockAnnotation('resolved', {
                    blockId: block.blockId,
                    resolved,
                    validated
                });

                annotations.push({
                    side: validated.side,
                    lineNumber: validated.lineNumber,
                    metadata: { 
                        blockId: block.blockId,
                        blockIndex: block.blockIndex,
                        strategy: validated.strategy
                    }
                });
            });
            
            return annotations;
        }

        function canReviewBlocks(reviewed = currentRender) {
            return !!reviewed && reviewed === currentRender && reviewed.filePath === filePath &&
                reviewed.viewGeneration === viewGeneration && !!reviewed.reviewToken && hasFileChange &&
                reviewKind === 'text' && !largeFileReminder && !unavailableReason && !isMutationLocked();
        }

        function updateBlockSelection() {
            const position = currentRender?.positions.get(selectedBlockId);
            for (const [id, wrapper] of currentRender?.controls ?? []) {
                wrapper.classList.toggle('is-selected', !draft && id === selectedBlockId);
            }
            reviewSelection.hidden = !!draft || !!editRequest || position === undefined;
            reviewSelection.textContent = reviewSelection.hidden ? '' :
                t('Change {0} of {1}', position + 1, currentRender.order.length);
        }

        function selectRenderedBlock(reviewed, blockId, reveal = false) {
            if (!canReviewBlocks(reviewed) || !reviewed.positions.has(blockId)) { return false; }
            const wrapper = reviewed.controls.get(blockId);
            if (!wrapper || wrapper.isConnected === false) { return false; }
            selectedBlockId = blockId;
            updateBlockSelection();
            if (reveal) {
                wrapper.scrollIntoView({ block: 'center', inline: 'nearest' });
                wrapper.focus({ preventScroll: true });
            }
            return true;
        }

        function handleReviewKeydown(event) {
            if (event.defaultPrevented || event.isComposing || event.shiftKey || event.getModifierState?.('AltGraph') ||
                document.hasFocus?.() === false || draft || editRequest) { return; }
            const path = event.composedPath?.() ?? [event.target];
            if (path.some(node => node && (['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName) ||
                node.isContentEditable || node.getAttribute?.('role') === 'textbox'))) { return; }
            const undoModifier = shortcutModifier === '⌥' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
            if (!event.altKey && undoModifier && event.key?.toLowerCase() === 'z') {
                // Do not forward Undo to an unrelated workbench editor.
                event.preventDefault();
                event.stopPropagation();
                if (event.repeat || isMutationLocked() || !lastUndoReceipt) { return; }
                const previous=lastUndoReceipt;
                const requestId=createRequestId('undoBlockReview');
                selectedBlockId=undefined;
                beginMutation(requestId,{scope:'global',command:'undoBlockReview'});
                vscode.postMessage({command:'undoBlockReview',requestId,undoActionId:previous.actionId,filePath,viewGeneration});
                return;
            }
            if (!event.altKey || event.ctrlKey || event.metaKey) { return; }
            // Use the logical key on Windows/Linux (e.g. QWERTZ Alt+Z
            // must never become Keep merely because its physical code is KeyY).
            // macOS Option+Y/N may produce a symbol or dead key instead.
            let key = event.key?.toLowerCase();
            if (shortcutModifier === '⌥') {
                if (event.code === 'KeyY' && key === '¥') { key = 'y'; }
                if (event.code === 'KeyN' && ['dead', '~', '˜'].includes(key)) { key = 'n'; }
            }
            if (!['y', 'n', 'arrowup', 'arrowdown'].includes(key) || !currentRender?.order.length ||
                !hasFileChange || reviewKind !== 'text' || largeFileReminder || unavailableReason) { return; }
            event.preventDefault();
            event.stopPropagation();
            if (event.repeat || !canReviewBlocks()) { return; }
            const position = currentRender.positions.get(selectedBlockId);
            if (key === 'arrowup' || key === 'arrowdown') {
                const step = key === 'arrowup' ? -1 : 1;
                const next = position === undefined ? (step > 0 ? 0 : currentRender.order.length - 1) : position + step;
                selectRenderedBlock(currentRender, currentRender.order[next], true);
                return;
            }
            const wrapper = currentRender.controls.get(selectedBlockId);
            if (position !== undefined && wrapper?.classList.contains('is-selected')) {
                sendBlockMutation(key === 'y' ? 'keepBlock' : 'revertBlock', selectedBlockId, wrapper, currentRender);
            }
        }

        function finishAutoAdvance() {
            const pending = pendingAutoAdvance;
            pendingAutoAdvance = undefined;
            if (!pending || !autoRevealNextChange || document.hasFocus?.() === false ||
                focusEpoch !== pending.focusEpoch || pending.filePath !== filePath ||
                pending.viewGeneration !== viewGeneration || !canReviewBlocks() ||
                currentRender.positions.has(pending.blockId)) { return; }
            const before = pending.beforeToken;
            const after = currentRender.reviewToken;
            const expected = pending.completedReviewToken;
            // Revision inequality only shows that some edit happened. Bind
            // auto-selection to the exact version the completed action intended,
            // even if a second same-sided edit arrived before the final update.
            if (!before || !expected ||
                ['filePath','epoch','baselineRevision','currentRevision','keepGitContextSignature']
                    .some(key => expected[key] !== after[key]) ||
                before.filePath !== after.filePath || before.epoch !== after.epoch ||
                before.keepGitContextSignature !== after.keepGitContextSignature) { return; }
            const baselineChanged = before.baselineRevision !== after.baselineRevision;
            const currentChanged = before.currentRevision !== after.currentRevision;
            if (pending.command === 'keepBlock' ? !baselineChanged || currentChanged :
                !currentChanged || baselineChanged) { return; }
            // The reviewed block has disappeared; its slot is now occupied by
            // the following pending block. Only automatic navigation wraps.
            const reviewed = currentRender;
            const next = reviewed.order[pending.position] ?? reviewed.order[0];
            if (!next || selectRenderedBlock(reviewed, next, true)) { return; }
            window.requestAnimationFrame?.(() => {
                if (autoRevealNextChange && currentRender === reviewed && !selectedBlockId &&
                    focusEpoch === pending.focusEpoch && document.hasFocus?.() !== false) {
                    selectRenderedBlock(reviewed, next, true);
                }
            });
        }

        function sendBlockMutation(command, blockId, wrapper, reviewed) {
            if (!blockId || reviewed.controls.get(blockId) !== wrapper ||
                !selectRenderedBlock(reviewed, blockId)) { return; }

            const requestId = createRequestId(command, blockId);
            beginMutation(requestId, {
                scope: 'block', blockId, command, filePath, viewGeneration, focusEpoch,
                position: reviewed.positions.get(blockId), beforeToken: reviewed.reviewToken,
                autoAdvance: autoRevealNextChange
            });
            setBlockWrapperBusy(wrapper, true);

            vscode.postMessage({
                command,
                filePath: reviewed.filePath,
                viewGeneration: reviewed.viewGeneration,
                reviewToken: reviewed.reviewToken,
                opaqueReviewToken,
                changeBlockId: blockId,
                requestId
            });
        }

        function sendGlobalMutation(command) {
            if (isMutationLocked()) {
                return;
            }

            const requestId = createRequestId(command, 'global');
            beginMutation(requestId, { scope: 'global', command });

            vscode.postMessage({
                command,
                filePath: filePath,
                viewGeneration,
                reviewToken,
                opaqueReviewToken,
                largeFileReminderToken,
                requestId
            });
        }

        function createHunkActionButtons(blockId, blockIndex, reviewed) {
            const wrapper = document.createElement('div');
            wrapper.className = 'hunk-actions';
            
            const revertBtn = document.createElement('button');
            revertBtn.className = 'btn-revert';
            revertBtn.innerHTML = t('Undo') + ' <span class="shortcut">' + shortcutLabel('N') + '</span>';
            revertBtn.title = t('Revert this change (block {0})', blockIndex + 1) + ' (' + shortcutLabel('N') + ')';
            revertBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                sendBlockMutation('revertBlock', blockId, wrapper, reviewed);
            });

            const keepBtn = document.createElement('button');
            keepBtn.className = 'btn-keep';
            keepBtn.innerHTML = t('Keep') + ' <span class="shortcut">' + shortcutLabel('Y') + '</span>';
            keepBtn.title = t('Accept this change (block {0})', blockIndex + 1) + ' (' + shortcutLabel('Y') + ')';
            keepBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                sendBlockMutation('keepBlock', blockId, wrapper, reviewed);
            });

            wrapper.appendChild(revertBtn);
            wrapper.appendChild(keepBtn);
            wrapper.tabIndex = -1;
            const position = reviewed.positions.get(blockId);
            if (position !== undefined) { wrapper.title = t('Change {0} of {1}', position + 1, reviewed.order.length); }
            reviewed.controls.set(blockId, wrapper);
            wrapper.classList.toggle('is-selected', selectedBlockId === blockId);
            wrapper.addEventListener('click', event => {
                event.stopPropagation();
                selectRenderedBlock(reviewed, blockId);
            });
            wrapper.addEventListener('focusin', () => selectRenderedBlock(reviewed, blockId));
            function addNavigation(step, name, label, arrow) {
                const targetId = reviewed.order[position + step];
                const button = document.createElement('button');
                button.className = name;
                button.title = label + ' (' + shortcutLabel(arrow) + ')';
                button.setAttribute('aria-label', button.title);
                button.textContent = arrow;
                button.classList.toggle('is-navigation-boundary', !targetId);
                button.disabled = !targetId;
                button.addEventListener('click', event => {
                    event.stopPropagation();
                    if (button.disabled || isMutationLocked() || currentRender !== reviewed) { return; }
                    selectRenderedBlock(reviewed, targetId, true);
                });
                wrapper.appendChild(button);
            }
            addNavigation(-1, 'btn-prev-change', t('Previous change'), '↑');
            addNavigation(1, 'btn-next-change', t('Next change'), '↓');
            if (isMutationLocked() || pendingBlockActions.has(blockId)) {
                setBlockWrapperBusy(wrapper, true);
            }
            return wrapper;
        }

        // Pierre's local renderer has fixed English labels in its shadow DOM.
        // Translate only presentation-only nodes; never touch source-code rows
        // or replace the renderer's expand controls/event handlers.
        let rendererLabelObserver;
        function localizeRendererLabels() {
            if (t('No newline at end of file') === 'No newline at end of file' ||
                typeof MutationObserver === 'undefined') return;
            const root = container.querySelector('diffs-container')?.shadowRoot;
            if (!root) return;
            const translate = () => {
                root.querySelectorAll('[data-unmodified-lines]').forEach(label => {
                    const match = /^(\\d+) unmodified (line|lines)$/.exec(label.textContent || '');
                    if (match) label.textContent = t('{0} unmodified ' + match[2], match[1]);
                });
                root.querySelectorAll('[data-no-newline] [data-column-content], [data-error-stack]').forEach(label => {
                    const before = label.textContent || '';
                    const after = t(before);
                    if (after !== before) label.textContent = after;
                });
            };
            translate();
            rendererLabelObserver = new MutationObserver(translate);
            rendererLabelObserver.observe(root, {childList: true, subtree: true, characterData: true});
        }

        function reviewRenderIdentity() {
            // Compare text directly instead of serializing potentially large
            // files. The small review metadata binds the existing block
            // handlers to exactly the same review evidence and displayed view.
            return [
                filePath, viewGeneration, oldFile.name, oldFile.lang, oldFile.contents,
                newFile.name, newFile.lang, newFile.contents, currentStyle, currentWrap, currentExpandAll,
                JSON.stringify([reviewToken, opaqueReviewToken, largeFileReminder, largeFileReminderToken,
                    hasFileChange, isDeleted, reviewKind, reviewReason, unavailableReason,
                    baselineExists, currentExists, baselineSize, currentSize, baselineFingerprint,
                    currentFingerprint, sourceNote, changeBlocks])
            ];
        }

        function renderDiff(style, reuseUnchanged = false) {
            currentStyle = style;
            btnSplit.classList.toggle('secondary', style !== 'split');
            btnUnified.classList.toggle('secondary', style !== 'unified');
            btnWrap.classList.toggle('secondary', !currentWrap);
            btnExpand.classList.toggle('secondary', !currentExpandAll);
            if (draft && (!draft.preview || draft.stale)) {
                renderedReviewIdentity = undefined;
                draft.preview = false;
                updateToolbarMutationState();
                updateEditedLines();
                return;
            }
            // Only normal review can reuse its existing renderer. Drafts and a
            // pending selection/scroll restoration still follow their original
            // rendering path.
            const identity = !draft && !editRequest && !pendingReveal ? reviewRenderIdentity() : undefined;
            if (reuseUnchanged && identity && renderedReviewIdentity && fileDiffInstance &&
                identity.every((value, index) => value === renderedReviewIdentity[index])) {
                updateToolbarMutationState();
                return;
            }
            renderedReviewIdentity = undefined;
            rendererLabelObserver?.disconnect();
            rendererLabelObserver = undefined;
            // Hidden nodes report zero offsets. Restore the review viewport
            // before taking its scroll snapshot for the new diff.
            editSurface.hidden = true;
            container.hidden = false;
            const scrollTop = container.scrollTop;
            const scrollLeft = container.scrollLeft;
            fileDiffInstance?.cleanUp?.();
            fileDiffInstance = null;
            const previousSelection = selectedBlockId;
            selectedBlockId = undefined;
            const reviewed = { filePath, viewGeneration, reviewToken, opaqueReviewToken,
                order: [], positions: new Map(), controls: new Map() };
            currentRender = reviewed;
            const sourceNotice = document.getElementById('source-note');
            sourceNotice.textContent = sourceNote;
            sourceNotice.hidden = !sourceNote;
            container.innerHTML = '';

            if (largeFileReminder) {
                const notice = document.createElement('div');
                notice.className = 'no-changes';
                const current = largeFileReminder.currentExists
                    ? t('Current: exists') + (Number.isFinite(largeFileReminder.currentSize) ? ' (' + formatBytes(largeFileReminder.currentSize) + ')' : '')
                    : t('Current: deleted');
                notice.textContent = (largeFileReminder.pending ? t('Large-file metadata reminder') : t('Large-file reminder acknowledged')) +
                    ' · ' + current + t('. Content was not compared; same-size content edits are not detected. ') +
                    (largeFileReminder.pending ? t('Acknowledge dismisses only this reminder and preserves prior review evidence and Undo.')
                        : t('Prior review evidence and Undo are still retained.')) +
                    (largeFileReminder.retainedReview ? t(' The prior review remains pending; no content baseline was accepted.') : '');
                container.appendChild(notice);
                updateToolbarMutationState();
                return;
            }

            if (reviewKind === 'opaque') {
                const notice = document.createElement('div');
                notice.className = 'no-changes';
                notice.textContent = t('Read-only file change: ') + (reviewReason || t('Content is not text-reviewable')) +
                    (identitySummary() ? ' · ' + identitySummary() : '');
                container.appendChild(notice);
                updateToolbarMutationState();
                return;
            }

            if (reviewKind === 'unknown' || unavailableReason) {
                const notice = document.createElement('div');
                notice.className = 'no-changes';
                notice.textContent = t('Review status unknown: ') + (reviewReason || unavailableReason || t('Evidence is incomplete'));
                container.appendChild(notice);
                updateToolbarMutationState();
                return;
            }

            // File existence is reviewable even when there are no text hunks.
            if (!draft && hasFileChange && oldFile.contents === newFile.contents && changeBlocks.length === 0) {
                const notice = document.createElement('div');
                notice.className = 'no-changes';
                notice.textContent = isDeleted ? t('Empty file deleted — Keep or Revert this file.') : t('Empty file created — Keep or Revert this file.');
                container.appendChild(notice);
                updateToolbarMutationState();
                return;
            }

            // Keep the final newline for the renderer, but don't turn a final
            // delimiter alone into a new review block. A blank line is content.
            const preview = draft && !draft.stale ? { ...newFile, contents: editor.value } : newFile;
            const finalEolOnly = oldFile.contents.length > 0 && preview.contents.length > 0 &&
                oldFile.contents.endsWith('\\n') !== preview.contents.endsWith('\\n') &&
                oldFile.contents.replace(/\\n$/, '') === preview.contents.replace(/\\n$/, '');
            const hasContentDiff = oldFile.contents !== preview.contents && !finalEolOnly;
            const hasBlocks = !draft && changeBlocks.length > 0;
            
            if (!hasContentDiff && !hasBlocks) {
                container.innerHTML = '<div class="no-changes"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7" /></svg><span>${webviewText('No changes detected')}</span></div>';
                updateToolbarMutationState();
                return;
            }

            fileDiffMeta = parseDiffFromFile(oldFile, preview);
            
            // Use diffTracker blocks for annotations
            const blockAnnotations = draft ? [] : getBlockAnnotations(fileDiffMeta);
            for (const { metadata } of blockAnnotations) {
                reviewed.positions.set(metadata.blockId, reviewed.order.length);
                reviewed.order.push(metadata.blockId);
            }
            if (reviewed.positions.has(previousSelection)) { selectedBlockId = previousSelection; }

            const annotationsToRender = blockAnnotations;

            fileDiffInstance = new FileDiff({
                theme: { dark: 'github-dark', light: 'github-light' },
                themeType: '${initialThemeType}',
                diffStyle: style,
                diffIndicators: 'bars',
                lineDiffType: 'word-alt',
                hunkSeparators: 'line-info',
                overflow: currentWrap ? 'wrap' : 'scroll',
                unsafeCSS: '[data-code]{ padding-bottom: calc(1lh + var(--diffs-gap-block, 8px)) !important; } [data-annotation-content]{ overflow: visible !important; min-height: 23px; } [data-line]{ position: relative; }',
                expandUnchanged: currentExpandAll,
                disableFileHeader: true,
                renderAnnotation(annotation) {
                    return createHunkActionButtons(annotation.metadata.blockId, annotation.metadata.blockIndex, reviewed);
                }
            });

            fileDiffInstance.render({
                fileDiff: fileDiffMeta,
                lineAnnotations: annotationsToRender,
                containerWrapper: container,
            });

            container.scrollTop = scrollTop;
            container.scrollLeft = scrollLeft;
            if (pendingReveal) {
                // An edit acknowledgement and a tracked-file refresh can arrive
                // together. Position only the last mounted renderer.
                window.requestAnimationFrame(() => {
                    if (currentRender !== reviewed || container.hidden || !pendingReveal) { return; }
                    const { line, top, left } = pendingReveal;
                    pendingReveal = undefined;
                    const root = container.querySelector('diffs-container')?.shadowRoot;
                    const code = root?.querySelector('[data-code]:not([data-deletions])');
                    const row = code?.querySelector('[data-line="' + line + '"]:not([data-line-type="change-deletion"])');
                    if (!row) { return; }
                    container.scrollTop += row.getBoundingClientRect().top - top;
                    code.scrollLeft = left;
                });
            }
            localizeRendererLabels();
            renderedReviewIdentity = identity;
            updateToolbarMutationState();
        }

        btnPrevFile.addEventListener('click', () => navigateFile('previous'));
        btnNextFile.addEventListener('click', () => navigateFile('next'));
        btnSplit.addEventListener('click', () => {
            renderDiff('split');
            vscode.postMessage({ command: 'setStyle', style: 'split' });
        });
        btnUnified.addEventListener('click', () => {
            renderDiff('unified');
            vscode.postMessage({ command: 'setStyle', style: 'unified' });
        });
        btnWrap.addEventListener('click', () => {
            currentWrap = !currentWrap;
            renderDiff(currentStyle);
            vscode.postMessage({ command: 'setWrap', wrap: currentWrap });
        });
        btnExpand.addEventListener('click', () => {
            currentExpandAll = !currentExpandAll;
            renderDiff(currentStyle);
            vscode.postMessage({ command: 'setExpandAll', expandAll: currentExpandAll });
        });
        btnKeepAll.addEventListener('click', () => {
            if (btnKeepAll.disabled || btnKeepAll.hidden) { return; }
            sendGlobalMutation(largeFileReminder ? 'acknowledgeReminder' : reviewKind === 'opaque' ? 'acknowledge' : 'keepAll');
        });
        btnRejectAll.addEventListener('click', () => {
            sendGlobalMutation('revertAll');
        });

        function acceptActionAck(message) {
            if (message.filePath !== filePath || message.viewGeneration !== viewGeneration) { return; }
            const requestId = typeof message.requestId === 'string' ? message.requestId : undefined;
            if (!requestId) {
                return;
            }

            const requestMeta = pendingRequests.get(requestId);
            if (!requestMeta) {
                debugActionFlow('ack-stale', { requestId });
                return;
            }

            pendingRequests.delete(requestId);
            if (pendingMutationRequestId === requestId) {
                pendingMutationRequestId = null;
            }
            if (requestMeta.scope === 'block' && requestMeta.blockId) {
                pendingBlockActions.delete(requestMeta.blockId);
            }
            if (requestMeta.scope === 'global' && pendingGlobalActionRequestId === requestId) {
                pendingGlobalActionRequestId = null;
            }

            const ok = message.ok === true;
            debugActionFlow('ack', {
                requestId,
                ok,
                requestMeta,
                error: message.error
            });

            if (!ok) {
                pendingAutoAdvance = undefined;
                waitingForRefresh = null;
                updateToolbarMutationState();
                const errorMessage = typeof message.error === 'string' ? message.error : t('Unknown error');
                console.warn('[diff-tracker] action failed', { requestId, error: errorMessage });
                renderDiff(currentStyle, true);
                return;
            }

            if (requestMeta.scope==='block' && message.undoAvailable===true && message.completedReviewToken &&
                requestMeta.focusEpoch===focusEpoch){
                lastUndoReceipt={actionId:requestId,token:message.completedReviewToken};
            }
            if (requestMeta.command==='undoBlockReview' && message.bufferNeedsSave===true){
                editStatus.textContent=t('Text restored in the source editor. Save the file to persist Undo.');
            }
            if (requestMeta.scope === 'block' && requestMeta.autoAdvance && autoRevealNextChange &&
                requestMeta.focusEpoch === focusEpoch && message.completedReviewToken) {
                pendingAutoAdvance = {...requestMeta,completedReviewToken:message.completedReviewToken};
            }
            // Keep controls locked until updateData arrives so stale actions cannot fire.
            waitingForRefresh = requestId;
            updateToolbarMutationState();
        }

        // Handle messages from extension
        window.addEventListener('message', event => {
            const message = event.data;
            if (message.command === 'editNotice' && draft && message.editId === draft.id) {
                editStatus.textContent = message.error;
            } else if (message.command === 'editReady' || message.command === 'editError' || message.command === 'editApplied') {
                if (!editRequest || editRequest !== message.requestId) { return; }
                editRequest = null;
                if (message.command === 'editReady') {
                    openDraft(message);
                } else if (message.command === 'editError') {
                    editStatus.textContent = message.error;
                    updateToolbarMutationState();
                } else {
                    closeDraft();
                }
            } else if (message.command === 'setTheme' && fileDiffInstance) {
                fileDiffInstance.setThemeType(message.themeType);
            } else if (message.command === 'updateReviewPreferences') {
                autoRevealNextChange = message.autoRevealNextChange === true;
                if (!autoRevealNextChange) { pendingAutoAdvance = undefined; }
            } else if (message.command === 'updateNavigation') {
                if (message.filePath !== filePath || message.viewGeneration !== viewGeneration) { return; }
                navigation = message.navigation;
                updateNavigation();
            } else if (message.command === 'actionAck') {
                acceptActionAck(message);
            } else if (message.command === 'updateData') {
                if (typeof message.viewGeneration !== 'number' || message.viewGeneration < viewGeneration) { return; }
                const switchedView = message.viewGeneration !== viewGeneration;
                if (switchedView) {
                    selectedBlockId = undefined;
                    pendingAutoAdvance = undefined;
                    lastUndoReceipt = undefined;
                    draft = null;
                    editRequest = null;
                    editPosition = undefined;
                    pendingReveal = undefined;
                    sourceEditor.reset();
                    editStatus.textContent = '';
                }
                viewGeneration = message.viewGeneration;
                const settled = message.mutationBusy === true ? undefined : message.settledActionAck;
                if (!switchedView && settled?.filePath === filePath && settled.viewGeneration === viewGeneration) {
                    acceptActionAck(settled);
                }
                navigation = message.navigation || {};
                if (switchedView) { container.scrollTop = 0; container.scrollLeft = 0; }
                reviewToken = message.reviewToken;
                editingEnabled = message.editingEnabled === true;
                autoRevealNextChange = message.autoRevealNextChange === true;
                if (draft && (!editingEnabled || !reviewToken ||
                    ['filePath', 'epoch', 'baselineRevision', 'currentRevision', 'keepGitContextSignature']
                        .some(key => reviewToken[key] !== draft.reviewToken[key]))) {
                    draft.stale = true;
                    editStatus.textContent = t('This review changed. Copy your draft before discarding it.');
                }
                opaqueReviewToken = message.opaqueReviewToken;
                largeFileReminder = message.largeFileReminder;
                largeFileReminderToken = message.largeFileReminderToken;
                serverMutationBusy = message.mutationBusy === true;
                // Update data and re-render with current style
                if (typeof message.filePath === 'string') {
                    filePath = message.filePath;
                }
                if (typeof message.fileName === 'string') {
                    filename.textContent = message.fileName;
                    filename.title = message.fileName;
                    oldFile.name = message.fileName;
                    newFile.name = message.fileName;
                }
                if (typeof message.lang === 'string') {
                    oldFile.lang = message.lang;
                    newFile.lang = message.lang;
                }
                hasFileChange = message.hasFileChange === true;
                isDeleted = message.isDeleted === true;
                reviewKind = typeof message.reviewKind === 'string' ? message.reviewKind :
                    (typeof message.unavailableReason === 'string' ? 'unknown' : 'text');
                reviewReason = typeof message.reviewReason === 'string' ? message.reviewReason : '';
                unavailableReason = typeof message.unavailableReason === 'string' ? message.unavailableReason : '';
                baselineExists = message.baselineExists;
                currentExists = message.currentExists;
                baselineSize = message.baselineSize;
                currentSize = message.currentSize;
                baselineFingerprint = typeof message.baselineFingerprint === 'string' ? message.baselineFingerprint : '';
                currentFingerprint = typeof message.currentFingerprint === 'string' ? message.currentFingerprint : '';
                sourceNote = typeof message.sourceNote === 'string' ? message.sourceNote : '';
                oldFile.contents = message.oldContents;
                newFile.contents = message.newContents;
                // Replace array reference atomically to avoid race conditions
                changeBlocks = message.changeBlocks.slice();
                if (typeof message.wrap === 'boolean') {
                    currentWrap = message.wrap;
                }
                if (typeof message.expandAll === 'boolean') {
                    currentExpandAll = message.expandAll;
                }
                if (switchedView) {
                    waitingForRefresh = null;
                    pendingMutationRequestId = null;
                    pendingGlobalActionRequestId = null;
                    pendingRequests.clear();
                    pendingBlockActions.clear();
                } else if (!serverMutationBusy && settled?.requestId === waitingForRefresh) {
                    waitingForRefresh = null;
                }
                renderDiff(currentStyle, true);
                if (!serverMutationBusy && pendingMutationRequestId===null && waitingForRefresh===null) {
                    if (lastUndoReceipt && hasFileChange && (!reviewToken ||
                        ['filePath','epoch','baselineRevision','currentRevision','keepGitContextSignature']
                            .some(key=>reviewToken[key]!==lastUndoReceipt.token[key]))) {
                        lastUndoReceipt=undefined;
                    }
                    finishAutoAdvance();
                }
            }
        });

        // Initial render
        renderDiff(currentStyle);
    </script>
</body>
</html>`;
    }

    private toLogicalDiffContent(content: string): string {
        return content.replace(/\r\n?/g, '\n');
    }

    private escapeHtml(str: string): string {
        return str
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    private serializeForInlineScript(value: unknown): string {
        return JSON.stringify(value)
            .replace(/</g, '\\u003C')
            .replace(/>/g, '\\u003E')
            .replace(/&/g, '\\u0026')
            .replace(/\u2028/g, '\\u2028')
            .replace(/\u2029/g, '\\u2029');
    }

    private getOriginalRangeForBlock(block: { changes: Array<{ originalLineNumber?: number }> }): { startLine: number; endLine: number } {
        const lines = block.changes
            .map(change => change.originalLineNumber)
            .filter((n): n is number => n !== undefined)
            .sort((a, b) => a - b);

        if (lines.length === 0) {
            return { startLine: 0, endLine: 0 };
        }

        return { startLine: lines[0], endLine: lines[lines.length - 1] };
    }

    private serializeChangeBlock(block: ChangeBlock): WebviewChangeBlockPayload {
        const originalRange = this.getOriginalRangeForBlock(block);
        const currentLineNumbers = [...new Set(
            block.changes
                .map(change => change.lineNumber)
                .filter(lineNumber => Number.isFinite(lineNumber) && lineNumber > 0)
        )].sort((a, b) => a - b);
        const originalLineNumbers = [...new Set(
            block.changes
                .map(change => change.originalLineNumber)
                .filter((lineNumber): lineNumber is number => lineNumber !== undefined && Number.isFinite(lineNumber) && lineNumber > 0)
        )].sort((a, b) => a - b);

        return {
            originalStartLine: originalRange.startLine,
            originalEndLine: originalRange.endLine,
            blockId: block.blockId,
            startLine: block.startLine,
            endLine: block.endLine,
            type: block.type,
            blockIndex: block.blockIndex,
            currentLineNumbers,
            originalLineNumbers
        };
    }

    public dispose(): void {
        if (this.disposed) { return; }
        this.disposed = true;
        this.currentEdit = undefined;
        this.viewGeneration++;
        this.seenRequests.clear();
        if (WebviewDiffPanel.currentPanel === this) { WebviewDiffPanel.currentPanel = undefined; }
        this.panel.dispose();
        while (this.disposables.length) {
            const disposable = this.disposables.pop();
            if (disposable) {
                disposable.dispose();
            }
        }
    }
}
