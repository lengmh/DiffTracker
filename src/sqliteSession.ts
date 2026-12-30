import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import type { ReplicaRequest, ReplicaStatus } from './sessionReplica';
import { checkpoint, minCheckpointBytes } from './sessionCheckpoint';
import { assembleSession, collections, type SessionEdit, type SessionTable } from './sessionChanges';
import { planRecoveryFold, recoveryDelay, recoverySnapshot } from './sessionRecovery';
import { checkDatabaseFiles, databaseIdentityMatches, regularFile, SqliteDatabase, sqliteEngineId, walIdentity } from './sqliteDatabase';
import { logicalDigest, recoverySchema, SqliteRecovery, type StoredEdit, type VerifiedReceipt } from './sqliteRecovery';

export interface SessionDelta {
    header?: string;
    bytes: number;
    snapshotCount: number;
    edits: readonly SessionEdit[];
}
export interface SavedSession extends SessionDelta {
    op: string;
    seq: number;
}

type AuthorizeSave = (gate: Int32Array, operation: string) => boolean;

interface WaitingSave {
    parent: string;
    delta: SessionDelta;
    authorize: AuthorizeSave;
}

export interface StagedPublication {
    chain: string;
    decide(approved: boolean): void;
}

type Role = 'main' | 'recovery';
type Operation = 'save' | 'clear' | 'import1' | 'import4' | 'import5' | 'archive4' | 'archive5';
const genesis = 'genesis';
const columns = 'seq,op,parent,proof,header,bytes,snapshots,sealed';
const tables = new Set<SessionTable>([...collections, 'revertItems']);
const schema = `
    CREATE TABLE store(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), identity TEXT NOT NULL,
        role TEXT NOT NULL, head TEXT NOT NULL, chain TEXT NOT NULL,
        archive TEXT, format INTEGER NOT NULL CHECK(format=1)
    ) STRICT;
    ${recoverySchema}
`;

