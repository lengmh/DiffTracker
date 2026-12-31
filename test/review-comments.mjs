import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    agentInstructions, commentsDirectory, initializeProject, isManagedProject, protocol, verifyProject
} from '../out/agentIntegration.js';
import { planInstructions, recheckInstructions } from '../out/agentInstructions.js';
import { captureAnchor, locateAnchor, ReviewCommentStore, sourcePath } from '../out/reviewCommentStore.js';

const text = '\\section{背景}\r\n新的🔎研究目标\r\n下一行';
const anchor = captureAnchor(text, text.indexOf('研究'), text.indexOf('\r\n下一行'));

async function fixture(t) {
    const root = await mkdtemp(path.join(tmpdir(), 'review-comments-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 5 : 0, retryDelay: 250 }));
    const directory = path.join(root, 'comments');
    const store = new ReviewCommentStore(directory);
    const create = (body = '请具体说明') => store.create(root, '章节/一.tex', anchor, body);
    const write = (file, data) => writeFile(path.join(directory, file), JSON.stringify(data));
    return { root, directory, store, write, create };
}

const clean = () => false;
const linkType = process.platform === 'win32' ? 'junction' : 'dir';

function git(root, ...args) {
    // An inherited worktree or index must never redirect a fixture's writes.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, env }).trim();
}

test('private comments need no project files and project writes require explicit initialization', async t => {
    const { root: sandbox, store: privateStore, directory } = await fixture(t);
    const root = path.join(sandbox, 'workspace');
    await mkdir(root);
    const record = await privateStore.create(root, 'chapter.tex', anchor, 'private');
    assert.deepEqual(await readdir(directory), [`${record.id}.json`]);
    assert.deepEqual((await privateStore.load()).records, [record]);
    const project = ReviewCommentStore.forProject(root);
    assert.deepEqual(await project.load(), { records: [], errors: [] });
    assert.equal(isManagedProject(root), false);
    await assert.rejects(verifyProject(root), /not initialized/);
    await assert.rejects(project.create(root, 'chapter.tex', anchor, 'not enabled'), /not initialized/);
    assert.deepEqual(await readdir(root), []);
});

test('project storage is idempotent, Git-ignored and independent of root and editor configuration', async t => {
    const { root } = await fixture(t);
    git(root, 'init', '-q');
    const ignore = path.join(root, '.gitignore');
    const editor = path.join(root, '.vscode', '.gitignore');
    const original = '# my rules\r\n.vscode/.difftracker/\r\n!.difftracker/\r\n!.difftracker/comments/*.json';
    await mkdir(path.dirname(editor));
    await writeFile(ignore, original);
    await writeFile(editor, '*.bak\n');
    const [id, second] = await Promise.all([initializeProject(root), initializeProject(root)]);
    assert.equal(second, id);
    assert.equal(await verifyProject(root, id), id);
    await assert.rejects(verifyProject(root, 'unrelated'), /identity/);
    assert.equal(isManagedProject(root), true);
    const dir = path.join(root, '.difftracker');
    assert.deepEqual((await readdir(dir)).sort(), ['.gitignore', 'README.md', 'comments', 'manifest.json']);
    const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.id, id);
    assert.equal(manifest.version, 1);
    assert.equal(await readFile(path.join(dir, '.gitignore'), 'utf8'), '*\n');
    assert.equal(await readFile(path.join(dir, 'README.md'), 'utf8'), protocol + '\n');
    const store = ReviewCommentStore.forProject(root, undefined, undefined, id);
    assert.equal(store.directory, path.join(dir, 'comments'));
    const a = await store.create(root, 'chapter.tex', anchor, 'please edit');
    const thread = `.difftracker/comments/${a.id}.json`;
    assert.equal(await initializeProject(root), id);
    assert.deepEqual((await store.load()).records, [a]);
    assert.equal(git(root, 'check-ignore', '--', thread), thread);
    assert.equal(git(root, 'ls-files', '--others', '--exclude-standard', '--', '.difftracker'), '');
    assert.equal(await readFile(ignore, 'utf8'), original);
    assert.equal(await readFile(editor, 'utf8'), '*.bak\n');
    assert.deepEqual(await readdir(path.dirname(editor)), ['.gitignore']);
    await assert.rejects(fs.stat(path.join(root, 'AGENTS.md')), { code: 'ENOENT' });
    await writeFile(path.join(store.directory, a.replyFile), JSON.stringify({ status: 'review', body: 'done' }));
    const result = await ReviewCommentStore.forProject(root).load();
    assert.equal(result.records.find(r => r.id === a.id).status, 'review');

    const saved = await readFile(path.join(root, thread));
    const files = (await readdir(store.directory)).sort();
    git(root, 'add', '-f', '--', thread);
    await assert.rejects(verifyProject(root, id), /tracks/);
    await assert.rejects(initializeProject(root), /tracks/);
    await assert.rejects(store.create(root, 'two.tex', anchor, 'not safe'), /tracks/);
    assert.deepEqual(await readFile(path.join(root, thread)), saved);
    assert.deepEqual((await readdir(store.directory)).sort(), files);
});

test('a nested workspace checks its enclosing index even when a nested repository hides tracked files', async t => {
    const { root } = await fixture(t);
    git(root, 'init', '-q');
    const nested = path.join(root, 'nested');
    await mkdir(nested);
    // Model a tracked file missing from disk: initialization must refuse before creating any directory.
    await writeFile(path.join(root, 'sample'), 'tracked');
    const blob = git(root, 'hash-object', '-w', 'sample');
    git(root, 'update-index', '--add', '--cacheinfo', `100644,${blob},nested/.difftracker/old.json`);
    await assert.rejects(initializeProject(nested), /tracks/);
    assert.deepEqual(await readdir(nested), []);
    git(nested, 'init', '-q');
    assert.equal(git(nested, 'ls-files', '--', '.difftracker'), '');
    await assert.rejects(initializeProject(nested), /tracks/);
    assert.deepEqual(await readdir(nested), ['.git']);
});

if (process.platform === 'win32') {
    test('Windows accepts native short paths but rejects a junction above the workspace', async t => {
        // TEMP may contain a real 8.3 alias. Never canonicalize it before the first access.
        const { root } = await fixture(t);
        const parent = path.join(root, 'original');
        const project = path.join(parent, 'workspace');
        await mkdir(project, { recursive: true });
        const id = await initializeProject(project);
        assert.equal(await verifyProject(await fs.realpath(project), id), id);
        const alias = path.join(root, 'ORIGI~42');
        await fs.symlink(parent, alias, 'junction');
        await assert.rejects(verifyProject(path.join(alias, 'workspace'), id), /without links/);
        assert.equal(await verifyProject(project, id), id);
    });
}

test('a project refuses unowned directories, unsaved configuration and linked storage', async t => {
    const { root } = await fixture(t);
    const dir = path.join(root, '.difftracker');
    const other = path.join(root, 'unrelated');
    await mkdir(other);
    await assert.rejects(initializeProject(root, file => file === path.join(dir, 'README.md')), /Save your changes/);
    await assert.rejects(fs.stat(dir), { code: 'ENOENT' });
    await fs.symlink(other, path.join(root, '.vscode'), linkType);
    await assert.rejects(ReviewCommentStore.previousProject(root).load(), /without links/);
    await fs.symlink(other, dir, linkType);
    const store = ReviewCommentStore.forProject(root);
    await assert.rejects(store.load(), /without links/);
    await assert.rejects(store.create(root, 'file', anchor, 'hello'), /without links/);
    await assert.rejects(initializeProject(root), /without links/);
    await fs.unlink(dir);
    await mkdir(commentsDirectory(root), { recursive: true });
    const old = path.join(commentsDirectory(root), 'C12345678.json');
    await writeFile(old, 'existing review');
    assert.equal(isManagedProject(root), false);
    await assert.rejects(initializeProject(root), /Unrecognized .difftracker directory/);
    assert.deepEqual(await readdir(dir), ['comments']);
    assert.equal(await readFile(old, 'utf8'), 'existing review');

    const managed = path.join(root, 'managed');
    await mkdir(managed);
    const id = await initializeProject(managed);
    assert.deepEqual(await readdir(managed), ['.difftracker']);
    await fs.rename(commentsDirectory(managed), path.join(managed, 'original'));
    await fs.symlink(other, commentsDirectory(managed), linkType);
    assert.equal(isManagedProject(managed), false);
    await assert.rejects(verifyProject(managed, id), /without links/);
    await assert.rejects(initializeProject(managed), /without links/);
    assert.deepEqual(await readdir(other), []);
});

test('instruction previews do not write files and preserve UTF-8, BOM and CRLF editor offsets', async t => {
    const { root } = await fixture(t);
    const file = path.join(root, 'AGENTS.md');
    const absent = await planInstructions(root, false, clean);
    assert.equal(absent.exists, false);
    assert.equal(absent.after, agentInstructions + '\n');
    assert.match(absent.after, /\.difftracker\/README\.md/);
    await recheckInstructions(absent, false, clean);
    assert.deepEqual(await readdir(root), []);
    const before = '# 项目规则\r\n请保留🔎';
    await writeFile(file, '\uFEFF' + before);
    await assert.rejects(recheckInstructions(absent, false, clean), /changed during preview/);
    const plan = await planInstructions(root, false, clean);
    const block = agentInstructions.replace(/\n/g, '\r\n');
    assert.equal(plan.file, file);
    assert.equal(plan.before, before);
    assert.equal(plan.after, before + '\r\n\r\n' + block + '\r\n');
    assert.equal(plan.before.slice(0, plan.start) + plan.replacement + plan.before.slice(plan.end), plan.after);
    await recheckInstructions(plan, false, clean);
    assert.equal(await readFile(file, 'utf8'), '\uFEFF' + before);
    await assert.rejects(recheckInstructions(plan, false, name => name === file), /Save your changes/);
    await writeFile(file, '\uFEFF' + before + ' external');
    await assert.rejects(recheckInstructions(plan, false, clean), /changed during preview/);
    assert.equal(await readFile(file, 'utf8'), '\uFEFF' + before + ' external');
    await writeFile(file, '\uFEFF' + plan.after);
    assert.equal((await planInstructions(root, false, clean)).after, plan.after);
});

test('known instruction blocks can be updated and removed without touching surrounding rules', async t => {
    const { root } = await fixture(t);
    const file = path.join(root, 'AGENTS.md');
    const before = 'Keep `.vscode/.difftracker/comments/`\r\n';
    const after = 'Keep my instructions\r\n';
    // Frozen pre-manifest block; the compatibility check must not depend on the new wording.
    const legacy = `<!-- difftracker:begin -->
## DiffTracker review comments

When a request concerns review comments, read \`.difftracker/README.md\` and follow its protocol. Put questions, discussion, execution results and verification details in the matching comment replies. Execute requested changes only after the user confirms the comments have been reviewed. Ask in a comment if anything is unclear.
<!-- difftracker:end -->`;
    const current = before + agentInstructions.replace(/\n/g, '\r\n') + '\r\n' + after;
    for (const block of [legacy, legacy.replace('.difftracker/README.md', '.vscode/.difftracker/README.md')]) {
        const original = before + block.replace(/\r?\n/g, '\r\n') + '\r\n' + after;
        await writeFile(file, original);
        const update = await planInstructions(root, false, clean);
        assert.equal(update.after, current);
        await recheckInstructions(update, false, clean);
        assert.equal((await planInstructions(root, true, clean)).after, before + after);
        assert.equal(await readFile(file, 'utf8'), original);
    }
    await writeFile(file, current);
    const remove = await planInstructions(root, true, clean);
    await recheckInstructions(remove, true, clean);
    assert.equal(remove.after, before + after);
    assert.equal(await readFile(file, 'utf8'), current);
});

test('instruction previews refuse dirty, linked, non-UTF-8, unknown and incomplete instructions', async t => {
    const { root } = await fixture(t);
    const file = path.join(root, 'AGENTS.md');
    await writeFile(file, 'my instructions');
    await assert.rejects(planInstructions(root, false, name => name === file), /Save your changes/);
    const alias = path.join(root, 'alias');
    await fs.link(file, alias);
    await assert.rejects(planInstructions(root, false, clean), /without links/);
    assert.equal(await readFile(alias, 'utf8'), 'my instructions');
    await fs.unlink(alias);
    await writeFile(file, Buffer.from([0xff, 0xfe, 0x00]));
    await assert.rejects(planInstructions(root, false, clean), /UTF-8/);
    const begin = '<!-- difftracker:begin -->';
    const end = '<!-- difftracker:end -->';
    for (const content of [begin, end, end + begin, agentInstructions + '\n' + agentInstructions, `${begin}\ncustom\n${end}`]) {
        await writeFile(file, content);
        for (const remove of [false, true]) {
            await assert.rejects(planInstructions(root, remove, clean), /Incomplete|edited/);
        }
        assert.equal(await readFile(file, 'utf8'), content);
    }
});

test('legacy import keeps a backup and rejects stale, pending or cross-project records', async t => {
    const { root, store, create, write, directory } = await fixture(t);
    const id = await initializeProject(root);
    const local = ReviewCommentStore.forProject(root, undefined, undefined, id);
    const other = ReviewCommentStore.forProject(path.join(root, 'elsewhere'));
    const a = await create();
    await assert.rejects(other.importLegacy(store, a), /workspace folder/);
    await write(a.replyFile, { status: 'discuss', body: 'what?' });
    await assert.rejects(local.importLegacy(store, a), /pending/);
    const imported = (await store.load()).records[0];
    assert.equal(imported.status, 'discuss');
    const latest = (await store.load()).records[0];
    await assert.rejects(local.importLegacy(store, a), /changed/);
    await local.importLegacy(store, latest);
    assert.deepEqual((await local.load()).records, [latest]);
    assert.deepEqual((await store.load()).records, []);
    const backup = (await readdir(directory)).find(name => name.endsWith('.bak'));
    assert.deepEqual(JSON.parse(await readFile(path.join(directory, backup), 'utf8')), latest);
    await local.delete(latest);
    assert.deepEqual((await store.load()).records, []);
    assert.deepEqual((await local.load()).records, []);
});

test('project stores isolate threads and reject a redirect inside the revision lock', async t => {
    const { root, create } = await fixture(t);
    const a = await create();
    const id = await initializeProject(root);
    const local = ReviewCommentStore.forProject(root, undefined, undefined, id);
    const other = path.join(root, 'other');
    await mkdir(other);
    const file = path.join(local.directory, `${a.id}.json`);
    await writeFile(file, JSON.stringify({ ...a, root: other }));
    assert.deepEqual(await local.load(), { records: [], errors: [`${a.id}.json`] });
    await assert.rejects(local.create(other, 'file', anchor, 'text'), /workspace folder/);
    await writeFile(file, JSON.stringify(a));
    const locks = path.join(local.directory, `.${a.id}.1.locks`);
    await fs.symlink(other, locks, linkType);
    await assert.rejects(local.reply(a, 'pending'), /without links/);
    assert.deepEqual(await readdir(other), []);
});

test('one-based UTF-16 coordinates, CRLF, Unicode and moved or missing quotes', () => {
    assert.equal(anchor.startLine, 2);
    assert.equal(anchor.startColumn, 5);
    assert.equal(anchor.originalText, '研究目标');
    assert.equal(locateAnchor('前言\n' + text, anchor), text.indexOf('研究') + 3);
    assert.equal(locateAnchor('全部重写', anchor), undefined);
    assert.equal(locateAnchor(text + text, anchor), undefined);
    assert.equal(locateAnchor('研究目标\n' + text, anchor), text.indexOf('研究') + 5);
    assert.throws(() => captureAnchor(text, 1, 1));
});

test('unchanged repeated selections use their captured position; ambiguous edits detach', () => {
    const repeated = '相同\n'.repeat(100);
    const a = captureAnchor(repeated, 150, 152);
    assert.equal(locateAnchor(repeated, a), 150);
    assert.equal(locateAnchor('新增\n' + repeated, a), undefined);
    const duplicate = 'A abc B abc';
    assert.equal(locateAnchor('A abc', captureAnchor(duplicate, 8, 11)), undefined);
});

test('multiple threads, import once across restarts, discuss, reply, review and manual resolution', async t => {
    const { store, directory, create, write } = await fixture(t);
    const a = await create(), b = await create('第二条');
    await write(a.replyFile, { status: 'discuss', body: '是否需要举例？' });
    await assert.rejects(store.setResolved(a, true), /pending/);
    await write(b.replyFile, { status: 'review', body: '已修改' });
    const { records, errors } = await store.load();
    assert.deepEqual(errors, []);
    const first = records.find(r => r.id === a.id);
    assert.equal(first.status, 'discuss');
    assert.equal(records.find(r => r.id === b.id).status, 'review');
    assert.equal(first.replyFile, undefined);
    const next = await store.reply(first, '需要');
    assert.equal(next.status, 'reopened');
    assert.notEqual(next.replyFile, a.replyFile);
    await write(next.replyFile, { status: 'review', body: '已补充' });
    await store.load();
    const restored = (await new ReviewCommentStore(directory).load()).records.find(r => r.id === a.id);
    assert.deepEqual(restored.messages.map(m => m.body), ['请具体说明', '是否需要举例？', '需要', '已补充']);
    const resolved = await store.setResolved(restored, true);
    assert.equal(resolved.replyFile, undefined);
    await write(a.replyFile, { status: 'discuss', body: 'stale' });
    assert.equal((await store.load()).records.find(r => r.id === a.id).status, 'resolved');
    const reopened = await store.setResolved(resolved, false);
    const reattached = await store.reattach(reopened, captureAnchor('修改后', 0, 3));
    assert.equal(reattached.anchor.originalText, '修改后');
    assert.deepEqual(reattached.messages, restored.messages);
    assert.notEqual(reattached.replyFile, reopened.replyFile);
});

test('long workspace storage paths support reply import, inline edits and lock cleanup', async t => {
    const { root } = await fixture(t);
    const storage = path.join(root, 'workspaceStorage');
    const directory = path.join(storage, 'w'.repeat(Math.max(1, 220 - storage.length)), 'comments');
    const store = new ReviewCommentStore(directory);
    const first = await store.create(root, '章节/一.tex', anchor, '请补充');
    await writeFile(path.join(directory, first.replyFile), JSON.stringify({ status: 'review', body: '已补充' }));
    const { records, errors } = await store.load();
    assert.deepEqual(errors, []);
    assert.equal(records[0].messages[1].body, '已补充');
    await assert.rejects(store.edit(first, 0, '旧草稿'), /changed/);
    const edited = await store.edit(records[0], 0, '补充数据');
    assert.equal(edited.messages[1].body, '已补充');
    assert.deepEqual(await store.load(), { records: [JSON.parse(JSON.stringify(edited))], errors: [] });
    assert.ok(!(await readdir(directory)).some(name => name.endsWith('.locks')));
    await store.delete(edited);
    assert.deepEqual(await readdir(directory), []);
});

test('editing preserves the anchor, replies and status and invalidates previous reply targets', async t => {
    const { store, directory, create, write } = await fixture(t);
    const a = await create();
    assert.equal(await store.edit(a, 0, ' 请具体说明 '), a);
    const edited = await store.edit(a, 0, '第一行\n第二行');
    assert.equal(edited.revision, a.revision + 1);
    assert.equal(edited.status, 'open');
    assert.notEqual(edited.replyFile, a.replyFile);
    assert.equal(a.messages[0].body, '请具体说明');
    await assert.rejects(store.edit(a, 0, 'stale'), /changed/);
    await write(a.replyFile, { status: 'review', body: '旧版回复' });
    await write(edited.replyFile, { status: 'discuss', body: '举例？' });
    await assert.rejects(store.edit(edited, 0, 'conflict'), /pending/);
    await assert.rejects(store.edit(edited, 0, edited.messages[0].body), /pending/);
    const discussion = (await store.load()).records[0];
    await assert.rejects(store.edit(discussion, 1, '替换 Agent'), /own comments/);
    await assert.rejects(store.edit(discussion, -1, 'bad index'), /own comments/);
    await assert.rejects(store.edit(discussion, 0, ' '), /16,000/);
    await assert.rejects(store.edit(discussion, 0, 'a'.repeat(16001)), /16,000/);
    const response = await store.reply(discussion, '是');
    const revised = await store.edit(response, 2, '请举例');
    assert.equal(revised.status, 'reopened');
    assert.notEqual(revised.replyFile, response.replyFile);
    const resolved = await store.setResolved(revised, true);
    await store.edit(resolved, 0, '修改后的批注');
    const current = (await new ReviewCommentStore(directory).load()).records[0];
    assert.equal(current.status, 'resolved');
    assert.equal(current.replyFile, undefined);
    assert.deepEqual(current.anchor, a.anchor);
    assert.deepEqual(current.messages.map(m => m.body), ['修改后的批注', '举例？', '请举例']);
});

test('a same-revision replacement invalidates changed and unchanged inline drafts', async t => {
    const { store, create, write } = await fixture(t);
    const original = await create();
    const replacement = { ...original, messages: [{ author: 'user', body: 'external update' }] };
    await write(`${original.id}.json`, replacement);
    await assert.rejects(store.edit(original, 0, 'stale edit'), /changed/);
    await assert.rejects(store.edit(original, 0, original.messages[0].body), /changed/);
    assert.deepEqual((await store.load()).records, [replacement]);
});

test('a replacement during the pending-reply check cannot be overwritten by a draft', async t => {
    const { store, directory, create, write } = await fixture(t);
    const record = await create();
    const replacement = { ...record, messages: [{ author: 'user', body: 'new conversation' }] };
    const target = path.join(directory, `${record.id}.json`);
    const stat = fs.lstat;
    let replaced = false;
    fs.lstat = async (name, ...args) => {
        if (!replaced && name === path.join(directory, record.replyFile)) {
            await write('new-thread.tmp', replacement);
            await fs.rename(path.join(directory, 'new-thread.tmp'), target);
            replaced = true;
        }
        return stat(name, ...args);
    };
    try {
        await assert.rejects(store.edit(record, 0, 'obsolete draft'), /changed/);
        assert.equal(replaced, true);
        assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), replacement);
    } finally { fs.lstat = stat; }
});

