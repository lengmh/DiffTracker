import type { PersistedRevertItem, PersistedRevertRecord, PersistedTrackerState } from './sessionState';

// Names here are the V5 projection, independent of a database or log format.
// History headers carry an empty items array. Items have their own keys so a
// partial Undo does not copy the remaining before/after texts into the write.
export const collections = [
    'fileSnapshots', 'fileModes', 'baselineExistingFiles', 'unresolvedBaselineFiles',
    'opaqueBaselineFiles', 'largeFileReminders', 'retainedReviewPaths', 'coverageGaps',
    'legacyWatchExcludeByRoot', 'gitContexts', 'revertHistory', 'stoppedReviews'
] as const;

type Collection = typeof collections[number];
export type SessionHeader = Omit<PersistedTrackerState, Collection | 'migratedFromV1' | 'version'> & { version: 5 };
type SessionValues = {
    [K in Collection]: NonNullable<PersistedTrackerState[K]>[number]
} & { revertItems: PersistedRevertItem };
export type SessionTable = keyof SessionValues;
export type DirectTable = Exclude<SessionTable, 'revertItems' | 'revertHistory'>;

export interface SessionEdit {
    readonly table: SessionTable;
    readonly key: string;
    readonly revision: number;
    /** Undefined is a tombstone. An empty string is a real value. */
    readonly json?: string;
    /** Insertion sequence for modes, stable sort ties, and ordered history. */
    readonly order: number;
}

export interface SessionCapture {
    readonly revision: number;
    readonly header?: string;
    readonly edits: readonly SessionEdit[];
}

export interface SessionWrite {
    readonly parent: number;
    readonly capture: SessionCapture;
    readonly edits: readonly SessionEdit[];
    readonly logicalBytes: number;
    readonly snapshotCount: number;
    readonly exceedsLimit: boolean;
}

interface PendingEntry {
    edit: SessionEdit;
    read?: () => unknown;
}

function emptyProjection(header: SessionHeader): string {
    if (header.version !== 5 || 'migratedFromV1' in header) {
        throw new Error('Only current session headers can be written');
    }
    const state: Partial<PersistedTrackerState> = { ...header };
    for (const name of collections) {
        if (name !== 'stoppedReviews' || !header.isRecording) { state[name] = []; }
    }
    return JSON.stringify(state);
}

/** One journal per active storage identity. Capture freezes the queue input.
 * Prepare checks quotas against the last published parent. Only publish can
 * acknowledge those changes. Failed and merely prepared writes stay pending. */
export class SessionChanges {
    private clock = 0;
    private published = 0;
    private readonly pending = new Map<SessionTable, Map<string, PendingEntry>>();
    private readonly sizes = new Map<SessionTable, Map<string, number>>();
    // Share immutable text with the projection, not a second copy of the row JSON.
    // A queued edit can outlive its entry in pending, so key its text by edit.
    private readonly snapshotTexts = new WeakMap<SessionEdit, string>();
    private readonly publishedSnapshots = new Map<string, { text: string; order: number }>();
    private readonly captures = new WeakSet<SessionCapture>();
    private readonly writes = new WeakSet<SessionWrite>();
    private rowBytes = 0;
    private history = new Map<string, { order: number; item?: PersistedRevertItem }>();
    private invalid = false;

    /** Resume the exact durable index, including history order. A restart
     * must not turn the next small edit into another initial import. */
    public constructor(rows: readonly SessionEdit[] = []) {
        for (const row of rows) {
            if (row.json === undefined) { throw new Error('Unexpected tombstone in active rows'); }
            let sizes = this.sizes.get(row.table);
            if (!sizes) { sizes = new Map(); this.sizes.set(row.table, sizes); }
            if (sizes.has(row.key)) { throw new Error('Duplicate active session row'); }
            const size = Buffer.byteLength(row.json);
            sizes.set(row.key, size);
            this.rowBytes += size;
            this.clock = Math.max(this.clock, row.order, row.revision);
            if (row.table === 'fileSnapshots') {
                this.publishedSnapshots.set(row.key, { text: this.snapshotText(row), order: row.order });
            } else if (row.table === 'revertHistory' || row.table === 'revertItems') {
                this.history.set(row.key, {
                    order: row.order, item: row.table === 'revertItems' ? JSON.parse(row.json) : undefined
                });
            }
        }
    }