function requireValid(condition: unknown): asserts condition {
    if (!condition) { throw new Error('Review storage verification failed'); }
}
function hash(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function proof(parent: string, op: string, delta: SessionDelta): string {
    const { header, bytes, snapshotCount, edits } = delta;
    const digest = createHash('sha256').update(JSON.stringify([parent, op, header, bytes, snapshotCount]));
    for (const row of edits) {
        digest.update(JSON.stringify([row.table, row.key, row.revision, row.order, row.json]));
    }
    return digest.digest('hex');
}
function body(text: string, share = true) {
    requireValid(typeof text === 'string');
    const utf8 = Buffer.from(text);
    const codec = utf8.toString() === text ? 'utf8' : 'utf16le';
    const data = codec === 'utf8' ? utf8 : Buffer.from(text, codec);
    const checksum = createHash('sha256').update(`${codec}:${data.length}:`).update(data).digest('hex');
    return { data, codec, checksum, share };
}
type EncodedBody = ReturnType<typeof body>;
type BodyBatch = Map<string, { value: EncodedBody; id: number }[]>;

function split(row: SessionEdit) {
    requireValid(tables.has(row.table));
    const bodies: EncodedBody[] = [];
    if (row.json === undefined) { return { row, detail: null, bodies }; }
    const value = JSON.parse(row.json);
    if (row.table === 'fileSnapshots') {
        bodies.push(body(value[1]));
        value[1] = null;
    } else if (row.table === 'stoppedReviews') {
        bodies.push(body(value.currentContent, value.reviewKind === 'text'));
        value.currentContent = null;
    } else if (row.table === 'revertItems') {
        bodies.push(body(value.before.content), body(value.after.content));
        value.before.content = value.after.content = null;
    }
    return { row, detail: JSON.stringify(value), bodies };
}

/** Only the decision that originally imported a parsed V1 can grant the
 * one-time legacy Git adoption. No value inside a JSON file grants it. */
export function materialize(saved: SavedSession | undefined): unknown {
    if (!saved?.header) { return undefined; }
    const state = assembleSession(saved.header, saved.edits) as Record<string, unknown>;
    if (/^(import1|import4|archive4):/.test(saved.op)) {
        state.version = 4;
        delete state.stoppedReviews;
    }
    return state;
}

class WrongSession extends Error {}

export class SessionCopy extends SqliteDatabase {
    public readonly index = new SqliteRecovery(this, (seq, pos, fields) => this.decode(seq, pos, fields));
    public head: string = genesis;
    public chain: string = genesis;
    public seq = 0;
    public bytes = 0;
    public header?: string;
    public pending?: VerifiedReceipt;
    public archive?: VerifiedReceipt;
    private stagedFold?: string;
    private readonly fileId: fs.BigIntStats;
    public readonly walId?: string;

    public constructor(
        file: string, private readonly identity: string, public readonly role: Role, create: boolean,
        options: { readOnly?: boolean; resident?: boolean; onVerified?: (history: readonly VerifiedReceipt[]) => void } = {}
    ) {
        super(file, create, options.readOnly ? 'readOnly' : options.resident ? 'resident' : 'exclusive');
        try {
            this.fileId = regularFile(file)!;
            if (options.readOnly) { this.exec('BEGIN'); }
            if (create) { requireValid(this.first('PRAGMA journal_mode=WAL') === 'wal'); }
            if (!options.readOnly) {
                this.exec('PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=4096');
                requireValid(this.first('PRAGMA synchronous') === 2);
                this.reserveWriter();
                if (this.sharedWriter) { this.walId = walIdentity(file); }
            }
            if (!create && this.fileId.size) {
                const [owner, storedRole, format] = this.one('SELECT identity,role,format FROM store');
                if (owner !== identity || storedRole !== role || format !== 1) {
                    throw new WrongSession('Review database identity or format does not match');
                }
            }
            if (!create) { requireValid(this.first('PRAGMA journal_mode') === 'wal'); }
            if (create) {
                this.exec('BEGIN IMMEDIATE;' + schema);
                this.all('INSERT INTO store VALUES(1,?,?,?,?,NULL,1)', identity, role, genesis, genesis);
                this.exec('COMMIT');
            }
            const history = this.verify();
            options.onVerified?.(history);
        } catch (error) { this.rollback(); this.close(); throw error; }
    }

    /** Inspect one blocked store without opening the normal reconciliation
     * path. A missing file, split decision or damaged body is never repaired
     * as a side effect of previewing a control-file repair. */
    public static inspect(
        file: string, identity: string, role: Role, requireArchive: boolean, validate: (saved: SavedSession) => void
    ): string {
        let commits: readonly VerifiedReceipt[] = [];
        const copy = new SessionCopy(file, identity, role, false, {
            readOnly: true, onVerified: history => { commits = history; }
        });
        try {
            requireValid(!copy.pending && (!requireArchive || copy.archive) &&
                !copy.all("SELECT name FROM recovery_root WHERE name NOT IN ('session','archive')").length);
            const states: VerifiedReceipt[] = [];
            if (commits.length >= 2) {
                const { previous, current } = planRecoveryFold(commits);
                states.push({ ...commits[commits.length - 2], edits: previous.edits },
                    { ...commits[commits.length - 1], edits: current.edits });
            } else if (commits.length) {
                states.push({ ...commits[0], edits: recoverySnapshot(commits).edits });
            }
            if (copy.archive) { states.push(copy.archive); }
            for (const state of states) { validate(state); }
            copy.checkIdentity();
            return hash([copy.head, copy.seq, copy.chain, copy.archive?.chain, states.map(logicalDigest)]);
        } finally { copy.close(); }
    }

    public checkIdentity(): void {
        if (!databaseIdentityMatches(this.file, this.fileId, this.walId)) {
            throw new WrongSession('The review database changed while open');
        }
    }

    public readPinnedArchive(): VerifiedReceipt | undefined {
        this.checkIdentity();
        const archive = this.index.read('archive');
        requireValid(archive?.chain === this.archive?.chain &&
            (archive?.chain ?? null) === this.first('SELECT archive FROM store'));
        return archive;
    }

    private readBody(id: unknown): string {
        requireValid(typeof id === 'number' && Number.isSafeInteger(id));
        const [codec, length, checksum, data] = this.one('SELECT codec,len,checksum,data FROM body WHERE id=?', id);
        requireValid((codec === 'utf8' || codec === 'utf16le') && data instanceof Uint8Array && data.length === length);
        const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        const text = bytes.toString(codec);
        const actual = body(text);
        requireValid(actual.codec === codec && actual.checksum === checksum && actual.data.equals(bytes));
        return text;
    }

    private decode(sourceSeq: number, sourcePos: number, fields: unknown[]): StoredEdit {
        const [table, rawKey, revision, order, detail, body1, body2] = fields;
        let first = body1;
        let second = body2;
        requireValid(typeof table === 'string' && tables.has(table as SessionTable) && typeof rawKey === 'string' &&
            typeof revision === 'number' && Number.isSafeInteger(revision) && revision === sourceSeq &&
            typeof order === 'number' && Number.isSafeInteger(order) && order >= 0);
        const key = JSON.parse(rawKey);
        requireValid(typeof key === 'string');
        let json: string | undefined;
        if (detail !== null) {
            requireValid(typeof detail === 'string');
            const value = JSON.parse(detail);
            if (table === 'fileSnapshots') {
                requireValid(value[1] === null);
                value[1] = this.readBody(first);
                first = null;
            } else if (table === 'stoppedReviews') {
                requireValid(value.currentContent === null);
                value.currentContent = this.readBody(first);
                first = null;
            } else if (table === 'revertItems') {
                requireValid(value.before.content === null && value.after.content === null);
                value.before.content = this.readBody(first);
                value.after.content = this.readBody(second);
                first = second = null;
            }
            json = JSON.stringify(value);
        }
        requireValid(first === null && second === null);
        return { table: table as SessionTable, key, revision, order, json, sourceSeq, sourcePos };
    }

    private receipt(row: unknown[], previous: string): VerifiedReceipt {
        const [seq, op, parent, digest, rawHeader, bytes, snapshotCount, sealed] = row;
        requireValid(typeof seq === 'number' && Number.isSafeInteger(seq) && typeof op === 'string' &&
            typeof parent === 'string' && typeof digest === 'string' && (rawHeader === null || typeof rawHeader === 'string') &&
            typeof bytes === 'number' && typeof snapshotCount === 'number' && (sealed === 1 || sealed === 0));
        const header = rawHeader ?? undefined;
        const edits = this.all('SELECT pos,tab,k,revision,ord,detail,body1,body2 FROM edit WHERE seq=? ORDER BY pos', seq)
            .map(([pos, ...fields], index) => {
                requireValid(pos === index);
                return this.decode(seq, index, fields);
            });
        requireValid(proof(parent, op, { header, bytes, snapshotCount, edits }) === digest);
        const chain = hash([this.identity, seq, previous, digest]);
        return { seq, op, parent, digest, header, bytes, snapshotCount, sealed: !!sealed, edits, chain };
    }

    public verify(): VerifiedReceipt[] {
        this.checkIdentity();
        requireValid(this.first('PRAGMA integrity_check') === 'ok' && !this.all('PRAGMA foreign_key_check').length);
        const [identity, role, head, expected, archive, format] = this.one('SELECT identity,role,head,chain,archive,format FROM store');
        if (identity !== this.identity || role !== this.role || format !== 1) {
            throw new WrongSession('Review database identity or format does not match');
        }
        const base = this.index.read();
        const commits = base ? [base] : [];
        let previous = base?.op ?? genesis;
        let chain = base?.chain ?? genesis;
        let seq = base?.seq ?? 0;
        this.archive = this.index.read('archive');
        requireValid((this.archive?.chain ?? null) === archive);
        this.pending = undefined;
        const rows = this.all(`SELECT ${columns} FROM receipt ORDER BY seq`);
        if (base) { requireValid(rows.length && rows[0][7] === 1); }
        for (const [offset, row] of rows.entries()) {
            const entry = this.receipt(row, chain);
            requireValid(entry.seq === ++seq && entry.parent === previous && entry.op !== genesis);
            if (entry.sealed) {
                commits.push(entry);
                previous = entry.op;
                chain = entry.chain;
            } else {
                requireValid(this.role === 'recovery' && offset === rows.length - 1);
                this.pending = entry;
            }
        }
        requireValid(previous === head && chain === expected);
        this.head = previous;
        this.chain = chain;
        this.seq = commits[commits.length - 1]?.seq ?? 0;
        this.bytes = commits[commits.length - 1]?.bytes ?? 0;
        this.header = commits[commits.length - 1]?.header;
        return commits;
    }

    public stageApproved(op: string, delta: SessionDelta): VerifiedReceipt {
        return this.writeApproved(op, delta, 'begin');
    }

    private writeApproved(op: string, delta: SessionDelta, mode: 'begin' | 'fold'): VerifiedReceipt {
        this.checkIdentity();
        requireValid(op.startsWith('approved:') && delta.edits.every(row => row.revision === this.seq + 1));
        const digest = proof(this.head, op, delta);
        const parts = delta.edits.map(split);
        if (mode === 'begin') { this.beginWrite(); }
        return this.append(delta, op, digest, parts);
    }

    public async stageFold(proof: string): Promise<void> {
        this.checkIdentity();
        requireValid(!this.stagedFold);
        await this.index.finishFold(this, proof, 'stage');
        this.stagedFold = proof;
    }

    private checkStagedFold(proof: string): void {
        this.checkIdentity();
        requireValid(proof && this.stagedFold === proof);
    }

    public commitFold(proof: string): void {
        this.checkStagedFold(proof);
        this.commit();
        this.stagedFold = undefined;
    }

    public abortFold(): void {
        if (this.stagedFold === undefined) { return; }
        this.stagedFold = undefined;
        this.rollback();
    }

    public stagePublication(op: string, delta: SessionDelta, foldProof?: string): StagedPublication {
        if (foldProof !== undefined) {
            this.checkStagedFold(foldProof);
            // Refusing this save must not undo a verified, overdue fold.
            this.exec('SAVEPOINT waiting_save');
            this.stagedFold = undefined;
        } else { requireValid(!this.stagedFold); }
        const entry = this.writeApproved(op, delta, foldProof === undefined ? 'begin' : 'fold');
        return {
            chain: entry.chain,
            decide: approved => {
                if (approved) {
                    this.commit();
                    this.finish(entry);
                } else if (foldProof !== undefined) {
                    this.exec('ROLLBACK TO waiting_save; RELEASE waiting_save');
                    this.commit();
                } else { this.rejectWrite(); }
            }
        };
    }

    public stageArchive(op: string, delta: SessionDelta): VerifiedReceipt {
        this.checkIdentity();
        requireValid(!this.pending && op.startsWith('archive:') && delta.header &&
            delta.header === this.header && delta.edits.length === 0);
        return this.stage(delta, op, proof(this.head, op, delta), []);
    }

    public stage(delta: SessionDelta, op: string, digest: string, parts: ReturnType<typeof split>[]): VerifiedReceipt {
        this.beginWrite();
        return this.append(delta, op, digest, parts);
    }

    private storeBody(value: EncodedBody, written: BodyBatch, reuseStored: boolean): number {
        const { codec, data, checksum, share } = value;
        const bucket = written.get(checksum);
        if (share) {
            const match = bucket?.find(item => item.value.codec === codec && item.value.data.equals(data));
            if (match) { return match.id; }
        }
        const existing = share && reuseStored ? this.index.findBody(checksum, codec, data) : undefined;
        const id = existing ?? this.first(
            'INSERT INTO body(codec,len,checksum,data) VALUES(?,?,?,?) RETURNING id', codec, data.length, checksum, data);
        requireValid(typeof id === 'number' && Number.isSafeInteger(id));
        if (share) {
            if (bucket) { bucket.push({ value, id }); }
            else { written.set(checksum, [{ value, id }]); }
        }
        return id;
    }

    private append(delta: SessionDelta, op: string, digest: string, parts: ReturnType<typeof split>[]): VerifiedReceipt {
        const seq = this.seq + 1;
        const sealed = this.role === 'main' || op.startsWith('approved:');
        this.all('INSERT INTO receipt VALUES(?,?,?,?,?,?,?,?,?)',
            seq, op, this.head, digest, delta.header ?? null, delta.bytes, delta.snapshotCount, sealed ? 1 : 0,
            sealed ? Date.now() : null);
        // Older writers discard an unsealed recovery candidate by deleting all
        // its IDs. Reuse only within that candidate until it is confirmed.
        // Normal two-worker saves are sealed inside private transactions.
        const reuseStored = sealed && this.seq > 0;
        if (sealed && parts.some(part => part.bodies.length)) { this.index.ensureBodyIndexes(); }
        const written: BodyBatch = new Map();
        for (const [pos, { row, detail, bodies }] of parts.entries()) {
            const ids = bodies.map(value => this.storeBody(value, written, reuseStored));
            this.all('INSERT INTO edit VALUES(?,?,?,?,?,?,?,?,?)',
                seq, pos, row.table, JSON.stringify(row.key), seq, row.order, detail, ids[0] ?? null, ids[1] ?? null);
        }
        const entry = this.receipt(this.one(`SELECT ${columns} FROM receipt WHERE seq=?`, seq), this.chain);
        requireValid(entry.digest === digest && entry.op === op && entry.parent === this.head);
        if (sealed) { this.point(entry); }
        return entry;
    }

    private point(entry: VerifiedReceipt): void {
        this.all('UPDATE store SET head=?,chain=? WHERE singleton=1 AND head=? AND chain=?',
            entry.op, entry.chain, entry.parent, this.chain);
        requireValid(this.first('SELECT changes()') === 1);
        if (entry.op.startsWith('archive')) {
            const history = this.verify();
            this.index.release('archive');
            this.all('UPDATE store SET archive=?', entry.chain);
            // pin() reads back every retained body in the same transaction.
            this.archive = this.index.pin('archive', history);
            requireValid(this.first('SELECT archive FROM store') === this.archive.chain);
        }
    }

    public finish(entry: VerifiedReceipt): void {
        this.head = entry.op;
        this.chain = entry.chain;
        this.seq = entry.seq;
        this.bytes = entry.bytes;
        this.header = entry.header;
        this.pending = undefined;
    }

    public resolve(entry: VerifiedReceipt, publish: boolean): void {
        this.beginWrite();
        if (publish) {
            this.all('UPDATE receipt SET sealed=1,confirmed_at=? WHERE op=? AND parent=? AND sealed=0',
                Date.now(), entry.op, this.head);
            requireValid(this.first('SELECT changes()') === 1);
            if (entry.edits.length && this.index.shareConfirmedBodies(entry.seq)) {
                const row = this.one(`SELECT ${columns} FROM receipt WHERE seq=?`, entry.seq);
                requireValid(this.receipt(row, this.chain).chain === entry.chain);
            }
            this.point(entry);
        } else {
            requireValid(entry.parent === this.head);
            const ids = this.all('SELECT body1,body2 FROM edit WHERE seq=?', entry.seq);
            this.all('DELETE FROM edit WHERE seq=?', entry.seq);
            this.all('DELETE FROM receipt WHERE seq=? AND sealed=0', entry.seq);
            requireValid(this.first('SELECT changes()') === 1);
            this.index.releaseBodies(ids.flat());
        }
        this.commit();
        if (publish) { this.finish(entry); }
        this.pending = undefined;
    }
}

class Replica {
    private readonly worker: Worker;
    private readonly fileId: fs.BigIntStats;
    private failure?: Error;
    private pending?: { resolve(value: ReplicaStatus): void; reject(error: Error): void };

    public constructor(public readonly file: string, identity: string, resident: boolean) {
        const stat = regularFile(file);
        requireValid(stat);
        this.fileId = stat;
        this.worker = new Worker(path.join(__dirname, 'sessionReplica.js'), {
            workerData: { file, identity, resident, engine: sqliteEngineId() }, execArgv: []
        });
        const fail = (error: Error) => {
            this.failure = error;
            this.pending?.reject(error);
            this.pending = undefined;
        };
        this.worker.on('error', fail);
        this.worker.on('exit', () => fail(new Error('Recovery worker exited')));
        this.worker.on('message', ({ result, error }) => {
            const pending = this.pending;
            this.pending = undefined;
            if (error) { pending?.reject(new Error(error)); }
            else { pending?.resolve(result); }
        });
    }

    public checkIdentity(walId?: string): void {
        requireValid(!this.failure && databaseIdentityMatches(this.file, this.fileId, walId));
    }

    public request(request: ReplicaRequest): Promise<ReplicaStatus> {
        if (this.failure) { return Promise.reject(this.failure); }
        requireValid(!this.pending);
        return new Promise((resolve, reject) => {
            this.pending = { resolve, reject };
            try { this.worker.postMessage(request); }
            catch (error) { this.pending = undefined; reject(error); }
        });
    }

    public async close(): Promise<void> {
        if (!this.failure) { await this.request({ type: 'close' }); }
    }
}

function snapshot(history: readonly VerifiedReceipt[]): SavedSession | undefined {
    if (!history.length) { return undefined; }
    const { header, bytes, snapshotCount, seq, op, edits } = recoverySnapshot(history);
    return { header, bytes, snapshotCount, seq, op, edits };
}

/** Only the worker owning the workspace lease may open a pair. No ATTACH
 * transaction, shared content file or common "latest" pointer is required. */
export class SqliteSession {
    public readonly recovered: boolean;
    private readonly main: SessionCopy;
    private localRecovery?: SessionCopy;
    private replica?: Replica;
    private replicaStatus?: ReplicaStatus;
    private opening?: { head: string; saved?: SavedSession };
    private uncertain = false;
    private pendingCheckpoint?: Promise<void>;
    private checkpointFailure?: Error;

    /** Normal cold start verifies both stores on their owning threads. A
     * split, pending or damaged pair must go through exclusive reconciliation
     * instead; neither verifier is allowed to perform a repair on its own. */
    public static async openActive(directory: string, identity: string): Promise<SqliteSession> {
        const primary = path.join(directory, 'main.sqlite');
        const backup = path.join(directory, 'recovery.sqlite');
        if (checkDatabaseFiles(primary) && checkDatabaseFiles(backup)) {
            const peer = new Replica(backup, identity, true);
            const opening = peer.request({ type: 'open' });
            let main: SessionCopy | undefined;
            let saved: SavedSession | undefined;
            try {
                main = new SessionCopy(primary, identity, 'main', false, {
                    resident: true, onVerified: history => { saved = snapshot(history); }
                });
                const status = await opening;
                return new SqliteSession(directory, identity, false, false, { main, peer, status, saved });
            } catch {
                // Drain the pending message before asking the worker to close.
                await opening.catch(() => undefined);
                try { main?.close(); } finally { await peer.close(); }
            }
        }
        return new SqliteSession(directory, identity, false);
    }

    public constructor(
        private readonly directory: string, private readonly identity: string, create: boolean, allowRepair = true,
        active?: 'handoff' | { main: SessionCopy; peer: Replica; status: ReplicaStatus; saved?: SavedSession }
    ) {
        if (active && active !== 'handoff') {
            this.recovered = false;
            this.main = active.main;
            this.replica = active.peer;
            this.replicaStatus = active.status;
            this.checkReplica();
            this.opening = { head: this.main.head, saved: active.saved };
            return;
        }
        let main: SessionCopy | undefined;
        let recovery: SessionCopy | undefined;
        try {
            main = this.open('main', create, active === 'handoff');
            recovery = this.open('recovery', create);
            this.recovered = !main || !recovery;
            if (this.recovered && !allowRepair) { throw new Error('Both review copies must be independently readable'); }
            if (!main && recovery && !recovery.pending) { main = this.repair(recovery, 'main'); }
            if (!recovery && main) { recovery = this.repair(main, 'recovery'); }
            requireValid(main && recovery);
            this.main = main;
            this.localRecovery = recovery;
            if (recovery.pending) {
                const pending = recovery.pending;
                const publish = pending.op === main.head && pending.chain === main.chain;
                const abort = main.head === pending.parent && main.chain === recovery.chain;
                requireValid(publish || abort);
                recovery.resolve(pending, publish);
                recovery.verify();
            }
            if (main.seq !== recovery.seq) {
                this.reconcileApproved(main.seq > recovery.seq ? main : recovery, main.seq > recovery.seq ? recovery : main);
            }
            this.agree();
        } catch (error) {
            try { main?.close(); } finally { recovery?.close(); }
            throw error;
        }
    }

    private get recovery(): SessionCopy {
        requireValid(!this.replica && this.localRecovery);
        return this.localRecovery;
    }

    private open(role: Role, create: boolean, resident = false): SessionCopy | undefined {
        const file = path.join(this.directory, `${role}.sqlite`);
        if (!create && !checkDatabaseFiles(file)) { return undefined; }
        try {
            return new SessionCopy(file, this.identity, role, create, { resident });
        } catch (error) {
            // An ownership, permissions or compatibility failure is not a
            // damaged copy. Never replace a database on those grounds.
            if (create || error instanceof WrongSession || !(error instanceof Error) ||
                (!(error instanceof SyntaxError) &&
                !/^(?:Review storage verification failed|database disk image is malformed|file is not a database|Recovery snapshot does not match its manifest|Invalid recovery |Missing or ambiguous review record)/i.test(error.message))) {
                throw error;
            }
            return undefined;
        }
    }

    private repair(source: SessionCopy, role: Role): SessionCopy {
        // Keep the surviving writer locked. On POSIX even closing the read
        // descriptor in copyFileSync can drop SQLite's process-wide locks.
        snapshot(source.verify());
        requireValid(!source.pending && source.one('PRAGMA wal_checkpoint(TRUNCATE)').every(v => v === 0));
        const quarantine = fs.mkdtempSync(path.join(this.directory, 'repair-'));
        const staged = path.join(quarantine, 'verified.sqlite');
        requireValid(!checkDatabaseFiles(staged, true));
        const fd = fs.openSync(staged, 'wx', 0o600);
        let reserved: fs.BigIntStats;
        try { reserved = fs.fstatSync(fd, { bigint: true }); }
        finally { fs.closeSync(fd); }
        const checkSnapshot = () => {
            source.checkIdentity();
            const file = regularFile(staged);
            requireValid(file && file.dev === reserved.dev && file.ino === reserved.ino && file.size > 0n);
        };
        // VACUUM INTO is used only for exceptional recovery. All persistent
        // references use explicit keys, never SQLite's implicit rowids.
        source.all('VACUUM INTO ?', staged);
        checkSnapshot();
        const clone = new SqliteDatabase(staged, false);
        try {
            requireValid(clone.first('PRAGMA journal_mode=WAL') === 'wal');
            clone.exec('PRAGMA synchronous=FULL');
            requireValid(clone.first('PRAGMA synchronous') === 2);
            clone.all('UPDATE store SET role=? WHERE role=? AND identity=?', role, source.role, this.identity);
            requireValid(clone.first('SELECT changes()') === 1);
        } finally { clone.close(); }
        const verified = new SessionCopy(staged, this.identity, role, false);
        try { requireValid(verified.chain === source.chain && verified.archive?.chain === source.archive?.chain); }
        finally { verified.close(); }
        checkSnapshot();
        requireValid(checkDatabaseFiles(staged, true));
        const name = `${role}.sqlite`;
        const target = path.join(this.directory, name);
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
            if (regularFile(target + suffix)) { fs.renameSync(target + suffix, path.join(quarantine, name + suffix)); }
        }
        fs.renameSync(staged, target);
        return new SessionCopy(target, this.identity, role, false);
    }

    // A positive host decision is the only way either of these sealed
    // receipts can have committed. Require a single, provable extension
    // of the other copy's exact chain. Never select by age or sequence alone.
    private reconcileApproved(source: SessionCopy, target: SessionCopy): void {
        const history = source.verify();
        const latest = history[history.length - 1];
        requireValid(latest?.op.startsWith('approved:') && latest.seq === target.seq + 1 &&
            latest.parent === target.head && (history[history.length - 2]?.chain ?? genesis) === target.chain &&
            source.archive?.chain === target.archive?.chain);
        snapshot(history);
        snapshot(target.verify());
        const staged = target.stageApproved(latest.op, latest);
        requireValid(staged.chain === latest.chain && staged.digest === latest.digest);
        target.commit();
        target.verify();
    }

    private agree(): void {
        const { main, recovery } = this;
        requireValid(!this.replica);
        main.checkIdentity();
        recovery.checkIdentity();
        requireValid(!this.uncertain && !recovery.pending && main.seq === recovery.seq &&
            main.head === recovery.head && main.chain === recovery.chain && main.archive?.chain === recovery.archive?.chain);
    }

    /** Migration and exceptional repairs start with both connections local.
     * Each ordinary writer then keeps its own connection for the session. */
    public async separate(): Promise<void> {
        if (this.replica) { return; }
        this.agree();
        const recovery = this.recovery;
        recovery.close();
        this.localRecovery = undefined;
        this.replica = new Replica(recovery.file, this.identity, this.main.sharedWriter);
        this.replicaStatus = await this.replica.request({ type: 'open' });
        this.checkReplica();
    }

    public async rejoin(reopen = true): Promise<void> {
        if (!this.replica) { return; }
        if (this.pendingCheckpoint) { await this.pendingCheckpoint; }
        if (reopen && this.checkpointFailure) { throw this.checkpointFailure; }
        this.opening = undefined;
        const file = this.replica.file;
        await this.replica.close();
        this.replica = undefined;
        this.replicaStatus = undefined;
        if (!reopen) { return; }
        this.localRecovery = new SessionCopy(file, this.identity, 'recovery', false);
        this.agree();
    }

    private checkReplica(): void {
        if (this.checkpointFailure) { throw this.checkpointFailure; }
        this.main.checkIdentity();
        requireValid(this.replica);
        this.replica.checkIdentity(this.replicaStatus?.walId);
        requireValid(!this.uncertain && this.replicaStatus?.head === this.main.head && !this.replicaStatus.pendingArchive &&
            this.replicaStatus.seq === this.main.seq && this.replicaStatus.chain === this.main.chain &&
            this.replicaStatus.archive === this.main.archive?.chain);
    }

    private async parallel<T>(request: ReplicaRequest, local: () => T | Promise<T>): Promise<[ReplicaStatus, T]> {
        // Always drain both requests. A rejected local read must not leave a
        // live replica response for the next operation (including shutdown).
        const [mirror, primary] = await Promise.allSettled([
            this.replica!.request(request), Promise.resolve().then(local)
        ]);
        if (mirror.status === 'rejected' || primary.status === 'rejected') {
            this.uncertain = true;
            if (mirror.status === 'rejected') { throw mirror.reason; }
            if (primary.status === 'rejected') { throw primary.reason; }
        }
        return [mirror.value, primary.value];
    }

    public publish(input: SessionDelta, authorize: AuthorizeSave): Promise<boolean> {
        return this.publishDelta(input, authorize);
    }

    private async publishDelta(input: SessionDelta, authorize: AuthorizeSave, foldProof?: string): Promise<boolean> {
        this.opening = undefined;
        const gate = new Int32Array(new SharedArrayBuffer(4));
        const decide = (operation: string) => {
            const approved = authorize(gate, operation);
            // A callback return value alone is not the host's one-shot
            // decision. Seal an untouched gate before either side can reuse it.
            const decision = Atomics.compareExchange(gate, 0, 0, -1);
            return decision === 1 && approved === true;
        };
        const main = this.main;
        if (!input.edits.length && input.header === main.header && !main.head.startsWith('import')) {
            if (this.replica) { this.checkReplica(); } else { this.agree(); }
            return decide(main.head);
        }
        await this.separate();
        this.checkReplica();
        const op = `approved:${randomUUID()}`;
        const delta = { ...input, edits: input.edits.map(row => ({ ...row, revision: main.seq + 1 })) };
        const peer = this.replica!;
        try {
            const [mirror, primary] = await this.parallel({ type: 'stage', op, delta, foldProof },
                () => main.stagePublication(op, delta, foldProof));
            requireValid(primary.chain === mirror.chain);
            this.checkReplica();
            // Both transactions are still private. Neither writer may
            // commit before the extension host releases this one-shot gate.
            const confirmation = peer.request({ type: 'decide', gate });
            let approved: boolean;
            try {
                try { approved = decide(op); }
                finally {
                    // An absent host cannot notify the other writer. Release
                    // it before our own rollback or FULL commit can block.
                    Atomics.compareExchange(gate, 0, 0, -1);
                    Atomics.notify(gate, 0);
                }
                primary.decide(approved);
            } finally {
                this.replicaStatus = await confirmation;
            }
            this.checkReplica();
            return approved;
        } catch (error) {
            main.rollback();
            this.uncertain = true;
            throw error;
        }
    }

    public get head(): string { return this.main.head; }
    public async readActive(): Promise<SavedSession | undefined> {
        if (!this.replica) { return this.read(); }
        this.checkReplica();
        if (this.opening?.head === this.head) {
            const { saved } = this.opening;
            this.opening = undefined;
            return saved;
        }
        const [status, current] = await this.parallel({ type: 'verify' }, () => snapshot(this.main.verify()));
        this.replicaStatus = status;
        this.checkReplica();
        return current;
    }

    public async readActiveArchive(): Promise<SavedSession | undefined> {
        if (!this.replica) { return this.readArchive(); }
        this.checkReplica();
        const [status, archive] = await this.parallel({ type: 'readArchive' }, () => this.main.readPinnedArchive());
        this.replicaStatus = status;
        this.checkReplica();
        return archive && snapshot([archive]);
    }

    public read(): SavedSession | undefined {
        const current = snapshot(this.main.verify());
        snapshot(this.recovery.verify());
        this.agree();
        return current;
    }
    public readArchive(): SavedSession | undefined {
        this.agree();
        const a = this.main.readPinnedArchive();
        const b = this.recovery.readPinnedArchive();
        requireValid(a?.chain === b?.chain && a?.chain === this.main.archive?.chain);
        return a && snapshot([a]);
    }

    public save(input: SessionDelta, authorize: () => boolean, operation: Operation = 'save'): boolean {
        this.agree();
        const { main, recovery } = this;
        if (operation === 'save' && !input.edits.length && input.header === main.header &&
            !main.head.startsWith('import')) { return authorize(); }
        const delta = { ...input, edits: input.edits.map(row => ({ ...row, revision: main.seq + 1 })) };
        const op = `${operation}:${randomUUID()}`;
        const digest = proof(main.head, op, delta);
        const parts = delta.edits.map(split);
        try {
            const primary = main.stage(delta, op, digest, parts);
            const backup = recovery.stage(delta, op, digest, parts);
            requireValid(primary.chain === backup.chain);
            recovery.commit();
            main.checkIdentity();
            recovery.checkIdentity();
            // The writer waits here for the extension host's last live
            // authorization. There is no event-loop turn before COMMIT.
            if (!authorize()) {
                main.rejectWrite();
                recovery.resolve(backup, false);
                return false;
            }
            main.commit();
            main.finish(primary);
            recovery.resolve(backup, true);
            this.agree();
            return true;
        } catch (error) {
            main.rollback();
            recovery.rollback();
            // Even a failed COMMIT may have reached disk. Reopen and
            // reconcile before allowing another write or a destructive action.
            this.uncertain = true;
            throw error;
        }
    }

    /** Archive changes retain the original decision order, not the ordinary
     * save gate. Verify both sides and build the primary's private pin while
     * the replica records an unconfirmed candidate on its own connection. */
    public async archiveActive(checkOwner: () => void, op = `archive:${randomUUID()}`): Promise<void> {
        // Immediately after migration or repair both copies can still be
        // local. Use the same final ownership check in that case too.
        await this.separate();
        const state = await this.readActive();
        requireValid(state?.header && this.replica && this.replicaStatus);
        const { main, replica } = this;
        const prior = this.replicaStatus;
        const delta = { header: state.header, bytes: state.bytes, snapshotCount: state.snapshotCount, edits: [] };
        try {
            const [prepared, primary] = await this.parallel({ type: 'stageArchive', op, delta },
                () => main.stageArchive(op, delta));
            requireValid(prepared.pendingArchive === primary.chain && primary.parent === prior.head &&
                prepared.head === prior.head && prepared.chain === prior.chain && prepared.seq === prior.seq &&
                prepared.archive === prior.archive);
            checkOwner();
            main.checkIdentity();
            replica.checkIdentity(prior.walId);
            main.commit();
            main.finish(primary);
            this.replicaStatus = await replica.request({ type: 'confirmArchive', chain: primary.chain });
            this.checkReplica();
        } catch (error) {
            main.rollback();
            // A lost reply on either side leaves the decision to a fresh
            // exclusive open. Never repeat an archive switch on this pair.
            this.uncertain = true;
            throw error;
        }
    }

    public window() {
        if (!this.replicaStatus) { return SqliteRecovery.pairWindow(this.main.index, this.recovery.index); }
        return SqliteRecovery.nextWindow(this.main.index.window(), this.replicaStatus.window);
    }

    public get checkpointRunning(): boolean { return !!this.pendingCheckpoint; }

    public startCheckpoint(role: Role): Promise<void> | undefined {
        if (!this.replica || !this.main.walId || !this.replicaStatus?.walId) { return; }
        this.checkReplica();
        requireValid(!this.pendingCheckpoint);
        // Repeated tiny edits can grow the WAL by megabytes while touching
        // the same few pages. Do not postpone their fold for worker startup.
        const window = role === 'main' ? this.main.index.window() : this.replicaStatus.window;
        if (this.main.bytes < minCheckpointBytes && (window.incrementBytes ?? 0) < minCheckpointBytes) { return; }
        const file = role === 'main' ? this.main.file : this.replica.file;
        const walId = role === 'main' ? this.main.walId : this.replicaStatus.walId;
        const work = checkpoint({ file, role, identity: this.identity, walId, engine: sqliteEngineId() });
        if (!work) { return; }
        // The request queue does not await this work. Observe failures even
        // when there are no further requests until shutdown.
        this.pendingCheckpoint = work.catch(error => {
            this.checkpointFailure = error;
        }).finally(() => { this.pendingCheckpoint = undefined; });
        return this.pendingCheckpoint;
    }

    public async maintain(
        shouldYield: () => boolean = () => false,
        waitingSave?: () => WaitingSave | undefined
    ): Promise<boolean | undefined> {
        if (recoveryDelay(this.window(), Date.now()) !== 0) { return; }
        await this.separate();
        this.checkReplica();
        const peer = this.replica!;
        this.opening = undefined;
        let saved: boolean | undefined;
        try {
            await SqliteRecovery.foldPair(this.main, {
                window: this.replicaStatus!.window,
                prepare: async chain => {
                    const state = await peer.request({ type: 'prepareFold', chain });
                    requireValid(state.foldProof && state.chain === chain);
                    return state.foldProof;
                },
                finish: async proof => {
                    this.replicaStatus = await peer.request({ type: 'finishFold', proof });
                },
                finishTogether: waitingSave && (async proof => {
                    // No queue entry may execute between the two checks. Let
                    // messages that arrived during rewrite/readback become
                    // visible before either writer starts a standalone sync.
                    [this.replicaStatus] = await this.parallel({ type: 'stageFold', proof }, () => this.main.stageFold(proof));
                    await yieldToHost();
                    this.checkReplica();
                    const next = waitingSave();
                    if (next && next.parent === this.head && next.delta.header && next.delta.edits.length) {
                        saved = await this.publishDelta(next.delta, next.authorize, proof);
                    } else {
                        [this.replicaStatus] = await this.parallel({ type: 'commitFold', proof }, () => this.main.commitFold(proof));
                    }
                })
            }, this.main.chain, Date.now(), () => {
                this.checkReplica();
                return shouldYield();
            });
            this.checkReplica();
            return saved;
        } catch (error) {
            this.uncertain = true;
            // A successful stage may have a failed peer, or the final owner
            // check may have thrown before either side saw a decision.
            this.main.abortFold();
            await peer.request({ type: 'abortFold' }).catch(() => undefined);
            throw error;
        }
    }

    public async shutdown(): Promise<void> {
        // Finalize the writers in parallel, but only once the auxiliary
        // connections have gone. SQLite's last close owns the remaining WAL.
        await this.pendingCheckpoint;
        const peer = this.rejoin(false);
        try { this.close(); } finally { await peer; }
        if (this.checkpointFailure) { throw this.checkpointFailure; }
    }

    public close(): void {
        try { this.main.close(); } finally { this.localRecovery?.close(); }
    }
}
