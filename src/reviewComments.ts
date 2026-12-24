import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { localizeReason, t, tr } from './l10n';
import type { DiffTracker } from './diffTracker';
import { enableAgentIntegration } from './agentIntegration';
import {
    captureAnchor, documentDigest, locateAnchor, ReviewComment, ReviewCommentStore, sameConversation,
    sourcePath, Status, statuses, validBody
} from './reviewCommentStore';

const labels: Record<Status, string> = {
    open: t('Open'), discuss: t('Discuss'), review: t('Review'), reopened: t('Reopened'), resolved: t('Resolved')
};
const icons: Record<Status, string> = {
    open: 'comment', discuss: 'question', review: 'eye', reopened: 'issue-reopened', resolved: 'pass'
};
const roots = () => (vscode.workspace.workspaceFolders ?? [])
    .filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
const isDirty = (file: string) => vscode.workspace.textDocuments.some(doc =>
    doc.isDirty && doc.uri.scheme === 'file' && path.relative(doc.uri.fsPath, file) === '');
const key = (record: ReviewComment) => path.join(record.root, record.id);
const oneLine = (text: string) => text.replace(/\s+/g, ' ').slice(0, 120);
const authorName = (author: string) => author === 'user' ? t('You') : 'Agent';
const conversation = (record: ReviewComment) => [
    tr`Original selection (line ${record.anchor.startLine})` + '\n' + record.anchor.originalText,
    ...record.messages.map(m => `${authorName(m.author)}\n${m.body}`)
].join('\n\n');

class CommentItem extends vscode.TreeItem {
    constructor(readonly record: ReviewComment, detached: boolean) {
        super(`${record.id}  ${oneLine(record.messages[0].body)}`);
        this.id = `comment:${key(record)}`;
        this.description = detached ? tr`${labels[record.status]} · Needs location` : labels[record.status];
        this.iconPath = new vscode.ThemeIcon(detached ? 'warning' : icons[record.status]);
        this.contextValue = record.status === 'resolved' ? 'reviewCommentResolved' : 'reviewComment';
        this.tooltip = conversation(record);
        this.command = { command: 'diffTracker.comments.open', title: t('Open Comment'), arguments: [this] };
    }
}

class FileItem extends vscode.TreeItem {
    constructor(file: string, readonly children: CommentItem[]) {
        super(vscode.workspace.asRelativePath(vscode.Uri.file(file)), vscode.TreeItemCollapsibleState.Expanded);
        this.id = file;
        this.description = `${children.length}`;
        this.iconPath = vscode.ThemeIcon.File;
        this.resourceUri = vscode.Uri.file(file);
    }
}

type Item = FileItem | CommentItem;
type Target = CommentItem | vscode.CommentThread;
type Draft = {
    thread: vscode.CommentThread;
    document: vscode.TextDocument;
    version: number;
    root: string;
    file: string;
    anchor: ReviewComment['anchor'];
    saving?: boolean;
};
type InlineEdit = {
    thread: vscode.CommentThread;
    record: ReviewComment;
    index: number;
    saving?: boolean;
};

export class ReviewComments implements vscode.TreeDataProvider<Item>, vscode.Disposable {
    private readonly change = new vscode.EventEmitter<void>();
    readonly onDidChangeTreeData = this.change.event;
    private readonly controller = vscode.comments.createCommentController('diffTracker.comments', 'Code Diff Tracker');
    private readonly view = vscode.window.createTreeView('diffTracker.commentsView', {
        treeDataProvider: this, showCollapseAll: true
    });
    private readonly threads = new Map<string, vscode.CommentThread>();
    private readonly drafts = new Map<vscode.Comment, Draft>();
    private readonly inlineEdits = new WeakMap<vscode.Comment, InlineEdit>();
    private readonly rendered = new Map<string, ReviewComment>();
    private readonly detached = new Set<string>();
    private readonly subscriptions: vscode.Disposable[] = [this.controller, this.view, this.change];
    private readonly store: ReviewCommentStore;
    private readonly legacy: ReviewCommentStore;
    private readonly owners = new WeakMap<ReviewComment, ReviewCommentStore>();
    private records: ReviewComment[] = [];
    private filter?: Status;
    private readonly watchers = new Map<string, fs.FSWatcher>();
    private timer?: NodeJS.Timeout;
    private readonly edits = new Map<vscode.TextDocument, NodeJS.Timeout>();
    private pending = Promise.resolve();
    private enabling?: Promise<void>;
    private deletingAll?: Promise<void>;
    private disposed = false;
    private errors: string[] = [];

