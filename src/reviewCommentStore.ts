import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs/promises';
import { hostname } from 'os';
import * as path from 'path';
import { commentsDirectory, directoryAvailable, DirtyCheck, hasCommentsDirectory, verifyPreviousProject, verifyProject } from './agentIntegration';

export const statuses = ['open', 'discuss', 'review', 'reopened', 'resolved'] as const;
export type Status = typeof statuses[number];
export interface Anchor {
    startLine: number;
    startColumn: number;
    originalText: string;
    before: string;
    after: string;
    documentHash: string;
    unique: boolean;
}
export type Message =
    | { author: 'user'; body: string; confirmedProposal?: number }
    | { author: 'agent'; body: string; kind?: 'question' | 'proposal' | 'result' };

export interface ReviewComment {
    id: string;
    revision: number;
    root: string;
    file: string;
    anchor: Anchor;
    status: Status;
    messages: Message[];
    replyFile?: string;
    resultFile?: string;
    requestHash?: string;
}

const idPattern = /^C[a-f0-9]{8}$/;
const maxBytes = 256 * 1024;
export const documentDigest = (text: string) => createHash('sha256').update(text).digest('hex');
export const validBody = (body: unknown): body is string =>
    typeof body === 'string' && body.length <= 16000 && !!body.trim();

// External writers can replace a conversation without advancing its revision.
export function sameConversation(current: ReviewComment | undefined, expected: ReviewComment) {
    return current === expected || JSON.stringify(current) === JSON.stringify(expected);
}

export function captureAnchor(text: string, start: number, end: number): Anchor {
    if (start < 0 || end > text.length || start >= end || end - start > 32000) {
        throw new Error('Select between 1 and 32,000 characters.');
    }
    const prefix = text.slice(0, start);
    const originalText = text.slice(start, end);
    return {
        startLine: prefix.split('\n').length, startColumn: start - prefix.lastIndexOf('\n'),
        originalText, before: prefix.slice(-64), after: text.slice(end, end + 64),
        unique: text.indexOf(originalText) === start && text.indexOf(originalText, start + 1) < 0,
        documentHash: documentDigest(text)
    };
}

// Never fall back to a line number after an edit. A repeated quote needs
// distinguishing context; a rewritten quote stays available in the tree.
export function locateAnchor(text: string, anchor: Anchor, hash = documentDigest(text)): number | undefined {
    const { originalText, before, after } = anchor;
    const first = text.indexOf(originalText);
    if (!originalText || first < 0) { return undefined; }
    if (anchor.unique && text.indexOf(originalText, first + 1) < 0) { return first; }
    if (hash === anchor.documentHash) {
        let offset = 0;
        for (let i = 1; i < anchor.startLine; i++) {
            offset = text.indexOf('\n', offset) + 1;
            if (!offset) { return undefined; }
        }
        offset += anchor.startColumn - 1;
        return text.startsWith(originalText, offset) ? offset : undefined;
    }
    const context = before + originalText + after;
    const match = text.indexOf(context);
    return match >= 0 && text.indexOf(context, match + 1) < 0 ? match + before.length : undefined;
}

export function sourcePath(comment: Pick<ReviewComment, 'root' | 'file'>, roots: readonly string[]): string | undefined {
    if (!roots.includes(comment.root) || !path.isAbsolute(comment.root) ||
        typeof comment.file !== 'string' || /[\\:\0]/.test(comment.file) ||
        comment.file.split('/').some(part => !part || part === '.' || part === '..' || part === '.git')) {
        return undefined;
    }
    return path.join(comment.root, comment.file);
}

function expectedReply(id: string, revision: number, status: Status) {
    return status === 'open' || status === 'reopened' ? `${id}.${revision}.reply.json` : undefined;
}

// The path and revision alone cannot distinguish a same-revision replacement.
// This binds replies to a snapshot, not to an identity or permission to execute.
function requestHash(record: ReviewComment): string {
    return documentDigest(JSON.stringify({ ...record, requestHash: undefined }));
}

