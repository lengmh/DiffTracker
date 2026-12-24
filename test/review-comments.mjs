import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { commentsDirectory, enableAgentIntegration } from '../out/agentIntegration.js';
import { captureAnchor, locateAnchor, ReviewCommentStore, sourcePath } from '../out/reviewCommentStore.js';

const text = '\\section{背景}\r\n新的🔎研究目标\r\n下一行';
const anchor = captureAnchor(text, text.indexOf('研究'), text.indexOf('\r\n下一行'));

async function fixture(t) {
    const root = await mkdtemp(path.join(tmpdir(), 'review-comments-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const directory = path.join(root, 'comments');
    const store = new ReviewCommentStore(directory);
    const create = (body = '请具体说明') => store.create(root, '章节/一.tex', anchor, body);
    const write = (file, data) => writeFile(path.join(directory, file), JSON.stringify(data));
    return { root, directory, store, write, create };
}

test('project storage is lazy, ignored by Git and independent of agent integration', async t => {
    const { root } = await fixture(t);
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    git('init', '-q');
    const store = ReviewCommentStore.forProject(root);
    assert.deepEqual(await store.load(), { records: [], errors: [] });
    assert.deepEqual(await readdir(root), ['.git']);
    const ignore = path.join(root, '.gitignore');
    await writeFile(ignore, '# my rules\r\n*.tmp\r\n!.difftracker/');
    const a = await store.create(root, 'chapter.tex', anchor, 'please edit');
    await store.create(root, 'two.tex', anchor, 'second');
    assert.equal(store.directory, path.join(root, '.difftracker', 'comments'));
    assert.equal(await readFile(ignore, 'utf8'), '# my rules\r\n*.tmp\r\n!.difftracker/\r\n.difftracker/\r\n');
    assert.equal(git('check-ignore', `.difftracker/comments/${a.id}.json`).trim(), `.difftracker/comments/${a.id}.json`);
    assert.deepEqual(await readdir(path.join(root, '.difftracker')), ['comments']);
    await assert.rejects(fs.stat(path.join(root, '.vscode')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(root, 'AGENTS.md')), { code: 'ENOENT' });
    await writeFile(path.join(store.directory, a.replyFile), JSON.stringify({ status: 'review', body: 'done' }));
    const result = await ReviewCommentStore.forProject(root).load();
    assert.equal(result.records.find(r => r.id === a.id).status, 'review');
});

test('opt-in appends once, preserves existing instructions, line endings and equivalent ignore rules', async t => {
    const { root } = await fixture(t);
    const ignore = path.join(root, '.gitignore');
    const agents = path.join(root, 'AGENTS.md');
    const protocol = path.join(root, '.difftracker', 'README.md');
    await mkdir(path.dirname(protocol), { recursive: true });
    await writeFile(ignore, '/.difftracker/\n*.log\n');
    await writeFile(agents, '\uFEFF# 项目规则\r\n有问题随时问我不要自己猜');
    await writeFile(protocol, 'Keep this');
    await Promise.all([enableAgentIntegration(root), enableAgentIntegration(root)]);
    const rules = await readFile(agents, 'utf8');
    const readme = await readFile(protocol, 'utf8');
    assert.ok(rules.startsWith('\uFEFF# 项目规则\r\n有问题随时问我不要自己猜\r\n\r\n'));
    assert.doesNotMatch(rules, /(?<!\r)\n/);
    assert.match(rules, /`\.difftracker\/README\.md`/);
    assert.match(readme, /`\.difftracker\/comments\/`/);
    assert.doesNotMatch(rules, /each user request/);
    assert.doesNotMatch(rules, /回复我的批注/);
    assert.doesNotMatch(rules, /我已经审阅完批注你来执行/);
    assert.equal(rules.split('<!-- difftracker:begin -->').length, 2);
    assert.match(readme, /^Keep this\n\n/);
    assert.match(readme, /replyFile/);
    assert.equal(readme.split('<!-- difftracker:begin -->').length, 2);
    assert.match(readme, /"status":"discuss"/);
    assert.match(readme, /"status":"review"/);
    assert.match(readme, /do not edit source files/);
    await enableAgentIntegration(root);
    assert.equal(await readFile(ignore, 'utf8'), '/.difftracker/\n*.log\n');
    await assert.rejects(fs.stat(path.join(root, '.vscode')), { code: 'ENOENT' });
    assert.equal(await readFile(agents, 'utf8'), rules);
    assert.equal(await readFile(protocol, 'utf8'), readme);
});

test('re-enabling updates only managed paths and retains the old ignore rule for backups', async t => {
    const { root } = await fixture(t);
    const agents = path.join(root, 'AGENTS.md');
    const ignore = path.join(root, '.gitignore');
    const before = '\uFEFFKeep `.vscode/.difftracker/comments/`\r\n<!-- difftracker:begin -->\r\n';
    const after = '\r\n<!-- difftracker:end -->\r\nKeep my instructions\r\n';
    await writeFile(agents, before + 'Read `.vscode/.difftracker/README.md` and `.vscode/.difftracker/comments/`' + after);
    await writeFile(ignore, '.vscode/.difftracker/\n');
    await enableAgentIntegration(root);
    await enableAgentIntegration(root);
    assert.equal(await readFile(agents, 'utf8'), before + 'Read `.difftracker/README.md` and `.difftracker/comments/`' + after);
    assert.equal(await readFile(ignore, 'utf8'), '.vscode/.difftracker/\n.difftracker/\n');
});

test('a project refuses redirected storage, linked settings, unsaved edits and broken markers', async t => {
    const { root } = await fixture(t);
    const other = path.join(root, 'unrelated');
    const dir = path.join(root, '.difftracker');
    await mkdir(other);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const settings = path.join(root, '.vscode');
    await fs.symlink(other, settings, linkType);
    await assert.rejects(ReviewCommentStore.previousProject(root).load(), /without links/);
    await fs.unlink(settings);
    await fs.symlink(other, dir, linkType);
    const store = ReviewCommentStore.forProject(root);
    await assert.rejects(store.load(), /without links/);
    await assert.rejects(store.create(root, 'file', anchor, 'hello'), /without links/);
    await fs.unlink(dir);
    await mkdir(dir);
    await fs.symlink(other, commentsDirectory(root), linkType);
    await assert.rejects(enableAgentIntegration(root), /without links/);
    await fs.unlink(commentsDirectory(root));
    assert.deepEqual(await readdir(other), []);
    const agents = path.join(root, 'AGENTS.md');
    const ignore = path.join(root, '.gitignore');
    await writeFile(agents, 'my instructions');
    await fs.link(agents, ignore);
    await assert.rejects(enableAgentIntegration(root), /without links/);
    await fs.unlink(ignore);
    await assert.rejects(enableAgentIntegration(root, file => file === agents), /Save your changes/);
    assert.equal(await readFile(agents, 'utf8'), 'my instructions');
    await writeFile(agents, 'my rules\n<!-- difftracker:begin -->\n');
    await assert.rejects(enableAgentIntegration(root), /Incomplete/);
    assert.equal(await readFile(agents, 'utf8'), 'my rules\n<!-- difftracker:begin -->\n');
});

test('legacy import keeps a backup and rejects stale, pending or cross-project records', async t => {
    const { root, store, create, write, directory } = await fixture(t);
    const local = ReviewCommentStore.forProject(root);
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
    const local = ReviewCommentStore.forProject(root);
    const other = path.join(root, 'other');
    await mkdir(other);
    await enableAgentIntegration(root);
    const file = path.join(local.directory, `${a.id}.json`);
    await writeFile(file, JSON.stringify({ ...a, root: other }));
    assert.deepEqual(await local.load(), { records: [], errors: [`${a.id}.json`] });
    await assert.rejects(local.create(other, 'file', anchor, 'text'), /workspace folder/);
    await writeFile(file, JSON.stringify(a));
    const locks = path.join(local.directory, `.${a.id}.1.locks`);
    await fs.symlink(other, locks, process.platform === 'win32' ? 'junction' : 'dir');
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
