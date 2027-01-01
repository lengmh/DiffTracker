import { t } from './l10n';
import * as vscode from 'vscode';
import { diffWordsWithSpace } from 'diff';
import { DiffTracker, LineChange } from './diffTracker';

// Keep UTF-16 budgets without showing half a character at a clipped edge.
function excerpt(text: string, start: number, end = text.length): string {
    return text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
}

type Side = 'removed' | 'inserted';
interface Part { value: string; changed?: boolean }
interface WordPreview { change: LineChange; removed: Part[]; inserted: Part[]; shortened: boolean; sourceLimit?: number }

function edited(value: string, opposite?: string): Part {
    if (/^[ \t]+$/.test(value)) {
        // Avoid displaying a space → literal middle dot as two identical dots.
        const marks = value.replace(/ /g, '·').replace(/\t/g, '⇥');
        value = marks === opposite ? value.replace(/ /g, '␠').replace(/\t/g, '␉') : marks;
    }
    return { value, changed: true };
}

function sourceText(text: string): string {
    // Preserve indentation without preventing normal prose from wrapping.
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/\t/g, '\u00a0'.repeat(4)).replace(/^ | (?= )| $/g, '\u00a0');
}

function background(kind: Side, layer: 'Line' | 'Text', content: string): string {
    return `<span style="background-color:var(--vscode-diffEditor-${kind}${layer}Background);">${content}</span>`;
}

function wordPreview(change: LineChange): WordPreview | undefined {
    const { oldText, newText } = change;
    if (oldText === undefined || newText === undefined || /[\r\n]/.test(oldText) || /[\r\n]/.test(newText)) {
        return undefined;
    }
    // Trim shared ends before windowing a long line: an insertion otherwise
    // pushes unchanged text out of just one window, faking a deletion.
    let start = 0;
    let endOld = oldText.length;
    let endNew = newText.length;
    const windowSize = 256;
    const maxContext = 64;
    const long = endOld > windowSize || endNew > windowSize;
    if (long) {
        const limit = Math.min(oldText.length, newText.length);
        while (start < limit && oldText[start] === newText[start]) { start++; }
        if (start && /[\uD800-\uDBFF]/.test(oldText[start - 1])) { start--; }
        while (endOld > start && endNew > start && oldText[endOld - 1] === newText[endNew - 1]) {
            endOld--;
            endNew--;
        }
        if (/[\uDC00-\uDFFF]/.test(oldText[endOld])) {
            endOld++;
            endNew++;
        }
    }
    // Keep identifiers and numbers (20 → 30) whole only when comparing both
    // regions in full. A clipped window may include a shared word on just one side.
    const left = oldText.slice(Math.max(0, start - maxContext - 1), start).match(/\w+$/)?.[0].length ?? 0;
    const right = oldText.slice(endOld, endOld + maxContext + 1).match(/^\w+/)?.[0].length ?? 0;
    const wordStart = left <= maxContext ? start - left : start;
    const extend = right <= maxContext ? right : 0;
    let changes = Math.max(endOld, endNew) + extend - wordStart <= 4096 ? diffWordsWithSpace(
        oldText.slice(wordStart, endOld + extend), newText.slice(wordStart, endNew + extend), { maxEditLength: windowSize }
    ) : undefined;
    const clipped = !changes;
    if (changes) {
        start = wordStart;
        endOld += extend;
        endNew += extend;
    } else {
        changes = diffWordsWithSpace(
            excerpt(oldText, start, Math.min(endOld, start + windowSize)),
            excerpt(newText, start, Math.min(endNew, start + windowSize))
        );
        // Omit a misaligned tail only after a match *following* the first
        // edit. A shared leading word is not evidence of such a boundary.
        if (changes.some((part, index) => index > 0 && !part.added && !part.removed)) {
            while (changes[changes.length - 1].added || changes[changes.length - 1].removed) {
                changes.pop();
            }
        }
    }
    const removed: Part[] = [];
    const inserted: Part[] = [];
    const shared = (value: string) => {
        removed.push({ value });
        inserted.push({ value });
    };
    // A large gap between edits needs context on both sides of the gap as
    // well as at the ends. Share the allowance so the last edit stays in view.
    const context = Math.max(endOld, endNew) - start > 2 * maxContext ? maxContext / 2 : maxContext;
    const trimStart = start > context;
    const trimEnd = oldText.length - endOld > context;
    let shortened = clipped || trimStart || trimEnd;
    if (start) {
        shared(trimStart ? '…' + excerpt(oldText, start - context, start) : oldText.slice(0, start));
    }
    for (const [index, part] of changes.entries()) {
        if (part.removed) { removed.push(edited(part.value, changes[index + 1]?.value)); }
        else if (part.added) { inserted.push(edited(part.value, changes[index - 1]?.value)); }
        else if (long && part.value.length > 2 * context) {
            // Fold the very same unchanged interval on both sides.
            shared(excerpt(part.value, 0, context) + '…' + excerpt(part.value, -context));
            shortened = true;
        } else { shared(part.value); }
    }
    const suffix = trimEnd ? excerpt(oldText, endOld, endOld + context) + '…' : oldText.slice(endOld);
    // The shorter side of a large insertion or deletion may fit in full.
    const oldClipped = clipped && changes.reduce((sum, part) => part.added ? sum : sum + part.value.length, start) < endOld;
    const newClipped = clipped && changes.reduce((sum, part) => part.removed ? sum : sum + part.value.length, start) < endNew;
    if (oldClipped || suffix) { removed.push({ value: oldClipped ? '…' : suffix }); }
    if (newClipped || suffix) { inserted.push({ value: newClipped ? '…' : suffix }); }
    return { change, removed, inserted, shortened, sourceLimit: long ? 192 : undefined };
}