function validMessage(message: Message, index: number, messages: Message[]): boolean {
    if (!validBody(message?.body)) { return false; }
    if (message.author === 'agent') {
        return !('confirmedProposal' in message) &&
            (message.kind === undefined || ['question', 'proposal', 'result'].includes(message.kind));
    }
    if (message.author !== 'user' || 'kind' in message) { return false; }
    if (message.confirmedProposal === undefined) { return true; }
    const prior = messages[index - 1];
    return Number.isSafeInteger(message.confirmedProposal) && message.confirmedProposal > 0 &&
        prior?.author === 'agent' && prior.kind === 'proposal';
}

function validate(record: ReviewComment, id: string): void {
    const a = record.anchor;
    if (!idPattern.test(id) || record.id !== id || !Number.isSafeInteger(record.revision) || record.revision < 1 ||
        typeof record.root !== 'string' || !sourcePath(record, [record.root]) || !statuses.includes(record.status) ||
        record.replyFile !== expectedReply(id, record.revision, record.status) ||
        (record.requestHash !== undefined && !/^[0-9a-f]{64}$/.test(record.requestHash)) ||
        !a || typeof a.unique !== 'boolean' || !Number.isSafeInteger(a.startLine) || a.startLine < 1 ||
        !Number.isSafeInteger(a.startColumn) || a.startColumn < 1 ||
        typeof a.originalText !== 'string' || !a.originalText || a.originalText.length > 32000 ||
        typeof a.before !== 'string' || a.before.length > 64 || typeof a.after !== 'string' || a.after.length > 64 ||
        typeof a.documentHash !== 'string' || !/^[a-f0-9]{64}$/.test(a.documentHash) ||
        !Array.isArray(record.messages) || record.messages[0]?.author !== 'user' ||
        !record.messages.every(validMessage)) {
        throw new Error(`Invalid comment ${id}.`);
    }
    const last = record.messages[record.messages.length - 1];
    const proposal = record.status === 'review' && last.author === 'agent' && last.kind === 'proposal';
    if (record.resultFile !== (proposal ? `${id}.${record.revision}.result.json` : undefined)) {
        throw new Error(`Invalid comment ${id}.`);
    }
}

async function readJson(file: string) {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > maxBytes) { throw new Error('Invalid comment file.'); }
    return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
}

const localHost = `${process.platform}:${hostname()}`;
const hostId = documentDigest(localHost);
const busy = () => new Error('Another extension host is updating this comment. Refresh Comments and try again.');

async function exists(file: string) {
    return (await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') { throw error; }
    })) !== undefined;
}

