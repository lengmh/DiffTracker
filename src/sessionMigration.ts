import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fencePrefix, hasSwitchTrace, names, rollbackFiles, storeDirectory, storeName } from './sessionFiles';
import { importSession, type SessionLimits } from './sessionProjection';
import { parseSessionState, type PersistedTrackerState } from './sessionState';
import { checkDatabaseFiles, regularFile, SqliteDatabase, sqliteEngineId } from './sqliteDatabase';
import { materialize, SessionCopy, SqliteSession, type SavedSession } from './sqliteSession';

const legacyNames: readonly string[] = [
    names.primary, names.lastGood, names.archive, names.temp,
    rollbackFiles.keep.backup, rollbackFiles.restore.backup
];
const intents = [rollbackFiles.keep.intent, rollbackFiles.restore.intent];

interface LegacyFile {
    name: string;
    id: string;
    bytes: number;
    digest: string;
}
interface Manifest {
    version: 1;
    root: string;
    owner: string;
    directory: string;
    storeId?: string;
    legacyId: string;
    createdBy: number;
    files: LegacyFile[];
    sessionDigest?: string;
    archiveDigest?: string;
    recovered: boolean;
}
interface Activation {
    raw: string;
    storeId: string;
    switchedBy: number;
    checksum: string;
}
export interface CoverageOwner {
    readonly engine: string;
    readonly rootId: string;
    readonly homeId: string;
    readonly leaseId: string;
    readonly identity: string;
    readonly storeId: string;
    readonly activation: string | undefined;
}
export interface RepairPreview { name: string; token: string }
export interface LegacyImport {
    session?: { state: PersistedTrackerState; digest: string; recovered: boolean };
    archive?: { state: PersistedTrackerState; digest: string };
}
export interface CleanupPreview {
    token: string;
    files: { name: string; bytes: number }[];
    retained: string[];
}
export interface CleanupResult { removed: string[]; retained: string[] }
export type CleanupAvailability = 'none' | 'restart' | 'preview';
export type StorageProgress =
    | { phase: 'inventory' | 'initialize' | 'archive' | 'session' | 'verify' | 'activate' }
    | { phase: 'handoff' | 'cleanup'; completed: number; total: number };
export type StorageReporter = (progress: StorageProgress) => void;
type OpenMode = 'legacy' | 'import' | 'active';