test('stale actions and concurrent updates cannot replace a newer conversation', async t => {
    const { store, create } = await fixture(t);
    const a = await create();
    const results = await Promise.allSettled([store.reply(a, 'first'), store.reply(a, 'second')]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    await assert.rejects(store.setResolved(a, true), /changed/);
    assert.equal((await store.load()).records[0].messages.length, 2);
});

test('deleting a resolved thread removes its reply history only and late replies cannot restore it', async t => {
    const { store, directory, create, write } = await fixture(t);
    const a = await create(), b = await create('保留');
    await write(a.replyFile, { status: 'discuss', body: '举例？' });
    const first = (await store.load()).records.find(r => r.id === a.id);
    const next = await store.reply(first, '是');
    await write(next.replyFile, { status: 'review', body: '已补充' });
    const reviewed = (await store.load()).records.find(r => r.id === a.id);
    const resolved = await store.setResolved(reviewed, true);
    const unrelated = `${a.id}.1.reply.json.bak`;
    await write(unrelated, {});
    await write(b.replyFile, { status: 'review', body: '保留回复' });
    await store.delete(resolved);
    assert.deepEqual((await readdir(directory)).sort(), [unrelated, `${b.id}.json`, b.replyFile].sort());
    await write(next.replyFile, { status: 'review', body: 'late' });
    const result = await new ReviewCommentStore(directory).load();
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.records.map(r => r.id), [b.id]);
    assert.equal(result.records[0].messages[1].body, '保留回复');
});

