import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs/promises';
import { hostname } from 'os';
import * as path from 'path';
import { commentsDirectory, directoryAvailable, DirtyCheck, hasCommentsDirectory, prepareComments } from './agentIntegration';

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
export interface ReviewComment {
    id: string;
    revision: number;
    root: string;
    file: string;
    anchor: Anchor;
    status: Status;
    messages: { author: 'user' | 'agent'; body: string }[];
    replyFile?: string;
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

export function sourcePath(comment: ReviewComment, roots: readonly string[]): string | undefined {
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

function validate(record: ReviewComment, id: string): void {
    const a = record.anchor;
    if (!idPattern.test(id) || record.id !== id || !Number.isSafeInteger(record.revision) || record.revision < 1 ||
        typeof record.root !== 'string' || !sourcePath(record, [record.root]) || !statuses.includes(record.status) ||
        record.replyFile !== expectedReply(id, record.revision, record.status) ||
        !a || typeof a.unique !== 'boolean' || !Number.isSafeInteger(a.startLine) || a.startLine < 1 ||
        !Number.isSafeInteger(a.startColumn) || a.startColumn < 1 ||
        typeof a.originalText !== 'string' || !a.originalText || a.originalText.length > 32000 ||
        typeof a.before !== 'string' || a.before.length > 64 || typeof a.after !== 'string' || a.after.length > 64 ||
        typeof a.documentHash !== 'string' || !/^[a-f0-9]{64}$/.test(a.documentHash) ||
        !Array.isArray(record.messages) || record.messages[0]?.author !== 'user' ||
        !record.messages.every(m => (m.author === 'user' || m.author === 'agent') && validBody(m.body))) {
        throw new Error(`Invalid comment ${id}.`);
    }
}

async function readJson(file: string) {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > maxBytes) { throw new Error('Invalid comment file.'); }
    return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
}

const localHost = `${process.platform}:${hostname()}`;
const busy = () => new Error('Another extension host is updating this comment. Refresh Comments and try again.');

async function exists(file: string) {
    return (await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') { throw error; }
    })) !== undefined;
}

function ownerHasExited(owner: { host?: unknown; pid?: unknown }) {
    if (owner?.host !== localHost || typeof owner.pid !== 'number' ||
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
    const existing = await fs.lstat(locks).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') { return undefined; }
        throw error;
    });
    if (existing && !existing.isDirectory()) {
        throw new Error(`Expected a local directory without links: ${locks}`);
    }
    await fs.mkdir(locks, { recursive: true, mode: 0o700 });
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
        await fs.writeFile(owner, JSON.stringify({ pid: process.pid, host: localHost }), { mode: 0o600 });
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

export class ReviewCommentStore {
    constructor(readonly directory: string, private readonly onLateReply?: (file: string) => void,
        private readonly project?: { root: string; dirty?: DirtyCheck; previousLayout?: boolean }) {}

    static forProject(root: string, onLateReply?: (file: string) => void, dirty?: DirtyCheck) {
        return new ReviewCommentStore(commentsDirectory(root), onLateReply, { root, dirty });
    }

    static previousProject(root: string, onLateReply?: (file: string) => void) {
        return new ReviewCommentStore(commentsDirectory(path.join(root, '.vscode')), onLateReply,
            { root, previousLayout: true });
    }

    get isLegacy() { return !this.project || !!this.project.previousLayout; }

    async available() {
        if (this.project?.previousLayout) {
            const settings = path.join(this.project.root, '.vscode');
            return await directoryAvailable(settings, false) && await hasCommentsDirectory(settings);
        }
        return this.project ? hasCommentsDirectory(this.project.root) : directoryAvailable(this.directory, false);
    }

    private async prepare(root: string) {
        if (this.project) {
            if (root !== this.project.root) { throw new Error('The workspace folder is unavailable.'); }
            await prepareComments(root, this.project.dirty);
        } else {
            await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
        }
    }

    private async write(record: ReviewComment, previous?: ReviewComment, importing = false) {
        validate(record, record.id);
        const data = JSON.stringify(record, null, 2) + '\n';
        if (Buffer.byteLength(data) > maxBytes) { throw new Error('Comment exceeds 256 KiB.'); }
        const file = path.join(this.directory, `${record.id}.json`);
        if (!previous) {
            await fs.writeFile(file, data, { flag: 'wx', mode: 0o600 });
        } else {
            await this.update(previous, data, importing);
        }
        return record;
    }