    /** Cold rows are decoded once for both the journal and the projection. */
    public snapshotText(row: SessionEdit): string {
        const text = this.snapshotTexts.get(row);
        if (text !== undefined) { return text; }
        const value = JSON.parse(row.json!);
        if (!Array.isArray(value) || value.length !== 2 || value[0] !== row.key || typeof value[1] !== 'string') {
            throw new Error('Invalid session snapshot');
        }
        this.snapshotTexts.set(row, value[1]);
        return value[1];
    }

    public replace(table: DirectTable, key: string, json: string, order: number): void {
        this.record(table, key, json, order);
    }

    public put<K extends DirectTable>(table: K, key: string, value: SessionValues[K], order = 0): void {
        const edit = this.record(table, key, JSON.stringify(value), order);
        if (table === 'fileSnapshots' && Array.isArray(value) && value.length === 2 &&
            value[0] === key && typeof value[1] === 'string') {
            this.snapshotTexts.set(edit, value[1]);
        }
    }

    /** Use a live reader for mutable evidence. Nested changes while a write is
     * pending need not be accompanied by another Map.set on the same key. */
    public watch<K extends DirectTable>(table: K, key: string, read: () => SessionValues[K] | undefined, order = 0): void {
        this.record(table, key, JSON.stringify(read()), order, read);
    }

    public remove(table: DirectTable, key: string): void {
        this.record(table, key, undefined, 0);
    }

    private record(table: SessionTable, key: string, json: string | undefined, order: number, read?: () => unknown): SessionEdit {
        let entries = this.pending.get(table);
        if (!entries) {
            entries = new Map();
            this.pending.set(table, entries);
        }
        const edit = Object.freeze({ table, key, json, order, revision: ++this.clock });
        entries.set(key, { edit, read });
        return edit;
    }

    private refresh(entry: PendingEntry): SessionEdit {
        if (entry.read) {
            const json = JSON.stringify(entry.read());
            if (json !== entry.edit.json) {
                entry.edit = Object.freeze({ ...entry.edit, json, revision: ++this.clock });
            }
        }
        return entry.edit;
    }

    /** IDs need not be unique in legacy history. Preserve occurrence and
     * relative order, even when earlier records or batch members disappear. */
    public setHistory(records: readonly PersistedRevertRecord[]): void {
        if (records.some(record => record.items.length === 0)) {
            throw new Error('A saved Undo record needs at least one item');
        }
        const next: typeof this.history = new Map();
        const occurrences = new Map<string, number>();
        const unique = (parts: string[]): string => {
            const identity = JSON.stringify(parts);
            const index = occurrences.get(identity) ?? 0;
            occurrences.set(identity, index + 1);
            return JSON.stringify([...parts, index]);
        };
        let last = 0;
        for (const record of records) {
            const owner = unique(['record', record.id, record.createdAt]);
            const oldOrder = this.history.get(owner)?.order;
            if (oldOrder && oldOrder > last) {
                last = oldOrder;
            } else {
                last = ++this.clock;
                const header = { id: record.id, createdAt: record.createdAt, items: [] };
                this.record('revertHistory', owner, JSON.stringify(header), last);
            }
            next.set(owner, { order: last });
            let itemOrder = 0;
            for (const item of record.items) {
                const key = unique([owner, 'item', item.filePath]);
                const previous = this.history.get(key);
                if (previous?.item && previous.order > itemOrder && sameRevertItem(item, previous.item)) {
                    itemOrder = previous.order;
                    next.set(key, previous);
                    continue;
                }
                itemOrder = previous && previous.order > itemOrder ? previous.order : ++this.clock;
                const copy = { ...item, before: { ...item.before }, after: { ...item.after } };
                this.record('revertItems', key, JSON.stringify(copy), itemOrder);
                next.set(key, { order: itemOrder, item: copy });
            }
        }
        for (const [key, previous] of this.history) {
            if (!next.has(key)) { this.record(previous.item ? 'revertItems' : 'revertHistory', key, undefined, 0); }
        }
        this.history = next;
    }