async function deletionFixture(t) {
    const { directory, create, store, write } = await fixture(t);
    const thread = await create();
    await write(thread.replyFile, { inReplyTo: thread.requestHash, kind: 'proposal', status: 'review', body: 'Plan' });
    const proposal = await store.importReply(thread);
    const current = await store.confirmProposal(proposal);
    await write(proposal.resultFile, { inReplyTo: proposal.requestHash, kind: 'result', status: 'review', body: 'late result' });
    const file = path.join(directory, thread.id + '.json');
    const history = [thread.replyFile, proposal.resultFile].map(name => path.join(directory, name));
    const snapshot = () => Promise.all([file, ...history].map(name => readFile(name)));
    return { directory, current, write, store, file, history, snapshot };
}

for (const reason of ['pending', 'ownership', 'replacement']) {
    test(`delete keeps all history when interrupted under the lock: ${reason}`, async t => {
        const { directory, current, write, snapshot } = await deletionFixture(t);
        const before = await snapshot();
        const reply = { inReplyTo: current.requestHash, kind: 'result', status: 'review', body: 'new reply' };
        let changed = false;
        const guarded = new ReviewCommentStore(directory, undefined, undefined, async () => {
            if (changed && reason === 'ownership') { throw new Error('ownership changed'); }
        });
        const list = fs.readdir;
        fs.readdir = async (name, ...args) => {
            const entries = await list(name, ...args);
            if (name === directory && !changed) {
                changed = true;
                if (reason === 'pending') { await write(current.replyFile, reply); }
                if (reason === 'replacement') {
                    const replacement = { ...current, messages: [{ author: 'user', body: 'replacement' }] };
                    await write(current.id + '.json', replacement);
                    before[0] = Buffer.from(JSON.stringify(replacement));
                }
            }
            return entries;
        };
        try {
            const expected = { pending: /reply is pending/, ownership: /ownership changed/, replacement: /conversation changed/ };
            await assert.rejects(guarded.delete(current), expected[reason]);
        } finally { fs.readdir = list; }
        assert.deepEqual(await snapshot(), before);
        if (reason === 'pending') {
            assert.deepEqual(JSON.parse(await readFile(path.join(directory, current.replyFile), 'utf8')), reply);
        }
    });
}

