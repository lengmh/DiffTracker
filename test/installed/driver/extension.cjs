// Only this extension is a development extension. It does not import, patch,
// construct, or expose product internals. The product is installed from VSIX.
exports.activate = context => ({ storageUri: context.storageUri });

// Inspect disposable snapshots, including each WAL, at quiet fixture boundaries.
// Never open the originals with a second SQLite library in the extension host.
// This reader intentionally understands only the evidence used by the installed
// fixtures. It shares no code with the extension's writer or recovery logic.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { removeFixtureDirectorySync } = require('../../fixture-cleanup.cjs');

function bodyReader(db) {
    const select = db.prepare('SELECT * FROM body WHERE id=?');
    const checked = new Map();
    return id => {
        assert.ok(Number.isSafeInteger(id), 'missing body slot');
        if (!checked.has(id)) {
            const body = select.get(id);
            assert.ok(body && (body.codec === 'utf8' || body.codec === 'utf16le'), 'invalid body slot');
            assert.equal(body.data.length, body.len, 'body length');
            assert.equal(createHash('sha256').update(`${body.codec}:${body.len}:`)
                .update(body.data).digest('hex'), body.checksum, 'body checksum');
            const bytes = Buffer.from(body.data);
            const text = bytes.toString(body.codec);
            assert.ok(Buffer.from(text, body.codec).equals(bytes), 'lossy body decoding');
            if (body.codec === 'utf16le') {
                assert.ok(Buffer.from(text, 'utf8').toString('utf8') !== text, 'noncanonical body encoding');
            }
            checked.set(id, text);
        }
        return checked.get(id);
    };
}

function decodeValue(row, readBody) {
    const present = row.detail !== null;
    const expectsBody1 = present && ['fileSnapshots', 'stoppedReviews', 'revertItems'].includes(row.tab);
    assert.equal(row.body1 !== null, expectsBody1, 'unexpected first body slot');
    assert.equal(row.body2 !== null, expectsBody1 && row.tab === 'revertItems', 'unexpected second body slot');
    if (!present) { return undefined; }
    const value = JSON.parse(row.detail);
    if (row.tab === 'fileSnapshots') {
        assert.equal(value[1], null);
        value[1] = readBody(row.body1);
    } else if (row.tab === 'stoppedReviews') {
        assert.equal(value.currentContent, null);
        value.currentContent = readBody(row.body1);
    } else if (row.tab === 'revertItems') {
        assert.equal(value.before.content, null);
        assert.equal(value.after.content, null);
        value.before.content = readBody(row.body1);
        value.after.content = readBody(row.body2);
    }
    return value;
}

// Check the logical references, not just the bodies. Two intact bodies can
// be misassigned in exactly the same way in both copies. Folded rows belong
// to the recovery manifest; later edits are covered by individual receipts.
function verifiedHistory(db, store) {
    const readBody = bodyReader(db);
    const current = new Map();
    const hash = fields => createHash('sha256').update(JSON.stringify(fields));
    function replay(rows, digest, folded) {
        for (const [index, row] of rows.entries()) {
            assert.equal(folded ? row.slot : row.pos, index);
            assert.equal(row.revision, row.seq);
            assert.ok(Number.isSafeInteger(row.ord) && row.ord >= 0);
            const key = JSON.parse(row.k);
            assert.equal(typeof key, 'string');
            const value = decodeValue(row, readBody);
            const fields = [row.tab, key, row.revision, row.ord, JSON.stringify(value)];
            if (folded) {
                assert.notEqual(value, undefined);
                fields.unshift(row.seq, row.pos);
            }
            digest.update(JSON.stringify(fields));
            if (!current.has(row.tab)) { current.set(row.tab, new Map()); }
            const table = current.get(row.tab);
            if (value === undefined) { table.delete(key); }
            else { table.set(key, { key, order: row.ord, value }); }
        }
        return digest.digest('hex');
    }
    const roots = db.prepare('SELECT * FROM recovery_root').all();
    assert.ok(roots.length <= 1, 'unexpected retention in installed fixture');
    const root = roots[0];
    if (root) {
        assert.equal(root.name, 'session');
        const rows = db.prepare(`SELECT r.slot,e.* FROM recovery_ref r JOIN edit e USING(seq,pos)
            WHERE r.name='session' ORDER BY r.slot`).all();
        assert.ok(rows.every(row => row.seq <= root.seq));
        const manifest = hash([root.name, root.seq, root.op, root.parent, root.digest, root.chain,
            root.header, root.bytes, root.snapshots]);
        assert.equal(replay(rows, manifest, true), root.manifest, 'recovery manifest');
    }
    let seq = root?.seq ?? 0;
    let head = root?.op ?? 'genesis';
    let chain = root?.chain ?? 'genesis';
    const edits = db.prepare('SELECT * FROM edit WHERE seq=? ORDER BY pos');
    const receipts = db.prepare('SELECT * FROM receipt ORDER BY seq').all();
    assert.ok(!root || receipts.length, 'missing tail after fold');
    for (const receipt of receipts) {
        assert.equal(receipt.sealed, 1);
        assert.equal(receipt.seq, ++seq);
        assert.equal(receipt.parent, head);
        if (receipt.header === null) { current.clear(); }
        const digest = hash([head, receipt.op, receipt.header, receipt.bytes, receipt.snapshots]);
        assert.equal(replay(edits.all(seq), digest, false), receipt.proof, 'receipt proof');
        chain = hash([store.identity, seq, chain, receipt.proof]).digest('hex');
        head = receipt.op;
    }
    assert.equal(head, store.head);
    assert.equal(chain, store.chain);
    return { current, latest: receipts.at(-1) };
}