    public capture(header: SessionHeader | undefined): SessionCapture {
        if (!header) { this.setHistory([]); }
        const edits: SessionEdit[] = [];
        for (const entries of this.pending.values()) {
            for (const entry of entries.values()) { edits.push(this.refresh(entry)); }
        }
        const capture = Object.freeze({
            revision: ++this.clock,
            header: header && emptyProjection(header),
            edits: Object.freeze(edits)
        });
        this.captures.add(capture);
        return capture;
    }

    public prepare(capture: SessionCapture, limits: {
        maxPersistedBytes: number;
        maxPersistedSnapshots: number;
    }): SessionWrite {
        if (this.invalid || !this.captures.has(capture) || capture.revision <= this.published) {
            throw new Error('Session capture is stale or belongs to another journal');
        }
        // An earlier writer may have committed while this capture was waiting.
        // A later edit to the same path is still part of its own capture.
        const counts = new Map<SessionTable, number>();
        for (const [name, sizes] of this.sizes) { counts.set(name, sizes.size); }
        let rowBytes = this.rowBytes;
        const edits = capture.header === undefined ? [] : capture.edits.filter(edit => {
            if (edit.revision <= this.published) { return false; }
            if (edit.json === undefined) { return this.sizes.get(edit.table)?.has(edit.key); }
            if (edit.table !== 'fileSnapshots') { return true; }
            const text = this.snapshotText(edit);
            const parent = this.publishedSnapshots.get(edit.key);
            return parent?.order !== edit.order || parent.text !== text;
        });
        for (const { table, key, json } of edits) {
            const previous = this.sizes.get(table)?.get(key);
            rowBytes += (json === undefined ? 0 : Buffer.byteLength(json)) - (previous ?? 0);
            counts.set(table, (counts.get(table) ?? 0) + Number(json !== undefined) - Number(previous !== undefined));
        }
        let logicalBytes = 0;
        if (capture.header !== undefined) {
            logicalBytes = Buffer.byteLength(capture.header) + rowBytes;
            for (const name of collections) {
                logicalBytes += Math.max(0, (counts.get(name) ?? 0) - 1);
            }
            // Each valid history record owns at least one item. Its first
            // item fits the existing [] and every further item adds a comma.
            logicalBytes += (counts.get('revertItems') ?? 0) - (counts.get('revertHistory') ?? 0);
        }
        const snapshotCount = capture.header === undefined ? 0 : counts.get('fileSnapshots') ?? 0;
        const write = Object.freeze({
            parent: this.published, capture, edits: Object.freeze(edits), logicalBytes, snapshotCount,
            exceedsLimit: logicalBytes > limits.maxPersistedBytes || snapshotCount > limits.maxPersistedSnapshots
        });
        this.writes.add(write);
        return write;
    }

    public cancel(capture: SessionCapture): void {
        this.captures.delete(capture);
    }

    /** A missed mutation invalidates every queued delta for this identity.
     * A fresh journal has to be seeded from known-good state. */
    public invalidate(): void {
        this.invalid = true;
    }

    public publish(write: SessionWrite): boolean {
        if (this.invalid || !this.writes.has(write) || !this.captures.has(write.capture) ||
            write.exceedsLimit || write.parent !== this.published) { return false; }
        const { capture } = write;
        // Complete all live reads before mutating the committed index. A
        // failed reader must never leave the quota counters half advanced.
        for (const edit of capture.edits) {
            const entry = this.pending.get(edit.table)?.get(edit.key);
            if (entry?.edit === edit) { this.refresh(entry); }
        }
        if (capture.header === undefined) {
            this.sizes.clear();
            this.publishedSnapshots.clear();
            this.rowBytes = 0;
        }
        for (const edit of write.edits) {
            const { table, key, json } = edit;
            if (table === 'fileSnapshots') {
                if (json === undefined) { this.publishedSnapshots.delete(key); }
                else { this.publishedSnapshots.set(key, { text: this.snapshotText(edit), order: edit.order }); }
            }
            let sizes = this.sizes.get(table);
            if (!sizes) {
                sizes = new Map();
                this.sizes.set(table, sizes);
            }
            this.rowBytes -= sizes.get(key) ?? 0;
            if (json === undefined) {
                sizes.delete(key);
            } else {
                const size = Buffer.byteLength(json);
                sizes.set(key, size);
                this.rowBytes += size;
            }
        }
        for (const edit of capture.edits) {
            const { table, key } = edit;
            const pending = this.pending.get(table);
            if (pending?.get(key)?.edit === edit) { pending.delete(key); }
        }
        this.published = capture.revision;
        return true;
    }
}