test('delete refuses dirty history or a directory in a historical reply slot before changing anything', async t => {
    const { root } = await fixture(t);
    const id = await initializeProject(root);
    let dirty;
    const store = ReviewCommentStore.forProject(root, undefined, file => file === dirty, id);
    const thread = await store.create(root, 'chapter.tex', anchor, 'Request');
    const reply = path.join(store.directory, thread.replyFile);
    const bytes = JSON.stringify({ status: 'review', body: 'Reply' });
    await writeFile(reply, bytes);
    const record = await store.importReply(thread);
    dirty = reply;
    await assert.rejects(store.delete(record), /Save your changes/);
    dirty = undefined;
    await mkdir(path.join(store.directory, thread.id + '.1.result.json'));
    await assert.rejects(store.delete(record), /Invalid comment file/);
    assert.deepEqual(await store.load(false), { records: [record], errors: [] });
    assert.equal(await readFile(reply, 'utf8'), bytes);
});

test('a failed comment unlink keeps both prior replies and unimported results for retry', async t => {
    const { current, store, file, snapshot } = await deletionFixture(t);
    const before = await snapshot();
    const unlink = fs.unlink;
    fs.unlink = async name => {
        if (name === file) { throw Object.assign(new Error('delete denied'), { code: 'EPERM' }); }
        return unlink(name);
    };
    try { await assert.rejects(store.delete(current), { code: 'EPERM' }); }
    finally { fs.unlink = unlink; }
    assert.deepEqual(await snapshot(), before);
    await store.delete(current);
    assert.deepEqual(await readdir(store.directory), []);
});

