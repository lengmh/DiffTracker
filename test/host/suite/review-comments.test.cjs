const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { ReviewComments } = require('../../../out/reviewComments.js');
const { captureAnchor, ReviewCommentStore } = require('../../../out/reviewCommentStore.js');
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
    const inner = process.env.EXPECTED_COMMENT_INNER && vscode.Uri.file(process.env.EXPECTED_COMMENT_INNER).fsPath;
    if (inner) { assert.equal(vscode.workspace.workspaceFolders[1].uri.fsPath, inner); }
    const store = ReviewCommentStore.forProject(workspace);
    const agents = path.join(workspace, 'AGENTS.md');
    const ignoreFile = path.join(workspace, '.gitignore');
    const file = path.join(workspace, '章节.tex');
    let editor = await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false });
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
    let createError;
    view.report = error => { createError = error; };
    try { await command('create', draft.comments[0]); } finally { delete view.report; }
    assert.ifError(createError);
    assert.equal(view.records.length, 1, view.errors.join(', '));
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
    assert.equal(view.owner(first).directory, view.legacy.directory);
    await assert.rejects(fs.stat(ignoreFile), { code: 'ENOENT' });
    await assert.rejects(fs.stat(agents), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(workspace, '.difftracker')), { code: 'ENOENT' });
    const userRules = '有问题随时问我不要自己猜\r\n保留原文🔎';
    const savedRules = '\uFEFF' + userRules;
    await fs.writeFile(agents, savedRules);
    await fs.writeFile(ignoreFile, '# existing project rules\n');
    let exported;
    let selectedProject = workspace;
    if (inner) { view.selectRoot = async () => selectedProject; }
    view.copyText = async value => { exported = value; };
    view.confirmPrivateCopy = async () => false;
    await command('copyInstructions');
    assert.equal(exported, undefined, 'copying a private location requires explicit consent');
    view.confirmPrivateCopy = async () => true;
    await command('copyInstructions');
    assert.ok(exported.includes(view.legacy.directory) && exported.includes(first.id));
    assert.ok(exported.includes('inReplyTo'));
    // Private storage has no project README to supply missing instructions.
    assert.match(exported, /explicitly request.*agent session/);
    assert.match(exported, /confirmedProposal.*preceding revision/);
    assert.match(exported, /Stop on changed scope, location, revision/);
    assert.match(exported, /Never overwrite.*delete files.*resolve a comment/);
    delete view.confirmPrivateCopy;
    const legacy = await view.legacy.create(workspace, first.file, first.anchor, '旧批注');
    const oldDir = path.join(workspace, '.vscode', '.difftracker', 'comments');
    const previous = await new ReviewCommentStore(oldDir).create(workspace, first.file, first.anchor, '原项目批注');
    const pendingOld = path.join(oldDir, previous.replyFile);
    await fs.writeFile(pendingOld, JSON.stringify({ status: 'discuss', body: '原项目待处理回复' }));
    await command('refresh');
    assert.equal(view.records.length, 2, 'do not open project-backed stores before consent');
    // Substitute only the interactive choices. Keep the real registered commands,
    // workspace memento, preview provider, diff editor, disk and file watchers.
    let action = 'enable', consent = false, choices = 0;
    view.projects.choose = async root => {
        assert.equal(root, selectedProject);
        choices++;
        return action;
    };
    view.projects.confirm = async () => consent;
    const manage = async name => {
        action = name;
        let error;
        view.report = e => { error = e; };
        try { await command('enableAgentIntegration'); } finally { delete view.report; }
        if (error) { throw error; }
    };
    await Promise.all([command('enableAgentIntegration'), command('enableAgentIntegration')]);
    assert.equal(choices, 1);
    await assert.rejects(fs.stat(path.join(workspace, '.difftracker')), { code: 'ENOENT' });
    consent = true;
    await manage('enable');
    const projectId = view.projects.id(workspace);
    assert.ok(projectId);
    assert.equal(view.records.length, 2, 'enabling does not adopt or edit .vscode comments');
    assert.equal(view.watchers.has(oldDir), false);
    const oldThread = path.join(oldDir, previous.id + '.json');
    assert.deepEqual(JSON.parse(await fs.readFile(oldThread, 'utf8')), previous, 'activation must not consume a previous reply');
    view.confirmOldReplies = async () => false;
    await manage('migrate');
    assert.deepEqual(JSON.parse(await fs.readFile(oldThread, 'utf8')), previous);
    view.confirmOldReplies = async (root, count) => root === workspace && count === 1;
    await manage('migrate');
    delete view.confirmOldReplies;
    const ready = JSON.parse(await fs.readFile(oldThread, 'utf8'));
    assert.equal(ready.revision, previous.revision + 1);
    assert.equal(ready.messages[1].body, '原项目待处理回复');
    assert.deepEqual((await store.load()).records, []);
    assert.equal(await fs.readFile(ignoreFile, 'utf8'), '# existing project rules\n');
    assert.equal(await fs.readFile(agents, 'utf8'), savedRules);
    const protocol = await fs.readFile(path.join(workspace, '.difftracker', 'README.md'), 'utf8');
    assert.match(protocol, /replyFile/);
    assert.match(protocol, /resultFile/);
    let acceptPreview = false, previews = 0, expectedRules;
    view.projects.confirmInstructions = async plan => {
        previews++;
        expectedRules = '\uFEFF' + plan.after;
        assert.equal(plan.before, userRules);
        assert.match(plan.after, /`\.difftracker\/README\.md`/);
        return acceptPreview;
    };
    await manage('instructions');
    assert.equal(previews, 1);
    assert.equal(await fs.readFile(agents, 'utf8'), savedRules);
    acceptPreview = true;
    await manage('instructions');
    const updated = vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === agents && doc.uri.scheme === 'file');
    assert.ok(updated?.isDirty, 'existing instructions must wait for a separate editor save');
    assert.equal(await fs.readFile(agents, 'utf8'), savedRules);
    assert.equal(await updated.save(), true);
    await manage('instructions');
    assert.equal(previews, 2, 'an identical managed block is a no-op');
    delete view.projects.confirmInstructions;
    const rules = await fs.readFile(agents, 'utf8');
    assert.equal(rules, expectedRules);
    assert.ok(rules.startsWith(savedRules + '\r\n\r\n'));
    assert.equal(rules.split('<!-- difftracker:begin -->').length, 2);
    assert.match(rules, /`\.difftracker\/README\.md`/);
    assert.doesNotMatch(rules, /回复我的批注|我已经审阅完批注你来执行/);
    editor = await vscode.window.showTextDocument(editor.document, { preview: false });
    view.confirmMove = async () => false;
    await manage('migrate');
    assert.deepEqual((await store.load()).records, []);
    view.confirmMove = async (root, count) => root === workspace && count === 3;
    await manage('migrate');
    delete view.confirmMove;
    assert.equal(view.records.length, 3);
    assert.equal(view.owner(view.records.find(r => r.id === first.id)).directory, store.directory);
    const migrated = view.records.find(r => r.id === previous.id);
    assert.deepEqual(migrated, ready);
    assert.equal(view.owner(migrated).directory, store.directory);
    const backups = await fs.readdir(oldDir);
    const backupsOnly = backups.filter(name => name.endsWith('.bak'));
    assert.equal(backupsOnly.length, 1);
    assert.ok(backups.includes(previous.replyFile));
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(oldDir, backupsOnly[0]), 'utf8')), ready);
    await store.delete(migrated);
    assert.equal((await view.legacy.load()).records.length, 0);
    const imported = view.records.find(r => r.id === legacy.id);
    assert.deepEqual(imported, legacy);
    await store.delete(imported);
    await command('refresh');
    assert.equal(view.records.length, 1);
    await manage('copy');
    assert.ok(exported.includes(store.directory) && exported.includes(first.id));
    assert.ok(!exported.includes(view.legacy.directory));
    delete view.copyText;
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
    for (const operation of ['resolve', 'reopen']) {
        let blocked;
        view.report = error => { blocked = error; };
        try { await command(operation, thread); } finally { delete view.report; }
        assert.match(blocked?.message ?? '', /Save or cancel|changed/);
        assert.deepEqual(JSON.parse(await fs.readFile(recordPath, 'utf8')), replacement);
        assert.equal(thread.comments[0].body, '仍在编辑的草稿');
    }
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
            sameThread: view.threads.get(firstKey) === thread, watching: view.watchers.has(store.directory),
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
    // If storage disappears during a reply edit, only the draft may remain.
    await command('edit', thread.comments[2]);
    const interrupted = thread.comments[2];
    interrupted.body = '先保留草稿';
    await fs.rename(recordPath, recordPath + '.held');
    await command('refresh');
    assert.equal(view.records.length, 0);
    assert.equal(thread.comments.length, 1);
    assert.equal(thread.comments[0], interrupted);
    assert.equal(thread.canReply, false);
    let unavailable;
    view.report = e => { unavailable = e; };
    try { await command('saveEdit', interrupted); } finally { delete view.report; }
    assert.match(unavailable.message, /changed/);
    assert.equal(thread.comments[0].body, '先保留草稿');
    await fs.rename(recordPath + '.held', recordPath);
    await command('refresh');
    assert.equal(thread.comments.length, 1, 'do not rebind the draft to a new message');
    await command('cancelEdit', thread.comments[0]);
    assert.equal(thread.comments[2].body, '再简洁一点');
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

    const sameId = await store.create(workspace, first.file, changedAnchor, '检查行内操作绑定');
    await command('refresh');
    const bound = view.threads.get(path.join(workspace, sameId.id));
    assert.ok(bound);
    await command('edit', bound.comments[0]);
    const draftToPreserve = bound.comments[0];
    draftToPreserve.body = '保留未提交的草稿';
    const replacementFile = path.join(store.directory, sameId.id + '.json');
    const alternate = path.join(workspace, 'other.tex');
    await fs.writeFile(alternate, 'Different prefix\n' + changedText);
    const shifted = { ...sameId, file: 'other.tex' };
    await fs.writeFile(replacementFile + '.fixture', JSON.stringify(shifted), { flag: 'wx' });
    await fs.rename(replacementFile + '.fixture', replacementFile);
    await command('refresh');
    let redirected;
    view.report = error => { redirected = error; };
    try { await command('resolve', bound); } finally { delete view.report; }
    assert.match(redirected?.message ?? '', /changed/);
    // Focus can move from the source to VS Code's native comment input
    // asynchronously. Observe actual file opens and visible source editors.
    assert.equal(item().record.file, 'other.tex');
    assert.equal(bound.uri.fsPath, file);
    const visibleSources = () => vscode.window.visibleTextEditors
        .filter(e => e.document.uri.scheme === 'file').map(e => e.document.uri.fsPath).sort();
    const beforeOpen = visibleSources();
    assert.ok(beforeOpen.includes(file));
    const alternateLoaded = () => vscode.workspace.textDocuments.some(d => d.uri.fsPath === alternate);
    assert.equal(alternateLoaded(), false);
    const opened = [];
    const listener = vscode.workspace.onDidOpenTextDocument(doc => {
        if (doc.uri.scheme === 'file') { opened.push(doc.uri.fsPath); }
    });
    redirected = undefined;
    view.report = error => { redirected = error; };
    try { await command('open', item()); } finally { delete view.report; listener.dispose(); }
    assert.match(redirected?.message ?? '', /Save or cancel/);
    assert.deepEqual(opened, [], 'do not even transiently open a replacement source');
    assert.equal(alternateLoaded(), false);
    assert.deepEqual(visibleSources(), beforeOpen, 'do not reveal an old range in a new document');
    assert.equal(bound.comments[0].body, '保留未提交的草稿');
    assert.deepEqual(JSON.parse(await fs.readFile(replacementFile, 'utf8')), shifted);
    await command('cancelEdit', draftToPreserve);
    assert.notEqual(view.threads.get(path.join(workspace, sameId.id)), bound);
    await command('delete', item());
    assert.deepEqual(await fs.readdir(store.directory), []);
    console.log('PASS stale native thread cannot resolve a replacement in a different file');

    const proposed = await store.create(workspace, first.file, changedAnchor, '请先提出方案');
    await command('refresh');
    const proposalKey = path.join(workspace, proposed.id);
    const proposalThread = view.threads.get(proposalKey);
    assert.ok(proposalThread);
    await fs.writeFile(path.join(store.directory, proposed.replyFile), JSON.stringify({
        inReplyTo: proposed.requestHash, kind: 'proposal', status: 'review', body: '先核对原文再改。'
    }), { flag: 'wx' });
    await waitFor('actual file watcher must import the proposal', () => item().record.resultFile);
    assert.equal(item().contextValue, 'reviewProposal');
    assert.equal(proposalThread.contextValue, 'diffTrackerProposal');
    assert.ok(manifest.contributes.menus['comments/commentThread/title'].some(entry =>
        entry.command === 'diffTracker.comments.confirmProposal' && entry.when.includes('diffTrackerProposal')));
    const proposal = item().record;
    view.askToConfirm = async () => false;
    await command('confirmProposal', item());
    assert.deepEqual(item().record, proposal);
    view.askToConfirm = async () => true;
    await command('confirmProposal', proposalThread);
    delete view.askToConfirm;
    const confirmed = item().record;
    assert.equal(confirmed.status, 'reopened');
    assert.equal(confirmed.messages.at(-1).confirmedProposal, proposal.revision);
    assert.equal(confirmed.resultFile, undefined);
    await fs.writeFile(path.join(store.directory, proposal.resultFile), JSON.stringify({
        inReplyTo: proposal.requestHash, kind: 'result', status: 'review', body: '迟到的结果'
    }), { flag: 'wx' });
    await command('refresh');
    assert.deepEqual(item().record, confirmed);
    await fs.writeFile(path.join(store.directory, confirmed.replyFile), JSON.stringify({
        inReplyTo: confirmed.requestHash, kind: 'result', status: 'review', body: '已验证'
    }), { flag: 'wx' });
    await waitFor('real editor must show the result once', () => proposalThread.comments[3]?.body === '已验证');
    assert.equal(item().record.status, 'review');
    assert.equal(proposalThread.state, vscode.CommentThreadState.Unresolved);
    assert.equal(proposalThread.contextValue, 'diffTrackerActive');
    const projectEdit = proposalThread.comments[0];
    await command('edit', projectEdit);
    projectEdit.body = '项目批注草稿';
    await assert.rejects(manage('disable'), /Save or cancel/);
    assert.equal(view.projects.id(workspace), projectId);
    assert.equal(proposalThread.comments[0], projectEdit);
    assert.equal(projectEdit.body, '项目批注草稿');
    await command('cancelEdit', projectEdit);
    await manage('disable');
    assert.equal(view.threads.has(proposalKey), false);
    assert.equal(view.projects.id(workspace), undefined);
    assert.equal(view.getChildren().length, 0);
    assert.equal(view.watchers.has(store.directory), false);
    assert.equal((await store.load()).records.length, 1);
    await manage('enable');
    assert.equal(view.projects.id(workspace), projectId);
    assert.equal(item().record.messages.length, 4);
    assert.equal(item().record.messages.at(-1).body, '已验证');
    assert.equal(await fs.readFile(agents, 'utf8'), rules);
    await command('delete', item());
    assert.deepEqual(await fs.readdir(store.directory), []);
    if (inner) {
        assert.equal(view.projects.id(inner), undefined);
        const child = vscode.workspace.workspaceFolders[2].uri.fsPath;
        assert.equal(path.relative(await fs.realpath(child), path.join(workspace, 'physical-child')), '');
        assert.equal(view.projects.id(child), undefined);
        await assert.rejects(view.checkedPath({ root: workspace, file: 'physical-child/note.tex' }),
            /outside the workspace/);
        // Simulate an outer project record from before the child was opened
        // separately. Refresh must not consume its reply or attach it to B.
        const note = await vscode.window.showTextDocument(vscode.Uri.file(path.join(inner, 'note.tex')));
        const nestedAnchor = captureAnchor(note.document.getText(), 0, 7);
        const staleOuter = await store.create(workspace, 'inner/note.tex', nestedAnchor, 'outer');
        const stalePath = path.join(store.directory, staleOuter.id + '.json');
        const pendingPath = path.join(store.directory, staleOuter.replyFile);
        const originalBytes = await fs.readFile(stalePath);
        const pendingBytes = JSON.stringify({ status: 'review', body: 'do not import into A' });
        await fs.writeFile(pendingPath, pendingBytes, { flag: 'wx' });
        await command('refresh');
        assert.equal(view.records.length, 0, 'old outer conversation must not be attached to the child root');
        assert.equal(view.threads.size, 0);
        assert.ok(view.errors.some(message => message.includes(staleOuter.id)));
        // The parent's ownership error blocks that project, not the new root.
        await assert.rejects(manage('migrate'), /Fix the comment errors/);
        const privateNote = await view.legacy.create(inner, 'note.tex', nestedAnchor, 'child discussion');
        selectedProject = inner;
        view.confirmMove = async (root, count) => root === inner && count === 1;
        try {
            await manage('enable');
            await manage('migrate');
            const childStore = ReviewCommentStore.forProject(inner);
            assert.deepEqual((await childStore.load(false)).records, [privateNote]);
            assert.ok(view.errors.some(message => message.includes(staleOuter.id)));
            await childStore.delete(privateNote);
            await manage('disable');
        } finally {
            selectedProject = workspace;
            delete view.confirmMove;
        }
        assert.deepEqual(await fs.readFile(stalePath), originalBytes);
        assert.equal(await fs.readFile(pendingPath, 'utf8'), pendingBytes);
        await fs.unlink(pendingPath);
        const staleStore = view.projectStore(workspace, projectId);
        await assert.rejects(staleStore.reply(staleOuter, 'late reply'), /outside the workspace/);
        assert.deepEqual(await fs.readFile(stalePath), originalBytes);
        await store.delete(staleOuter);
        await command('refresh');
        assert.equal(view.errors.length, 0);
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        const alias = path.join(workspace, 'via-inner');
        await fs.symlink(inner, alias, process.platform === 'win32' ? 'junction' : 'dir');
        try {
            const uri = vscode.Uri.file(path.join(alias, 'note.tex'));
            assert.equal(vscode.workspace.getWorkspaceFolder(uri).uri.fsPath, workspace);
            assert.equal(vscode.workspace.getWorkspaceFolder(vscode.Uri.file(await fs.realpath(uri.fsPath))).uri.fsPath, inner);
            const viaLink = await vscode.window.showTextDocument(uri);
            viaLink.selection = new vscode.Selection(0, 0, 0, 7);
            await startDraft();
            draft.comments[0].body = 'Keep this private';
            let denied;
            view.report = error => { denied = error; };
            try { await command('create', draft.comments[0]); } finally { delete view.report; }
            assert.match(denied?.message ?? '', /outside the workspace/);
            assert.equal(draft.comments[0].body, 'Keep this private');
            await command('cancelDraft', draft.comments[0]);
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
            await assert.rejects(view.legacy.create(workspace, 'via-inner/note.tex', nestedAnchor, 'private'),
                /outside the workspace/);
            const oldStore = new ReviewCommentStore(view.legacy.directory);
            const old = await oldStore.create(workspace, 'via-inner/note.tex', nestedAnchor, 'private');
            view.confirmMove = async () => true;
            try { await assert.rejects(manage('migrate'), /Fix the comment errors/); }
            finally { delete view.confirmMove; }
            assert.deepEqual((await view.legacy.load()).records, [old]);
            assert.deepEqual(await fs.readdir(store.directory), []);
            await oldStore.delete(old);
            await command('refresh');
            await vscode.window.showTextDocument(editor.document, { preview: false });
        } finally { await fs.unlink(alias); }
        delete view.selectRoot;
        console.log('PASS nested root remains private through a parent alias on create and migration');
    }
    delete view.projects.choose;
    delete view.projects.confirm;
    console.log('PASS project consent, proposal confirmation, stale result, re-enable and manual deletion');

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
    const ordinary = path.join(workspace, 'notes', '.difftracker', 'chapter.tex');
    const beforeStart = await vscode.commands.executeCommand('diffTracker._testState');
    assert.equal(beforeStart.isRecording, false, 'the fresh comment Host must start from a stopped session');
    const deletedEditor = await vscode.window.showTextDocument(vscode.Uri.file(deleted));
    assert.equal(deletedEditor.document.isDirty, false);
    assert.equal(deletedEditor.document.getText(), deletedText);
    assert.equal(await vscode.commands.executeCommand('diffTracker.startRecording'), true);
    await waitFor('real tracker must publish a ready baseline', async () =>
        (await vscode.commands.executeCommand('diffTracker._testState')).baselineState === 'ready');
    const proof = await vscode.commands.executeCommand('diffTracker._testState');
    // A BOM file is read-only under the tracker's existing encoding policy;
    // test its scope separately from the text baseline of a UTF-8 control.
    assert.equal(view.tracker.isPathIgnored(vscode.Uri.file(agents)), false);
    assert.equal(await vscode.commands.executeCommand('diffTracker._testOriginalContent', ordinary), 'ordinary same-name directory\n');
    for (const old of [pendingOld, path.join(oldDir, backupsOnly[0])]) {
        assert.equal(view.tracker.isPathIgnored(vscode.Uri.file(old)), true, 'legacy reply and migration backup are private');
        assert.equal(await vscode.commands.executeCommand('diffTracker._testOriginalContent', old), undefined);
    }
    const managedProtocol = path.join(workspace, '.difftracker', 'README.md');
    assert.equal(view.tracker.isPathIgnored(vscode.Uri.file(managedProtocol)), true);
    assert.equal(await vscode.commands.executeCommand('diffTracker._testOriginalContent', managedProtocol), undefined);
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