    async delete(record: ReviewComment) {
        validate(record, record.id);
        await this.update(record, undefined);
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
    private async update(previous: ReviewComment, data: string | undefined, importing = false) {
        const file = path.join(this.directory, `${previous.id}.json`);
        const reply = !importing && previous.replyFile ? path.join(this.directory, previous.replyFile) : undefined;
        await this.checkCurrent(previous);
        await withRevisionLock(this.directory, previous, async (temp, commit) => {
            await this.checkCurrent(previous);
            if (data === undefined) {
                await this.checkPendingReply(reply);
                // Keep the complete conversation until its old reply files are gone.
                await this.discardAbandonedStaging(previous, temp);
                const replyPattern = new RegExp(`^${previous.id}\\.([1-9][0-9]*)\\.reply\\.json$`);
                for (const name of await fs.readdir(this.directory)) {
                    const match = replyPattern.exec(name);
                    if (match && Number(match[1]) < previous.revision) {
                        await fs.unlink(path.join(this.directory, name));
                    }
                }
                await this.checkPendingReply(reply);
                await this.checkCurrent(previous);
                await fs.unlink(file);
            } else {
                await fs.writeFile(temp, data, { mode: 0o600 });
                // A Windows reader can briefly deny replacement. Keep the same
                // revision lock and staged bytes; never unlink the old record.
                const delays = [10, 30, 60, 100];
                for (let attempt = 0; ; attempt++) {
                    // A reply lookup can yield to another writer. Compare the
                    // whole conversation after that lookup on every attempt.
                    await this.checkPendingReply(reply);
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
            // Agent writers do not take the extension's lock. A reply arriving after the
            // final check is kept on disk but must not be mistaken for an imported reply.
            if (reply && await exists(reply).catch(() => false)) {
                this.onLateReply?.(path.basename(reply));
            }
        });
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
        await this.prepare(root);
        return this.write({
            id, revision: 1, root, file, anchor, status: 'open',
            messages: [{ author: 'user', body: body.trim() }], replyFile: expectedReply(id, 1, 'open')
        });
    }

    // Keep the old snapshot in its original directory. Removing it from the live
    // filename prevents a deleted project thread from reappearing on restart.
    async importLegacy(legacy: ReviewCommentStore, record: ReviewComment) {
        validate(record, record.id);
        if (this.isLegacy || this.project?.root !== record.root || !legacy.isLegacy ||
            (legacy.project && legacy.project.root !== record.root) || !await legacy.available()) {
            throw new Error('The workspace folder is unavailable.');
        }
        await this.prepare(record.root);
        const name = `${record.id}.json`;
        const source = path.join(legacy.directory, name);
        const target = path.join(this.directory, name);
        await withRevisionLock(legacy.directory, record, async (_, commit) => {
            if (JSON.stringify(await readJson(source)) !== JSON.stringify(record)) {
                throw new Error('The conversation changed. Refresh Comments and try again.');
            }
            if (record.replyFile && await exists(path.join(legacy.directory, record.replyFile))) {
                throw new Error('An agent reply is pending. Refresh Comments before continuing.');
            }
            if (await exists(target)) {
                if (JSON.stringify(await readJson(target)) !== JSON.stringify(record)) {
                    throw new Error(`Comment already exists in the project: ${name}`);
                }
            } else {
                await this.write(record);
            }
            await fs.rename(source, `${source}.${randomBytes(8).toString('hex')}.bak`);
            commit();
            if (record.replyFile && await exists(path.join(legacy.directory, record.replyFile))) {
                legacy.onLateReply?.(record.replyFile);
            }
        });
    }

    private advance(record: ReviewComment, status: Status, message?: ReviewComment['messages'][number]) {
        const revision = record.revision + 1;
        return this.write({
            ...record, revision, status, replyFile: expectedReply(record.id, revision, status),
            messages: message ? [...record.messages, message] : record.messages
        }, record, message?.author === 'agent');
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
            await this.checkPendingReply(record.replyFile && path.join(this.directory, record.replyFile));
            await this.checkCurrent(record);
            return record;
        }
        const messages = record.messages.slice();
        messages[index] = { author: 'user', body: text };
        const revision = record.revision + 1;
        return this.write({
            ...record, messages, revision, replyFile: expectedReply(record.id, revision, record.status)
        }, record);
    }

    setResolved(record: ReviewComment, resolved: boolean) {
        return this.advance(record, resolved ? 'resolved' : 'reopened');
    }

    reattach(record: ReviewComment, anchor: Anchor) {
        const revision = record.revision + 1;
        return this.write({ ...record, anchor, revision, replyFile: expectedReply(record.id, revision, record.status) }, record);
    }

    async load() {
        if (this.project && !await this.available()) {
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
            const reply = record.replyFile;
            if (reply && files.has(reply)) {
                try {
                    const { status, body } = await readJson(path.join(this.directory, reply));
                    if ((status !== 'review' && status !== 'discuss') || !validBody(body)) {
                        throw new Error('Invalid agent reply.');
                    }
                    record = await this.advance(record, status, { author: 'agent', body: body.trim() });
                } catch { errors.push(reply); }
            }
            records.push(record);
        }
        return { records, errors };
    }
}
