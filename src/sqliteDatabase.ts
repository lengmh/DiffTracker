import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { RecoveryConnection } from './sqliteRecovery';

type Parameter = string | number | null | Buffer;
interface Statement {
    all(...args: Parameter[]): Record<string, unknown>[];
}
interface BuiltinConnection {
    prepare(sql: string): Statement;
    exec(sql: string): void;
    close(): void;
}
interface BundledDriver {
    readonly sourceId: string;
    open(file: string, mode: 1 | 2 | 6): object;
    query(handle: object, sql: string): void;
    query(handle: object, sql: string, params: Parameter[]): unknown[][];
    close(handle: object): void;
}

type Driver = { DatabaseSync: new (file: string, options: { readOnly: boolean }) => BuiltinConnection } | BundledDriver;
interface Engine {
    driver: Driver;
    id: string;
    version: string | undefined;
}

// Pin the runtime, not the host Node version. Update together with native/build.mjs.
const bundledSourceId = '2026-12-07 14:18:39 c63252be05c68d554991a6c822b67595ea358916c16f2c27d1c611000e56a985';
let selected: Engine | undefined;

// Load lazily, only on storage threads. A stale or broken installed module is
// not a reason to silently swap SQLite libraries underneath a live writer.
function engine(): Engine | undefined {
    if (selected) { return selected; }
    if (process.arch === 'x64' && (process.platform === 'win32' || process.platform === 'linux')) {
        const file = path.join(__dirname, `sqlite-${process.platform}-x64.node`);
        const stat = regularFile(file);
        if (stat) {
            const addon: BundledDriver = require(file);
            if (addon.sourceId !== bundledSourceId) { throw new Error('Unexpected bundled SQLite engine'); }
            selected = { driver: addon, id: `${addon.sourceId}:${stat.dev}:${stat.ino}`, version: '3.55.0' };
            return selected;
        }
    }
    // Unbundled source builds and platforms without a packaged module.
    try {
        const builtin = require('node:sqlite');
        if (typeof builtin.DatabaseSync === 'function') {
            const version = process.versions.sqlite;
            selected = { driver: builtin, id: `node:sqlite:${version}`, version };
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ERR_UNKNOWN_BUILTIN_MODULE') { throw error; }
    }
    return selected;
}

export function hasSqlite(): boolean { return !!engine(); }

// On POSIX, separate copies of SQLite in one process do not share lock
// bookkeeping. Verify the parent's choice before a worker opens any file.
export function sqliteEngineId(): string {
    const selectedEngine = engine();
    if (!selectedEngine) { throw new Error('Missing review SQLite engine'); }
    return selectedEngine.id;
}

// Older WAL implementations can lose frames if a checkpoint races a
// restart of the log. Do not infer a backport from the OS or Node version.
function supportsConcurrentCheckpoint(engineVersion: string | undefined): boolean {
    const version = /^3\.(\d+)\.(\d+)$/.exec(engineVersion ?? '');
    if (!version) { return false; }
    const minor = Number(version[1]);
    return minor > 51 || (minor === 51 && Number(version[2]) >= 3);
}

export function regularFile(file: string): fs.BigIntStats | undefined {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1n)) {
        throw new Error('Unexpected file or link in review storage');
    }
    return stat;
}

/** Also reject a substituted WAL or rollback journal before SQLite can
 * follow it. A missing primary must never be silently recreated on open. */
export function checkDatabaseFiles(file: string, creating = false): boolean {
    for (const suffix of ['-wal', '-shm', '-journal']) {
        if (regularFile(file + suffix) && creating) { throw new Error('Unexpected journal for a new review database'); }
    }
    return !!regularFile(file);
}

/** The resident writer pins all three files while the shared WAL is live. */
export function walIdentity(file: string): string {
    return liveWalIdentity(file, regularFile(file));
}

/** The DB inode is part of both checks. Use one fresh observation per check,
 * never a cached stat from staging, authorization or a previous commit. */
export function databaseIdentityMatches(file: string, opened: fs.BigIntStats, walId?: string): boolean {
    const current = regularFile(file);
    return !!current && current.dev === opened.dev && current.ino === opened.ino &&
        (!walId || liveWalIdentity(file, current) === walId);
}

function liveWalIdentity(file: string, database: fs.BigIntStats | undefined): string {
    return ['', '-wal', '-shm'].map(suffix => {
        const stat = suffix ? regularFile(file + suffix) : database;
        if (!stat) { throw new Error('Missing live review database file'); }
        return `${stat.dev}:${stat.ino}`;
    }).join('/');
}

export class SqliteDatabase implements RecoveryConnection {
    private readonly connection: Pick<BuiltinConnection, 'exec' | 'close'>;
    private readonly query: (sql: string, params: Parameter[]) => unknown[][];
    private closed = false;
    public readonly sharedWriter: boolean;
    private reserved = false;
    private dataVersion?: number;