test('cleanup and notification errors cannot undo deletion or lose a reply arriving at commit', async t => {
    const { directory, current, file, history, write } = await deletionFixture(t);
    const notices = [];
    const store = new ReviewCommentStore(directory, (name, change) => {
        notices.push({ name, change });
        throw new Error('notification unavailable');
    });
    const reply = { inReplyTo: current.requestHash, kind: 'result', status: 'review', body: 'last reply' };
    const original = await readFile(history[0]);
    const unlink = fs.unlink;
    fs.unlink = async name => {
        if (name === file) { await write(current.replyFile, reply); }
        if (name === history[0]) { throw Object.assign(new Error('cleanup denied'), { code: 'EACCES' }); }
        return unlink(name);
    };
    let retained;
    try { retained = await store.delete(current); }
    finally { fs.unlink = unlink; }
    assert.deepEqual(retained, [path.basename(history[0])]);
    assert.deepEqual(notices, [{ name: current.replyFile, change: 'deleted' }]);
    assert.deepEqual((await readdir(directory)).sort(), [path.basename(history[0]), current.replyFile].sort());
    assert.deepEqual(await readFile(history[0]), original);
    assert.deepEqual(JSON.parse(await readFile(path.join(directory, current.replyFile), 'utf8')), reply);
    assert.deepEqual(await store.load(), { records: [], errors: [] });
});

test('delete refuses invalid IDs, stale confirmations, competing writes and unread agent replies', async t => {
    const { store, directory, create, write } = await fixture(t);
    const a = await create();
    await assert.rejects(store.delete({ ...a, id: '../invalid', replyFile: '../invalid.1.reply.json' }), /Invalid comment/);
    const next = await store.reply(a, '新回复');
    await assert.rejects(store.delete(a), /changed/);
    await write(next.replyFile, { status: 'review', body: '请检查' });
    await assert.rejects(store.delete(next), /pending/);
    const { records: [reviewed] } = await store.load();
    assert.equal(reviewed.messages[2].body, '请检查');
    const threadPath = path.join(directory, `${a.id}.json`);
    const before = await readFile(threadPath, 'utf8');
    await assert.rejects(store.delete(next), /changed/);
    assert.equal(await readFile(threadPath, 'utf8'), before);
    assert.deepEqual((await readdir(directory)).sort(), [`${a.id}.json`, next.replyFile].sort());
});

for (const scenario of process.platform === 'win32'
    ? ['transient', 'persistent', 'changed', 'reply', 'other-error'] : ['persistent']) {
    test(`comment replacement handles Windows sharing errors safely: ${scenario}`, async t => {
        const { store, directory, create, write } = await fixture(t);
        const record = await create();
        const file = `${record.id}.json`;
        const target = path.join(directory, file);
        const external = { ...record, revision: 2, status: 'resolved' };
        delete external.replyFile;
        const reply = { status: 'review', body: 'arrived during replacement' };
        const rename = fs.rename;
        let attempts = 0;
        fs.rename = async (from, to) => {
            if (to !== target) { return rename(from, to); }
            attempts++;
            if (attempts === 1 && scenario === 'changed') { await write(file, external); }
            if (attempts === 1 && scenario === 'reply') { await write(record.replyFile, reply); }
            if (attempts > 1 && scenario !== 'persistent') { return rename(from, to); }
            throw Object.assign(new Error('replacement denied'), { code: scenario === 'other-error' ? 'EIO' : 'EPERM' });
        };
        try {
            const update = store.reply(record, 'one new message');
            if (scenario === 'transient') {
                const saved = await update;
                assert.equal(attempts, 2);
                assert.equal(saved.revision, 2);
                assert.deepEqual(saved.messages.map(message => message.body), ['请具体说明', 'one new message']);
                assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), saved);
                return;
            }
            if (scenario === 'changed') { await assert.rejects(update, /conversation changed/); }
            else if (scenario === 'reply') {
                await assert.rejects(update, /reply is pending/);
                assert.deepEqual(JSON.parse(await readFile(path.join(directory, record.replyFile), 'utf8')), reply);
            } else { await assert.rejects(update, { code: scenario === 'other-error' ? 'EIO' : 'EPERM' }); }
            if (scenario === 'persistent' && process.platform === 'win32') {
                assert.ok(attempts > 1 && attempts <= 5);
            } else { assert.equal(attempts, 1); }
            const expected = scenario === 'changed' ? external : record;
            assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), expected);
        } finally { fs.rename = rename; }
    });
}

const storeModule = fileURLToPath(new URL('../out/reviewCommentStore.js', import.meta.url));
const writer = `
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const [modulePath, directory, timing, id] = process.argv.slice(1);
    const rename = fs.rename;
    fs.rename = async (from, to) => {
        if (timing === 'late-reply') {
            const current = JSON.parse(await fs.readFile(to, 'utf8'));
            await fs.writeFile(path.join(directory, current.replyFile),
                JSON.stringify({ status: 'review', body: 'completed just before commit' }), { flag: 'wx' });
        } else {
            if (timing === 'after') { await rename(from, to); }
            await new Promise(resolve => { process.once('message', resolve); process.send('paused'); });
            if (timing === 'after') { return; }
        }
        await rename(from, to);
    };
    const { ReviewCommentStore } = require(modulePath);
    const store = new ReviewCommentStore(directory, file => process.send({ late: file }));
    (async () => {
        const { records } = await store.load();
        await store.reply(records.find(record => record.id === id), 'from child host');
        process.disconnect();
    })().catch(error => { console.error(error); process.exitCode = 1; process.disconnect(); });
`;