function requireSafe(value: unknown): asserts value {
    if (!value) { throw new Error('Review migration or file ownership could not be verified'); }
}
function digest(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function id(stat: fs.BigIntStats): string { return `${stat.dev}/${stat.ino}/${stat.birthtimeNs}`; }
function directoryId(directory: string): string {
    const stat = fs.lstatSync(directory, { bigint: true });
    requireSafe(stat.isDirectory() && !stat.isSymbolicLink());
    return id(stat);
}
function fingerprint(directory: string, name: string): LegacyFile | undefined {
    const file = path.join(directory, name);
    const before = regularFile(file);
    if (!before) { return undefined; }
    const fd = fs.openSync(file, 'r');
    try {
        const stat = fs.fstatSync(fd, { bigint: true });
        requireSafe(stat.isFile() && id(stat) === id(before) && stat.nlink === 1n);
        const hash = createHash('sha256');
        const buffer = Buffer.allocUnsafe(64 * 1024);
        let bytes = 0;
        while (bytes < stat.size) {
            const n = fs.readSync(fd, buffer, 0, buffer.length, null);
            requireSafe(n > 0);
            hash.update(buffer.subarray(0, n));
            bytes += n;
        }
        const after = regularFile(file);
        requireSafe(after && id(after) === id(stat) && after.size === stat.size &&
            BigInt(bytes) === stat.size && after.mtimeNs === stat.mtimeNs);
        return { name, id: `${id(stat)}/${stat.mtimeNs}`, bytes, digest: hash.digest('hex') };
    } finally { fs.closeSync(fd); }
}

function readSmall(file: string, limit = 64 * 1024): string {
    const stat = regularFile(file);
    requireSafe(stat && stat.size <= limit);
    return fs.readFileSync(file, 'utf8');
}

function syncDirectory(directory: string): void {
    if (process.platform === 'win32') { return; }
    const fd = fs.openSync(directory, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writeNew(file: string, data: string): void {
    const fd = fs.openSync(file, 'wx', 0o600);
    try { fs.writeFileSync(fd, data, 'utf8'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    syncDirectory(path.dirname(file));
}

function emptySetup(db: SqliteDatabase, stat: fs.BigIntStats): boolean {
    // A committed schema can still be entirely in the WAL.
    const pages = db.first('PRAGMA page_count');
    const empty = stat.size === 0n ? pages === 0 && checkDatabaseFiles(db.file, true) :
        pages === 1 && db.first('PRAGMA journal_mode') === 'wal' && db.first('PRAGMA page_size') === Number(stat.size);
    return empty && db.first('PRAGMA application_id') === 0 && db.first('PRAGMA user_version') === 0 &&
        db.first('PRAGMA schema_version') === 0 && db.first('SELECT count(*) FROM sqlite_schema') === 0;
}

function probeEmptySetup(file: string, stat: fs.BigIntStats): SqliteDatabase | undefined {
    let db: SqliteDatabase | undefined;
    try {
        db = new SqliteDatabase(file, false, 'readOnly');
        db.exec('BEGIN');
        if (emptySetup(db, stat)) { return db; }
    } catch {
        // Inconclusive is not empty. Leave normal verification, including
        // repair of a damaged copy from its verified peer, in charge.
    }
    db?.close();
    return undefined;
}

// A rollback-mode reader excludes commits, but a WAL reader does not. Take
// the writer slot without changing any rows and refresh the read snapshot.
// Close the writer first so it cannot checkpoint away the abandoned WAL.
function withSetupLock(reader: SqliteDatabase, check: () => void): void {
    if (reader.first('PRAGMA journal_mode') !== 'wal') { return check(); }
    const guard = new SqliteDatabase(reader.file, false, 'resident');
    try {
        // Older engines default resident writers to EXCLUSIVE, which would
        // conflict with our own reader. This short reservation never commits
        // or checkpoints. Locking mode is independent of synchronous=FULL.
        requireSafe(guard.first('PRAGMA locking_mode=NORMAL') === 'normal');
        guard.exec('BEGIN IMMEDIATE; PRAGMA query_only=ON');
        reader.exec('ROLLBACK; BEGIN');
        check();
    } finally { guard.close(); }
}

/** Retire only a registered, unpublished import, never a valid prefix. */
function retireInterruptedSetup(folder: string, identity: string, retain: () => void): boolean {
    const main = path.join(folder, 'main.sqlite');
    const recovery = path.join(folder, 'recovery.sqlite');
    const second = checkDatabaseFiles(recovery);
    const file = second ? recovery : main;
    const stat = regularFile(file);
    if (!stat) { return false; }
    const reader = probeEmptySetup(file, stat);
    if (!reader) { return false; }
    try {
        const retire = () => withSetupLock(reader, () => {
            const current = regularFile(file);
            requireSafe(current && id(current) === id(stat) && emptySetup(reader, current));
            if (!second) { requireSafe(!checkDatabaseFiles(recovery, true)); }
            retain();
        });
        if (!second) { retire(); return true; }
        // Creation is ordered: main, recovery, then the first import receipt.
        const primary = new SessionCopy(main, identity, 'main', false, { readOnly: true });
        try {
            if (primary.seq || primary.archive || primary.pending) { return false; }
            withSetupLock(primary, () => {
                requireSafe(!primary.verify().length && !primary.archive && !primary.pending);
                retire();
            });
            return true;
        } finally { primary.close(); }
    } finally { reader.close(); }
}

function parse(raw: unknown, limits: SessionLimits): PersistedTrackerState | undefined {
    // The host has already resolved V1 roots and legacy scope. Only the
    // existing V4/V5 parser may interpret a re-opened imported projection.
    const unsupported = (): never => { throw new Error('Unresolved legacy scope'); };
    return parseSessionState(raw, {
        ...limits, maxRevertHistory: 10, getWorkspaceRoots: unsupported,
        createLegacyEffectiveScopeForRoots: unsupported
    });
}

function equivalent(saved: SavedSession | undefined, expected: PersistedTrackerState | undefined, limits: SessionLimits) {
    if (!expected) { requireSafe(!saved?.header); return; }
    const restored = parse(materialize(saved), limits);
    requireSafe(restored);
    restored.migratedFromV1 = saved!.op.startsWith('import1:');
    // Compare independently parsed values, allowing only the existing V5
    // writer's stable path ordering. Modes and history preserve insertion order.
    const normalize = (state: PersistedTrackerState) => {
        const sorted = <T>(values: T[], key: (item: T) => string) =>
            [...values].sort((a, b) => key(a).localeCompare(key(b)));
        const copy = { ...state };
        for (const key of ['fileSnapshots', 'unresolvedBaselineFiles', 'opaqueBaselineFiles', 'largeFileReminders',
            'coverageGaps', 'legacyWatchExcludeByRoot'] as const) {
            Object.assign(copy, { [key]: [...state[key]].sort(([a], [b]) => a.localeCompare(b)) });
        }
        copy.baselineExistingFiles = sorted(state.baselineExistingFiles, value => value);
        copy.retainedReviewPaths = sorted(state.retainedReviewPaths, value => value);
        copy.gitContexts = sorted(state.gitContexts, value => value.repoRoot);
        if (state.stoppedReviews) { copy.stoppedReviews = sorted(state.stoppedReviews, value => value.filePath); }
        return JSON.parse(JSON.stringify(copy));
    };
    requireSafe(isDeepStrictEqual(normalize(restored), normalize(expected)));
}

/** One instance per storage worker. The empty lease owns no user data or
 * activation decision. An OS lock covers discovery, handoff and both copies. */
export class SessionMigration {
    private readonly home: string;
    private readonly owner: string;
    private readonly rootId: string;
    private readonly current: string;
    private readonly preparing: string;
    private readonly pending: string;
    private readonly activated: string;
    private readonly activation: string;
    private readonly fence: string;
    private readonly lease: SqliteDatabase;
    private readonly leaseId: string;
    private initial?: LegacyFile[];
    private manifest?: Manifest;
    private identity?: string;
    private db?: SqliteSession;
    private verifiedRestart = false;
    private readonly homeId: string;

    public constructor(
        private readonly root: string, private readonly limits: SessionLimits, previous?: CoverageOwner
    ) {
        requireSafe(path.isAbsolute(root) && !root.startsWith('\\\\'));
        this.home = path.join(root, storeDirectory);
        if (!previous) { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); }
        this.rootId = directoryId(root);
        if (!previous) { fs.mkdirSync(this.home, { recursive: true, mode: 0o700 }); }
        this.homeId = directoryId(this.home);
        this.owner = digest(fs.realpathSync.native(root));
        this.current = path.join(this.home, 'current.json');
        this.preparing = path.join(this.home, 'preparing.json');
        this.pending = path.join(this.home, 'handoff.json');
        this.activated = path.join(this.home, 'activated');
        this.activation = path.join(this.home, 'activation.json');
        this.fence = path.join(root, names.failure);
        const file = path.join(this.home, 'owner.sqlite');
        const lease = regularFile(file);
        if (previous) {
            requireSafe(previous.engine === sqliteEngineId() && previous.rootId === this.rootId &&
                previous.homeId === this.homeId && lease && previous.leaseId === id(lease));
        }
        this.lease = new SqliteDatabase(file, !lease, previous ? 'existing' : 'exclusive');
        try {
            this.lease.exec('BEGIN EXCLUSIVE');
            this.leaseId = id(regularFile(file)!);
            if (previous) {
                const raw = readSmall(this.current);
                this.manifest = this.parseManifest(raw);
                this.identity = digest(raw);
                this.checkActive();
                requireSafe(isDeepStrictEqual(this.coverageOwner, previous));
            }
        } catch (error) { this.lease.close(); throw error; }
    }

    private checkOwner(): void {
        requireSafe(directoryId(this.root) === this.rootId && directoryId(this.home) === this.homeId &&
            digest(fs.realpathSync.native(this.root)) === this.owner && id(regularFile(this.lease.file)!) === this.leaseId);
    }

    private inventory(): LegacyFile[] {
        this.checkOwner();
        requireSafe(!regularFile(this.fence) && !intents.some(name => regularFile(path.join(this.root, name))));
        return legacyNames.map(name => fingerprint(this.root, name)).filter((f): f is LegacyFile => !!f);
    }

    private parseManifest(raw: string): Manifest {
        const manifest = JSON.parse(raw) as Manifest;
        requireSafe(manifest.version === 1 && manifest.root === this.rootId && manifest.owner === this.owner &&
            storeName.test(manifest.directory) && Array.isArray(manifest.files) &&
            new Set(manifest.files.map(file => file.name)).size === manifest.files.length &&
            manifest.files.every(file => legacyNames.includes(file.name)));
        const folderId = directoryId(path.join(this.home, manifest.directory));
        // R6 manifests predate the directory stamp. Never omit it for an
        // unfinished import, which is not yet bound by the activation fence.
        requireSafe(manifest.storeId === undefined || manifest.storeId === folderId);
        return manifest;
    }

    // Keep the exact bytes hashed by both databases. This is not another
    // switch decision: it cannot select a store without the other witnesses.
    private readActivation(): Activation {
        const record = JSON.parse(readSmall(this.activation, 128 * 1024)) as Activation;
        const { raw, storeId, switchedBy, checksum } = record;
        requireSafe(typeof raw === 'string' && typeof storeId === 'string' &&
            Number.isSafeInteger(switchedBy) && switchedBy > 0 &&
            checksum === digest(JSON.stringify([raw, storeId, switchedBy])));
        const manifest = this.parseManifest(raw);
        requireSafe(storeId === directoryId(path.join(this.home, manifest.directory)));
        return record;
    }

    private recordActivation(switchedBy: number): void {
        this.checkActive();
        const raw = readSmall(this.current);
        const storeId = directoryId(path.join(this.home, this.manifest!.directory));
        const checksum = digest(JSON.stringify([raw, storeId, switchedBy]));
        requireSafe(digest(raw) === this.identity);
        // A failed write must not leave a torn witness blocking an otherwise
        // healthy, already activated pair on the next start.
        const staged = path.join(this.home, `activation-${randomUUID()}.tmp`);
        writeNew(staged, JSON.stringify({ raw, storeId, switchedBy, checksum }));
        this.checkActive();
        requireSafe(!regularFile(this.activation));
        fs.renameSync(staged, this.activation);
        syncDirectory(this.home);
    }

    public open(): OpenMode;
    public open(parallel: true, report?: StorageReporter): OpenMode | Promise<OpenMode>;
    public open(parallel = false, report?: StorageReporter): OpenMode | Promise<OpenMode> {
        this.checkOwner();
        const active = regularFile(this.current);
        const switching = regularFile(this.pending);
        requireSafe(!active || !switching);
        if (!active && !switching) {
            requireSafe(!regularFile(this.activated) && !regularFile(this.activation) && !hasSwitchTrace(this.home));
            if (regularFile(this.fence)) {
                // Never reinterpret a lost activation record as old JSON.
                if (readSmall(this.fence).startsWith(fencePrefix)) { throw new Error('Missing SQLite activation record'); }
                return 'legacy';
            }
            if (intents.some(name => regularFile(path.join(this.root, name)))) { return 'legacy'; }
            report?.({ phase: 'inventory' });
            this.initial = this.inventory();
            return 'import';
        }
        const raw = readSmall(active ? this.current : this.pending);
        requireSafe(!regularFile(this.preparing));
        const manifest = this.parseManifest(raw);
        this.manifest = manifest;
        this.identity = digest(raw);
        const directory = path.join(this.home, manifest.directory);
        if (active) {
            this.checkActive();
            if (regularFile(this.activation)) { requireSafe(this.readActivation().raw === raw); }
        } else { requireSafe(!regularFile(this.activation)); }
        if (parallel && active && !regularFile(this.failure)) {
            return SqliteSession.openActive(directory, this.identity).then(db => this.finishOpen(db, false));
        }
        if (switching) { report?.({ phase: 'verify' }); }
        return this.finishOpen(new SqliteSession(directory, this.identity, false, !!active), !!switching, report);
    }

    private finishOpen(db: SqliteSession, switching: boolean, report?: StorageReporter): 'active' {
        this.db = db;
        if (switching) {
            this.db.read();
            this.finishHandoff(report);
        }
        this.checkActive();
        // Before the archive decision, both databases still contain the
        // pre-restore session. Only that exact parent can clear the barrier
        // automatically. Other failures still need explicit recovery.
        if (regularFile(this.failure) && readSmall(this.failure) === this.restoreMarker(this.db.head)) {
            this.db.read();
            this.clearFailure();
        }
        // R6 had no redundant manifest. Backfill only after a healthy open
        // with all three original controls, never during a blocked preview.
        if (!regularFile(this.activation) && !this.db.recovered && !regularFile(this.failure)) {
            this.recordActivation(this.manifest!.storeId ? process.pid : this.manifest!.createdBy);
        }
        this.verifiedRestart = !switching && !this.db.recovered && !!regularFile(this.activation) &&
            this.readActivation().switchedBy !== process.pid;
        return 'active';
    }

    /** The reservation is not an activation decision. Until it is promoted to
     * handoff.json, the original JSON and its exact inventory are authoritative. */
    private reserve(input: LegacyImport): { raw: string; manifest: Manifest } {
        const source = {
            files: this.initial!, sessionDigest: input.session?.digest, archiveDigest: input.archive?.digest,
            recovered: !!input.session?.recovered
        };
        if (regularFile(this.preparing)) {
            const raw = readSmall(this.preparing);
            const manifest = this.parseManifest(raw);
            const folder = path.join(this.home, manifest.directory);
            const legacy = path.join(folder, 'legacy');
            requireSafe(manifest.storeId && directoryId(legacy) === manifest.legacyId && !fs.readdirSync(legacy).length);
            // Changed source or interrupted initialization: keep the original
            // directory intact, including any journals, and start a new pair.
            const retain = () => {
                requireSafe(readSmall(this.preparing) === raw && directoryId(folder) === manifest.storeId &&
                    !regularFile(this.current) && !regularFile(this.pending) && !regularFile(this.activated) &&
                    !regularFile(this.activation) && !hasSwitchTrace(this.home) && isDeepStrictEqual(this.initial, this.inventory()));
                fs.renameSync(this.preparing, path.join(this.home, `retained-${randomUUID()}.json`));
                syncDirectory(this.home);
            };
            const same = isDeepStrictEqual(manifest.files, source.files) && manifest.sessionDigest === source.sessionDigest &&
                manifest.archiveDigest === source.archiveDigest && manifest.recovered === source.recovered;
            if (!same) { retain(); }
            else if (!retireInterruptedSetup(folder, digest(raw), retain)) { return { raw, manifest }; }
        }
        const directory = `store-${randomUUID()}`;
        const folder = path.join(this.home, directory);
        fs.mkdirSync(folder, { mode: 0o700 });
        const legacy = path.join(folder, 'legacy');
        fs.mkdirSync(legacy, { mode: 0o700 });
        const manifest: Manifest = {
            version: 1, root: this.rootId, owner: this.owner, directory,
            storeId: directoryId(folder), legacyId: directoryId(legacy), createdBy: process.pid, ...source
        };
        const raw = JSON.stringify(manifest);
        const plan = path.join(folder, 'reservation.tmp');
        writeNew(plan, raw);
        requireSafe(!regularFile(this.preparing));
        fs.renameSync(plan, this.preparing);
        syncDirectory(this.home);
        return { raw, manifest };
    }

    public migrate(input: LegacyImport, report?: StorageReporter): void {
        report?.({ phase: 'initialize' });
        requireSafe(this.initial && !this.db && !regularFile(this.current) && !regularFile(this.pending) &&
            !regularFile(this.activated) && !regularFile(this.activation) && isDeepStrictEqual(this.initial, this.inventory()));
        const source = input.session?.recovered ? names.lastGood : names.primary;
        const get = (name: string) => this.initial!.find(file => file.name === name);
        requireSafe(input.session ? get(source)?.digest === input.session.digest :
            !get(names.primary) && !get(names.lastGood));
        requireSafe(get(names.archive)?.digest === input.archive?.digest);
        const { manifest, raw } = this.reserve(input);
        const folder = path.join(this.home, manifest.directory);
        const identity = digest(raw);
        const initialized = regularFile(path.join(folder, 'main.sqlite')) || regularFile(path.join(folder, 'recovery.sqlite'));
        const candidate = new SqliteSession(folder, identity, !initialized);
        const convert = (state: PersistedTrackerState) => importSession(state, this.limits, value => parse(value, this.limits));
        try {
            // Resume only a verified prefix of [archive, clear, session]. Each
            // step is durable, so a retry must not import an existing body twice.
            const prior = candidate.read();
            const seq = prior?.seq ?? 0;
            const archiveSteps = input.archive ? 2 : 0;
            requireSafe(seq <= archiveSteps + Number(!!input.session));
            if (input.archive) {
                report?.({ phase: 'archive' });
                const archive = input.archive.state;
                const operation = archive.version === 4 ? 'archive4' : 'archive5';
                if (!seq) {
                    candidate.save(convert(archive), () => true, operation);
                } else {
                    const stored = candidate.readArchive();
                    requireSafe(stored?.seq === 1 && stored.op.startsWith(operation + ':'));
                    equivalent(stored, archive, this.limits);
                }
                if (seq < 2) {
                    candidate.save({ edits: [], bytes: 0, snapshotCount: 0 }, () => true, 'clear');
                } else if (seq === 2) { requireSafe(prior?.op.startsWith('clear:') && !prior.header); }
            }
            if (input.session) {
                report?.({ phase: 'session' });
                const state = input.session.state;
                const version = JSON.parse(readSmall(path.join(this.root, source), this.limits.maxPersistedBytes)
                    .replace(/^\uFEFF/, '')).version;
                requireSafe((version === 1) === !!state.migratedFromV1 && (version === 5) === (state.version === 5));
                const operation = version === 1 ? 'import1' : state.version === 4 ? 'import4' : 'import5';
                if (seq <= archiveSteps) {
                    candidate.save(convert(state), () => true, operation);
                } else {
                    requireSafe(prior?.op.startsWith(operation + ':'));
                    equivalent(prior, state, this.limits);
                }
            }
        } finally { candidate.close(); }
        // No activation or source change until both closed databases reopen
        // independently and the existing parser agrees with the source.
        report?.({ phase: 'verify' });
        this.db = new SqliteSession(folder, identity, false, false, 'handoff');
        equivalent(this.db.read(), input.session?.state, this.limits);
        equivalent(this.db.readArchive(), input.archive?.state, this.limits);
        requireSafe(isDeepStrictEqual(this.initial, this.inventory()) && directoryId(folder) === manifest.storeId &&
            readSmall(this.preparing) === raw && !regularFile(this.current) && !regularFile(this.pending) &&
            !regularFile(this.activated) && !regularFile(this.activation));
        fs.renameSync(this.preparing, this.pending);
        syncDirectory(this.home);
        this.manifest = manifest;
        this.identity = identity;
        this.finishHandoff(report);
        this.checkActive();
    }

    private legacyDirectory(): string {
        const manifest = this.manifest!;
        const directory = path.join(this.home, manifest.directory);
        const currentId = directoryId(directory);
        requireSafe(manifest.storeId === undefined || currentId === manifest.storeId);
        const legacy = path.join(directory, 'legacy');
        requireSafe(directoryId(legacy) === manifest.legacyId);
        return legacy;
    }

    private finishHandoff(report?: StorageReporter): void {
        this.checkOwner();
        const legacy = this.legacyDirectory();
        const fence = fencePrefix + this.identity;
        if (!regularFile(this.fence)) {
            const temp = path.join(this.home, this.manifest!.directory, `fence-${randomUUID()}`);
            writeNew(temp, fence);
            // A legacy writer that appeared after discovery wins. Never
            // overwrite its unsaved marker or use its files as migration input.
            fs.copyFileSync(temp, this.fence, fs.constants.COPYFILE_EXCL);
            const fd = fs.openSync(this.fence, 'r+');
            try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
            syncDirectory(this.root);
        }
        requireSafe(readSmall(this.fence) === fence);
        const files = this.manifest!.files;
        if (files.length) { report?.({ phase: 'handoff', completed: 0, total: files.length }); }
        for (const [index, expected] of files.entries()) {
            const source = fingerprint(this.root, expected.name);
            const backup = fingerprint(legacy, expected.name);
            if (backup) { requireSafe(!source && isDeepStrictEqual(backup, expected)); }
            else {
                requireSafe(isDeepStrictEqual(source, expected));
                fs.renameSync(path.join(this.root, expected.name), path.join(legacy, expected.name));
                requireSafe(isDeepStrictEqual(fingerprint(legacy, expected.name), expected));
            }
            report?.({ phase: 'handoff', completed: index + 1, total: files.length });
        }
        report?.({ phase: 'activate' });
        syncDirectory(legacy);
        syncDirectory(this.root);
        this.checkLegacyClosed();
        requireSafe(!regularFile(this.current) && digest(readSmall(this.pending)) === this.identity);
        // Retain a second, immutable switch witness even after all old
        // files have been explicitly removed or a downgraded client has
        // cleared the legacy failure marker.
        if (!regularFile(this.activated)) { writeNew(this.activated, this.identity!); }
        requireSafe(readSmall(this.activated) === this.identity);
        fs.renameSync(this.pending, this.current);
        syncDirectory(this.home);
        this.recordActivation(process.pid);
    }

    private checkLegacyClosed(): void {
        if (readSmall(this.fence) !== fencePrefix + this.identity ||
            [...legacyNames, ...intents].some(name => regularFile(path.join(this.root, name)))) {
            throw new Error('Legacy review files changed after migration. Both versions have been preserved.');
        }
    }
    public checkActive(): void {
        this.checkOwner();
        const manifest = this.manifest;
        requireSafe(manifest && (!manifest.storeId || directoryId(path.join(this.home, manifest.directory)) === manifest.storeId) &&
            !regularFile(this.pending) && !regularFile(this.preparing) && digest(readSmall(this.current)) === this.identity &&
            readSmall(this.activated) === this.identity);
        this.checkLegacyClosed();
    }

    private missingControl() {
        this.checkOwner();
        requireSafe(!this.db && !this.initial && !regularFile(this.pending) && !regularFile(this.preparing) &&
            !regularFile(this.failure) && ![...legacyNames, ...intents].some(name => regularFile(path.join(this.root, name))));
        const { raw } = this.readActivation();
        const manifest = this.parseManifest(raw);
        const directory = path.join(this.home, manifest.directory);
        const identity = digest(raw);
        const controls = [
            { file: this.current, value: raw },
            { file: this.activated, value: identity },
            { file: this.fence, value: fencePrefix + identity }
        ];
        const missing = controls.filter(({ file }) => !regularFile(file));
        requireSafe(missing.length === 1);
        for (const control of controls) {
            // Never overwrite an existing file, including a damaged marker
            // or the unsaved-session marker written by a downgraded client.
            if (control !== missing[0]) { requireSafe(readSmall(control.file) === control.value); }
        }
        const legacy = path.join(directory, 'legacy');
        requireSafe(directoryId(legacy) === manifest.legacyId);
        for (const name of fs.readdirSync(legacy)) {
            const entry = manifest.files.find(file => file.name === name);
            requireSafe(entry && isDeepStrictEqual(fingerprint(legacy, name), entry));
        }
        const stamp = (file: string) => {
            const stat = regularFile(file);
            return stat && `${id(stat)}/${stat.size}/${stat.mtimeNs}`;
        };
        const copies = (['main', 'recovery'] as const).map(role => {
            const file = path.join(directory, `${role}.sqlite`);
            const database = stamp(file);
            requireSafe(database && !regularFile(file + '-journal'));
            regularFile(file + '-shm');
            // Opening a read-only WAL snapshot may create an empty WAL and
            // the shared index. Neither is a change to the committed data.
            const wal = regularFile(file + '-wal')?.size ? stamp(file + '-wal') : undefined;
            return { file, role, database, wal };
        });
        const stampKey = digest(JSON.stringify([this.leaseId, identity, copies,
            stamp(this.activation), ...controls.map(control => stamp(control.file))]));
        return { ...missing[0], identity, manifest, copies, stampKey };
    }

    private inspectRepair() {
        const plan = this.missingControl();
        const proofs = plan.copies.map(({ file, role }) =>
            SessionCopy.inspect(file, plan.identity, role, !!plan.manifest.archiveDigest, saved => {
                if (saved.header !== undefined) {
                    requireSafe(saved.bytes <= this.limits.maxPersistedBytes && parse(materialize(saved), this.limits));
                }
            }));
        requireSafe(proofs[0] === proofs[1] && this.missingControl().stampKey === plan.stampKey);
        return { ...plan, token: digest(JSON.stringify([plan.stampKey, proofs[0]])) };
    }

    public previewRepair(): RepairPreview | undefined {
        try {
            const { file, token } = this.inspectRepair();
            return { name: path.basename(file), token };
        } catch { return undefined; }
    }

    public repairControl(token: string, authorize: () => boolean): void {
        const plan = this.inspectRepair();
        requireSafe(plan.token === token && authorize() && this.missingControl().stampKey === plan.stampKey);
        writeNew(plan.file, plan.value);
        requireSafe(readSmall(plan.file) === plan.value);
    }

    public get session(): SqliteSession {
        this.checkActive();
        requireSafe(this.db);
        return this.db;
    }
    public get recovered(): boolean {
        return !!this.db?.recovered || !!(this.manifest?.recovered && this.db?.head.startsWith('import'));
    }
    public get coverageOwner(): CoverageOwner {
        requireSafe(this.manifest && this.identity);
        // An older store can lack this witness on its first repaired open.
        // Bind that absence as well; never recreate a missing control here.
        const activation = regularFile(this.activation) && this.readActivation();
        if (activation) { requireSafe(digest(activation.raw) === this.identity); }
        return {
            activation: activation?.checksum,
            engine: sqliteEngineId(), rootId: this.rootId, homeId: this.homeId,
            leaseId: this.leaseId, identity: this.identity,
            storeId: this.manifest.storeId ?? directoryId(path.join(this.home, this.manifest.directory))
        };
    }

    // A dead writer can no longer retain the mandatory pause. Reacquire only
    // its original lease, never run migration, repair copies or publish data.
    public static markAfterExit(
        root: string, limits: SessionLimits, owner: CoverageOwner, heads: readonly string[], current: () => boolean
    ): void {
        const guard = new SessionMigration(root, limits, owner);
        try {
            const directory = path.join(guard.home, guard.manifest!.directory);
            for (const role of ['main', 'recovery'] as const) {
                const copy = new SessionCopy(path.join(directory, role + '.sqlite'), owner.identity, role, false, { readOnly: true });
                try {
                    // Another instance may already have published a replacement.
                    // Only the known parent and our exact save or archive belong to us.
                    requireSafe(heads.includes(copy.head));
                    if (copy.pending) {
                        requireSafe(role === 'recovery' && copy.pending.op.startsWith('archive:') &&
                            copy.pending.parent === copy.head && heads.includes(copy.pending.op));
                    }
                    copy.checkIdentity();
                } finally { copy.close(); }
            }
            requireSafe(current() && isDeepStrictEqual(guard.coverageOwner, owner));
            guard.markFailure();
        } finally { guard.lease.close(); }
    }

    public get failure(): string { return path.join(this.home, 'incomplete'); }
    private restoreMarker(parent: string): string {
        return JSON.stringify({ identity: this.identity, restoreParent: parent });
    }
    private validatedFailureMarker(): string {
        const marker = readSmall(this.failure);
        if (marker !== this.identity) {
            const parent = JSON.parse(marker).restoreParent;
            requireSafe(typeof parent === 'string' && marker === this.restoreMarker(parent));
        }
        return marker;
    }
    public markFailure(restoreParent?: string): void {
        this.checkActive();
        if (!regularFile(this.failure)) {
            writeNew(this.failure, restoreParent ? this.restoreMarker(restoreParent) : this.identity!);
        } else if (!restoreParent) {
            // A rollback can publish no changes. An independent coverage failure
            // must still survive reopening at that exact restore parent.
            const previous = this.validatedFailureMarker();
            if (previous === this.identity) { return; }
            const staged = path.join(this.home, `incomplete-${randomUUID()}.tmp`);
            writeNew(staged, this.identity!);
            this.checkActive();
            requireSafe(readSmall(this.failure) === previous);
            fs.renameSync(staged, this.failure);
            syncDirectory(this.home);
        }
    }
    public clearFailure(): void {
        this.checkActive();
        if (regularFile(this.failure)) {
            this.validatedFailureMarker();
            fs.unlinkSync(this.failure);
            syncDirectory(this.home);
        }
    }

    public preview(): CleanupPreview | undefined {
        if (!this.verifiedRestart || !this.manifest || regularFile(this.failure)) { return undefined; }
        const session = this.session;
        const saved = session.read();
        const archive = session.readArchive();
        if ((saved?.header && !parse(materialize(saved), this.limits)) ||
            (archive && !parse(materialize(archive), this.limits)) ||
            (this.manifest.archiveDigest && !archive)) { return undefined; }
        const directory = this.legacyDirectory();
        const files: CleanupPreview['files'] = [];
        const retained: string[] = [];
        for (const entry of this.manifest.files) {
            try {
                const current = fingerprint(directory, entry.name);
                if (!current) { continue; }
                const imported = entry.name === names.archive ? this.manifest.archiveDigest :
                    entry.name === names.primary || entry.name === names.lastGood ? this.manifest.sessionDigest : undefined;
                if (entry.digest === imported && isDeepStrictEqual(current, entry)) {
                    files.push({ name: entry.name, bytes: entry.bytes });
                } else { retained.push(entry.name); }
            } catch { retained.push(entry.name); }
        }
        return { files, retained, token: digest(JSON.stringify([this.identity, session.head, files, retained])) };
    }

    // A display hint only. Never consume the one-time offer or run a full
    // database/legacy fingerprint verification just to render a settings row.
    public get cleanupAvailability(): CleanupAvailability {
        if (!this.manifest?.files.length) { return 'none'; }
        if (!this.verifiedRestart) { return 'restart'; }
        const legacy = path.join(this.home, this.manifest.directory, 'legacy');
        return this.manifest.files.some(file => fs.existsSync(path.join(legacy, file.name))) ? 'preview' : 'none';
    }

    public canOffer(): boolean {
        return this.verifiedRestart && !!this.manifest?.files.length && !regularFile(path.join(this.home, 'cleanup-offered'));
    }

    public offer(): boolean {
        const marker = path.join(this.home, 'cleanup-offered');
        if (!this.canOffer() || !this.preview()?.files.length) { return false; }
        writeNew(marker, this.identity!);
        return true;
    }

    public cleanup(token: string, authorize: () => boolean, report?: StorageReporter): CleanupResult {
        const preview = this.preview();
        requireSafe(preview && preview.token === token && authorize());
        const removed: string[] = [];
        const retained = [...preview.retained];
        for (const [index, { name }] of preview.files.entries()) {
            try {
                this.checkActive();
                requireSafe(!regularFile(this.failure));
                const directory = this.legacyDirectory();
                const expected = this.manifest!.files.find(entry => entry.name === name);
                requireSafe(expected && isDeepStrictEqual(fingerprint(directory, name), expected));
                fs.unlinkSync(path.join(directory, name));
                removed.push(name);
            } catch { retained.push(name); }
            report?.({ phase: 'cleanup', completed: index + 1, total: preview.files.length });
        }
        return { removed, retained };
    }

    public async close(): Promise<void> {
        // Retain the lease until all checkpoint and writer connections exit.
        try { await this.db?.shutdown(); }
        finally { this.lease.close(); }
    }
}
