const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { ReviewComments } = require('../../../out/reviewComments.js');
const { ReviewCommentStore } = require('../../../out/reviewCommentStore.js');
const { WebviewDiffPanel } = require('../../../out/webviewDiffPanel.js');
const { symlinkSkipReason } = require('../../symlink-probe.cjs');

async function checkMissingDescendant(view, record, workspace, outside, type) {
    const redirect = path.join(workspace, 'redirect');
    const kind = type === 'junction' ? 'junction' : 'directory symlink';
    if (process.platform === 'win32' && type === 'dir') {
        const skip = symlinkSkipReason(outside, path.join(path.dirname(workspace), 'comment-link-probe'), type);
        if (skip) { console.log(`SKIP real host ${kind}: ${skip}`); return; }
    }
    await fs.symlink(outside, redirect, type);
    try {
        await assert.rejects(view.checkedPath({ ...record, file: 'redirect/missing.tex' }), /outside the workspace/);
    } finally {
        await fs.unlink(redirect);
    }
    console.log(`PASS real host rejects missing descendant under external ${kind}`);
}

exports.run = async () => {
    const extension = vscode.extensions.getExtension('lengmh.code-diff-tracker');
    await extension.activate();
    const manifest = JSON.parse(await fs.readFile(path.join(extension.extensionPath, 'package.json'), 'utf8'));
    assert.ok(manifest.contributes.commands.some(action => action.command === 'diffTracker.comments.enableAgentIntegration'));
    assert.ok(manifest.contributes.commands.some(action => action.command === 'diffTracker.comments.submitDraft'));
    assert.ok(manifest.contributes.menus['comments/commentThread/context'].some(action =>
        action.command === 'diffTracker.comments.submitDraft' &&
        action.when === 'commentThread == diffTrackerDraft && !commentIsEmpty'));
    assert.ok(manifest.contributes.menus['view/title'].some(action =>
        action.command === 'diffTracker.comments.enableAgentIntegration' &&
        action.when === 'view == diffTracker.commentsView && isWorkspaceTrusted' &&
        action.group.startsWith('navigation')));
    assert.ok(manifest.contributes.menus['view/title'].some(action =>
        action.command === 'diffTracker.comments.deleteAll' &&
        action.when === 'view == diffTracker.commentsView && isWorkspaceTrusted' &&
        action.group.startsWith('navigation')));
    const command = (action, ...args) => vscode.commands.executeCommand(`diffTracker.comments.${action}`, ...args);
    const waitFor = async (description, predicate) => {
        const limit = Date.now() + 15000;
        while (Date.now() < limit) {
            if (await predicate()) return;
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert.fail(description);
    };
    const workspace = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const store = ReviewCommentStore.forProject(workspace);
    const agents = path.join(workspace, 'AGENTS.md');
    const ignoreFile = path.join(workspace, '.gitignore');
    const file = path.join(workspace, '章节.tex');
    const editor = await vscode.window.showTextDocument(vscode.Uri.file(file));
    const original = editor.document.getText();
    editor.selection = new vscode.Selection(1, 0, 1, 4);
    // Observe the real native thread created by the registered command.
    let view, draft;
    const add = ReviewComments.prototype.add;
    const startDraft = async () => {
        ReviewComments.prototype.add = async function () {
            view = this;
            draft = await add.call(this);
        };
        try { await command('add'); } finally { ReviewComments.prototype.add = add; }
        assert.equal(draft.contextValue, 'diffTrackerDraft');
        assert.equal(draft.collapsibleState, vscode.CommentThreadCollapsibleState.Expanded);
        assert.equal(draft.comments[0].mode, vscode.CommentMode.Editing);
        assert.equal(draft.canReply, false);
    };
    await startDraft();
    assert.equal(editor.document.getText(draft.range), '需要修改');
    const discarded = draft.comments[0];
    discarded.body = '取消';
    await command('cancelDraft', discarded);
    await command('create', discarded);
    assert.deepEqual((await store.load()).records, []);
    await vscode.window.showTextDocument(editor.document);
    editor.selection = new vscode.Selection(1, 0, 1, 4);
    await startDraft();
    const invalid = draft.comments[0];
    let validationError;
    view.report = error => { validationError = error; };
    try { await command('create', invalid); } finally { delete view.report; }
    assert.match(validationError.message, /16,000/);
    assert.notEqual(draft.comments[0], invalid);
    assert.equal(draft.comments[0].mode, vscode.CommentMode.Editing);
    assert.deepEqual((await store.load()).records, []);
    await assert.rejects(fs.stat(path.join(workspace, '.difftracker')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(ignoreFile), { code: 'ENOENT' });
    draft.comments[0].body = '补充实际例子';
    await command('create', draft.comments[0]);
    const item = () => view.getChildren(view.getChildren()[0])[0];
    const first = item().record;
    const firstKey = path.join(workspace, first.id);
    const thread = view.threads.get(firstKey);
    assert.equal(thread, draft);
    assert.equal(thread.contextValue, 'diffTrackerActive');
    assert.equal(vscode.env.language, process.env.EXPECTED_COMMENT_LOCALE);
    const zh = vscode.env.language === 'zh-cn';
    assert.equal(item().description, zh ? '待处理' : 'Open');
    assert.equal(editor.document.getText(thread.range), '需要修改');
    assert.equal(thread.comments[0].body, '补充实际例子');
    assert.equal(first.file, '章节.tex');
    assert.equal(first.status, 'open');
    assert.equal(view.owner(first).directory, path.join(workspace, '.difftracker', 'comments'));
    assert.equal(await fs.readFile(ignoreFile, 'utf8'), '.difftracker/\n');
    await assert.rejects(fs.stat(agents), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(workspace, '.difftracker', 'README.md')), { code: 'ENOENT' });
    await fs.writeFile(agents, '有问题随时问我不要自己猜');
    const legacy = await view.legacy.create(workspace, first.file, first.anchor, '旧批注');
    const oldDir = path.join(workspace, '.vscode', '.difftracker', 'comments');
    const previous = await new ReviewCommentStore(oldDir).create(workspace, first.file, first.anchor, '原项目批注');
    await command('refresh');
    assert.equal(view.owner(view.records.find(r => r.id === previous.id)).directory, oldDir);
    assert.equal(view.records.length, 3);
    await Promise.all([command('enableAgentIntegration'), command('enableAgentIntegration')]);
    await command('enableAgentIntegration');
    const rules = await fs.readFile(agents, 'utf8');
    assert.ok(rules.startsWith('有问题随时问我不要自己猜\n\n'));
    assert.equal(rules.split('<!-- difftracker:begin -->').length, 2);
    assert.match(rules, /`\.difftracker\/README\.md`/);
    assert.doesNotMatch(rules, /回复我的批注/);
    assert.doesNotMatch(rules, /我已经审阅完批注你来执行/);
    assert.match(await fs.readFile(path.join(workspace, '.difftracker', 'README.md'), 'utf8'), /replyFile/);
    assert.equal(view.records.length, 3);
    const migrated = view.records.find(r => r.id === previous.id);
    assert.deepEqual(migrated, previous);
    assert.equal(view.owner(migrated).directory, store.directory);
    const backups = await fs.readdir(oldDir);
    assert.equal(backups.length, 1);
    assert.ok(backups[0].endsWith('.bak'));
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(oldDir, backups[0]), 'utf8')), previous);
    await store.delete(migrated);
    assert.equal((await view.legacy.load()).records.length, 0);
    const imported = view.records.find(r => r.id === legacy.id);
    assert.deepEqual(imported, legacy);
    await store.delete(imported);
    await command('refresh');
    assert.equal(view.records.length, 1);
    console.log('PASS project comments, opt-in agent rules, legacy migration and repeat enablement');
    assert.equal(thread.comments[0].contextValue, 'diffTrackerUser');
    await command('edit', item());
    assert.equal(thread.comments[0].mode, vscode.CommentMode.Editing);
    thread.comments[0].body = '不要保存';
    await command('cancelEdit', thread.comments[0]);
    assert.equal(thread.comments[0].body, '补充实际例子');
    assert.equal(thread.comments[0].mode, vscode.CommentMode.Preview);
    assert.equal(item().record.revision, first.revision);
    await command('edit', thread.comments[0]);
    thread.comments[0].body = ' \n ';
    validationError = undefined;
    view.report = error => { validationError = error; };
    try { await command('saveEdit', thread.comments[0]); } finally { delete view.report; }
    assert.match(validationError.message, /16,000/);
    assert.equal(thread.comments[0].mode, vscode.CommentMode.Editing);
    assert.equal(item().record.revision, first.revision);
    await command('cancelEdit', thread.comments[0]);
    assert.equal(thread.comments[0].body, '补充实际例子');
    const recordPath = path.join(store.directory, `${first.id}.json`);
    const publishReplacement = async value => {
        // Publish a complete external record. The real watcher must never
        // observe a truncate/write gap as an unrelated thread deletion.
        const staging = `${recordPath}.fixture`;
        await fs.writeFile(staging, JSON.stringify(value), { flag: 'wx' });
        await fs.rename(staging, recordPath);
    };
    await command('edit', thread.comments[0]);
    const stale = thread.comments[0];
    const replacement = { ...first, messages: [{ author: 'user', body: '同版本外部更新' }] };
    await publishReplacement(replacement);
    await command('refresh');
    assert.deepEqual(item().record, replacement);
    assert.equal(thread.comments[0], stale, 'refresh must keep the live editor');
    stale.body = '仍在编辑的草稿';
    let conflict;
    view.report = error => { conflict = error; };
    try { await command('saveEdit', stale); } finally { delete view.report; }
    assert.match(conflict?.message ?? '', /changed/, 'same-revision replacement must conflict');
    assert.deepEqual(JSON.parse(await fs.readFile(recordPath, 'utf8')), replacement);
    assert.equal(thread.comments[0].mode, vscode.CommentMode.Editing);
    assert.equal(thread.comments[0].body, '仍在编辑的草稿');
    conflict = undefined;
    view.report = error => { conflict = error; };
    try { await command('saveEdit', thread.comments[0]); } finally { delete view.report; }
    assert.match(conflict?.message ?? '', /changed/, 'retry cannot adopt the replaced record');
    assert.deepEqual(JSON.parse(await fs.readFile(recordPath, 'utf8')), replacement);
    await command('cancelEdit', thread.comments[0]);
    assert.equal(thread.comments[0].body, '同版本外部更新');
    await publishReplacement(first);
    await command('refresh');
    assert.equal(thread.comments[0].body, '补充实际例子', 'same-revision refresh must update previews');
    await command('edit', thread.comments[0]);
    const editing = thread.comments[0];
    await fs.writeFile(path.join(store.directory, first.replyFile),
        JSON.stringify({ status: 'review', body: '已补充例子' }));
    const deadline = Date.now() + 10000;
    while (thread.comments.length === 1 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (thread.comments[1]?.body !== '已补充例子') {
        const files = await fs.readdir(store.directory);
        console.error('HOST-COMMENTS reply observation', JSON.stringify({
            sameThread: view.threads.get(firstKey) === thread, watching: !!view.watcher,
            records: view.records.length, messages: view.records[0]?.messages.length,
            displayed: thread.comments.length, errors: view.errors.length,
            replyExists: files.includes(first.replyFile), editing: thread.comments[0] === editing
        }));
    }
    assert.equal(thread.comments[1]?.body, '已补充例子');
    assert.equal(thread.comments[1].contextValue, undefined);
    assert.equal(thread.comments[0], editing);
    assert.equal(thread.canReply, false, 'refresh must not expose a second input during an edit');
    let editError;
    view.report = error => { editError = error; };
    editing.body = '旧版本的编辑';
    try { await command('saveEdit', editing); } finally { delete view.report; }
    assert.match(editError.message, /changed/);
    assert.equal(thread.comments[0].mode, vscode.CommentMode.Editing);
    assert.equal(thread.comments[0].body, '旧版本的编辑');
    await command('cancelEdit', thread.comments[0]);
    assert.equal(thread.comments[0].body, '补充实际例子');
    assert.equal(thread.canReply, true);
    await command('edit', thread.comments[0]);
    thread.comments[0].body = '补充实际例子\n保留公式';
    await command('saveEdit', thread.comments[0]);
    assert.equal(item().record.messages[0].body, '补充实际例子\n保留公式');
    assert.equal(thread.comments[1].body, '已补充例子');
    assert.equal(item().record.status, 'review');
    assert.equal(thread.label, `${first.id} · ${zh ? '待审阅' : 'Review'}`);
    await command('submit', { thread, text: '再简洁一些' });
    await command('edit', thread.comments[2]);
    assert.equal(thread.canReply, false);
    const replyEdit = thread.comments[2];
    for (const target of [thread.comments[0], item()]) {
        let blocked;
        view.report = error => { blocked = error; };
        try { await command('edit', target); } finally { delete view.report; }
        assert.match(blocked.message, /Save or cancel/);
        assert.equal(thread.comments[0].mode, vscode.CommentMode.Preview);
        assert.equal(thread.comments[2], replyEdit);
        assert.equal(replyEdit.mode, vscode.CommentMode.Editing);
    }
    thread.comments[2].body = '再简洁一点';
    await command('saveEdit', thread.comments[2]);
    assert.equal(thread.canReply, true);
    assert.equal(item().record.messages[0].body, '补充实际例子\n保留公式');
    assert.equal(item().record.messages[2].body, '再简洁一点');
    assert.equal(item().record.status, 'reopened');
    await command('resolve', item());
    assert.equal(thread.state, vscode.CommentThreadState.Resolved);
    await command('edit', thread.comments[0]);
    await command('cancelEdit', thread.comments[0]);
    assert.equal(thread.canReply, false);
    await command('reopen', thread);
    assert.equal(thread.state, vscode.CommentThreadState.Unresolved);
    await command('open', item());
    assert.equal(editor.document.getText(editor.selection), '需要修改');
    assert.equal(editor.document.isDirty, false);
    assert.equal(await fs.readFile(file, 'utf8'), original);
    await command('edit', thread.comments[0]);
    const detachedEdit = thread.comments[0];
    await editor.edit(edit => edit.replace(editor.selection, '改写'));
    await command('refresh');
    assert.equal(view.threads.get(firstKey), thread);
    assert.equal(thread.comments[0], detachedEdit);
    assert.equal(thread.label, `${first.id} · ${zh ? '需要重新定位' : 'Needs location'}`);
    assert.equal(thread.canReply, false);
    await editor.edit(edit => edit.replace(new vscode.Range(1, 0, 1, 2), '需要修改'));
    await command('refresh');
    assert.equal(view.detached.has(firstKey), false);
    assert.equal(thread.label, `${first.id} · ${zh ? '重新打开' : 'Reopened'}`);
    assert.equal(thread.comments[0], detachedEdit);
    assert.equal(thread.canReply, false);
    await editor.edit(edit => edit.replace(new vscode.Range(1, 0, 1, 4), '改写'));
    await command('refresh');
    detachedEdit.body = '原文改写后保留这条消息';
    await command('saveEdit', detachedEdit);
    assert.equal(item().record.messages[0].body, '原文改写后保留这条消息');
    assert.equal(item().record.anchor.originalText, '需要修改');
    assert.equal(view.threads.has(firstKey), false);
    assert.equal(item().description, zh ? '重新打开 · 需要重新定位' : 'Reopened · Needs location');
    let editUnavailable;
    view.report = error => { editUnavailable = error; };
    try { await command('edit', item()); } finally { delete view.report; }
    assert.match(editUnavailable?.message ?? '', /Reattach to Selection/);
    const reattachEditor = await vscode.window.showTextDocument(editor.document, { preserveFocus: false });
    const reattachSelection = new vscode.Selection(1, 0, 1, 2);
    reattachEditor.selection = reattachSelection;
    await waitFor('rewritten source must be the active selection before reattaching', () =>
        vscode.window.activeTextEditor?.document === reattachEditor.document &&
        reattachEditor.selection.isEqual(reattachSelection) &&
        reattachEditor.document.getText(reattachEditor.selection) === '改写');
    let restoreError;
    view.report = error => { restoreError = error; };
    try { await command('reattach', item()); } finally { delete view.report; }
    assert.ifError(restoreError);
    assert.equal(item().record.anchor.originalText, '改写');
    await waitFor('reattached native thread must show the existing conversation', () =>
        view.threads.get(firstKey)?.comments.length === 3);
    const changedText = editor.document.getText();
    const changedAnchor = item().record.anchor;
    const attached = view.threads.get(firstKey);
    const confirmations = [];
    view.confirmDelete = async record => { confirmations.push(record.id); return false; };
    await command('delete', item());
    assert.equal(view.threads.get(firstKey), attached);
    assert.equal((await store.load()).records.length, 1);
    await command('resolve', attached);
    view.confirmDelete = async record => { confirmations.push(record.id); return true; };
    await command('delete', attached);
    assert.deepEqual(confirmations, [first.id, first.id]);
    assert.equal(view.threads.size, 0);
    assert.equal(view.getChildren().length, 0);
    assert.deepEqual(await fs.readdir(store.directory), []);
    const second = await store.create(first.root, first.file, first.anchor, '删除无法定位的批注');
    await command('refresh');
    const secondKey = path.join(workspace, second.id);
    assert.ok(view.detached.has(secondKey));
    await command('delete', item());
    await command('refresh');
    assert.equal(view.detached.size, 0);
    assert.equal(view.getChildren().length, 0);
    assert.deepEqual(await fs.readdir(store.directory), []);

    const visible = await store.create(workspace, first.file, changedAnchor, '可见批注');
    const hidden = await store.create(workspace, first.file, first.anchor, '无法定位的批注');
    await store.setResolved(await store.reply(hidden, '旧回复'), true);
    view.filter = 'open';
    await command('refresh');
    assert.equal(view.getChildren(view.getChildren()[0]).length, 1);
    assert.ok(view.detached.has(path.join(workspace, hidden.id)));
    const prompts = [];
    view.confirmDeleteAll = async records => { prompts.push(records.length); return false; };
    await Promise.all([command('deleteAll'), command('deleteAll')]);
    assert.deepEqual(prompts, [2]);
    assert.equal(view.filter, 'open');
    assert.equal((await store.load()).records.length, 2);

    await command('edit', view.threads.get(path.join(workspace, visible.id)).comments[0]);
    let deleteError;
    view.report = error => { deleteError = error; };
    try { await command('deleteAll'); } finally { delete view.report; }
    assert.match(deleteError.message, /Save or cancel/);
    assert.deepEqual(prompts, [2]);
    await command('cancelEdit', view.threads.get(path.join(workspace, visible.id)).comments[0]);

    let added;
    view.confirmDeleteAll = async records => {
        prompts.push(records.length);
        await store.reply(visible, '确认期间的更新');
        added = await store.create(workspace, first.file, changedAnchor, '确认期间新增');
        await command('refresh');
        return true;
    };
    await command('deleteAll');
    assert.equal(view.filter, undefined);
    assert.equal(view.detached.size, 0);
    const remaining = (await store.load()).records;
    assert.deepEqual(remaining.map(r => r.id).sort(), [visible.id, added.id].sort());
    assert.equal(remaining.find(r => r.id === visible.id).messages[1].body, '确认期间的更新');
    view.confirmDeleteAll = async records => { prompts.push(records.length); return true; };
    await command('deleteAll');
    await command('deleteAll'); // Empty workspace: no further confirmation.
    delete view.confirmDeleteAll;
    assert.deepEqual(prompts, [2, 2, 2]);
    assert.deepEqual(await fs.readdir(store.directory), []);
    assert.equal(view.threads.size, 0);
    assert.equal(view.getChildren().length, 0);
    assert.equal(await fs.readFile(agents, 'utf8'), rules);
    console.log('PASS Delete All Comments: one prompt, cancel, edit guard, hidden resolved thread and concurrent changes');
    assert.equal(editor.document.getText(), changedText);
    assert.equal(await fs.readFile(file, 'utf8'), original);
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    // Real source deletion, including deletion of an entire nested ancestor.
    // Keep the persisted comments independent of the watcher's deleted snapshot.
    const nested = path.join(workspace, 'deleted-directory', 'nested');
    const deleted = path.join(nested, 'deleted.tex');
    const deletedText = 'An actual recorded before-image\n';
    assert.equal(await fs.readFile(deleted, 'utf8'), deletedText, 'the launcher seeds the source before VS Code starts');
    const beforeStart = await vscode.commands.executeCommand('diffTracker._testState');
    assert.equal(beforeStart.isRecording, false, 'the fresh comment Host must start from a stopped session');
    const deletedEditor = await vscode.window.showTextDocument(vscode.Uri.file(deleted));
    assert.equal(deletedEditor.document.isDirty, false);
    assert.equal(deletedEditor.document.getText(), deletedText);
    assert.equal(await vscode.commands.executeCommand('diffTracker.startRecording'), true);
    await waitFor('real tracker must publish a ready baseline', async () =>
        (await vscode.commands.executeCommand('diffTracker._testState')).baselineState === 'ready');
    const proof = await vscode.commands.executeCommand('diffTracker._testState');
    assert.equal(await vscode.commands.executeCommand('diffTracker._testOriginalContent', deleted), deletedText,
        `baseline before-image missing: ${JSON.stringify({ paths: proof.retainedReviewPaths, gaps: proof.coverageGaps, unknown: proof.unknownReviewPaths })}`);
    deletedEditor.selection = new vscode.Selection(0, 0, 0, 9);
    await startDraft();
    draft.comments[0].body = 'Keep this conversation';
    await command('create', draft.comments[0]);
    const removed = item().record;
    assert.equal(removed.file, 'deleted-directory/nested/deleted.tex');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    const deletedUri = vscode.Uri.file(deleted);
    await waitFor('source tab must close before removing its containing directory', () =>
        !vscode.window.tabGroups.all.some(group => group.tabs.some(tab =>
            tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === deletedUri.toString())));
    const deletedParent = path.join(workspace, 'deleted-directory');
    if (process.platform === 'win32') {
        // Use the actual VS Code file provider on Windows, where directly
        // rmdir-ing an Explorer-watched directory can return EBUSY.
        await vscode.workspace.fs.delete(vscode.Uri.file(deletedParent), { recursive: true, useTrash: false });
    } else {
        await fs.rm(deletedParent, { recursive: true });
    }
    await assert.rejects(fs.stat(deletedParent), { code: 'ENOENT' });
    await waitFor('real tracker must record a versioned deleted-file review', async () => {
        const state = await vscode.commands.executeCommand('diffTracker._testState');
        return state.trackedChanges.some(change => change.filePath === deleted && change.isDeleted) &&
            state.reviewTokens.some(token => token.filePath === deleted);
    });
    await command('refresh');
    assert.equal(item().record.id, removed.id);
    // Intercept only the modal dismissal, as with the confirmation prompts.
    let shown;
    view.showConversation = async (record, missing) => { shown = { record, missing }; };
    try { await command('open', item()); } finally { delete view.showConversation; }
    assert.equal(shown.missing, true);
    assert.equal(shown.record.anchor.originalText, 'An actual');
    assert.equal(shown.record.messages[0].body, 'Keep this conversation');
    assert.ok(view.detached.has(path.join(workspace, removed.id)));
    editUnavailable = undefined;
    view.report = error => { editUnavailable = error; };
    try { await command('edit', item()); } finally { delete view.report; }
    assert.match(editUnavailable?.message ?? '', /Restore the source file/);
    await command('showDiff', item());
    const panel = WebviewDiffPanel.currentPanel;
    assert.ok(panel, 'Review File Changes opens real Webview for deleted file');
    assert.equal(panel.filePath, deleted);
    await waitFor('VS Code must publish the real deletion Webview tab', () =>
        vscode.window.tabGroups.all.some(group => group.tabs.some(tab =>
            tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith('diffTrackerWebview'))));
    assert.equal(panel.diffTracker.getOriginalContent(deleted), deletedText);
    assert.equal(panel.diffTracker.getTrackedChange(deleted).isDeleted, true);
    assert.match(panel.panel.webview.html, /An actual recorded before-image/);
    // A missing source cannot be reattached even with a stale same-file editor.
    await assert.rejects(view.checkedPath({ ...removed, file: '../outside.tex' }), /workspace folder/);
    const checked = await view.checkedPath(removed);
    assert.equal(checked.exists, false);
    // A missing descendant must not hide a redirect outside the workspace.
    const outside = path.join(path.dirname(workspace), 'outside');
    await fs.mkdir(outside);
    await checkMissingDescendant(view, removed, workspace, outside, 'dir');
    if (process.platform === 'win32') {
        await checkMissingDescendant(view, removed, workspace, outside, 'junction');
    }
    panel.dispose();
    const liveEditor = await vscode.window.showTextDocument(vscode.Uri.file(file));
    liveEditor.selection = new vscode.Selection(1, 0, 1, 4);
    let reattachError;
    view.report = error => { reattachError = error; };
    try { await command('reattach', item()); } finally { delete view.report; }
    assert.match(reattachError.message, /original file/);
    assert.equal(item().record.anchor.originalText, 'An actual');
    await command('delete', item());
    assert.equal(view.getChildren().length, 0);
    assert.equal((await store.load()).records.length, 0);
    await assert.rejects(fs.stat(deleted), { code: 'ENOENT' });
    console.log('PASS real host deleted-source conversation, missing-ancestor check and recorded deletion Webview');
    console.log(`PASS real host inline creation, editing, cancellation, validation, stale edit, agent watch, reply, resolve, navigation, reattachment and deletion (${vscode.env.language})`);
};