function ownerHasExited(owner: { host?: unknown; pid?: unknown }) {
    if ((owner?.host !== localHost && owner?.host !== hostId) || typeof owner.pid !== 'number' ||
        !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || owner.pid > 0x7fffffff) {
        return false;
    }
    try {
        process.kill(owner.pid, 0);
        return false;
    } catch (error) {
        // ESRCH proves the local PID is gone. Ambiguous results and reused PIDs fail closed.
        return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
}

async function withRevisionLock(
    directory: string, record: ReviewComment,
    work: (temp: string, commit: () => void) => Promise<void>
) {
    const locks = path.join(directory, `.${record.id}.${record.revision}.locks`);
    await directoryAvailable(locks, true);
    let last = 0;
    for (const name of await fs.readdir(locks)) {
        const match = /^([1-9][0-9]*)\.claim$/.exec(name);
        if (match) { last = Math.max(last, Number(match[1])); }
    }
    if (!Number.isSafeInteger(last + 1)) { throw busy(); }
    if (last && !await exists(path.join(locks, `${last}.done`))) {
        const owner = await readJson(path.join(locks, `${last}.claim`));
        if (!ownerHasExited(owner)) { throw busy(); }
    }

    // Deep Windows workspace storage can exceed the plain mkdtemp path limit
    // even when the conversation itself is readable. Keep staging on the same volume.
    const candidate = await fs.mkdtemp(path.toNamespacedPath(path.join(locks, 'writer-')));
    const owner = path.join(candidate, 'owner.json');
    let claimed = false;
    let committed = false;
    try {
        await fs.writeFile(owner, JSON.stringify({ pid: process.pid, host: hostId }), { mode: 0o600 });
        try {
            // Claim a new generation atomically: never remove/replace the old owner's claim
            // during recovery, so two recovering hosts cannot clear a fresh writer's lock.
            await fs.link(owner, path.join(locks, `${last + 1}.claim`));
            claimed = true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') { throw busy(); }
            throw error;
        }
        await work(path.join(candidate, 'thread.json'), () => { committed = true; });
    } finally {
        if (committed) {
            // Only after the canonical revision changed (or was removed). Stale contenders
            // for this revision must still check the canonical record before any write.
            await fs.rm(locks, { recursive: true, force: true }).catch(() => undefined);
        } else {
            if (claimed) {
                await fs.writeFile(path.join(locks, `${last + 1}.done`), '', { flag: 'wx', mode: 0o600 })
                    .catch(() => undefined);
            }
            await fs.rm(candidate, { recursive: true, force: true }).catch(() => undefined);
        }
    }
}

interface Migration {
    id: string;
    revision: number;
    source: 'workspace' | 'previous';
    token: string;
    digest: string;
}

async function readMigration(file: string, id: string): Promise<Migration> {
    const data = await readJson(file);
    if (data?.id !== id || !Number.isSafeInteger(data.revision) || data.revision < 1 ||
        (data.source !== 'workspace' && data.source !== 'previous') ||
        typeof data.token !== 'string' || !/^[a-f0-9]{32}$/.test(data.token) ||
        typeof data.digest !== 'string' || !/^[a-f0-9]{64}$/.test(data.digest)) {
        throw new Error(`Invalid migration for ${id}.`);
    }
    return data;
}

async function stage(file: string, data: string) {
    const handle = await fs.open(file, 'wx', 0o600);
    try {
        await handle.writeFile(data);
        await handle.sync();
    } finally { await handle.close(); }
}

type LateReplyHandler = (file: string, change: 'updated' | 'deleted') => void;
type SourceCheck = (record: ReviewComment, creating?: boolean) => Promise<void>;

export class ReviewCommentStore {
    constructor(readonly directory: string, private readonly onLateReply?: LateReplyHandler,
        private readonly project?: { root: string; dirty?: DirtyCheck; previousLayout?: boolean;
            expectedId?: string; current?: () => boolean }, private readonly checkSource?: SourceCheck) {}

    static forProject(root: string, onLateReply?: LateReplyHandler, dirty?: DirtyCheck,
        expectedProjectId?: string, current?: () => boolean, checkSource?: SourceCheck) {
        return new ReviewCommentStore(commentsDirectory(root), onLateReply,
            { root, dirty, expectedId: expectedProjectId, current }, checkSource);
    }

    static previousProject(root: string, onLateReply?: LateReplyHandler, dirty?: DirtyCheck,
        current?: () => boolean, checkSource?: SourceCheck) {
        return new ReviewCommentStore(commentsDirectory(path.join(root, '.vscode')), onLateReply,
            { root, dirty, previousLayout: true, current }, checkSource);
    }

    get isLegacy() { return !this.project || !!this.project.previousLayout; }

    async available() {
        if (this.project?.previousLayout) {
            const settings = path.join(this.project.root, '.vscode');
            return await directoryAvailable(settings, false) && await hasCommentsDirectory(settings);
        }
        return this.project ? hasCommentsDirectory(this.project.root) : directoryAvailable(this.directory, false);
    }

    private async verifyAccess(root: string, expectedId = this.project?.expectedId) {
        if (this.project && (this.project.root !== root || this.project.current?.() === false)) {
            throw new Error('The workspace folder is unavailable.');
        }
        if (this.project && !this.project.previousLayout) {
            const id = await verifyProject(root, expectedId);
            const directory = path.dirname(this.directory);
            this.checkSaved(path.join(directory, 'manifest.json'), path.join(directory, '.gitignore'),
                path.join(directory, 'README.md'));
            return id;
        }
        if (!await this.available()) { throw new Error('The workspace folder is unavailable.'); }
    }

    private checkSaved(...files: (string | undefined)[]) {
        if (this.project?.current?.() === false) { throw new Error('The workspace folder is unavailable.'); }
        for (const file of files) {
            if (file && this.project?.dirty?.(file)) { throw new Error(`Save your changes before continuing: ${file}`); }
        }
    }

    private migrationFile(id: string) { return path.join(this.directory, `.${id}.migration`); }

    private async checkWritable(record: ReviewComment, creating = false) {
        await this.verifyAccess(record.root);
        if (this.project?.previousLayout) { await verifyPreviousProject(record.root, record.id); }
        // A nested workspace folder may have taken ownership since the thread
        // was rendered. Recheck on the locked write path, not only on refresh.
        await this.checkSource?.(record, creating);
        const channel = record.replyFile ?? record.resultFile;
        this.checkSaved(path.join(this.directory, `${record.id}.json`), channel && path.join(this.directory, channel));
        // A crash after exclusive publication may leave the journal behind. No edit,
        // reply import or deletion may overtake the final removal of that journal.
        if (!this.isLegacy && await exists(this.migrationFile(record.id))) { throw busy(); }
    }

    private async write(record: ReviewComment, previous?: ReviewComment, imported?: unknown) {
        validate(record, record.id);
        // Keep the in-memory shape identical to the JSON returned after restart.
        if (record.replyFile === undefined) { delete record.replyFile; }
        if (record.resultFile === undefined) { delete record.resultFile; }
        if (record.replyFile || record.resultFile) { record.requestHash = requestHash(record); }
        else { delete record.requestHash; }
        const data = JSON.stringify(record, null, 2) + '\n';
        if (Buffer.byteLength(data) > maxBytes) { throw new Error('Comment exceeds 256 KiB.'); }
        const file = path.join(this.directory, `${record.id}.json`);
        if (!previous) {
            await this.checkWritable(record, true);
            await fs.writeFile(file, data, { flag: 'wx', mode: 0o600 });
        } else {
            await this.update(previous, data, imported);
        }
        return record;
    }

    async delete(record: ReviewComment) {
        validate(record, record.id);
        return this.update(record, undefined);
    }

    private async checkCurrent(previous: ReviewComment) {
        const current = await readJson(path.join(this.directory, `${previous.id}.json`));
        if (!sameConversation(current, previous)) {
            throw new Error('The conversation changed. Refresh Comments and try again.');
        }
    }

    private async checkPendingReply(reply: string | undefined) {
        if (reply && await exists(reply)) {
            throw new Error('An agent reply is pending. Refresh Comments before continuing.');
        }
    }

    // Deletions take the same lock and check the same snapshot as edits and imports.
    private async update(previous: ReviewComment, data: string | undefined, imported?: unknown) {
        validate(previous, previous.id);
        const file = path.join(this.directory, `${previous.id}.json`);
        const channel = previous.replyFile ?? previous.resultFile;
        const reply = channel && path.join(this.directory, channel);
        await this.checkWritable(previous);
        await this.checkCurrent(previous);
        const retained: string[] = [];
        await withRevisionLock(this.directory, previous, async (temp, commit) => {
            await this.checkWritable(previous);
            await this.checkCurrent(previous);
            const history: string[] = [];
            if (data === undefined) {
                await this.checkPendingReply(reply);
                // Snapshot old slots only. A skipped deletion must keep even unimported results.
                await this.discardAbandonedStaging(previous, temp);
                const replyPattern = new RegExp(`^${previous.id}\\.([1-9][0-9]*)\\.(?:reply|result)\\.json$`);
                for (const name of await fs.readdir(this.directory)) {
                    const match = replyPattern.exec(name);
                    if (match && Number(match[1]) < previous.revision) {
                        const oldReply = path.join(this.directory, name);
                        if (!(await fs.lstat(oldReply)).isFile()) { throw new Error('Invalid comment file.'); }
                        history.push(oldReply);
                    }
                }
                await this.checkWritable(previous);
                await this.checkPendingReply(reply);
                await this.checkCurrent(previous);
                this.checkSaved(file, reply, ...history);
                await fs.unlink(file);
            } else {
                await fs.writeFile(temp, data, { mode: 0o600 });
                // A Windows reader can briefly deny replacement. Keep the same
                // revision lock and staged bytes; never unlink the old record.
                const delays = [10, 30, 60, 100];
                for (let attempt = 0; ; attempt++) {
                    // A reply lookup can yield to another writer. Compare the
                    // whole conversation after that lookup on every attempt.
                    await this.checkWritable(previous);
                    if (imported === undefined) {
                        await this.checkPendingReply(reply);
                    } else if (!reply || JSON.stringify(await readJson(reply)) !== JSON.stringify(imported)) {
                        throw new Error('The conversation changed. Refresh Comments and try again.');
                    }
                    await this.checkCurrent(previous);
                    try {
                        await fs.rename(temp, file);
                        break;
                    } catch (error) {
                        if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM' ||
                            attempt >= delays.length) { throw error; }
                    }
                    await new Promise(resolve => setTimeout(resolve, delays[attempt]));
                }
            }
            commit();
            // Once the thread is gone, cleanup failures must not count as skipped deletes.
            for (const oldReply of history) {
                try {
                    this.checkSaved(oldReply);
                    await fs.unlink(oldReply);
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                        retained.push(path.basename(oldReply));
                    }
                }
            }
            // Agent writers do not take the extension's lock. A reply arriving after the
            // final check is kept on disk but must not be mistaken for an imported reply.
            if (imported === undefined && reply && await exists(reply).catch(() => false)) {
                try { this.onLateReply?.(path.basename(reply), data === undefined ? 'deleted' : 'updated'); }
                catch (error) {
                    if (data !== undefined) { throw error; }
                    console.warn('Could not report late reply after comment deletion:', path.basename(reply));
                }
            }
        });
        return retained;
    }

    private async discardAbandonedStaging(record: ReviewComment, temp: string) {
        const activeWriter = path.dirname(temp);
        const currentLocks = path.dirname(activeWriter);
        const lockPattern = new RegExp(`^\\.${record.id}\\.([1-9][0-9]*)\\.locks$`);
        for (const name of await fs.readdir(this.directory)) {
            const match = lockPattern.exec(name);
            if (match && Number(match[1]) < record.revision) {
                await fs.rm(path.join(this.directory, name), { recursive: true, force: true });
            }
        }
        // We own this generation. Other writers for this revision cannot stage
        // comment text while our claim is live. Leave their immutable claims alone.
        for (const name of await fs.readdir(currentLocks)) {
            if (name.startsWith('writer-') && name !== path.basename(activeWriter)) {
                await fs.rm(path.join(currentLocks, name), { recursive: true, force: true });
            }
        }
    }

    async create(root: string, file: string, anchor: Anchor, body: string) {
        const id = 'C' + randomBytes(4).toString('hex');
        if (!this.project) { await fs.mkdir(this.directory, { recursive: true, mode: 0o700 }); }
        return this.write({
            id, revision: 1, root, file, anchor, status: 'open',
            messages: [{ author: 'user', body: body.trim() }], replyFile: expectedReply(id, 1, 'open')
        });
    }

    async importLegacy(legacy: ReviewCommentStore, record: ReviewComment) {
        validate(record, record.id);
        if (this.isLegacy || this.project?.root !== record.root || !legacy.isLegacy ||
            (legacy.project && legacy.project.root !== record.root) || !await legacy.available()) {
            throw new Error('The workspace folder is unavailable.');
        }
        await this.migrate(legacy, record);
    }

    // Only replay explicit, per-thread intents. The source directory is supplied by
    // the caller, never read from a project file. A backup alone is not a live intent.
    // A journal proves consistency, not consent. Automatic callers must supply
    // the local authorization check; project files cannot authorize a replay.
    async recoverMigrations(legacy: ReviewCommentStore, allow: (record: ReviewComment) => boolean, onlyId?: string): Promise<void> {
        if (!this.project || this.isLegacy || !legacy.isLegacy ||
            (legacy.project && legacy.project.root !== this.project.root)) {
            throw new Error('The workspace folder is unavailable.');
        }
        if (!await this.available()) { return; }
        const errors: string[] = [];
        for (const file of await fs.readdir(this.directory)) {
            const match = /^\.(C[a-f0-9]{8})\.migration$/.exec(file);
            if (!match) { continue; }
            const id = match[1];
            if (onlyId !== undefined && onlyId !== id) { continue; }
            try {
                const intent = await readMigration(this.migrationFile(id), id);
                if (intent.source !== (legacy.project ? 'previous' : 'workspace')) { continue; }
                if (!await legacy.available()) { throw new Error('The workspace folder is unavailable.'); }
                const source = path.join(legacy.directory, `${id}.json`);
                const record = await readJson(await exists(source) ? source : `${source}.${intent.token}.bak`);
                validate(record, id);
                if (allow(record) !== true) {
                    throw new Error('Migration needs local confirmation.');
                }
                await this.migrate(legacy, record, intent);
            } catch (error) {
                errors.push(`${id}: ${(error as Error).message}`);
            }
        }
        if (errors.length) { throw new Error(errors.join('; ')); }
    }

    private async migrate(legacy: ReviewCommentStore, record: ReviewComment, replay?: Migration) {
        const { id, revision, root } = record;
        const replyFile = record.replyFile ?? record.resultFile;
        const projectId = await this.verifyAccess(root);
        if (legacy.project?.previousLayout) { await verifyPreviousProject(root, id); }
        const name = `${id}.json`;
        const source = path.join(legacy.directory, name);
        const target = path.join(this.directory, name);
        const journal = this.migrationFile(id);
        const oldReply = replyFile && path.join(legacy.directory, replyFile);
        const newReply = replyFile && path.join(this.directory, replyFile);
        const kind = legacy.project ? 'previous' : 'workspace';
        const digest = documentDigest(JSON.stringify([projectId, kind, legacy.directory, record]));
        const data = JSON.stringify(record, null, 2) + '\n';
        if (Buffer.byteLength(data) > maxBytes) { throw new Error('Comment exceeds 256 KiB.'); }
        const changed = () => new Error('The conversation changed. Refresh Comments and try again.');
        if (replay && (replay.revision !== revision || replay.digest !== digest)) { throw changed(); }
        const checkTarget = async () => {
            if (!await exists(target)) { return false; }
            if (!sameConversation(await readJson(target), record)) {
                throw new Error(`Comment already exists in the project: ${name}`);
            }
            return true;
        };
        const checkReplies = async () => {
            await this.checkPendingReply(oldReply);
            await this.checkPendingReply(newReply);
        };
        this.checkSaved(source, target, journal, oldReply, newReply);
        // Preflight avoids touching either store for a known stale or conflicting snapshot.
        if (await exists(source)) {
            await legacy.checkCurrent(record);
            if (!replay) { await checkReplies(); }
        } else if (!await exists(journal)) {
            if (await checkTarget()) { return; }
            throw changed();
        }
        await checkTarget();
        await withRevisionLock(legacy.directory, record, async (_, retired) => {
            await this.verifyAccess(root, projectId);
            await withRevisionLock(this.directory, record, async temp => {
                const prior = await exists(journal) ? await readMigration(journal, id) : undefined;
                if (replay && !prior) { return; } // Another host finished, possibly even deleted, this thread.
                if ((replay && prior?.token !== replay.token) || (prior &&
                    (prior.source !== kind || prior.revision !== revision || prior.digest !== digest))) {
                    throw changed();
                }
                const intent: Migration = prior ?? {
                    id, revision, source: kind, digest, token: randomBytes(16).toString('hex')
                };
                const backup = `${source}.${intent.token}.bak`;
                const candidate = path.join(this.directory, `.${id}.${intent.token}.candidate`);
                const checkFiles = async () => {
                    await this.verifyAccess(root, projectId);
                    await legacy.verifyAccess(root);
                    if (legacy.project?.previousLayout) { await verifyPreviousProject(root, id); }
                    await this.checkSource?.(record);
                    this.checkSaved(source, backup, target, journal, candidate, oldReply, newReply);
                    legacy.checkSaved(source, backup, oldReply);
                };
                await checkFiles();
                const live = await exists(source);
                const published = await checkTarget();
                if (live) {
                    if (await exists(backup)) { throw changed(); }
                    await legacy.checkCurrent(record);
                } else if (!prior) {
                    if (published) { return; }
                    throw changed();
                }
                // If the old owner is still live, a reply delivered after an
                // interrupted backup belongs there. Cancel only this unpublished
                // transfer, leaving the original and its reply untouched. A new
                // revision needs a new confirmation before it can be moved.
                if (replay && live && !published && oldReply && await exists(oldReply)) {
                    await checkFiles();
                    await legacy.checkCurrent(record);
                    if (await exists(target) || await exists(backup) ||
                        JSON.stringify(await readMigration(journal, id)) !== JSON.stringify(intent)) { throw changed(); }
                    if (await exists(candidate)) {
                        if (!sameConversation(await readJson(candidate), record)) { throw changed(); }
                        await fs.unlink(candidate);
                    }
                    await fs.unlink(journal);
                    return;
                }
                if (live || !published) { await checkReplies(); }
                // A hard link makes the complete intent visible atomically without
                // replacing a rival's. Only a still-live source can mint a candidate.
                if (!prior) {
                    const stagedIntent = path.join(path.dirname(temp), 'intent');
                    await stage(stagedIntent, JSON.stringify(intent));
                    await fs.link(stagedIntent, journal);
                }
                if (live && !published && !await exists(candidate)) {
                    await stage(temp, data);
                    await fs.link(temp, candidate);
                }
                const checkIntent = async () => {
                    if ((!published || await exists(candidate)) && !sameConversation(await readJson(candidate), record)) {
                        throw changed();
                    }
                    if (JSON.stringify(await readMigration(journal, id)) !== JSON.stringify(intent)) { throw changed(); }
                };
                if (live) {
                    await checkFiles();
                    await checkIntent();
                    if (await checkTarget() !== published || await exists(backup)) { throw changed(); }
                    await checkReplies();
                    await legacy.checkCurrent(record);
                    await fs.rename(source, backup);
                }
                await checkFiles();
                if (!published) { await checkReplies(); }
                await checkIntent();
                if (await exists(source) || !sameConversation(await readJson(backup), record)) { throw changed(); }
                retired();
                if (!published) {
                    // Exclusive publication: never replace an externally created target.
                    await fs.link(candidate, target);
                }
                if (!await checkTarget() || await exists(source)) { throw changed(); }
                await checkIntent();
                // Consume the candidate before clearing the journal lockout. Even a
                // restored journal cannot recreate a subsequently deleted comment.
                if (await exists(candidate)) { await fs.unlink(candidate); }
                await fs.unlink(journal);
                if (oldReply && await exists(oldReply)) { legacy.onLateReply?.(path.basename(oldReply), 'updated'); }
            });
        });
    }

    async importReply(record: ReviewComment): Promise<ReviewComment> {
        validate(record, record.id);
        const channel = record.replyFile ?? record.resultFile;
        if (!channel) { throw new Error('This conversation has no pending reply.'); }
        if (!await this.available()) { throw new Error('The workspace folder is unavailable.'); }
        const file = path.join(this.directory, channel);
        const data = await readJson(file);
        const { status, kind, body, inReplyTo } = data ?? {};
        if ((record.requestHash && requestHash(record) !== record.requestHash) ||
            ((kind !== undefined || inReplyTo !== undefined) && inReplyTo !== record.requestHash)) {
            throw new Error('The conversation changed. Refresh Comments and try again.');
        }
        const last = record.messages[record.messages.length - 1];
        const confirmed = last.author === 'user' && last.confirmedProposal === record.revision - 1;
        const result = kind === 'result' && status === 'review';
        const discussion = (kind === 'question' && status === 'discuss') ||
            (kind === 'proposal' && status === 'review');
        // Older agents wrote just status/body. Keep those responses readable,
        // but never treat them as an executable proposal or a result slot.
        const legacy = kind === undefined && (status === 'discuss' || status === 'review');
        if (!validBody(body) || (record.resultFile ? !result : !(discussion || legacy || (result && confirmed)))) {
            throw new Error('Invalid agent reply.');
        }
        return this.advance(record, status, { author: 'agent', body: body.trim(), ...(kind && { kind }) }, data);
    }

    async confirmProposal(record: ReviewComment) {
        validate(record, record.id);
        if (!record.resultFile) { throw new Error('Refresh Comments and select an unmodified proposal.'); }
        return this.advance(record, 'reopened', {
            author: 'user', confirmedProposal: record.revision,
            body: `Confirmed proposal at revision ${record.revision}.`
        });
    }

    private advance(record: ReviewComment, status: Status, message?: Message, imported?: unknown) {
        const revision = record.revision + 1;
        const resultFile = message?.author === 'agent' && message.kind === 'proposal'
            ? `${record.id}.${revision}.result.json` : undefined;
        return this.write({
            ...record, revision, status, replyFile: expectedReply(record.id, revision, status), resultFile,
            messages: message ? [...record.messages, message] : record.messages
        }, record, imported);
    }

    reply(record: ReviewComment, body: string) {
        return this.advance(record, 'reopened', { author: 'user', body: body.trim() });
    }

    async edit(record: ReviewComment, index: number, body: string) {
        if (!Number.isInteger(index) || record.messages[index]?.author !== 'user') {
            throw new Error('You can only edit your own comments.');
        }
        if (!validBody(body)) { throw new Error('Enter 1 to 16,000 characters.'); }
        const text = body.trim();
        if (record.messages[index].body === text) {
            validate(record, record.id);
            const channel = record.replyFile ?? record.resultFile;
            await this.checkWritable(record);
            await this.checkPendingReply(channel && path.join(this.directory, channel));
            await this.checkCurrent(record);
            return record;
        }
        const messages = record.messages.slice();
        messages[index] = { author: 'user', body: text };
        return this.revise(record, { messages });
    }

    setResolved(record: ReviewComment, resolved: boolean) {
        return this.advance(record, resolved ? 'resolved' : 'reopened');
    }

    reattach(record: ReviewComment, anchor: Anchor) {
        return this.revise(record, { anchor });
    }

    private revise(record: ReviewComment, changed: { messages: Message[] } | { anchor: Anchor }) {
        const revision = record.revision + 1;
        // Editing the request or location cancels the proposal's result slot.
        const status = record.resultFile ? 'reopened' : record.status;
        return this.write({ ...record, ...changed, revision, status, resultFile: undefined,
            replyFile: expectedReply(record.id, revision, status) }, record);
    }

    async load(importReplies: boolean | ((record: ReviewComment) => boolean) = true) {
        if (!await this.available()) {
            return { records: [], errors: [] };
        }
        const records: ReviewComment[] = [];
        const errors: string[] = [];
        const files = new Set(await fs.readdir(this.directory).catch((e: NodeJS.ErrnoException) => {
            if (e.code === 'ENOENT') { return []; }
            throw e;
        }));
        for (const file of files) {
            if (!/^C[a-f0-9]{8}\.json$/.test(file)) { continue; }
            let record: ReviewComment;
            try {
                record = await readJson(path.join(this.directory, file));
                validate(record, file.slice(0, -5));
                if (this.project && path.resolve(record.root) !== path.resolve(this.project.root)) {
                    throw new Error('Comment belongs to another workspace.');
                }
            } catch { errors.push(file); continue; }
            const reply = record.replyFile ?? record.resultFile;
            if (reply && files.has(reply) &&
                (typeof importReplies === 'function' ? importReplies(record) : importReplies)) {
                try {
                    record = await this.importReply(record);
                } catch { errors.push(reply); }
            }
            records.push(record);
        }
        return { records, errors };
    }
}
