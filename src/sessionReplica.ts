import { parentPort, workerData } from 'node:worker_threads';
import type { RecoveryWindow } from './sessionRecovery';
import { recoverySnapshot } from './sessionRecovery';
import { sqliteEngineId } from './sqliteDatabase';
import { SessionCopy, type SessionDelta, type StagedPublication } from './sqliteSession';

export type ReplicaRequest =
    | { type: 'open' | 'verify' | 'readArchive' | 'close' }
    | { type: 'prepareFold' | 'confirmArchive'; chain: string }
    | { type: 'finishFold'; proof?: string }
    | { type: 'stageFold' | 'commitFold'; proof: string }
    | { type: 'abortFold' }
    | { type: 'stage'; op: string; delta: SessionDelta; foldProof?: string }
    | { type: 'stageArchive'; op: string; delta: SessionDelta }
    | { type: 'decide'; gate: Int32Array };

export interface ReplicaStatus {
    head: string;
    seq: number;
    chain: string;
    archive?: string;
    pendingArchive?: string;
    window: RecoveryWindow;
    foldProof?: string;
    walId?: string;
}

const port = parentPort!;
let copy: SessionCopy;
let staged: StagedPublication | undefined;

// Only the lease holder creates this worker. It never receives a SQL
// string, an arbitrary database path, or a decision from another client.
async function execute(request: ReplicaRequest): Promise<void> {
    try {
        let foldProof: string | undefined;
        switch (request.type) {
            case 'open':
                if (workerData.engine !== sqliteEngineId()) { throw new Error('Recovery SQLite engine changed'); }
                copy = new SessionCopy(workerData.file, workerData.identity, 'recovery', false, {
                    resident: workerData.resident,
                    onVerified: history => { if (history.length) { recoverySnapshot(history); } }
                });
                if (copy.pending) { throw new Error('Unresolved recovery operation'); }
                break;
            case 'readArchive':
                if (copy.pending || staged) { throw new Error('Unresolved recovery operation'); }
                copy.readPinnedArchive();
                break;
            case 'verify': {
                const history = copy.verify();
                if (copy.pending || staged) { throw new Error('Unresolved recovery operation'); }
                if (history.length) { recoverySnapshot(history); }
                break;
            }
            case 'prepareFold':
                if (copy.pending || staged) { throw new Error('Unresolved recovery operation'); }
                foldProof = await copy.index.prepareFold(copy, request.chain);
                break;
            case 'finishFold':
                copy.checkIdentity();
                await copy.index.finishFold(copy, request.proof);
                break;
            case 'stageFold':
                if (copy.pending || staged) { throw new Error('Unresolved recovery operation'); }
                await copy.stageFold(request.proof);
                break;
            case 'commitFold':
                copy.commitFold(request.proof);
                break;
            case 'abortFold':
                // The coordinator lost ownership or failed between staging
                // and the decision. Never publish a private transaction here.
                if (staged) { copy.rollback(); staged = undefined; }
                else { copy.abortFold(); }
                break;
            case 'stageArchive': {
                if (staged || copy.pending) { throw new Error('Overlapping recovery operation'); }
                const candidate = copy.stageArchive(request.op, request.delta);
                copy.commit();
                copy.pending = candidate;
                break;
            }
            case 'confirmArchive':
                if (staged || !copy.pending?.op.startsWith('archive:') || copy.pending.chain !== request.chain) {
                    throw new Error('Unexpected archive decision');
                }
                copy.checkIdentity();
                copy.resolve(copy.pending, true);
                break;
            case 'stage':
                if (staged || copy.pending) { throw new Error('Overlapping recovery operation'); }
                staged = copy.stagePublication(request.op, request.delta, request.foldProof);
                break;
            case 'decide': {
                if (!staged) { throw new Error('Missing staged recovery operation'); }
                const { gate } = request;
                Atomics.wait(gate, 0, 0, 65_000);
                staged.decide(Atomics.compareExchange(gate, 0, 0, -1) === 1);
                staged = undefined;
                break;
            }
            case 'close':
                copy?.close();
                port.postMessage({});
                return;
        }
        const result: ReplicaStatus = {
            head: copy.head, seq: copy.seq, chain: staged?.chain ?? copy.chain,
            archive: copy.archive?.chain, pendingArchive: copy.pending?.chain, window: copy.index.window(), foldProof,
            walId: copy.walId
        };
        port.postMessage({ result });
    } catch (error) {
        if (request.type !== 'close') { copy?.rollback(); }
        port.postMessage({ error: error instanceof Error ? error.message : 'Recovery operation failed' });
    } finally {
        if (request.type === 'close') { port.close(); }
    }
}

// The lease holder sends at most one outstanding request to this connection.
port.on('message', (request: ReplicaRequest) => { void execute(request); });
