import {
    collections, SessionChanges, type DirectTable, type SessionCapture, type SessionEdit, type SessionHeader
} from './sessionChanges';
import type { PersistedTrackerState, StoppedReviewSnapshot } from './sessionState';

export type SessionRows = {
    [K in DirectTable]: Iterable<NonNullable<PersistedTrackerState[K]>[number]>
} & Pick<PersistedTrackerState, 'revertHistory'>;

export interface SessionLimits {
    maxPersistedSnapshots: number;
    maxPersistedBytes: number;
}

type Entry = { value: unknown; signature: string; order: number; seen: number };

function keyOf(table: DirectTable, value: unknown): string {
    switch (table) {
        case 'retainedReviewPaths':
        case 'baselineExistingFiles': return value as string;
        case 'gitContexts': return (value as { repoRoot: string }).repoRoot;
        case 'stoppedReviews': return (value as StoppedReviewSnapshot).filePath;
        default: return (value as [string, unknown])[0];
    }
}

// Compare immutable strings directly. Mutable metadata is small, and is
// deliberately reread even if the owning map and object did not change.
function signature(table: DirectTable, value: unknown): string {
    if (table === 'fileSnapshots') { return (value as [string, string])[1]; }
    if (table === 'stoppedReviews') {
        const review = value as StoppedReviewSnapshot;
        return JSON.stringify({ ...review, currentContent: undefined });
    }
    return JSON.stringify(value);
}

/** The index describes the most recent capture, not necessarily a successful
 * write. SessionChanges keeps failed writes and resolves overlapping captures
 * against the actual published parent when they reach the queue. */
export class SessionProjection {
    public readonly changes: SessionChanges;
    private readonly tables = new Map<DirectTable, Map<string, Entry>>();
    private readonly unchecked = new Set<string>();
    private generation = 0;
    private scope?: string;
    private order = 0;

    public constructor(rows: readonly SessionEdit[] = [], header?: string) {
        this.changes = new SessionChanges(rows);
        for (const name of collections) {
            if (name !== 'revertHistory') { this.tables.set(name, new Map()); }
        }
        for (const row of rows) {
            if (row.table === 'revertHistory' || row.table === 'revertItems') { continue; }
            const value = row.table === 'fileSnapshots' ? [row.key, this.changes.snapshotText(row)] : JSON.parse(row.json!);
            this.tables.get(row.table)!.set(row.key, {
                value, signature: signature(row.table, value), order: row.order, seen: 0
            });
            this.order = Math.max(this.order, row.order);
        }
        if (header) { this.scope = this.scopeKey(JSON.parse(header)); }
    }

    public capture(
        header: SessionHeader | undefined, rows: SessionRows | undefined, limits: SessionLimits,
        parse: (candidate: unknown) => PersistedTrackerState | undefined
    ): SessionCapture {
        if (!header || !rows) {
            for (const [table, entries] of this.tables) {
                for (const key of entries.keys()) { this.changes.remove(table, key); }
                entries.clear();
            }
            this.scope = undefined;
            this.unchecked.clear();
            return this.changes.capture(undefined);
        }
        ++this.generation;
        for (const [table, entries] of this.tables) {
            let previousOrder = 0;
            for (const value of rows[table]) {
                const key = keyOf(table, value);
                const previous = entries.get(key);
                if (previous?.seen === this.generation) { throw new Error('Duplicate session identity'); }
                const next = signature(table, value);
                const order = previous && (table !== 'fileModes' || previous.order > previousOrder)
                    ? previous.order : ++this.order;
                previousOrder = order;
                if (previous && previous.signature === next && previous.order === order &&
                    (table !== 'stoppedReviews' || (previous.value as StoppedReviewSnapshot).currentContent ===
                        (value as StoppedReviewSnapshot).currentContent)) {
                    previous.seen = this.generation;
                    continue;
                }
                if (table === 'fileSnapshots') {
                    this.changes.put(table, key, [key, next], order);
                } else {
                    const json = table === 'stoppedReviews' ? JSON.stringify(value) : next;
                    this.changes.replace(table, key, json, order);
                }
                entries.set(key, { value, signature: next, order, seen: this.generation });
                this.unchecked.add(key);
            }
            for (const [key, entry] of entries) {
                if (entry.seen !== this.generation) {
                    entries.delete(key);
                    this.changes.remove(table, key);
                    this.unchecked.add(key);
                }
            }
            if (table !== 'gitContexts' && table !== 'stoppedReviews' && entries.size > limits.maxPersistedSnapshots) {
                throw new Error('Session collection exceeds recovery limits');
            }
        }
        this.changes.setHistory(rows.revertHistory);
        this.validate(header, rows.revertHistory, parse);
        return this.changes.capture(header);
    }

    private scopeKey(header: SessionHeader): string {
        return JSON.stringify([header.workspaceRoots, header.effectiveMonitoringScope, header.isRecording]);
    }

    // The parser's cross-row constraints are per path, except for the roots,
    // Git owners, Undo membership and global counts. Recheck the affected
    // paths together. A change of roots invalidates all path proofs.
    private validate(
        header: SessionHeader, history: PersistedTrackerState['revertHistory'],
        parse: (candidate: unknown) => PersistedTrackerState | undefined
    ): void {
        const scope = this.scopeKey(header);
        for (const record of history) {
            for (const item of record.items) { this.unchecked.add(item.filePath); }
        }
        const candidate: Record<string, unknown> = { ...header, revertHistory: history };
        for (const [name, entries] of this.tables) {
            if (name === 'stoppedReviews' && header.isRecording) {
                if (entries.size) { throw new Error('Unexpected frozen reviews in a live session'); }
                continue;
            }
            const values: unknown[] = [];
            if (scope !== this.scope || name === 'gitContexts' || name === 'legacyWatchExcludeByRoot') {
                for (const entry of entries.values()) { values.push(entry.value); }
            } else {
                for (const key of this.unchecked) {
                    const entry = entries.get(key);
                    if (entry) { values.push(entry.value); }
                }
            }
            candidate[name] = values;
        }
        if (!parse(candidate)) { throw new Error('Invalid review session changes'); }
        this.unchecked.clear();
        this.scope = scope;
    }
}

/** Convert an already parsed legacy state. Old stopped sessions without
 * frozen reviews are interpreted as V4 until the first real V5 publication. */
export function importSession(
    state: PersistedTrackerState, limits: SessionLimits,
    parse: (candidate: unknown) => PersistedTrackerState | undefined
) {
    const {
        isRecording, baselineState, baselineStarted, scanCoverage, workspaceRoots,
        effectiveMonitoringScope, suppressedResourceBloom
    } = state;
    const header: SessionHeader = {
        version: 5, suppressedResourceBloom, isRecording, baselineState, baselineStarted,
        scanCoverage, workspaceRoots, effectiveMonitoringScope
    };
    const projection = new SessionProjection();
    const capture = projection.capture(header, { ...state, stoppedReviews: state.stoppedReviews ?? [] }, limits, parse);
    const write = projection.changes.prepare(capture, limits);
    if (write.exceedsLimit) { throw new Error('Imported session exceeds recovery limits'); }
    return { header: capture.header, edits: write.edits, bytes: write.logicalBytes, snapshotCount: write.snapshotCount };
}