function startWriter(t, directory, id, timing) {
    const child = spawn(process.execPath, ['--input-type=commonjs', '-e', writer, storeModule, directory, timing, id],
        { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exit = once(child, 'exit');
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); }
        await exit;
    });
    const message = Promise.race([
        once(child, 'message').then(([value]) => value),
        exit.then(([code, signal]) => { throw new Error(`Child exited before checkpoint: ${code}/${signal}`); })
    ]);
    return { child, message, exit };
}

test('an interrupted update leaves the saved comment and pending agent reply recoverable',
    { timeout: 10_000 }, async t => {
        const { directory, create, write } = await fixture(t);
        const record = await create();
        const thread = path.join(directory, `${record.id}.json`);
        const active = startWriter(t, directory, record.id, 'before');
        assert.equal(await active.message, 'paused');
        const other = new ReviewCommentStore(directory);
        await assert.rejects(other.setResolved(record, true), /Another extension host/);
        await write(record.replyFile, { status: 'review', body: 'agent work survives' });
        assert.deepEqual(JSON.parse(await readFile(thread, 'utf8')), record);
        assert.equal(active.child.kill('SIGKILL'), true);
        await active.exit;

        const attempts = await Promise.all([other.load(), new ReviewCommentStore(directory).load()]);
        assert.equal(attempts.filter(result => result.records[0]?.status === 'review').length >= 1, true);
        const { records: [restored], errors } = await new ReviewCommentStore(directory).load();
        assert.deepEqual(errors, []);
        assert.equal(restored.revision, 2);
        assert.deepEqual(restored.messages.map(m => m.body), ['请具体说明', 'agent work survives']);
        assert.equal((await other.setResolved(restored, true)).status, 'resolved');
    });

test('a crash after replacing the saved record cannot roll it back or block the next revision',
    { timeout: 10_000 }, async t => {
        const { directory, create, write } = await fixture(t);
        const record = await create();
        const previousTmp = `${record.id}.json.tmp`;
        await write(previousTmp, { ignoredLegacyStaging: true });
        const active = startWriter(t, directory, record.id, 'after');
        assert.equal(await active.message, 'paused');
        assert.equal(active.child.kill('SIGKILL'), true);
        await active.exit;
        const store = new ReviewCommentStore(directory);
        const { records: [restored], errors } = await store.load();
        assert.deepEqual(errors, []);
        assert.equal(restored.revision, 2);
        assert.deepEqual(restored.messages.map(m => m.body), ['请具体说明', 'from child host']);
        await assert.rejects(store.delete(record), /changed/);
        await store.delete(restored);
        assert.deepEqual((await store.load()).records, []);
        assert.deepEqual(JSON.parse(await readFile(path.join(directory, previousTmp), 'utf8')), { ignoredLegacyStaging: true });
    });

test('delete clears older and current abandoned staging but keeps unrelated threads', async t => {
    const { directory, create, store } = await fixture(t);
    const first = await create();
    const record = await store.setResolved(first, true);
    const other = await create('unrelated');
    for (const id of [record.id, other.id]) {
        for (const revision of [1, 2]) {
            const abandoned = path.join(directory, `.${id}.${revision}.locks`, 'writer-abandoned');
            await mkdir(abandoned, { recursive: true });
            await writeFile(path.join(abandoned, 'thread.json'), 'abandoned private text');
        }
    }

    await store.delete(record);
    const names = await readdir(directory);
    assert.ok(names.every(name => !name.includes(record.id)));
    assert.ok(names.includes(`.${other.id}.1.locks`));
    assert.deepEqual((await store.load()).records.map(entry => entry.id), [other.id]);
});

test('a reply at the last write boundary is preserved and reported, not silently imported',
    { timeout: 10_000 }, async t => {
        const { directory, create, store } = await fixture(t);
        const record = await create();
        const active = startWriter(t, directory, record.id, 'late-reply');
        assert.deepEqual(await active.message, { late: record.replyFile });
        assert.deepEqual(await active.exit, [0, null]);
        const { records: [updated], errors } = await store.load();
        assert.deepEqual(errors, []);
        assert.equal(updated.revision, 2);
        assert.equal(updated.messages.length, 2);
        assert.equal(JSON.parse(await readFile(path.join(directory, record.replyFile), 'utf8')).body,
            'completed just before commit');
    });

test('invalid reply, attempted agent resolution and corrupt thread do not affect valid records', async t => {
    const { directory, store, create, write } = await fixture(t);
    const a = await create(), b = await create();
    await write(a.replyFile, { status: 'resolved', body: 'not allowed' });
    await write(b.replyFile, { status: 'review', body: ' ' });
    await write('C12345678.json', { id: '../outside' });
    const result = await store.load();
    assert.equal(result.errors.length, 3);
    assert.deepEqual(result.records.map(r => r.status), ['open', 'open']);
    const original = await readFile(path.join(directory, `${a.id}.json`), 'utf8');
    assert.deepEqual(JSON.parse(original), a);
    await write(a.replyFile, { status: 'review', body: 'fixed' });
    assert.equal((await store.load()).records.find(r => r.id === a.id).status, 'review');
});

test('reject out-of-root paths, invalid IDs, redirected reply files and oversized selections', async t => {
    const { store, create, root, write } = await fixture(t);
    const a = await create();
    assert.equal(sourcePath(a, []), undefined);
    assert.equal(sourcePath(a, [root]), path.join(root, '章节', '一.tex'));
    for (const file of ['/outside', '../outside', 'a/../b', 'C:\\out', '..\\x', '.git/config']) {
        assert.equal(sourcePath({ ...a, file }, [root]), undefined);
    }
    await write(`${a.id}.json`, { ...a, replyFile: '../other.json' });
    assert.equal((await store.load()).records.length, 0);
    await assert.rejects(store.reply({ ...a, id: '../invalid' }, 'no'));
    assert.throws(() => captureAnchor('a'.repeat(32001), 0, 32001));
    await assert.rejects(create(' '));
});

test('discussion, clarification, proposal and execution result survive separate refreshes', async t => {
    const { store, directory, create, write } = await fixture(t);
    const thread = await create();
    await write(thread.replyFile, { inReplyTo: thread.requestHash, kind: 'question', status: 'discuss', body: 'Which example?' });
    assert.deepEqual((await store.load(false)).records, [thread]);
    const question = await store.importReply(thread);
    assert.equal(question.status, 'discuss');
    assert.equal(question.messages.at(-1).kind, 'question');
    const request = await store.reply(question, 'Only the first one.');
    await write(request.replyFile, { inReplyTo: request.requestHash, kind: 'proposal', status: 'review', body: 'Change the first example.' });
    const proposal = (await new ReviewCommentStore(directory).load()).records[0];
    assert.equal(proposal.resultFile, `${thread.id}.4.result.json`);
    assert.equal(proposal.replyFile, undefined);
    await write(proposal.resultFile, { inReplyTo: proposal.requestHash, kind: 'result', status: 'review', body: 'Changed and verified.' });
    await assert.rejects(store.confirmProposal(proposal), /pending/);
    await assert.rejects(store.delete(proposal), /pending/);
    const result = (await new ReviewCommentStore(directory).load()).records[0];
    assert.equal(result.status, 'review');
    assert.equal(result.resultFile, undefined);
    assert.equal(result.replyFile, undefined);
    assert.deepEqual(result.messages.map(m => m.kind), [undefined, 'question', undefined, 'proposal', 'result']);
    assert.deepEqual(await store.load(), { records: [result], errors: [] });
    await assert.rejects(store.importReply(proposal), /changed/);
    await assert.rejects(store.confirmProposal(result), /unmodified proposal/);
    await store.delete(await store.setResolved(result, true));
    assert.deepEqual(await readdir(directory), []);
});

