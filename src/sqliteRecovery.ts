import { createHash } from 'node:crypto';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import type { SessionEdit } from './sessionChanges';
import { planRecoveryFold, recoveryDelay, recoverySnapshot, type RecoveryGeneration, type RecoveryWindow } from './sessionRecovery';

/** One connection, owned by the serialized writer. A commit can wait for
 * disk off the host thread. No other request may use it until it settles. */
export interface RecoveryConnection {
    all(sql: string, ...params: (string | number | null | Buffer)[]): unknown[][];
    exec(sql: string): void;
    beginWrite(): void;
    commit(): void | Promise<void>;
    rollback(): void;
}

export interface StoredEdit extends SessionEdit {
    readonly sourceSeq: number;
    readonly sourcePos: number;
}

export interface VerifiedReceipt extends RecoveryGeneration<StoredEdit> {
    readonly digest: string;
    readonly chain: string;
}

export interface RecoveryCopy {
    readonly index: SqliteRecovery;
    /** Validate identity, role, receipt chain, checksums and retained roots
     * on this connection, including any still-unconfirmed tail. */
    verify(): readonly VerifiedReceipt[] | Promise<readonly VerifiedReceipt[]>;
}

/** A worker sends the logical proof, never its SQLite row ids or bodies. */
export interface RemoteFold {
    window: RecoveryWindow;
    prepare(chain: string): Promise<string>;
    finish(proof?: string): Promise<void>;
    /** Both writers are due. Their owner can hold both verified changes
     * until it chooses a standalone or a combined commit. */
    finishTogether?(proof: string): Promise<void>;
}

interface FoldPlan {
    proof: string;
    history: readonly VerifiedReceipt[];
    base: VerifiedReceipt;
    chain: string;
    currentDigest: string;
    owners: string;
}

// A retained edit can outlive its original receipt. Only its immutable
// (seq,pos) and body references survive. Sequence numbers are never rebased.
export const recoverySchema = `
    CREATE TABLE receipt(
        seq INTEGER PRIMARY KEY CHECK(seq>0), op TEXT NOT NULL UNIQUE, parent TEXT NOT NULL UNIQUE,
        proof TEXT NOT NULL, header TEXT, bytes INTEGER NOT NULL, snapshots INTEGER NOT NULL,
        sealed INTEGER NOT NULL CHECK(sealed IN(0,1)), confirmed_at INTEGER,
        CHECK((sealed=1 AND confirmed_at IS NOT NULL AND confirmed_at>=0)
            OR (sealed=0 AND confirmed_at IS NULL))
    ) STRICT;
    CREATE TABLE body(
        id INTEGER PRIMARY KEY, codec TEXT NOT NULL, len INTEGER NOT NULL,
        checksum TEXT NOT NULL, data BLOB NOT NULL
    ) STRICT;
    CREATE TABLE edit(
        seq INTEGER NOT NULL, pos INTEGER NOT NULL, tab TEXT NOT NULL, k TEXT NOT NULL,
        revision INTEGER NOT NULL, ord INTEGER NOT NULL, detail TEXT,
        body1 INTEGER REFERENCES body(id), body2 INTEGER REFERENCES body(id),
        PRIMARY KEY(seq,pos), UNIQUE(seq,tab,k)
    ) STRICT;
    CREATE INDEX edit_identity ON edit(tab,k,seq);
    CREATE TABLE recovery_root(
        name TEXT PRIMARY KEY, seq INTEGER NOT NULL CHECK(seq>0), op TEXT NOT NULL,
        parent TEXT NOT NULL, digest TEXT NOT NULL, chain TEXT NOT NULL, header TEXT,
        bytes INTEGER NOT NULL, snapshots INTEGER NOT NULL, manifest TEXT NOT NULL
    ) STRICT;
    CREATE TABLE recovery_ref(
        name TEXT NOT NULL REFERENCES recovery_root(name), slot INTEGER NOT NULL,
        seq INTEGER NOT NULL, pos INTEGER NOT NULL,
        PRIMARY KEY(name,slot), UNIQUE(name,seq,pos),
        FOREIGN KEY(seq,pos) REFERENCES edit(seq,pos)
    ) STRICT;
    CREATE INDEX recovery_owners ON recovery_ref(seq,pos);
    CREATE INDEX edit_before_body ON edit(body1) WHERE body1 IS NOT NULL;
    CREATE INDEX edit_after_body ON edit(body2) WHERE body2 IS NOT NULL;
`;

