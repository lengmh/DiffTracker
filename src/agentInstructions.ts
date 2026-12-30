import * as fs from 'fs/promises';
import * as path from 'path';
import { TextDecoder } from 'util';
import { agentInstructions, directoryAvailable, DirtyCheck } from './agentIntegration';

const begin = '<!-- difftracker:begin -->';
const end = '<!-- difftracker:end -->';
const previous = `${begin}
## DiffTracker review comments

When a request concerns review comments, read \`.difftracker/README.md\` and follow its protocol. Put questions, discussion, execution results and verification details in the matching comment replies. Execute requested changes only after the user confirms the comments have been reviewed. Ask in a comment if anything is unclear.
${end}`;

export interface InstructionChange {
    file: string;
    exists: boolean;
    before: string;
    start: number;
    end: number;
    replacement: string;
    after: string;
}

// Existing files are edited only in the editor, never rewritten from a cached disk image.
export async function planInstructions(root: string, remove: boolean, dirty: DirtyCheck): Promise<InstructionChange> {
    if (!path.isAbsolute(root) || !await directoryAvailable(root, false)) {
        throw new Error('The workspace folder is unavailable.');
    }
    const file = path.join(root, 'AGENTS.md');
    const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') { throw error; }
        return undefined;
    });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) {
        throw new Error(`Expected a regular file without links: ${file}`);
    }
    if (dirty(file)) { throw new Error(`Save your changes before continuing: ${file}`); }
    const bytes = stat ? await fs.readFile(file) : Buffer.alloc(0);
    let before: string;
    try { before = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new Error(`Save this file as UTF-8 before continuing: ${file}`); }
    if (before.includes('\0')) { throw new Error(`Save this file as UTF-8 before continuing: ${file}`); }
    const first = before.indexOf(begin);
    const last = before.indexOf(end);
    const eol = before.includes('\r\n') ? '\r\n' : '\n';
    const content = agentInstructions.replace(/\n/g, eol);
    let start = before.length, finish = start, replacement = '';
    const markerCount = before.match(/<!--\s*difftracker\s*:/gi)?.length ?? 0;
    if (first < 0 && last < 0 && !markerCount) {
        if (!remove) {
            const gap = !before || before.endsWith(eol + eol) ? '' : before.endsWith(eol) ? eol : eol + eol;
            replacement = gap + content + eol;
        }
    } else {
        if (markerCount !== 2 || first < 0 || last < first || (first > 0 && before[first - 1] !== '\n') ||
            !/^(?:\r?\n|$)/.test(before.slice(last + end.length))) {
            throw new Error(`Incomplete DiffTracker instructions in ${file}`);
        }
        start = first;
        finish = last + end.length;
        const block = before.slice(start, finish).replace(/\r\n/g, '\n');
        if (![agentInstructions, previous, previous.replace('`.difftracker/', '`.vscode/.difftracker/')].includes(block)) {
            throw new Error('The managed instructions were edited. Review AGENTS.md manually.');
        }
        replacement = remove ? '' : content;
        if (remove && before.startsWith(eol, finish)) { finish += eol.length; }
    }
    return { file, exists: !!stat, before, start, end: finish, replacement,
        after: before.slice(0, start) + replacement + before.slice(finish) };
}

export async function recheckInstructions(plan: InstructionChange, remove: boolean, dirty: DirtyCheck) {
    const live = await planInstructions(path.dirname(plan.file), remove, dirty);
    if (live.exists !== plan.exists || live.before !== plan.before || live.after !== plan.after) {
        throw new Error('AGENTS.md changed during preview. Review the new contents and try again.');
    }
}