test('confirming a proposal rotates the result slot and does not execute or resolve it', async t => {
    const { store, create, write } = await fixture(t);
    const thread = await create();
    await write(thread.replyFile, { inReplyTo: thread.requestHash, kind: 'proposal', status: 'review', body: 'Plan' });
    const proposal = await store.importReply(thread);
    const approved = await store.confirmProposal(proposal);
    assert.equal(approved.status, 'reopened');
    assert.equal(approved.messages.at(-1).confirmedProposal, proposal.revision);
    assert.equal(approved.replyFile, `${thread.id}.3.reply.json`);
    assert.equal(approved.resultFile, undefined);
    await write(proposal.resultFile, { inReplyTo: proposal.requestHash, kind: 'result', status: 'review', body: 'late' });
    await assert.rejects(store.confirmProposal(proposal), /changed/);
    assert.deepEqual(await store.load(), { records: [approved], errors: [] });
    await write(approved.replyFile, { inReplyTo: approved.requestHash, kind: 'result', status: 'review', body: 'Checks passed' });
    const done = (await store.load()).records[0];
    assert.equal(done.messages.length, 4);
    assert.equal(done.messages.at(-1).body, 'Checks passed');
    assert.equal(done.status, 'review');
    assert.equal(done.resultFile, undefined);
});

test('an edit, relocation, reply or manual resolution invalidates prior approval and result slots', async t => {
    const { store, create, write } = await fixture(t);
    for (const change of [p => store.edit(p, 0, 'new request'), p => store.reattach(p, captureAnchor('new', 0, 3)),
        p => store.reply(p, 'not yet'), p => store.setResolved(p, true)]) {
        const thread = await create();
        await write(thread.replyFile, { inReplyTo: thread.requestHash, kind: 'proposal', status: 'review', body: 'Plan' });
        const proposal = await store.importReply(thread);
        const changed = await change(proposal);
        assert.equal(changed.resultFile, undefined);
        await write(proposal.resultFile, { inReplyTo: proposal.requestHash, kind: 'result', status: 'review', body: 'late' });
        assert.deepEqual(await store.load(), { records: [changed], errors: [] });
        await store.delete(changed);
    }
});

test('typed replies cannot forge a result, resolution or filename, or overwrite another revision', async t => {
    const { store, create, write } = await fixture(t);
    const thread = await create();
    for (const inReplyTo of [undefined, '0'.repeat(64)]) {
        await write(thread.replyFile, { inReplyTo, status: 'review', kind: 'proposal', body: 'Wrong snapshot' });
        assert.deepEqual(await store.load(), { records: [thread], errors: [thread.replyFile] });
    }
    for (const [kind, status] of [['question', 'review'], ['proposal', 'discuss'], ['result', 'review'],
        ['execute', 'review'], ['result', 'resolved'], ['question', 'open']]) {
        await write(thread.replyFile, { inReplyTo: thread.requestHash, kind, status, body: 'invalid' });
        assert.deepEqual(await store.load(), { records: [thread], errors: [thread.replyFile] });
    }
    await write(thread.replyFile, { inReplyTo: thread.requestHash, kind: 'proposal', status: 'review', body: 'Plan' });
    const proposal = await store.importReply(thread);
    for (const reply of [{ status: 'review' }, { kind: 'question', status: 'discuss' },
        { kind: 'proposal', status: 'review' }, { kind: 'result', status: 'resolved' }]) {
        await write(proposal.resultFile, { inReplyTo: proposal.requestHash, ...reply, body: 'invalid' });
        assert.deepEqual(await store.load(), { records: [proposal], errors: [proposal.resultFile] });
    }
    await write(`${thread.id}.json`, { ...proposal, resultFile: '../other.json' });
    assert.deepEqual(await store.load(), { records: [], errors: [`${thread.id}.json`] });
});

test('a result arriving during migration stays pending in its original location', async t => {
    const { root, store, create, write } = await fixture(t);
    const thread = await create();
    await write(thread.replyFile, { inReplyTo: thread.requestHash, kind: 'proposal', status: 'review', body: 'Plan' });
    const proposal = await store.importReply(thread);
    const id = await initializeProject(root);
    const target = ReviewCommentStore.forProject(root, undefined, undefined, id);
    await write(proposal.resultFile, { inReplyTo: proposal.requestHash, kind: 'result', status: 'review', body: 'Verified' });
    await assert.rejects(target.importLegacy(store, proposal), /pending/);
    assert.deepEqual(await target.load(), { records: [], errors: [] });
    assert.equal((await store.load()).records[0].messages.at(-1).body, 'Verified');
});

test('failed workspace backup leaves one owner; only a confirmed snapshot can resume', async t => {
    const { root, directory, store, create } = await fixture(t);
    const record = await create(), other = await create('not selected');
    const id = await initializeProject(root);
    const local = ReviewCommentStore.forProject(root, undefined, undefined, id);
    const source = path.join(directory, `${record.id}.json`);
    const target = path.join(local.directory, `${record.id}.json`);
    const journal = path.join(local.directory, `.${record.id}.migration`);
    const rename = fs.rename;
    fs.rename = async (from, to) => {
        if (from === source) { throw new Error('backup denied'); }
        return rename(from, to);
    };
    try { await assert.rejects(local.importLegacy(store, record), /backup denied/); }
    finally { fs.rename = rename; }

    const intent = await readFile(journal, 'utf8');
    assert.ok(!intent.includes(path.basename(root)) && !intent.includes(record.messages[0].body));
    await local.recoverMigrations(ReviewCommentStore.previousProject(root), () => true);
    await assert.rejects(local.recoverMigrations(store, () => false), /local confirmation/);
    const reassigned = ReviewCommentStore.forProject(root, undefined, undefined, id, undefined, async () => {
        throw new Error('source now belongs to another project');
    });
    await assert.rejects(reassigned.recoverMigrations(store, () => true), /another project/);
    assert.deepEqual(JSON.parse(await readFile(source, 'utf8')), record);
    await assert.rejects(fs.stat(target), { code: 'ENOENT' });

    const resume = () => local.recoverMigrations(store, current => JSON.stringify(current) === JSON.stringify(record));
    await resume();
    await resume();
    await local.importLegacy(store, record);
    assert.deepEqual((await store.load(false)).records, [other]);
    assert.deepEqual((await local.load(false)).records, [record]);
    await local.delete(record);
    await writeFile(journal, intent, { flag: 'wx' });
    await assert.rejects(resume(), /candidate|changed/);
    await assert.rejects(fs.stat(target), { code: 'ENOENT' });
    assert.deepEqual((await store.load(false)).records, [other]);
});

