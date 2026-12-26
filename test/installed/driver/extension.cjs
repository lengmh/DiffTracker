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
        assert.equal(store.archive, null, 'the installed fixture never archives a review');
        assert.equal(db.prepare('SELECT count(*) AS n FROM receipt WHERE sealed=0').get().n, 0);
        if (store.head === 'genesis') { return undefined; }
        const receipt = db.prepare('SELECT * FROM receipt ORDER BY seq DESC LIMIT 1').get();
        assert.equal(receipt.op, store.head);
        assert.equal(receipt.sealed, 1);
        const header = JSON.parse(receipt.header);
        const rows = db.prepare(`SELECT e.tab,e.k,e.detail,e.body1 FROM edit e
            WHERE (EXISTS (SELECT 1 FROM recovery_ref r WHERE r.name='session' AND r.seq=e.seq AND r.pos=e.pos)
                OR EXISTS (SELECT 1 FROM receipt r WHERE r.seq=e.seq AND r.sealed=1))
            AND e.seq > COALESCE((SELECT max(seq) FROM receipt WHERE header IS NULL),0)
            ORDER BY e.seq,e.pos`).all();
        const text = db.prepare('SELECT * FROM body WHERE id=?');
        for (const name of ['fileSnapshots','baselineExistingFiles','opaqueBaselineFiles']) {
            const entries = new Map();
            for (const row of rows) {
                if (row.tab !== name) { continue; }
                const key = JSON.parse(row.k);
                if (row.detail === null) { entries.delete(key); continue; }
                const value = JSON.parse(row.detail);
                assert.equal(name === 'baselineExistingFiles' ? value : value[0], key);
                if (name === 'fileSnapshots') {
                    const body = text.get(row.body1);
                    assert.ok(body.codec === 'utf8' || body.codec === 'utf16le');
                    assert.equal(body.data.length, body.len);
                    assert.equal(createHash('sha256').update(`${body.codec}:${body.len}:`)
                        .update(body.data).digest('hex'), body.checksum);
                    value[1] = Buffer.from(body.data).toString(body.codec);
                }
                entries.set(key, value);
            }
            header[name] = [...entries].sort(([a],[b]) => a.localeCompare(b)).map(([, item]) => item);
        }
        assert.equal(header.fileSnapshots.length, receipt.snapshots);
        return { state: header, head: store.head, chain: store.chain };
    } finally { db.close(); }
}

exports.readInstalledReview = function readInstalledReview(statePath) {
    const home = path.dirname(statePath);
    const storage = path.dirname(home);
    assert.equal(path.basename(home), 'review-sessions-v1');
    const raw = fs.readFileSync(statePath);
    const identity = createHash('sha256').update(raw).digest('hex');
    const { directory } = JSON.parse(raw);
    assert.match(directory, /^store-[0-9a-f-]{36}$/);
    assert.equal(fs.readFileSync(path.join(home, 'activated'), 'utf8'), identity);
    assert.equal(fs.readFileSync(path.join(storage, 'session-state.unsaved'), 'utf8'),
        'Code Diff Tracker review storage has moved to SQLite.\n' + identity);
    for (const file of ['session-state.json','session-state.last-good.json','session-state.archive.json']) {
        assert.ok(!fs.existsSync(path.join(storage, file)), 'legacy review must not remain selectable');
    }
    assert.ok(!fs.existsSync(path.join(home, 'incomplete')) && !fs.existsSync(path.join(home, 'handoff.json')));
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'difftracker-evidence-'));
    try {
        const a = inspectCopy(path.join(home, directory), 'main', identity, scratch);
        const b = inspectCopy(path.join(home, directory), 'recovery', identity, scratch);
        assert.deepEqual(a, b, 'independent copies must agree');
        assert.deepEqual(fs.readFileSync(statePath), raw);
        return a?.state;
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
};
