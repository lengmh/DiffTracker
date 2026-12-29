import { assembleSession, type SessionEdit } from './sessionChanges';

const maxIncrements = 50;
const maxAgeMs = 10 * 60 * 1000;
const maxIncrementBytes = 16 * 1024 * 1024;
export const recoveryQuietMs = 100;

/** Only for elapsed time inside this process. Never persist this clock. */
export function monotonicMs(): number {
    return Number(process.hrtime.bigint() / 1_000_000n);
}

/** The first complete state and the last delta kept for rollback do not
 * count again after a fold. Both inputs come from durable, sealed receipts. */
export interface RecoveryWindow {
    readonly increments: number;
    readonly firstIncrementAt?: number;
    readonly incrementBytes?: number;
}

/** Undefined means no maintenance. Time can request a fold, never select a
 * version. Cap the wait if the clock moved backwards while the app was off. */
export function recoveryDelay(window: RecoveryWindow, now: number): number | undefined {
    const { increments, firstIncrementAt, incrementBytes = 0 } = window;
    if (!Number.isSafeInteger(increments) || increments < 0 || !Number.isSafeInteger(now) || now < 0 ||
        !Number.isSafeInteger(incrementBytes) || incrementBytes < 0 || (!increments && incrementBytes)) {
        throw new Error('Invalid recovery window');
    }
    if (increments === 0 && firstIncrementAt === undefined) { return undefined; }
    if (!increments || firstIncrementAt === undefined || !Number.isSafeInteger(firstIncrementAt) || firstIncrementAt < 0) {
        throw new Error('Invalid first increment time');
    }
    if (increments >= maxIncrements || incrementBytes >= maxIncrementBytes) { return 0; }
    return Math.max(0, maxAgeMs - Math.max(0, now - firstIncrementAt));
}

/** One due window. A single interruption may be isolated. For repeated
 * interruptions, charge the wasted verification time to the next idle wait,
 * never to a foreground write or to the original deferral deadline. */
export class RecoveryTurn {
    public readonly deadline: number;
    private interruptions = 0;
    private interruptedMs = 0;

    public constructor(now: number) {
        this.deadline = now + 1500;
    }

    public readyAt(lastRequest: number): number {
        const extra = this.interruptions > 1 ? this.interruptedMs : 0;
        return Math.min(lastRequest + recoveryQuietMs + extra, this.deadline);
    }

    public yieldToRequest(start: number, now: number): boolean {
        if (now >= this.deadline) { return false; }
        this.interruptions++;
        this.interruptedMs += now - start;
        return true;
    }
}

/** The writer refreshes this after opening, sealing or rolling back a batch.
 * The callback queues work on that same writer. It must recheck the durable
 * window under the write lock, since the head may have changed in the queue. */
export class RecoveryTimer {
    private timer?: NodeJS.Timeout;
    private due?: number;

    public constructor(private readonly enqueue: () => void) {}

    public schedule(window: RecoveryWindow, now = monotonicMs(), notBefore = now): void {
        const remaining = recoveryDelay(window, Date.now());
        if (remaining === undefined) {
            this.cancel();
            return;
        }
        const delay = Math.max(remaining, notBefore - now);
        if (this.due !== undefined && this.due <= now + delay) { return; }
        this.cancel();
        this.due = now + delay;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.due = undefined;
            this.enqueue();
        }, delay);
        this.timer.unref();
    }

    public cancel(): void {
        if (this.timer) { clearTimeout(this.timer); }
        this.timer = undefined;
        this.due = undefined;
    }
}

/** Each edit belongs to this copy of the store. A folded state can point at
 * existing immutable rows, including Undo and stopped-review bodies. */
export interface RecoveryGeneration<Row extends SessionEdit = SessionEdit> {
    readonly seq: number;
    readonly op: string;
    readonly parent: string;
    readonly sealed: boolean;
    readonly header: string | undefined;
    readonly edits: readonly Row[];
    readonly bytes: number;
    readonly snapshotCount: number;
}

/** Fold one verified stream, starting at its most recent complete state.
 * The caller authenticates the starting point and each receipt on disk.
 * An archive uses its own root and remains valid when the active root moves. */
export function recoverySnapshot<Row extends SessionEdit>(
    generations: readonly RecoveryGeneration<Row>[]
): RecoveryGeneration<Row> {
    return snapshotAtEnd(generations);
}

function snapshotAtEnd<Row extends SessionEdit>(
    generations: readonly RecoveryGeneration<Row>[],
    successor?: RecoveryGeneration<Row>
): RecoveryGeneration<Row> {
    const rows = new Map<string, Row>();
    let last: RecoveryGeneration<Row> | undefined;
    for (const generation of generations) {
        const { seq, op, parent, sealed, header, edits, bytes, snapshotCount } = generation;
        if (!sealed || !Number.isSafeInteger(seq) || seq < 1 || !op || op === parent ||
            (last && (seq !== last.seq + 1 || parent !== last.op))) {
            throw new Error('Unconfirmed or discontinuous recovery history');
        }
        if (header === undefined) {
            if (edits.length || bytes !== 0 || snapshotCount !== 0) {
                throw new Error('Invalid cleared session');
            }
            rows.clear();
        }
        const touched = new Set<string>();
        for (const edit of edits) {
            const key = JSON.stringify([edit.table, edit.key]);
            if (touched.has(key) || !Number.isSafeInteger(edit.revision) ||
                edit.revision <= (rows.get(key)?.revision ?? 0)) {
                throw new Error('Duplicate or stale recovery edit');
            }
            touched.add(key);
            // Keep tombstones until the fold finishes so a stale edit cannot
            // resurrect a deleted path. A clear above starts a new session.
            rows.set(key, edit);
        }
        last = generation;
    }
    if (!last) { throw new Error('Missing recovery history'); }
    // A deletion is absent from the materialized base. Before dropping its
    // revision, check that the one remaining delta cannot undo it by accident.
    for (const row of successor?.edits ?? []) {
        const existing = rows.get(JSON.stringify([row.table, row.key]));
        if (existing && row.revision <= existing.revision) { throw new Error('Stale recovery edit'); }
    }
    const edits = [...rows.values()].filter(row => row.json !== undefined);
    if (last.header !== undefined) {
        const state = assembleSession(last.header, edits);
        if (edits.filter(row => row.table === 'fileSnapshots').length !== last.snapshotCount ||
            Buffer.byteLength(JSON.stringify(state)) !== last.bytes) {
            throw new Error('Incomplete recovery snapshot');
        }
    }
    return { ...last, edits };
}

/** Materialize the penultimate state, leaving the newest receipt intact.
 * Replaying the retained pair must produce a complete current state too. */
export function planRecoveryFold<Row extends SessionEdit>(generations: readonly RecoveryGeneration<Row>[]) {
    if (generations.length < 2) { throw new Error('A rollback generation is required'); }
    const latest = generations[generations.length - 1];
    const previous = snapshotAtEnd(generations.slice(0, -1), latest);
    const current = recoverySnapshot([previous, latest]);
    return { previous, latest, current };
}