for (const point of ['backup', 'publication']) {
    test(`previous project migration survives host termination after ${point}`, { timeout: 10_000 }, async t => {
        const { root } = await fixture(t);
        await initializeProject(root);
        const previous = ReviewCommentStore.previousProject(root);
        const record = await new ReviewCommentStore(previous.directory).create(root, 'file', anchor, 'old layout');
        const local = ReviewCommentStore.forProject(root);
        const target = path.join(local.directory, `${record.id}.json`);
        const migrate = `
            const fs = require('node:fs/promises');
            const [modulePath, root, point, target] = process.argv.slice(1);
            const op = point === 'backup' ? 'rename' : 'link';
            const commit = fs[op];
            fs[op] = async (from, to) => {
                await commit(from, to);
                if (to.endsWith('.bak') || to === target) {
                    await new Promise(resolve => { process.once('message', resolve); process.send(point); });
                }
            };
            const { ReviewCommentStore: Store } = require(modulePath);
            const previous = Store.previousProject(root);
            previous.load(false).then(({ records }) => Store.forProject(root).importLegacy(previous, records[0]));
        `;
        const child = spawn(process.execPath, ['--input-type=commonjs', '-e', migrate, storeModule, root, point, target],
            { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true, timeout: 8_000 });
        const exit = once(child, 'exit');
        try {
            const [checkpoint] = await Promise.race([once(child, 'message'), exit]);
            assert.equal(checkpoint, point);
            assert.equal(child.kill('SIGKILL'), true);
        } finally { await exit; }
        await assert.rejects(fs.stat(path.join(previous.directory, `${record.id}.json`)), { code: 'ENOENT' });
        const resume = () => local.recoverMigrations(previous,
            current => JSON.stringify(current) === JSON.stringify(record));
        if (point === 'backup') {
            const reply = path.join(previous.directory, record.replyFile);
            await writeFile(reply, JSON.stringify({ status: 'review', body: 'late' }));
            await assert.rejects(resume(), /pending/);
            await assert.rejects(fs.stat(target), { code: 'ENOENT' });
            await fs.rename(reply, `${reply}.held`);
        } else {
            assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), record);
            await assert.rejects(local.delete(record), /Another extension host/);
        }
        await resume();
        assert.deepEqual((await local.load(false)).records, [record]);
        await local.delete(record);
        assert.deepEqual(await readdir(local.directory), []);
    });
}

test('a concurrent project writer wins without losing the retired legacy snapshot', async t => {
    const { root, directory, store, create } = await fixture(t);
    const record = await create();
    const rival = { ...record, messages: [{ author: 'user', body: 'concurrent edit' }] };
    await initializeProject(root);
    const local = ReviewCommentStore.forProject(root);
    const target = path.join(local.directory, `${record.id}.json`);
    const link = fs.link;
    fs.link = async (from, to) => {
        if (to === target) { await writeFile(to, JSON.stringify(rival), { flag: 'wx' }); }
        return link(from, to);
    };
    try { await assert.rejects(local.importLegacy(store, record), { code: 'EEXIST' }); }
    finally { fs.link = link; }
    await assert.rejects(local.recoverMigrations(store, () => true), /already exists/);
    assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), rival);
    assert.deepEqual((await store.load(false)).records, []);
    const backup = (await readdir(directory)).find(name => name.endsWith('.bak'));
    assert.deepEqual(JSON.parse(await readFile(path.join(directory, backup), 'utf8')), record);
});

test('a reply to the retired prompt cannot bind to a same-revision replacement after restart', async t => {
    const { create, directory, write } = await fixture(t);
    const shown = await create('A');
    await write(shown.replyFile, { status: 'review', kind: 'proposal', inReplyTo: shown.requestHash, body: 'A only' });
    const replacement = { ...shown, messages: [{ author: 'user', body: 'B' }] };
    await write(`${shown.id}.json`, replacement);
    assert.deepEqual(await new ReviewCommentStore(directory).load(), { records: [replacement], errors: [shown.replyFile] });
    assert.ok(shown.requestHash);
});

test('a late reply after backup failure cancels an unpublished transfer and permits fresh confirmation', async t => {
    const { root, directory, store, create, write } = await fixture(t);
    const record = await create();
    await initializeProject(root);
    const local = ReviewCommentStore.forProject(root);
    const source = path.join(directory, `${record.id}.json`);
    const rename = fs.rename;
    fs.rename = async (from, to) => {
        if (from === source) { throw new Error('backup denied'); }
        return rename(from, to);
    };
    try { await assert.rejects(local.importLegacy(store, record), /backup denied/); }
    finally { fs.rename = rename; }
    await write(record.replyFile, { status: 'discuss', body: 'Please clarify' });
    await local.recoverMigrations(store, r => r.id === record.id && r.revision === record.revision);
    assert.deepEqual((await local.load(false)).records, []);
    assert.deepEqual((await store.load(false)).records, [record]);
    const updated = (await store.load()).records[0];
    assert.equal(updated.revision, 2);
    await local.importLegacy(store, updated);
    assert.deepEqual((await local.load()).records, [updated]);
    assert.deepEqual((await store.load()).records, []);
});

test('migration never changes or stages a tracked previous project thread', async t => {
    const { root } = await fixture(t);
    git(root, 'init', '-q');
    const id = await initializeProject(root);
    const previous = ReviewCommentStore.previousProject(root);
    const record = await new ReviewCommentStore(previous.directory).create(root, 'file', anchor, 'already tracked');
    const name = `${record.id}.json`;
    const source = path.join(previous.directory, name);
    git(root, 'add', '--force', '--', source);
    const original = await readFile(source, 'utf8');
    const local = ReviewCommentStore.forProject(root, undefined, undefined, id);
    await assert.rejects(local.importLegacy(previous, record), /tracks|Git/);
    assert.deepEqual(await readdir(previous.directory), [name]);
    assert.equal(await readFile(source, 'utf8'), original);
    assert.deepEqual(await readdir(local.directory), []);
});
