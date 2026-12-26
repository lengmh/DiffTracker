import { parentPort, Worker, workerData } from 'node:worker_threads';
import { regularFile, SqliteDatabase, sqliteEngineId, walIdentity } from './sqliteDatabase';

export const minCheckpointBytes = 1024 * 1024;

interface Checkpoint {
    file: string;
    identity: string;
    role: 'main' | 'recovery';
    walId: string;
    engine: string;
}

// One short-lived connection, not another review writer. Only the lease
// holder starts this worker. No message channel accepts work or SQL.
function backfill({ file, identity, role, walId, engine }: Checkpoint): void {
    if (engine !== sqliteEngineId()) { throw new Error('Checkpoint SQLite engine changed'); }
    const check = () => {
        if (walIdentity(file) !== walId) { throw new Error('Review checkpoint files changed'); }
    };
    check();
    const db = new SqliteDatabase(file, false, 'checkpoint');
    try {
        db.exec('PRAGMA synchronous=FULL');
        const [owner, storedRole, format] = db.one('SELECT identity,role,format FROM store');
        if (owner !== identity || storedRole !== role || format !== 1 ||
            db.first('PRAGMA journal_mode') !== 'wal' || db.first('PRAGMA synchronous') !== 2) {
            throw new Error('Unexpected review checkpoint target');
        }
        check();
        // A busy or partial checkpoint is fine: SQLite retains the remainder.
        // Never wait for a reader, take the writer lock, or truncate the WAL.
        const [busy, log, copied] = db.one('PRAGMA main.wal_checkpoint(PASSIVE)');
        if (busy !== 1 && (busy !== 0 || typeof log !== 'number' || typeof copied !== 'number' ||
            copied < 0 || copied > log)) {
            throw new Error('Invalid review checkpoint result');
        }
        check();
    } finally { db.close(); }
}

if (require.main === module) {
    backfill(workerData);
    parentPort!.postMessage(true);
}

export function checkpoint(target: Checkpoint): Promise<void> | undefined {
    // File length is only a cheap upper bound, not a count of dirty pages.
    // Avoid starting a worker for a small journal or a freshly opened pair.
    const wal = regularFile(target.file + '-wal');
    if (!wal) { throw new Error('Missing live review journal'); }
    if (wal.size < BigInt(minCheckpointBytes)) { return; }
    return new Promise<void>((resolve, reject) => {
        const worker = new Worker(__filename, { workerData: target, execArgv: [] });
        let complete = false;
        let failure: Error | undefined;
        worker.once('message', result => { complete = result === true; });
        worker.once('error', error => { failure = error; });
        worker.once('exit', code => {
            if (failure || code !== 0 || !complete) {
                reject(failure ?? new Error('Review checkpoint worker exited without confirmation'));
            } else { resolve(); }
        });
    });
}