function readFixture(db, store) {
    const { current, latest } = verifiedHistory(db, store);
    if (!latest?.header) { return undefined; }
    const state = JSON.parse(latest.header);
    const byOrder = (a, b) => a.order - b.order;
    const byKey = (a, b) => a.key.localeCompare(b.key) || byOrder(a, b);
    const records = current.get('revertHistory');
    for (const [name, entries] of current) {
        if (name === 'revertItems' || !entries.size) { continue; }
        assert.deepEqual(state[name], [], 'expected empty collection in header');
        const ordered = name === 'revertHistory' || name === 'fileModes';
        for (const { key, value } of [...entries.values()].sort(ordered ? byOrder : byKey)) {
            if (name === 'revertHistory') {
                const [kind, id, createdAt] = JSON.parse(key);
                assert.equal(kind, 'record');
                assert.deepEqual(value, { id, createdAt, items: [] });
            } else if (name === 'stoppedReviews') { assert.equal(value.filePath, key); }
            else if (name === 'gitContexts') { assert.equal(value.repoRoot, key); }
            else { assert.equal(typeof value === 'string' ? value : value[0], key); }
            state[name].push(value);
        }
    }
    const items = current.get('revertItems');
    for (const { key, value } of [...(items?.values() ?? [])].sort(byOrder)) {
        const [owner, kind, filePath] = JSON.parse(key);
        assert.equal(kind, 'item');
        assert.equal(value.filePath, filePath);
        assert.ok(records?.has(owner), 'orphan Undo item');
        records.get(owner).value.items.push(value);
    }
    assert.ok(state.revertHistory.every(record => record.items.length), 'empty Undo record');
    assert.equal(state.fileSnapshots.length, latest.snapshots);
    assert.equal(Buffer.byteLength(JSON.stringify(state)), latest.bytes, 'logical session bytes');
    return state;
}

function inspectCopy(directory, role, identity, scratch) {
    const { DatabaseSync } = require('node:sqlite');
    const source = path.join(directory, role + '.sqlite');
    const copy = path.join(scratch, role + '.sqlite');
    const wal = fs.existsSync(source + '-wal');
    const files = wal ? [source, source + '-wal'] : [source];
    if (process.platform === 'win32') {
        for (const file of files) { fs.copyFileSync(file, path.join(scratch, path.basename(file))); }
    } else {
        // Even closing a plain file descriptor in the writer's process can
        // release POSIX locks. Use a separate process for the snapshot.
        execFileSync('/bin/cp', [...files, scratch]);
    }
    if (!wal && process.arch === 'x64' && ['win32', 'linux'].includes(process.platform)) {
        // Fresh installed fixtures: check the actual last writer, not the
        // host's process.versions.sqlite or the version of this reader.
        const header = fs.readFileSync(copy).subarray(0, 100);
        assert.equal(header.readUInt32BE(24), header.readUInt32BE(92), 'stale writer version');
        assert.equal(header.readUInt32BE(96), 3055000, 'expected the bundled SQLite writer');
    }
    const db = new DatabaseSync(copy);
    try {
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
        const store = db.prepare('SELECT * FROM store').get();
        assert.equal(store.identity, identity);
        assert.equal(store.role, role);
        assert.equal(store.format, 1);
        assert.equal(store.archive, null, 'the installed fixture never archives a review');
        return { state: readFixture(db, store), head: store.head, chain: store.chain };
    } finally { db.close(); }
}

exports.readInstalledReview = function readInstalledReview(statePath) {
    const home = path.dirname(statePath);
    const storage = path.dirname(home);
    assert.equal(path.basename(home), 'review-sessions-v1');
    const raw = fs.readFileSync(statePath);
    const identity = createHash('sha256').update(raw).digest('hex');
    const { directory, storeId } = JSON.parse(raw);
    assert.match(directory, /^store-[0-9a-f-]{36}$/);
    const folder = path.join(home, directory);
    const stat = fs.lstatSync(folder, { bigint: true });
    assert.ok(stat.isDirectory(), 'activation must name a directory');
    assert.equal(storeId, `${stat.dev}/${stat.ino}/${stat.birthtimeNs}`, 'activation directory identity');
    const activationPath = path.join(home, 'activation.json');
    const activation = fs.readFileSync(activationPath, 'utf8');
    const witness = JSON.parse(activation);
    assert.equal(witness.raw, raw.toString('utf8'), 'activation manifest');
    assert.equal(witness.storeId, storeId, 'activation store identity');
    assert.ok(Number.isSafeInteger(witness.switchedBy) && witness.switchedBy > 0, 'activation process');
    assert.equal(witness.checksum, createHash('sha256')
        .update(JSON.stringify([witness.raw, storeId, witness.switchedBy])).digest('hex'), 'activation checksum');
    assert.equal(fs.readFileSync(path.join(home, 'activated'), 'utf8'), identity);
    assert.equal(fs.readFileSync(path.join(storage, 'session-state.unsaved'), 'utf8'),
        'Code Diff Tracker review storage has moved to SQLite.\n' + identity);
    for (const file of ['session-state.json','session-state.last-good.json','session-state.archive.json']) {
        assert.ok(!fs.existsSync(path.join(storage, file)), 'legacy review must not remain selectable');
    }
    assert.ok(!fs.existsSync(path.join(home, 'incomplete')) && !fs.existsSync(path.join(home, 'handoff.json')));
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'difftracker-evidence-'));
    try {
        const a = inspectCopy(folder, 'main', identity, scratch);
        const b = inspectCopy(folder, 'recovery', identity, scratch);
        assert.deepEqual(a, b, 'independent copies must agree');
        assert.deepEqual(fs.readFileSync(statePath), raw);
        assert.equal(fs.readFileSync(activationPath, 'utf8'), activation, 'activation changed during inspection');
        return a?.state;
    } finally { removeFixtureDirectorySync(scratch); }
};