    private readonly onLateReply = (file: string) => {
        void vscode.window.showWarningMessage(
            tr`The comment was updated, but agent reply ${file} arrived for the previous revision. The reply file was kept and not imported.`
        );
    };

    constructor(directory: string, private readonly tracker: DiffTracker) {
        this.store = new ReviewCommentStore(directory, file => {
            void vscode.window.showWarningMessage(
                tr`The comment was updated, but agent reply ${file} arrived for the previous revision. The reply file was kept and not imported.`
            );
        });
        this.legacy = this.store;
        const command = <T>(name: string, action: (arg: T) => Promise<unknown>) => {
            this.subscriptions.push(vscode.commands.registerCommand(`diffTracker.comments.${name}`, async (arg: T) => {
                try { await action(arg); } catch (error) { this.report(error); }
            }));
        };
        command('add', () => this.add());
        command('create', (comment: vscode.Comment) => this.create(comment));
        command('submitDraft', (reply: vscode.CommentReply) => this.submitDraft(reply));
        command('cancelDraft', async (comment: vscode.Comment) => {
            const draft = this.drafts.get(comment);
            if (draft && !draft.saving) {
                this.drafts.delete(comment);
                draft.thread.dispose();
            }
        });
        command('edit', async (target: CommentItem | vscode.Comment) => {
            if (target instanceof CommentItem) {
                const record = this.current(target);
                await this.open(record, true);
                const thread = this.threads.get(key(record));
                if (!thread || this.detached.has(key(record))) { return; }
                this.current(target);
                target = thread.comments[0];
            }
            const { thread, record, index } = this.message(target);
            if (target.mode === vscode.CommentMode.Editing) { return; }
            if (this.isEditing(thread)) {
                throw new Error('Save or cancel the current edit in this discussion first.');
            }
            this.inlineEdits.set(target, { thread, record, index });
            thread.canReply = false;
            target.mode = vscode.CommentMode.Editing;
            thread.comments = [...thread.comments];
        });
        command('saveEdit', (comment: vscode.Comment) => this.finishEdit(comment, true));
        command('cancelEdit', (comment: vscode.Comment) => this.finishEdit(comment, false));
        command('filter', () => this.pickFilter());
        command('refresh', () => this.refresh());
        command('copyInstructions', () => this.copyInstructions());
        command('enableAgentIntegration', () => this.enabling ??=
            this.enableIntegration().finally(() => { this.enabling = undefined; }));
        command('open', (item: CommentItem) => this.open(this.current(item)));
        command('showDiff', async (item: CommentItem) => {
            const { file, exists } = await this.checkedPath(this.current(item));
            if (!exists && (!this.tracker.getTrackedChange(file)?.isDeleted ||
                !this.tracker.getReviewToken(file))) {
                throw new Error('No reviewable deleted-file changes are available.');
            }
            await vscode.commands.executeCommand('diffTracker.showWebviewDiff', file);
        });
        command('resolve', (item: Target) => {
            const record = this.current(item);
            return this.save(this.owner(record).setResolved(record, true));
        });
        command('reopen', (item: Target) => {
            const record = this.current(item);
            return this.save(this.owner(record).setResolved(record, false));
        });
        command('delete', async (item: Target) => {
            const record = this.current(item);
            if (!await this.confirmDelete(record) || this.disposed) { return; }
            try {
                await this.owner(record).delete(record);
            } finally {
                await this.refresh();
            }
        });
        command('deleteAll', () => this.deletingAll ??=
            this.deleteAll().finally(() => { this.deletingAll = undefined; }));
        command('submit', (reply: vscode.CommentReply) => {
            const record = this.current(reply.thread);
            return this.save(this.owner(record).reply(record, reply.text));
        });
        command('reply', async (item: CommentItem) => {
            const record = this.current(item);
            const body = await this.input(tr`Reply to ${record.id} and send back to the agent`);
            if (body) { await this.save(this.owner(record).reply(record, body)); }
        });
        command('reattach', async (item: CommentItem) => {
            const record = this.current(item);
            const { document, anchor } = this.selection();
            const version = document.version;
            const { file, exists } = await this.checkedPath(record);
            if (!exists || document.uri.fsPath !== file) {
                throw new Error('Select text in the original file first.');
            }
            if (document.isClosed || document.version !== version) {
                throw new Error('Text changed while adding a comment. Select it again.');
            }
            await this.save(this.owner(record).reattach(record, anchor));
        });
        this.subscriptions.push(
            vscode.workspace.onDidOpenTextDocument(doc => this.renderDocument(doc)),
            vscode.workspace.onDidCloseTextDocument(doc => {
                clearTimeout(this.edits.get(doc));
                this.edits.delete(doc);
                for (const [comment, draft] of this.drafts) {
                    if (draft.document !== doc) { continue; }
                    this.drafts.delete(comment);
                    draft.thread.dispose();
                }
                for (const [id, thread] of this.threads) {
                    if (thread.uri.toString() === doc.uri.toString()) { this.removeThread(id); }
                }
            }),
            vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
                if (!contentChanges.length || !this.hasComments(document)) { return; }
                clearTimeout(this.edits.get(document));
                this.edits.set(document, setTimeout(() => {
                    this.edits.delete(document);
                    this.renderDocument(document);
                }, 250));
            }),
            vscode.workspace.onDidChangeWorkspaceFolders(() => this.schedule())
        );
        void this.refresh();
    }

    dispose() {
        this.disposed = true;
        this.watchers.forEach(watcher => watcher.close());
        this.watchers.clear();
        clearTimeout(this.timer);
        this.edits.forEach(timer => clearTimeout(timer));
        this.drafts.clear();
        this.subscriptions.forEach(sub => sub.dispose());
    }

    private report(error: unknown) {
        const reason = localizeReason(error instanceof Error ? error.message : String(error));
        void vscode.window.showErrorMessage(tr`Review Comments: ${reason}`);
    }

    private current(target: Target) {
        const id = target instanceof CommentItem ? key(target.record) :
            [...this.threads].find(([, thread]) => thread === target)?.[0];
        const record = this.records.find(r => key(r) === id);
        if (!record || (target instanceof CommentItem && !sameConversation(record, target.record))) {
            throw new Error('This comment changed. Refresh Comments and try again.');
        }
        return record;
    }

    private owner(record: ReviewComment) {
        const store = this.owners.get(record);
        if (!store || !roots().includes(record.root)) { throw new Error('The workspace folder is unavailable.'); }
        return store;
    }

    private message(comment: vscode.Comment) {
        for (const thread of this.threads.values()) {
            const index = thread.comments.indexOf(comment);
            if (index < 0) { continue; }
            const record = this.current(thread);
            if (record.messages[index]?.author !== 'user') { throw new Error('You can only edit your own comments.'); }
            return { thread, record, index };
        }
        throw new Error('This comment changed. Refresh Comments and try again.');
    }

    private isEditing(thread: vscode.CommentThread) {
        return thread.comments.some(comment => this.inlineEdits.has(comment));
    }

    private async finishEdit(comment: vscode.Comment, save: boolean) {
        const edit = this.inlineEdits.get(comment);
        if (!edit) { throw new Error('This comment changed. Refresh Comments and try again.'); }
        if (edit.saving) { return; }
        const { thread, record, index } = edit;
        edit.saving = true;
        // VS Code writes the editor text into comment.body even for Cancel.
        const text = typeof comment.body === 'string' ? comment.body : comment.body.value;
        comment.body = record.messages[index].body;
        try {
            if (save) {
                // Keep the original snapshot through refreshes and retries. The store
                // compares that same snapshot again under the writer lock.
                if (!vscode.workspace.isTrusted || this.threads.get(key(record)) !== thread ||
                    thread.comments[index] !== comment || !sameConversation(this.current(thread), record)) {
                    throw new Error('The discussion changed. Copy your draft, cancel editing and reopen the latest comment.');
                }
                await this.owner(record).edit(record, index, text);
            }
        } catch (error) {
            // The native editor closes on action. Recreate it with the attempted
            // text so a validation error or a conflict cannot lose the draft.
            if (thread.comments[index] === comment) {
                const retry = { ...comment, body: text };
                this.inlineEdits.set(retry, edit);
                thread.comments = thread.comments.map(c => c === comment ? retry : c);
            }
            throw error;
        } finally {
            edit.saving = false;
            this.inlineEdits.delete(comment);
        }
        comment.mode = vscode.CommentMode.Preview;
        this.rendered.delete(key(record));
        await this.refresh();
    }

    getTreeItem(item: Item) { return item; }

    getChildren(item?: Item): Item[] {
        if (item) { return item instanceof FileItem ? item.children : []; }
        const groups = new Map<string, CommentItem[]>();
        for (const record of this.records) {
            const file = sourcePath(record, roots());
            if (!file || (this.filter && this.filter !== record.status)) { continue; }
            const children = groups.get(file) ?? [];
            children.push(new CommentItem(record, this.detached.has(key(record))));
            groups.set(file, children);
        }
        return [...groups].map(([file, children]) => new FileItem(file, children));
    }

    private updateView() {
        const total = this.records.filter(r => !this.filter || this.filter === r.status).length;
        this.view.description = `${this.filter ? labels[this.filter] : t('All')} · ${total}`;
        this.view.message = this.errors.length ? tr`Cannot load: ${this.errors.slice(0, 3).join(', ')}. Fix and refresh.` :
            total ? undefined : this.filter ? t('No matching comments. Change the status filter.') :
                t('Select text in a workspace file and choose Add Review Comment.');
        this.change.fire();
    }

    private schedule() {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => { void this.refresh(); }, 150);
    }

    private refresh() {
        this.pending = this.pending.then(async () => {
            if (this.disposed) { return; }
            const active = new Set<string>();
            const records = new Map<string, ReviewComment>();
            const errors: string[] = [];
            const stores = roots().map(root => ReviewCommentStore.forProject(root, this.onLateReply, isDirty));
            const previous = roots().map(root => ReviewCommentStore.previousProject(root, this.onLateReply));
            for (const store of [...stores, ...previous, this.legacy]) {
                try {
                    if (!await store.available()) { continue; }
                    active.add(store.directory);
                    this.watch(store.directory);
                    const loaded = await store.load();
                    errors.push(...loaded.errors.map(name => path.join(store.directory, name)));
                    for (const record of loaded.records) {
                        if (!sourcePath(record, roots())) { continue; }
                        const id = key(record);
                        if (records.has(id)) {
                            errors.push(path.join(store.directory, `${record.id}.json`));
                            continue;
                        }
                        this.owners.set(record, store);
                        records.set(id, record);
                    }
                } catch (error) {
                    errors.push(`${store.directory} (${localizeReason((error as Error).message)})`);
                }
            }
            if (this.disposed) { return; }
            for (const [directory, watcher] of this.watchers) {
                if (!active.has(directory)) { watcher.close(); this.watchers.delete(directory); }
            }
            this.errors = errors;
            this.records = [...records.values()].sort((a, b) =>
                a.file.localeCompare(b.file) || a.anchor.startLine - b.anchor.startLine ||
                a.anchor.startColumn - b.anchor.startColumn);
            for (const id of this.detached) {
                if (!records.has(id)) { this.detached.delete(id); }
            }
            for (const [id, thread] of this.threads) {
                if (!this.isEditing(thread) &&
                    !records.has(id)) {
                    this.removeThread(id);
                }
            }
            for (const doc of vscode.workspace.textDocuments) { this.renderDocument(doc, false); }
            this.updateView();
        }).catch(error => this.report(error));
        return this.pending;
    }

    private watch(directory: string) {
        if (this.watchers.has(directory) || this.disposed) { return; }
        try {
            const watcher = fs.watch(directory, (_, name) => {
                if (!name || name.endsWith('.json')) { this.schedule(); }
            });
            this.watchers.set(directory, watcher);
            watcher.on('error', error => {
                watcher.close();
                this.watchers.delete(directory);
                this.report(error);
            });
        } catch (error) { this.report(error); }
    }

    private removeThread(id: string) {
        this.threads.get(id)?.dispose();
        this.threads.delete(id);
        this.rendered.delete(id);
    }

    private detach(record: ReviewComment) {
        this.detached.add(key(record));
        const thread = this.threads.get(key(record));
        // Until Save/Cancel, only the native editor holds the typed text.
        if (thread && this.isEditing(thread)) {
            thread.label = tr`${record.id} · Needs location`;
        } else {
            this.removeThread(key(record));
        }
    }

    private hasComments(doc: vscode.TextDocument) {
        return doc.uri.scheme === 'file' && this.records.some(r => sourcePath(r, roots()) === doc.uri.fsPath);
    }

    private renderDocument(doc: vscode.TextDocument, notify = true) {
        if (this.disposed || !this.hasComments(doc)) { return; }
        // VS Code may keep a deleted file's old editor buffer open.
        // Do not treat that cached buffer as an existing on-disk anchor.
        let regularFile = false;
        try { regularFile = fs.statSync(doc.uri.fsPath).isFile(); } catch { /* missing or inaccessible */ }
        if (!regularFile) {
            for (const record of this.records) {
                if (sourcePath(record, roots()) !== doc.uri.fsPath) { continue; }
                this.detach(record);
            }
            if (notify) { this.updateView(); }
            return;
        }
        const text = doc.getText();
        const hash = documentDigest(text);
        for (const record of this.records) {
            if (sourcePath(record, roots()) !== doc.uri.fsPath) { continue; }
            const offset = locateAnchor(text, record.anchor, hash);
            if (offset === undefined) {
                this.detach(record);
                continue;
            }
            const id = key(record);
            const wasDetached = this.detached.delete(id);
            const range = new vscode.Range(doc.positionAt(offset), doc.positionAt(offset + record.anchor.originalText.length));
            let thread = this.threads.get(id);
            if (thread && thread.uri.fsPath !== doc.uri.fsPath) { continue; }
            if (!thread) {
                thread = this.controller.createCommentThread(doc.uri, range, []);
                this.threads.set(id, thread);
            }
            if (!thread.range.isEqual(range)) { thread.range = range; }
            // Preserve native reply drafts while the editor or another thread changes.
            if (sameConversation(this.rendered.get(id), record) && !wasDetached) { continue; }
            this.rendered.set(id, record);
            thread.label = `${record.id} · ${labels[record.status]}`;
            const resolved = record.status === 'resolved';
            thread.state = resolved ? vscode.CommentThreadState.Resolved : vscode.CommentThreadState.Unresolved;
            thread.contextValue = resolved ? 'diffTrackerResolved' : 'diffTrackerActive';
            thread.canReply = !resolved && !this.isEditing(thread);
            const previous = thread.comments;
            // A reply can be removed or change authors while its editor holds
            // unsaved text. Keep the editor until the user cancels the conflict.
            if (previous.some((c, i) => this.inlineEdits.has(c) && record.messages[i]?.author !== 'user')) {
                continue;
            }
            thread.comments = record.messages.map((m, index) => {
                const editing = previous[index];
                if (editing && this.inlineEdits.has(editing)) { return editing; }
                return {
                    author: { name: authorName(m.author) }, body: m.body, mode: vscode.CommentMode.Preview,
                    contextValue: m.author === 'user' ? 'diffTrackerUser' : undefined
                };
            });
        }
        if (notify) { this.updateView(); }
    }

    private selection() {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.selections.length !== 1 || editor.selection.isEmpty ||
            editor.document.uri.scheme !== 'file' || !vscode.workspace.isTrusted) {
            throw new Error('Select a single range of text in a trusted workspace file.');
        }
        const { document, selection } = editor;
        const folder = vscode.workspace.getWorkspaceFolder(document.uri);
        if (!folder) { throw new Error('Select a file inside the workspace.'); }
        const root = folder.uri.fsPath;
        const file = path.relative(root, document.uri.fsPath).split(path.sep).join('/');
        const anchor = captureAnchor(document.getText(), document.offsetAt(selection.start), document.offsetAt(selection.end));
        return { root, file, document, anchor, selection };
    }

    private input(prompt: string) {
        return vscode.window.showInputBox({
            prompt, ignoreFocusOut: true, validateInput: text =>
                !validBody(text) ? t('Enter 1 to 16,000 characters.') : undefined
        });
    }

    async add() {
        const { root, file, document, anchor, selection } = this.selection();
        // A comment in Editing mode takes focus when the thread opens. An
        // empty reply widget can leave keystrokes going to the source editor.
        const comment: vscode.Comment = {
            author: { name: authorName('user') }, body: '', mode: vscode.CommentMode.Editing,
            contextValue: 'diffTrackerDraft'
        };
        const thread = this.controller.createCommentThread(document.uri, selection, [comment]);
        this.drafts.set(comment, { thread, root, file, document, anchor, version: document.version });
        thread.canReply = false;
        thread.contextValue = 'diffTrackerDraft';
        thread.label = t('Add a local review comment');
        thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
        return thread;
    }

    private submitDraft(reply: vscode.CommentReply) {
        const comment = reply.thread.comments.find(item => this.drafts.has(item));
        if (!comment) { throw new Error('This comment draft is no longer available.'); }
        comment.body = reply.text;
        return this.create(comment);
    }

    private async create(comment: vscode.Comment) {
        const draft = this.drafts.get(comment);
        if (!draft || draft.saving) { return; }
        const { thread, document, version, root, file, anchor } = draft;
        const text = typeof comment.body === 'string' ? comment.body : comment.body.value;
        draft.saving = true;
        try {
            if (!validBody(text)) { throw new Error('Enter 1 to 16,000 characters.'); }
            if (document.isClosed || document.version !== version || !vscode.workspace.isTrusted ||
                vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath !== root) {
                throw new Error('Text changed while adding a comment. Select it again.');
            }
            const store = ReviewCommentStore.forProject(root, this.onLateReply, isDirty);
            const record = await store.create(root, file, anchor, text);
            const stillOpen = this.drafts.delete(comment);
            if (this.disposed) { return; }
            if (stillOpen) {
                this.removeThread(key(record));
                this.threads.set(key(record), thread);
            }
            this.filter = undefined;
            await this.refresh();
        } catch (error) {
            if (this.drafts.delete(comment)) {
                const retry = { ...comment };
                this.drafts.set(retry, draft);
                thread.comments = [retry];
            }
            throw error;
        } finally {
            draft.saving = false;
        }
    }

    private async save(change: Promise<ReviewComment>) {
        await change;
        await this.refresh();
    }

    private async confirmDelete(record: ReviewComment) {
        const action = t('Delete Comment');
        const detail = [
            `${record.file} · ${oneLine(record.messages[0].body)}`,
            t('This permanently deletes the comment and all replies. Your source file and recorded changes are unaffected.')
        ].join('\n\n');
        const answer = await vscode.window.showWarningMessage(
            tr`Delete comment ${record.id}?`, { modal: true, detail }, action
        );
        return answer === action;
    }

    private async confirmDeleteAll(records: readonly ReviewComment[]) {
        const action = t('Delete All Comments');
        const counts = new Map<string, number>();
        for (const { root } of records) {
            counts.set(root, (counts.get(root) ?? 0) + 1);
        }
        const detail = [
            ...[...counts].map(([root, count]) => `${root}  (${count})`),
            '',
            t('This permanently deletes all saved discussions and replies in the listed projects, including resolved and filtered comments. Source files and recorded changes are unaffected.')
        ].join('\n');
        return await vscode.window.showWarningMessage(
            tr`Delete all ${records.length} comments in this workspace?`, { modal: true, detail }, action
        ) === action;
    }

    private async deleteAll() {
        await this.refresh();
        if (this.disposed || !vscode.workspace.isTrusted) { return; }
        if (this.errors.length) {
            throw new Error('Some comments could not be loaded. Fix the errors and refresh before deleting all comments.');
        }
        const snapshot = this.records.slice();
        if (!snapshot.length) {
            void vscode.window.showInformationMessage(t('No saved comments to delete.'));
            return;
        }
        if ([...this.threads.values()].some(thread => this.isEditing(thread))) {
            throw new Error('Save or cancel comment edits before deleting all comments.');
        }
        if (!await this.confirmDeleteAll(snapshot) || this.disposed) { return; }
        const skipped: string[] = [];
        try {
            for (const record of snapshot) {
                if (this.disposed || !vscode.workspace.isTrusted) { return; }
                try {
                    // Keep the confirmed owner and revision even if the view refreshed during the prompt.
                    const store = this.owner(record);
                    const thread = this.threads.get(key(record));
                    if ((thread && this.isEditing(thread)) || isDirty(path.join(store.directory, `${record.id}.json`))) {
                        skipped.push(record.id);
                        continue;
                    }
                    await store.delete(record);
                } catch {
                    skipped.push(record.id);
                }
            }
            this.filter = undefined;
        } finally {
            await this.refresh();
        }
        if (skipped.length) {
            void vscode.window.showWarningMessage(
                tr`Deleted ${snapshot.length - skipped.length} comments. Could not delete ${skipped.length}. Check these threads and retry: ${skipped.slice(0, 5).join(', ')}`
            );
        } else {
            void vscode.window.showInformationMessage(tr`Deleted ${snapshot.length} comments and their replies.`);
        }
    }

    private async checkedPath(record: ReviewComment) {
        const file = sourcePath(record, roots());
        if (!file) { throw new Error('The workspace folder is unavailable.'); }
        const root = await fs.promises.realpath(record.root);
        // Missing paths can still address a recorded deletion. Prove the
        // closest existing ancestor is inside the original workspace; a
        // dangling symlink or a replaced directory does not prove absence.
        let candidate = file;
        for (;;) {
            try { await fs.promises.lstat(candidate); break; }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || candidate === record.root) { throw error; }
                candidate = path.dirname(candidate);
            }
        }
        const resolved = await fs.promises.realpath(candidate);
        const relative = path.relative(root, resolved);
        if (relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) {
            throw new Error('The source file is outside the workspace.');
        }
        const stat = await fs.promises.stat(resolved);
        const exists = candidate === file;
        if (exists ? !stat.isFile() : !stat.isDirectory()) {
            throw new Error('The source file is not a regular file.');
        }
        return { file, exists };
    }

    private async showConversation(record: ReviewComment, missing = false) {
        await vscode.window.showInformationMessage(missing
            ? tr`${record.id} · Source file is missing`
            : tr`${record.id} · Original selection no longer identifiable`, {
            modal: true, detail: conversation(record) + '\n\n' + (missing
                ? t('Use Review File Changes in Comments to inspect a recorded deletion. Reattachment requires the source file to exist.')
                : t('Select a new range and choose Reattach to Selection in Comments.'))
        });
    }

    private async open(record: ReviewComment, forEdit = false) {
        const { file, exists } = await this.checkedPath(record);
        if (!exists) {
            this.detach(record);
            this.updateView();
            if (forEdit) { throw new Error('Restore the source file and reattach the comment before editing.'); }
            await this.showConversation(record, true);
            return;
        }
        const editor = await vscode.window.showTextDocument(vscode.Uri.file(file));
        this.renderDocument(editor.document);
        const thread = this.threads.get(key(record));
        if (!thread || this.detached.has(key(record))) {
            if (forEdit) { throw new Error('Select a new range and choose Reattach to Selection in Comments.'); }
            await this.showConversation(record);
            return;
        }
        editor.selection = new vscode.Selection(thread.range.start, thread.range.end);
        editor.revealRange(thread.range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    }

    private async pickFilter() {
        const picked = await vscode.window.showQuickPick([
            { label: t('All'), status: undefined }, ...statuses.map(status => ({ label: labels[status], status }))
        ], { placeHolder: t('Filter comments by status') });
        if (picked) { this.filter = picked.status; this.updateView(); }
    }

    private async enableIntegration() {
        const folders = roots();
        const root = folders.length === 1 ? folders[0] : await vscode.window.showQuickPick(folders, {
            placeHolder: t('Choose a project for Agent integration')
        });
        if (!root || !vscode.workspace.isTrusted || !roots().includes(root)) { return; }
        await this.refresh();
        const old = this.records.filter(record => record.root === root && this.owner(record).isLegacy);
        const store = ReviewCommentStore.forProject(root, this.onLateReply, isDirty);
        try {
            await enableAgentIntegration(root, isDirty);
            for (const record of old) { await store.importLegacy(this.owner(record), record); }
        } finally {
            await this.refresh();
        }
        void vscode.window.showInformationMessage(
            tr`Agent integration enabled in ${root}. Start a new agent session to load AGENTS.md.`
        );
    }

    private async copyInstructions() {
        await this.refresh();
        const pending = this.records.filter(r => r.replyFile &&
            !this.errors.includes(path.join(this.owner(r).directory, r.replyFile)));
        if (!pending.length) { throw new Error('No open or reopened comments.'); }
        const groups = new Map<string, string[]>();
        for (const record of pending) {
            const directory = this.owner(record).directory;
            const files = groups.get(directory) ?? [];
            files.push(`${record.id}.json`);
            groups.set(directory, files);
        }
        await vscode.env.clipboard.writeText([
            ...[...groups].map(([dir, files]) => `Read these Code Diff Tracker comments in ${dir}:\n${files.join(', ')}`),
            'Reply to the matching comments with all questions, proposals and results. Keep comment details out of the Agent chat. ' +
            'When the user says "我已经审阅完批注你来执行", reread the latest comments and make only the agreed changes. ' +
            'If the user only asks to reply to comments, do not edit source files. If uncertain, ask in the comment instead of guessing. ' +
            'Write a new UTF-8 JSON file in the same folder named exactly as its current replyFile. ' +
            'Use {"status":"review","body":"what changed"} or {"status":"discuss","body":"your question"}. ' +
            'Never overwrite existing files in the comments folder, edit the thread JSON or resolve a comment.'
        ].join('\n'));
        void vscode.window.showInformationMessage(tr`Copied agent instructions for ${pending.length} comment(s).`);
    }
}
