import * as fs from 'node:fs';
import * as path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { SessionMigration, type LegacyImport } from './sessionMigration';
import { storeDirectory } from './sessionFiles';
import { recoveryDelay, recoveryQuietMs, RecoveryTimer } from './sessionRecovery';
import { hasSqlite, regularFile } from './sqliteDatabase';
import type { SessionDelta, SqliteSession } from './sqliteSession';
import type { SessionLimits } from './sessionProjection';

export type StorageRequest =
    | { type: 'open' | 'load' | 'readArchive' | 'archive' | 'discard' | 'close' }
    | { type: 'markFailure' | 'clearFailure' | 'offer' | 'preview' | 'previewRepair' }
    | { type: 'migrate'; input: LegacyImport }
    | { type: 'save'; delta: SessionDelta; parent: string; retainFailure: boolean }
    | { type: 'cleanup' | 'repairControl'; token: string };

const port = parentPort!;
const { root, limits } = workerData as { root: string; limits: SessionLimits };
let storage: SessionMigration;
let active = false;
let closing = false;
let maintenanceFailure: unknown;
let queue = Promise.resolve();
// Coalesce a short burst of per-file accepts. A continuously busy workspace
// still gets a bounded turn for maintenance, even if it never becomes idle.
const maxDeferralMs = 1500;
let dueSince: number | undefined;
let lastRequest = 0;
let queued = 0;
const checkpointOrder = ['recovery', 'main'] as const;
let nextCheckpoint = 0;

// Both FULL commits still run together. Large physical checkpoints compete
// for the same disk, so offer them separate idle turns before the fold.
// Return the queue to the foreground while SQLite is doing the I/O.
function startWriteback(session: SqliteSession): boolean {
    while (nextCheckpoint < checkpointOrder.length) {
        const task = session.startCheckpoint(checkpointOrder[nextCheckpoint++]);
        if (!task) { continue; }
        void task.then(() => {
            queue = queue.then(schedule).catch(error => { maintenanceFailure = error; });
        });
        return true;
    }
    return false;
}

const timer = new RecoveryTimer(() => {
    queue = queue.then(async () => {
        if (!active || closing || maintenanceFailure || regularFile(storage.failure)) { return; }
        const session = storage.session;
        const now = Date.now();
        if (recoveryDelay(session.window(), now) !== 0) { schedule(); return; }
        dueSince ??= now;
        const forced = now - dueSince >= maxDeferralMs;
        const quiet = !queued && now - lastRequest >= recoveryQuietMs;
        if (forced || quiet) {
            // Optional writeback must never extend the deferral budget.
            if (!forced && (session.checkpointRunning || startWriteback(session))) {
                schedule();
                return;
            }
            await session.maintain(() => {
                storage.checkActive();
                return queued > 0 && Date.now() - (dueSince ?? 0) < maxDeferralMs;
            });
        }
        schedule();
    }).catch(error => { maintenanceFailure = error; });
});

function schedule(): void {
    if (active && !closing && !maintenanceFailure && !regularFile(storage.failure)) {
        const session = storage.session;
        const state = session.window();
        const now = Date.now();
        dueSince = recoveryDelay(state, now) === 0 ? dueSince ?? now : undefined;
        if (dueSince === undefined) { nextCheckpoint = 0; }
        const deadline = (dueSince ?? now) + maxDeferralMs;
        const earliest = session.checkpointRunning ? deadline : Math.min(lastRequest + recoveryQuietMs, deadline);
        timer.schedule(state, now, earliest);
    }
}

/** Wait only on the writer thread. A stalled or dead extension host cannot
 * authorize a transaction by timing out. Each request gets a fresh cell. */
function authorize(id: number, cell: Int32Array = new Int32Array(new SharedArrayBuffer(4))): boolean {
    port.postMessage({ id, ready: cell });
    Atomics.wait(cell, 0, 0, 60_000);
    return Atomics.compareExchange(cell, 0, 0, -1) === 1;
}

async function execute(request: StorageRequest, id: number): Promise<unknown> {
    if (request.type === 'close') {
        closing = true;
        timer.cancel();
        await storage?.close();
        return;
    }
    if (maintenanceFailure) { throw maintenanceFailure; }
    if (request.type === 'offer' && !storage.canOffer()) { return false; }
    if (active && ['discard', 'preview', 'offer', 'cleanup'].includes(request.type)) {
        await storage.session.rejoin();
    }
    switch (request.type) {
        case 'open': {
            if (root.startsWith('\\\\') || !hasSqlite()) {
                if (fs.lstatSync(path.join(root, storeDirectory), { throwIfNoEntry: false })) {
                    throw new Error('SQLite is unavailable for a previously opened review store');
                }
                return 'unsupported';
            }
            storage = new SessionMigration(root, limits);
            const mode = await storage.open(true);
            active = mode === 'active';
            return mode;
        }
        case 'migrate':
            storage.migrate(request.input);
            active = true;
            return;
        case 'load': {
            const session = storage.session;
            return { saved: await session.readActive(), recovered: storage.recovered, head: session.head,
                incomplete: !!regularFile(storage.failure) };
        }
        case 'markFailure': return storage.markFailure();
        case 'clearFailure': return storage.clearFailure();
        case 'save': {
            const session = storage.session;
            if (request.parent !== session.head) { throw new Error('Stale review publication'); }
            if (request.retainFailure) { storage.markFailure(request.parent); }
            const saved = await session.publish(request.delta, gate => {
                storage.checkActive();
                return authorize(id, gate);
            });
            if (saved && !request.retainFailure && regularFile(storage.failure)) { storage.clearFailure(); }
            return { saved, head: session.head };
        }
        case 'archive': {
            const session = storage.session;
            await session.archiveActive(() => storage.checkActive());
            return session.head;
        }
        case 'readArchive': return storage.session.readActiveArchive();
        case 'discard': {
            const session = storage.session;
            session.save({ bytes: 0, snapshotCount: 0, edits: [] }, () => true, 'clear');
            storage.clearFailure();
            return session.head;
        }
        case 'offer': return storage.offer();
        case 'preview': return storage.preview();
        case 'cleanup': return storage.cleanup(request.token, () => authorize(id));
        case 'previewRepair': return active ? undefined : storage?.previewRepair();
        case 'repairControl':
            if (active || !storage) { throw new Error('No blocked review storage to repair'); }
            return storage.repairControl(request.token, () => authorize(id));
    }
}

port.on('message', ({ request, id }: { request: StorageRequest; id: number }) => {
    ++queued;
    lastRequest = Date.now();
    queue = queue.then(async () => {
        --queued;
        try {
            const value = await execute(request, id);
            if (active && ['load', 'offer', 'archive', 'readArchive', 'preview', 'cleanup'].includes(request.type) &&
                !regularFile(storage.failure)) {
                await storage.session.separate();
            }
            port.postMessage({ id, value });
            // Measure the quiet interval from completion, not the start of a
            // slow FULL commit. The first deadline still caps total deferral.
            lastRequest = Date.now();
            try { schedule(); } catch (error) { maintenanceFailure = error; }
        } catch (error) {
            port.postMessage({ id, error: error instanceof Error ? error.message : 'Review storage request failed' });
        } finally {
            if (closing) { port.close(); }
        }
    });
});