function sameRevertItem(a: PersistedRevertItem, b: PersistedRevertItem): boolean {
    return a.filePath === b.filePath && a.baselineRevision === b.baselineRevision && a.saveMode === b.saveMode &&
        a.before.exists === b.before.exists && a.before.content === b.before.content && a.before.mode === b.before.mode &&
        a.after.exists === b.after.exists && a.after.content === b.after.content && a.after.mode === b.after.mode;
}

/** Reassemble an ordered stream of committed edits for cold reads and shadow
 * comparisons. The resulting input must still go through parseSessionState.
 * Ordinary capture and publication never enumerate all the stored bodies. */
export function assembleSession(header: string, edits: Iterable<SessionEdit>): unknown {
    const state = JSON.parse(header) as Record<string, unknown>;
    if (state?.version !== 5 || typeof state.isRecording !== 'boolean' || 'migratedFromV1' in state) {
        throw new Error('Invalid session header');
    }
    const tables = new Map<SessionTable, Map<string, SessionEdit>>();
    for (const name of collections) {
        const initial = state[name];
        const omitted = name === 'stoppedReviews' && state.isRecording;
        if (omitted ? initial !== undefined : !Array.isArray(initial) || initial.length !== 0) {
            throw new Error('Unexpected rows in session header');
        }
        tables.set(name, new Map());
    }
    tables.set('revertItems', new Map());
    for (const edit of edits) {
        const table = tables.get(edit.table);
        if (!table || !Number.isSafeInteger(edit.order) || edit.order < 0 || typeof edit.key !== 'string' ||
            !Number.isSafeInteger(edit.revision) || (table.get(edit.key)?.revision ?? 0) >= edit.revision) {
            throw new Error('Invalid or stale session edit');
        }
        table.set(edit.key, edit);
    }
    const history = new Map<string, PersistedRevertRecord>();
    for (const [name, table] of tables) {
        const ordered = name === 'fileModes' || name === 'revertHistory' || name === 'revertItems';
        const rows = [...table.values()].filter((row): row is SessionEdit & {json: string} => row.json !== undefined);
        rows.sort((a, b) => (ordered ? 0 : a.key.localeCompare(b.key)) || a.order - b.order);
        if (name === 'stoppedReviews' && state.isRecording) {
            if (rows.length > 0) { throw new Error('An active session cannot contain frozen reviews'); }
            continue;
        }
        const values: unknown[] = [];
        for (const row of rows) {
            const value = JSON.parse(row.json);
            if (name === 'revertItems') {
                const [owner, kind, filePath] = JSON.parse(row.key);
                const record = history.get(owner);
                if (!record || kind !== 'item' || filePath !== value.filePath) { throw new Error('Orphan Undo item'); }
                record.items.push(value);
                continue;
            }
            if (name === 'revertHistory') {
                const [kind, id, createdAt] = JSON.parse(row.key);
                if (kind !== 'record' || id !== value.id || createdAt !== value.createdAt ||
                    !Array.isArray(value.items) || value.items.length !== 0) {
                    throw new Error('Invalid Undo header');
                }
                history.set(row.key, value);
            } else {
                let key: unknown;
                switch (name) {
                    case 'baselineExistingFiles':
                    case 'retainedReviewPaths': key = value; break;
                    case 'gitContexts': key = value.repoRoot; break;
                    case 'stoppedReviews': key = value.filePath; break;
                    default: key = value[0];
                }
                if (key !== row.key) { throw new Error('Session row identity mismatch'); }
            }
            values.push(value);
        }
        if (name !== 'revertItems') { state[name] = values; }
    }
    for (const record of history.values()) {
        if (record.items.length === 0) { throw new Error('Missing Undo items'); }
    }
    return state;
}