    public constructor(
        public readonly file: string, create: boolean,
        access: 'exclusive' | 'existing' | 'readOnly' | 'resident' | 'checkpoint' = 'exclusive'
    ) {
        const selectedEngine = engine();
        if (!selectedEngine || (create && access !== 'exclusive') || checkDatabaseFiles(file, create) === create) {
            throw new Error('Unexpected review database availability');
        }
        const { driver: sqlite, version } = selectedEngine;
        const readOnly = access === 'readOnly';
        const shared = (access === 'resident' || access === 'checkpoint') &&
            supportsConcurrentCheckpoint(version);
        this.sharedWriter = shared && access === 'resident';
        if (access === 'checkpoint' && !shared) { throw new Error('Concurrent SQLite checkpoint unavailable'); }
        if ('DatabaseSync' in sqlite) {
            // The background opener must not recreate a file lost between
            // the identity checks and sqlite3_open_v2().
            const location = shared || access === 'existing' ? pathToFileURL(file).href + '?mode=rw' : file;
            const db = new sqlite.DatabaseSync(location, { readOnly });
            const statements = new Map<string, Statement>();
            this.connection = db;
            this.query = (sql, params) => {
                let statement = statements.get(sql);
                if (!statement) {
                    statement = db.prepare(sql);
                    statements.set(sql, statement);
                }
                return statement.all(...params).map(row => Object.values(row));
            };
        } else {
            const addon = sqlite;
            const handle = addon.open(file, readOnly ? 1 : create ? 6 : 2);
            this.connection = {
                exec: sql => addon.query(handle, sql),
                close: () => addon.close(handle)
            };
            this.query = (sql, params) => addon.query(handle, sql, params);
        }
        try {
            this.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON');
            const queryOnly = readOnly || access === 'checkpoint';
            if (queryOnly) { this.exec('PRAGMA query_only=ON'); }
            const locking = shared || readOnly ? 'normal' : 'exclusive';
            if (this.first(`PRAGMA locking_mode=${locking}`) !== locking ||
                this.first('PRAGMA foreign_keys') !== 1 || this.first('PRAGMA trusted_schema') !== 0 ||
                (queryOnly && this.first('PRAGMA query_only') !== 1) ||
                (shared && this.first('SELECT sqlite_version()') !== version) ||
                ('sourceId' in sqlite && this.first('SELECT sqlite_source_id()') !== bundledSourceId)) {
                throw new Error('Required SQLite protections are unavailable');
            }
        } catch (error) { this.close(); throw error; }
    }

    public exec(sql: string): void { this.connection.exec(sql); }
    public all(sql: string, ...params: Parameter[]): unknown[][] { return this.query(sql, params); }

    public one(sql: string, ...params: Parameter[]): unknown[] {
        const rows = this.all(sql, ...params);
        if (rows.length !== 1) { throw new Error('Missing or ambiguous review record'); }
        return rows[0];
    }

    public first(sql: string, ...params: Parameter[]): unknown { return this.one(sql, ...params)[0]; }

    // NORMAL permits a second connection to copy committed WAL frames. Keep
    // the writer slot reserved between requests as well. A foreign commit
    // during the COMMIT/BEGIN gap invalidates this connection's cached state.
    protected reserveWriter(): void {
        if (!this.sharedWriter) { return; }
        this.exec('BEGIN IMMEDIATE');
        const version = this.first('PRAGMA data_version');
        if (typeof version !== 'number' || (this.dataVersion !== undefined && version !== this.dataVersion)) {
            throw new Error('Review database changed outside its writer');
        }
        this.dataVersion = version;
        this.reserved = true;
    }

    public beginWrite(): void {
        if (!this.sharedWriter) { this.exec('BEGIN IMMEDIATE'); return; }
        if (!this.reserved) { throw new Error('Missing review writer reservation'); }
        this.reserved = false;
    }

    public commit(): void {
        this.exec('COMMIT');
        this.reserveWriter();
    }

    public rejectWrite(): void {
        this.exec('ROLLBACK');
        this.reserveWriter();
    }

    public rollback(): void {
        if (this.reserved) { return; } // No staged changes, only the idle reservation.
        try { this.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back the failed transaction. */ }
        if (this.dataVersion !== undefined) {
            // The failed pair cannot be reused. Hold the slot until close if
            // possible, but do not authorize beginWrite() or mask the error.
            try { this.exec('BEGIN IMMEDIATE'); } catch { /* Ownership was lost. */ }
        }
    }

    public close(): void {
        if (this.closed) { return; }
        this.connection.close();
        this.closed = true;
        // A separate reader can keep a WAL alive even when SQLite reports
        // success. Leave it intact for recovery, never unlink it ourselves.
        if (this.dataVersion !== undefined && (regularFile(this.file + '-wal') || regularFile(this.file + '-shm'))) {
            throw new Error('Review journal is still open after closing the writer');
        }
    }
}