const active = 'session';
// Bound each maintenance statement to 256 bindings or fewer. Give incoming
// requests a turn between batches, without relinquishing the transaction.
const indexBatchSize = 64;
const unreferencedBody = `NOT EXISTS (SELECT 1 FROM edit WHERE body1=body.id)
    AND NOT EXISTS (SELECT 1 FROM edit WHERE body2=body.id)`;

// A frozen, unreadable observation may carry an empty placeholder or a
// previous display string. Neither is evidence of a supported text body.
const privateObservation = `tab='stoppedReviews' AND json_extract(detail,'$.reviewKind') IS NOT 'text'`;
function textBody(alias: 'b' | 'prior'): string {
    return `NOT EXISTS (SELECT 1 FROM edit WHERE body1=${alias}.id AND ${privateObservation})`;
}

// Match bytes, not just an index key. Choosing the lowest ID makes every
// duplicate point directly to a survivor, never to another pending removal.
const earlierBody = `SELECT prior.id FROM body prior
    WHERE prior.checksum=b.checksum AND prior.id<b.id AND prior.codec=b.codec
        AND prior.len=b.len AND prior.data=b.data AND ${textBody('prior')} ORDER BY prior.id LIMIT 1`;

function manifestHeader(name: string, receipt: VerifiedReceipt) {
    const { seq, op, parent, digest, chain, header, bytes, snapshotCount } = receipt;
    return [name, seq, op, parent, digest, chain, header, bytes, snapshotCount];
}

function manifestEdit(row: StoredEdit) {
    return [row.sourceSeq, row.sourcePos, row.table, row.key, row.revision, row.order, row.json];
}

function manifest(name: string, receipt: VerifiedReceipt): string {
    const hash = createHash('sha256').update(JSON.stringify(manifestHeader(name, receipt)));
    for (const row of receipt.edits) {
        hash.update(JSON.stringify(manifestEdit(row)));
    }
    return hash.digest('hex');
}

// The write and independent read already hash both manifests. Compare their
// exact inputs, including physical slots, without serializing both bodies again.
function sameBase(actual: VerifiedReceipt, expected: VerifiedReceipt): boolean {
    const same = (a: readonly unknown[], b: readonly unknown[]) =>
        a.length === b.length && a.every((value, i) => value === b[i]);
    return actual.edits.length === expected.edits.length &&
        same(manifestHeader(active, actual), manifestHeader(active, expected)) &&
        actual.edits.every((row, i) => same(manifestEdit(row), manifestEdit(expected.edits[i])));
}

// The replay sort uses insertion order to break ties. Preserve the original
// layout for older or unusual inputs that do not have a distinct order per row.
function hasOrderTies(rows: readonly StoredEdit[]): boolean {
    const orders = new Map<SessionEdit['table'], Set<number>>();
    for (const row of rows) {
        let seen = orders.get(row.table);
        if (!seen) { seen = new Set(); orders.set(row.table, seen); }
        if (seen.has(row.order)) { return true; }
        seen.add(row.order);
    }
    return false;
}