// Clip source text, never an HTML tag, a character reference or a surrogate pair.
function previewRow(kind: Side, parts: Part[], themed: boolean, budget: number, sourceLimit = budget) {
    const lineCost = themed ? background(kind, 'Line', '').length : 0;
    const emphasize = (value: string) => background(kind, 'Text', `<strong>${value}</strong>`);
    let row = kind === 'removed' ? '- ' : '+ ';
    let sourceLeft = sourceLimit - row.length;
    let shortened = false;
    for (const part of parts) {
        const changed = !!part.changed;
        const space = budget - lineCost - row.length - (changed ? emphasize('').length : 0);
        const room = Math.min(space, sourceLeft);
        const fits = part === parts[parts.length - 1] && part.value.length <= room;
        const available = fits ? room : room - 1;
        if (available <= 0) { shortened = true; break; }
        const raw = excerpt(part.value, 0, available);
        let value = themed ? sourceText(raw) : raw;
        if (value.length > (fits ? space : space - 1)) {
            value = excerpt(value, 0, space - 1).replace(/&[a-z]*$/, '');
            shortened = true;
        }
        row += changed ? emphasize(value) : value;
        sourceLeft -= raw.length;
        if (shortened || raw.length < part.value.length) { shortened = true; break; }
    }
    if (shortened) { row += '…'; }
    return { row: themed ? background(kind, 'Line', row) : row, shortened };
}

function previewSide(lines: LineChange[], kind: Side, bothSides: boolean, themed: boolean, pair?: WordPreview) {
    const rows: string[] = [];
    const rowLimit = bothSides ? 12 : 24;
    let remaining = bothSides ? 2048 : 4096;
    const separator = themed ? '<br>'.length : 1;
    // Preserve the focused source limit independently of the markup cost.
    // Earlier deletions may share the modified row's anchor but must not displace it.
    const focus = pair && previewRow(kind, pair[kind], themed, remaining, pair.sourceLimit);
    let reserved = focus ? focus.row.length + separator : 0;
    const minRow = (themed ? background(kind, 'Line', '').length : 0) + 3;
    const truncate = () => {
        if (reserved && focus) { rows.push(focus.row); }
        return { rows, shortened: true };
    };
    for (const line of lines) {
        if (focus && line === pair?.change) {
            rows.push(focus.row);
            remaining -= reserved;
            reserved = 0;
            continue;
        }
        const source = kind === 'removed' ? line.oldText : line.newText;
        if (source === undefined) { continue; }
        for (const text of source.split(/\r\n|\r|\n/)) {
            const available = remaining - reserved;
            if (rows.length >= rowLimit - (reserved ? 1 : 0) || available < minRow) { return truncate(); }
            const { row, shortened } = previewRow(kind, [{ value: text }], themed, available);
            rows.push(row);
            if (shortened) { return truncate(); }
            remaining -= row.length + separator;
        }
    }
    return { rows, shortened: focus?.shortened ?? false };
}

export class DiffHoverProvider implements vscode.HoverProvider {
    constructor(private diffTracker: DiffTracker) { }

    public provideHover(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken
    ): vscode.ProviderResult<vscode.Hover> {
        // Only ordinary live files can have this current-state overlay.
        if (document.uri.scheme !== 'file' || !this.diffTracker.getIsRecording() || token.isCancellationRequested) {
            return null;
        }

        const filePath = document.uri.fsPath;
        const lineChanges = this.diffTracker.getLineChanges(filePath);
        if (!lineChanges) { return null; }

        const lineNumber = position.line + 1;
        const current = lineChanges.filter(c => c.lineNumber === lineNumber && (c.type === 'added' || c.type === 'modified'));
        const deleted = lineChanges.filter(c => c.type === 'deleted' &&
            Math.min(Math.max(c.anchorLineNumber ?? c.lineNumber - 1, 1), document.lineCount) === lineNumber);
        if (!current.length && !deleted.length) { return null; }

        // Do not present an opaque/unknown or stale observed document as a
        // current, known-before-image review. This check never mutates it.
        const tracked = this.diffTracker.getTrackedChange(filePath);
        if (!tracked || tracked.currentContent !== document.getText() || !this.diffTracker.getReviewToken(filePath)) {
            return null;
        }

        const original: LineChange[] = [...deleted, ...current.filter(c => c.type === 'modified')];
        original.sort((a, b) => (a.originalLineNumber ?? 0) - (b.originalLineNumber ?? 0));
        const bothSides = original.some(c => c.oldText !== undefined) && current.some(c => c.newText !== undefined);
        const themed = vscode.workspace.getConfiguration('diffTracker').get<boolean>('highlightWordChanges', true);
        const modified = current.find(change => change.type === 'modified');
        const pair = themed && modified ? wordPreview(modified) : undefined;
        const old = previewSide(original, 'removed', bothSides, themed, pair);
        const next = previewSide(current, 'inserted', bothSides, themed, pair);
        const rows = [...old.rows, ...next.rows];
        if (!rows.length) { return null; }

        // A block keeps Markdown inside source text literal, but unlike <pre>
        // allows a long paragraph to wrap. Only our own HTML tags are emitted.
        const raw = themed ? `<div>${rows.join('<br>')}</div>` : '```diff\n' + rows.join('\n') + '\n```';
        const shortened = pair?.shortened || old.shortened || next.shortened
            ? '\n\n' + t('Preview shortened. Open the full diff to review all changes.') : '';
        const markdown = new vscode.MarkdownString(raw + shortened);
        markdown.isTrusted = false;
        markdown.supportHtml = themed;
        return new vscode.Hover(markdown);
    }
}