// Replaying a deletion shifts the rest of the Map, not the immutable edits.
// Keep surviving rows at their old dense slots and fill holes with new rows
// or survivors from the truncated tail. Only this copy's verified rows qualify.
function retainSlots(prior: VerifiedReceipt, previous: readonly StoredEdit[], current: readonly StoredEdit[]) {
    const displaced = previous.some((row, slot) => row.sourceSeq <= prior.seq && prior.edits[slot] !== row);
    if (!displaced || hasOrderTies(previous) || hasOrderTies(current)) { return previous; }

    const remaining = new Set(previous);
    const layout = new Array<StoredEdit>(previous.length);
    for (let slot = 0; slot < Math.min(prior.edits.length, previous.length); slot++) {
        const row = prior.edits[slot];
        if (remaining.delete(row)) { layout[slot] = row; }
    }
    let slot = 0;
    for (const row of remaining) {
        while (layout[slot]) { slot++; }
        layout[slot++] = row;
    }
    return layout;
}

// A deletion and recreation can change iteration order if only one side
// previously folded. Never compare physical slots or local body references.
export function logicalDigest(receipt: VerifiedReceipt): string {
    const { seq, op, chain, header, bytes, snapshotCount, edits } = receipt;
    const hash = createHash('sha256').update(JSON.stringify([seq, op, chain, header, bytes, snapshotCount]));
    const ordered = [...edits].sort((a, b) => {
        if (a.table !== b.table) { return a.table < b.table ? -1 : 1; }
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    for (const row of ordered) {
        hash.update(JSON.stringify([row.table, row.key, row.revision, row.order, row.json!.length]));
        hash.update(row.json!);
    }
    return hash.digest('hex');
}

function ordinal(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new Error('Invalid recovery index');
    }
    return value;
}

function text(value: unknown): string {
    if (typeof value !== 'string' || !value) { throw new Error('Invalid recovery metadata'); }
    return value;
}

/** Per-copy index over the writer's receipt, edit and body tables. Roots
 * other than the active base are independent pins (e.g. a Git archive).
 * The caller supplies the same body-verifying decoder used for live reads. */
export class SqliteRecovery {
    private folding = false;
    private prepared?: FoldPlan;

    public constructor(
        private readonly db: RecoveryConnection,
        private readonly decode: (seq: number, pos: number, fields: unknown[]) => StoredEdit
    ) {}

    public window(): RecoveryWindow {
        // After a fold the first surviving receipt is the newest operation
        // already accounted for. Before the first fold it is the initial save.
        const [[count, first, nextSeq]] = this.db.all(`SELECT COUNT(*), (SELECT confirmed_at FROM receipt
            WHERE sealed=1 ORDER BY seq LIMIT 1 OFFSET 1), (SELECT seq FROM receipt
            WHERE sealed=1 ORDER BY seq LIMIT 1 OFFSET 1) FROM receipt WHERE sealed=1`);
        const increments = Math.max(0, ordinal(count) - 1);
        if (!increments) { return { increments: 0 }; }
        // Count only newly referenced bytes in sealed increments. The initial
        // snapshot, retained tail, active pins and unconfirmed writes are not
        // new work. Read lengths, never payloads or an aggregate of the base.
        const [[bytes]] = this.db.all(`SELECT COALESCE(SUM(COALESCE(a.len,0)+COALESCE(b.len,0)),0)
            FROM edit e JOIN receipt r ON e.seq=r.seq
            LEFT JOIN body a ON a.id=e.body1 LEFT JOIN body b ON b.id=e.body2
            WHERE e.seq>=? AND r.sealed=1`, ordinal(nextSeq));
        return { increments, firstIncrementAt: ordinal(first), incrementBytes: ordinal(bytes) };
    }

    /** A crash can leave either copy compacted. Never let the newer
     * window postpone a deadline on the other side. */
    public static pairWindow(primary: SqliteRecovery, recovery: SqliteRecovery): RecoveryWindow {
        return SqliteRecovery.nextWindow(primary.window(), recovery.window());
    }

    public static nextWindow(a: RecoveryWindow, b: RecoveryWindow): RecoveryWindow {
        const now = Date.now();
        return (recoveryDelay(a, now) ?? Infinity) < (recoveryDelay(b, now) ?? Infinity) ? a : b;
    }

    /** Each copy may be at a different physical base. Validate both before
     * reclaiming either. The production replica owns a separate connection;
     * the local adapter is also used by offline recovery checks. */
    public static async foldPair(
        primary: RecoveryCopy, recovery: RecoveryCopy | RemoteFold, expectedChain: string, now: number,
        shouldYield: () => boolean = () => false
    ): Promise<boolean> {
        const a = primary.index;
        const local = 'index' in recovery ? recovery.index : undefined;
        if (a.db === local?.db) { throw new Error('Recovery requires independent copies'); }
        if (a.folding || local?.folding) { throw new Error('Recovery fold already in progress'); }
        const b: RemoteFold = 'index' in recovery ? {
            window: recovery.index.window(),
            prepare: chain => recovery.index.prepareFold(recovery, chain),
            finish: proof => recovery.index.finishFold(recovery, proof)
        } : recovery;
        const mainDue = recoveryDelay(a.window(), now) === 0;
        const recoveryDue = recoveryDelay(b.window, now) === 0;
        if (!mainDue && !recoveryDue) { return false; }
        let remotePrepared = false;
        try {
            const [mirror, main] = await Promise.allSettled([
                b.prepare(expectedChain), a.prepareFold(primary, expectedChain)
            ]);
            if (mirror.status === 'rejected') { throw mirror.reason; }
            remotePrepared = true;
            if (main.status === 'rejected') { throw main.reason; }
            if (main.value !== mirror.value) { throw new Error('Recovery copies disagree'); }
            await yieldToHost();
            if (shouldYield()) { return false; }
            remotePrepared = false;
            if (mainDue && recoveryDue && b.finishTogether) {
                await b.finishTogether(main.value);
                return true;
            }
            const backup = b.finish(recoveryDue ? mirror.value : undefined);
            // On one thread retain the recovery-first interrupt boundary. On
            // separate threads the two short transactions can overlap.
            if (local) { await backup; }
            const committed = await Promise.allSettled([
                backup, a.finishFold(primary, mainDue ? main.value : undefined)
            ]);
            for (const result of committed) {
                if (result.status === 'rejected') { throw result.reason; }
            }
            return true;
        } finally {
            a.cancelFold();
            if (remotePrepared) { await b.finish(); }
        }
    }

    public async prepareFold(copy: RecoveryCopy, expectedChain: string): Promise<string> {
        if (this.folding) { throw new Error('Recovery fold already in progress'); }
        this.folding = true;
        try {
            const history = await copy.verify();
            this.checkHistory(expectedChain, history);
            const { previous, latest, current } = planRecoveryFold(history);
            const base = {
                ...history[history.length - 2],
                edits: retainSlots(history[0], previous.edits, current.edits)
            };
            const head = { ...history[history.length - 1], edits: current.edits };
            const owners = this.db.all('SELECT name FROM recovery_root WHERE name<>? ORDER BY name', active)
                .map(([name]) => [name, logicalDigest(this.read(text(name))!)]);
            const currentDigest = logicalDigest(head);
            const proof = JSON.stringify([expectedChain, latest.op, logicalDigest(base), currentDigest, owners]);
            this.prepared = { proof, history, base, chain: expectedChain, currentDigest, owners: this.owners() };
            return proof;
        } catch (error) {
            this.cancelFold();
            throw error;
        }
    }

    private cancelFold(): void {
        this.prepared = undefined;
        this.folding = false;
    }

    public read(name = active): VerifiedReceipt | undefined {
        const rows = this.db.all(`SELECT seq,op,parent,digest,chain,header,bytes,snapshots,manifest
            FROM recovery_root WHERE name=?`, name);
        if (!rows.length) { return undefined; }
        const [seq, op, parent, digest, chain, header, bytes, count, expected] = rows[0];
        const edits = this.db.all(`SELECT r.slot,r.seq,r.pos,e.tab,e.k,e.revision,e.ord,e.detail,e.body1,e.body2
            FROM recovery_ref r JOIN edit e ON e.seq=r.seq AND e.pos=r.pos WHERE r.name=? ORDER BY r.slot`, name)
            .map(([slot, sourceSeq, pos, ...fields], index) => {
                if (slot !== index || ordinal(sourceSeq) > ordinal(seq)) { throw new Error('Invalid recovery reference'); }
                const edit = this.decode(ordinal(sourceSeq), ordinal(pos), fields);
                if (edit.json === undefined || edit.sourceSeq !== sourceSeq || edit.sourcePos !== pos) {
                    throw new Error('Invalid retained edit');
                }
                return edit;
            });
        const root: VerifiedReceipt = {
            seq: ordinal(seq), op: text(op), parent: text(parent), digest: text(digest), chain: text(chain),
            header: header === null ? undefined : text(header), bytes: ordinal(bytes), snapshotCount: ordinal(count),
            sealed: true, edits
        };
        if (manifest(name, root) !== expected) { throw new Error('Recovery snapshot does not match its manifest'); }
        recoverySnapshot([root]);
        return root;
    }

    /** Pins are created/released only as part of the owning operation's
     * transaction. They are never expired by the maintenance clock. */
    public pin(name: string, history: readonly VerifiedReceipt[]): VerifiedReceipt {
        if (!name || name === active) { throw new Error('Invalid recovery pin'); }
        const snapshot = recoverySnapshot(history);
        const head = history[history.length - 1];
        return this.updatePin(() => {
            this.insert(name, { ...head, edits: snapshot.edits });
            const verified = this.read(name);
            if (!verified || verified.chain !== head.chain) { throw new Error('Invalid recovery pin'); }
            return verified;
        });
    }

    public release(name: string): void {
        if (!name || name === active) { throw new Error('Invalid recovery pin'); }
        this.updatePin(() => this.remove(name));
    }

    public async finishFold(copy: RecoveryCopy, proof?: string, mode: 'commit' | 'stage' = 'commit'): Promise<void> {
        try {
            if (proof === undefined) { return; }
            if (!this.prepared || proof !== this.prepared.proof) { throw new Error('Stale recovery fold'); }
            const { history, base, chain, currentDigest, owners } = this.prepared;
            this.db.beginWrite();
            try {
                this.checkHistory(chain, history);
                if (this.owners() !== owners) { throw new Error('Recovery owners changed'); }
                await this.replaceBase(base);
                await this.prune(base.seq);
                const pair = await copy.verify();
                this.checkHistory(chain, pair);
                if (pair.length !== 2 || !sameBase(pair[0], base) ||
                    logicalDigest({ ...pair[1], edits: recoverySnapshot(pair).edits }) !== currentDigest ||
                    this.owners() !== owners) {
                    throw new Error('Recovery verification failed after folding');
                }
                if (mode === 'commit') { await this.db.commit(); }
            } catch (error) {
                this.db.rollback();
                throw error;
            }
        } finally { this.cancelFold(); }
    }

    private checkHistory(expectedChain: string, history: readonly VerifiedReceipt[]): void {
        const stored = this.db.all(`SELECT seq,op,digest,1 AS sealed FROM recovery_root WHERE name=?
            UNION ALL SELECT seq,op,proof,sealed FROM receipt ORDER BY seq`, active);
        if (!history.length || history.length !== stored.length || history[history.length - 1].chain !== expectedChain ||
            stored.some(([seq, op, proof, sealed], index) => {
                const receipt = history[index];
                return sealed !== 1 || !receipt.sealed || seq !== receipt.seq ||
                    op !== receipt.op || proof !== receipt.digest;
            })) {
            throw new Error('Recovery history changed or is awaiting confirmation');
        }
    }

    private owners(): string {
        return JSON.stringify(this.db.all('SELECT name,manifest FROM recovery_root WHERE name<>? ORDER BY name', active));
    }

    private updatePin<T>(change: () => T): T {
        if (this.folding) { throw new Error('Cannot change recovery pins during a fold'); }
        this.db.exec('SAVEPOINT recovery_pin');
        try {
            const result = change();
            this.db.exec('RELEASE recovery_pin');
            return result;
        } catch (error) {
            this.db.exec('ROLLBACK TO recovery_pin');
            this.db.exec('RELEASE recovery_pin');
            throw error;
        }
    }

    /** Add only derived, non-unique indexes to format 1. Build them in the
     * writer's transaction, never while inspecting or opening a store. */
    public ensureBodyIndexes(): void {
        // A common body can have thousands of text owners. Check only the
        // private observations, not all owners on every new reference.
        this.db.exec(`CREATE INDEX IF NOT EXISTS body_checksum ON body(checksum);
            CREATE INDEX IF NOT EXISTS edit_private_body ON edit(body1) WHERE ${privateObservation}`);
    }

    public findBody(checksum: string, codec: string, data: Buffer): number | undefined {
        const rows = this.db.all(`SELECT id FROM body b WHERE checksum=? AND codec=? AND len=?
            AND data=? AND ${textBody('b')} LIMIT 1`, checksum, codec, data.length, data);
        return rows.length ? ordinal(rows[0][0]) : undefined;
    }

    /** A discarded edit owns its reference, not the bytes. Undo can retain
     * the same body in either slot, even after its receipt has been folded. */
    public releaseBodies(references: readonly unknown[]): void {
        const ids = [...new Set(references.filter(id => id !== null).map(ordinal))];
        for (let start = 0; start < ids.length; start += indexBatchSize) {
            const batch = ids.slice(start, start + indexBatchSize);
            const params = batch.map(() => '?').join(',');
            this.db.all(`DELETE FROM body WHERE id IN (${params}) AND ${unreferencedBody}`, ...batch);
        }
    }

    public shareConfirmedBodies(seq: number): boolean {
        this.ensureBodyIndexes();
        if (seq === 1) { return false; }
        const candidates = this.db.all(`SELECT b.id, (${earlierBody}) FROM body b WHERE b.id IN (
            SELECT body1 FROM edit WHERE seq=? UNION ALL SELECT body2 FROM edit WHERE seq=?
        ) AND ${textBody('b')}`, seq, seq);
        return this.mergeBodies(candidates);
    }

    private mergeBodies(candidates: unknown[][]): boolean {
        const replaced: number[] = [];
        for (const [id, prior] of candidates) {
            if (prior === null) { continue; }
            const from = ordinal(id), to = ordinal(prior);
            this.db.all('UPDATE edit SET body1=? WHERE body1=?', to, from);
            this.db.all('UPDATE edit SET body2=? WHERE body2=?', to, from);
            replaced.push(from);
        }
        this.releaseBodies(replaced);
        return replaced.length > 0;
    }

    private async prune(through: number): Promise<void> {
        this.db.all('DELETE FROM receipt WHERE seq<=? AND sealed=1', through);
        this.db.all(`DELETE FROM edit WHERE seq<=? AND NOT EXISTS (
            SELECT 1 FROM recovery_ref r WHERE r.seq=edit.seq AND r.pos=edit.pos
        )`, through);
        // Walk forwards even when most bodies are pinned. Bound the number
        // of payloads freed at once, not just the number of SQL bindings.
        let after = 0;
        for (;;) {
            const removed = this.db.all(`DELETE FROM body WHERE id IN (
                SELECT id FROM body WHERE id>? AND ${unreferencedBody} ORDER BY id LIMIT ?
            ) RETURNING id`, after, indexBatchSize);
            if (removed.length < indexBatchSize) { break; }
            after = Math.max(...removed.map(([id]) => ordinal(id)));
            await yieldToHost();
        }
        // Old writers can leave identical, still-live bodies. Consolidate
        // only at a verified fold, not while saving a single changed file.
        this.ensureBodyIndexes();
        const duplicates = this.db.all(`SELECT id FROM body WHERE checksum IN (
            SELECT checksum FROM body GROUP BY checksum HAVING count(*)>1
        )`);
        for (let start = 0; start < duplicates.length; start += indexBatchSize) {
            if (start) { await yieldToHost(); }
            const ids = duplicates.slice(start, start + indexBatchSize).map(([id]) => ordinal(id));
            const params = ids.map(() => '?').join(',');
            this.mergeBodies(this.db.all(`SELECT b.id, (${earlierBody}) FROM body b
                WHERE b.id IN (${params}) AND ${textBody('b')}`, ...ids));
        }
    }

    private async replaceBase(root: VerifiedReceipt): Promise<void> {
        const prior = this.db.all('SELECT slot,seq,pos FROM recovery_ref WHERE name=? ORDER BY slot', active);
        // Clear changed slots first. A deletion can shift a live reference
        // to a lower slot, which must not violate the unique owner constraint.
        const unchanged = new Set<number>();
        for (let start = 0; start < prior.length; start += indexBatchSize) {
            if (start) { await yieldToHost(); }
            const removed: number[] = [];
            for (const [slot, seq, pos] of prior.slice(start, start + indexBatchSize)) {
                const index = ordinal(slot);
                const row = root.edits[index];
                if (row?.sourceSeq === seq && row.sourcePos === pos) { unchanged.add(index); }
                else { removed.push(index); }
            }
            if (removed.length) {
                const slots = removed.map(() => '?').join(',');
                this.db.all(`DELETE FROM recovery_ref WHERE name=? AND slot IN (${slots})`, active, ...removed);
            }
        }
        this.writeRoot(active, root, true);
        for (let start = 0; start < root.edits.length; start += indexBatchSize) {
            if (start) { await yieldToHost(); }
            const params: (string | number)[] = [];
            const end = Math.min(start + indexBatchSize, root.edits.length);
            for (let slot = start; slot < end; slot++) {
                if (unchanged.has(slot)) { continue; }
                const row = root.edits[slot];
                params.push(active, slot, row.sourceSeq, row.sourcePos);
            }
            if (params.length) {
                const values = Array(params.length / 4).fill('(?,?,?,?)').join(',');
                this.db.all(`INSERT INTO recovery_ref VALUES${values}`, ...params);
            }
        }
    }

    private writeRoot(name: string, root: VerifiedReceipt, replace: boolean): void {
        const { seq, op, parent, digest, chain, header, bytes, snapshotCount } = root;
        const update = ` ON CONFLICT(name) DO UPDATE SET seq=excluded.seq,op=excluded.op,parent=excluded.parent,
            digest=excluded.digest,chain=excluded.chain,header=excluded.header,bytes=excluded.bytes,
            snapshots=excluded.snapshots,manifest=excluded.manifest`;
        this.db.all('INSERT INTO recovery_root VALUES(?,?,?,?,?,?,?,?,?,?)' + (replace ? update : ''),
            name, seq, op, parent, digest, chain, header ?? null, bytes, snapshotCount, manifest(name, root));
    }

    private insert(name: string, root: VerifiedReceipt): void {
        this.writeRoot(name, root, false);
        for (const [slot, row] of root.edits.entries()) {
            this.db.all('INSERT INTO recovery_ref VALUES(?,?,?,?)', name, slot, row.sourceSeq, row.sourcePos);
        }
    }

    private remove(name: string): void {
        this.db.all('DELETE FROM recovery_ref WHERE name=?', name);
        this.db.all('DELETE FROM recovery_root WHERE name=?', name);
    }
}
