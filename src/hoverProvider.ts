import { t } from './l10n';
import * as vscode from 'vscode';
import { diffWordsWithSpace } from 'diff';
import { DiffTracker, LineChange } from './diffTracker';

// Keep UTF-16 budgets without showing half a character at a clipped edge.
function excerpt(text: string, start: number, end = text.length): string {
    return text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
}

// Keep a hover small even for a large deletion or a minified source line.
// Reserve room for both sides of a replacement; the full review stays in its
// existing editor. Every source line gets a diff prefix, so even backticks
// and HTML from workspace files remain literal inside the Markdown fence.
function previewSide(texts: string[], prefix: '- ' | '+ ', bothSides: boolean, budget: number): { rows: string[]; shortened: boolean } {
    const rowLimit = bothSides ? 12 : 24;
    let remaining = budget;
    const rows: string[] = [];
    for (const text of texts) {
        for (const line of text.split(/\r\n|\r|\n/)) {
            if (rows.length === rowLimit || remaining <= prefix.length) {
                return { rows, shortened: true };
            }
            const available = remaining - prefix.length;
            if (line.length > available) {
                rows.push(prefix + excerpt(line, 0, Math.max(0, available - 1)) + '…');
                return { rows, shortened: true };
            }
            rows.push(prefix + line);
            remaining -= prefix.length + line.length + 1;
        }
    }
    return { rows, shortened: false };
}

function inlineCode(text: string): string {
    // Only the summary substitutes a visible grave accent. No source backtick
    // can close the span and expose a link, image or tag to the Markdown parser.
    return '`' + text.replace(/`/g, 'ˋ') + '`';
}

function emphasize(text: string): string {
    const visible = text.length > 56 ? excerpt(text, 0, 55) + '…' : text;
    const content = visible.trim() ? visible : visible.replace(/ /g, '·').replace(/\t/g, '⇥');
    return '**' + inlineCode(content) + '**';
}

function wordPreview(oldText: string, newText: string): { summary: string; start: number } {
    // Trim shared ends before windowing a long line: an insertion otherwise
    // pushes unchanged text out of just one window, faking a deletion.
    let start = 0;
    let endOld = oldText.length;
    let endNew = newText.length;
    const windowSize = 256;
    if (endOld > windowSize || endNew > windowSize) {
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
    // Diff both complete changed regions when possible. Equal-size windows
    // are not aligned after an insertion: their unmatched tails are not edits.
    const size = Math.max(endOld, endNew) - start;
    let changes = size <= 4096 ? diffWordsWithSpace(
        oldText.slice(start, endOld), newText.slice(start, endNew), { maxEditLength: windowSize }
    ) : undefined;
    const clipped = !changes;
    if (!changes) {
        changes = diffWordsWithSpace(
            excerpt(oldText, start, Math.min(endOld, start + windowSize)),
            excerpt(newText, start, Math.min(endNew, start + windowSize))
        );
        // Without any shared tokens the only run is the known first edit.
        if (changes.some(part => !part.added && !part.removed)) {
            while (changes[changes.length - 1].added || changes[changes.length - 1].removed) {
                changes.pop();
            }
        }
    }
    const fragments: string[] = [];
    let context = excerpt(oldText, Math.max(0, start - 10), start);
    for (let i = 0; i < changes.length; i++) {
        const part = changes[i];
        if (!part.added && !part.removed) {
            context = excerpt(part.value.trimEnd(), -10);
            continue;
        }
        const before = context ? inlineCode(context) + ' ' : '';
        const edit = part.removed && changes[i + 1]?.added
            ? emphasize(part.value) + ' → ' + emphasize(changes[++i].value)
            : (part.removed ? '\\- ' : '\\+ ') + emphasize(part.value);
        fragments.push(before + edit);
    }
    if (!fragments.length) { return { summary: '', start }; }

    // A rewrite interspersed with short matches reads better in sentence
    // order than as a list of unrelated replacements.
    if (!clipped && fragments.length > 3) {
        const runs = changes.slice();
        if (!runs[0].added && !runs[0].removed) { runs.shift(); }
        const tail = runs[runs.length - 1];
        if (!tail.added && !tail.removed) { runs.pop(); }
        const row = (side: 'added' | 'removed') => runs.flatMap(part => {
            if (part[side]) { return [emphasize(part.value)]; }
            if (part.added || part.removed) { return []; }
            // Keep prose unshaded, but never pass Markdown metacharacters through.
            return [/^[\p{L}\p{N} ]+$/u.test(part.value) ? part.value : inlineCode(part.value)];
        }).join(' ');
        const pair = '\n\n\\- ' + row('removed') + '  \n\\+ ' + row('added');
        if (pair.length <= 320) { return { summary: pair, start }; }
    }

    // If the full comparison won't fit, retain the conclusion when known.
    let summary = '\n\n' + fragments[0];
    const last = fragments[fragments.length - 1];
    const reserve = !clipped && fragments.length > 1 && summary.length + last.length + 7 <= 176;
    const stop = fragments.length - Number(reserve);
    const limit = reserve ? 176 - last.length - 7 : 176;
    let next = 1;
    while (next < Math.min(stop, reserve ? 3 : 4) && summary.length + fragments[next].length + 3 <= limit) {
        summary += ' · ' + fragments[next++];
    }
    const omitted = next < stop;
    if (reserve) { summary += (omitted ? ' · … · ' : ' · ') + last; }
    else if (omitted || clipped) { summary += ' …'; }
    return { summary, start };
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
        const oldTexts = original.flatMap(c => c.oldText === undefined ? [] : [c.oldText]);
        const newTexts = current.flatMap(c => c.newText === undefined ? [] : [c.newText]);
        const bothSides = oldTexts.length > 0 && newTexts.length > 0;
        const modified = current.find(change => change.type === 'modified');
        let highlight = '';
        let start = 0;
        if (modified?.oldText !== undefined && modified.newText !== undefined &&
            vscode.workspace.getConfiguration('diffTracker').get<boolean>('highlightWordChanges', true) &&
            !/[\r\n]/.test(modified.oldText) && !/[\r\n]/.test(modified.newText)) {
            ({ summary: highlight, start } = wordPreview(modified.oldText, modified.newText));
        }
        const budget = bothSides ? Math.floor((4096 - highlight.length) / 2) : 4096;
        // For a pair that already needs clipping, keep the highlighted edit
        // close to its two source excerpts rather than screens below them.
        const focused = highlight !== '' && oldTexts.length === 1 && newTexts.length === 1 &&
            Math.max(oldTexts[0].length, newTexts[0].length) > 256;
        if (focused && start > 80) {
            oldTexts[0] = '…' + excerpt(oldTexts[0], start - 80);
            newTexts[0] = '…' + excerpt(newTexts[0], start - 80);
        }
        const rowBudget = focused ? 192 : budget;
        const old = previewSide(oldTexts, '- ', bothSides, rowBudget);
        const next = previewSide(newTexts, '+ ', bothSides, rowBudget);
        const rows = [...old.rows, ...next.rows];
        if (!rows.length) { return null; }

        const raw = '```diff\n' + rows.join('\n') + '\n```';
        const shortened = focused || old.shortened || next.shortened ? '\n\n' + t('Preview shortened. Open the full diff to review all changes.') : '';
        const markdown = new vscode.MarkdownString(raw + highlight + shortened);
        markdown.isTrusted = false;
        markdown.supportHtml = false;
        return new vscode.Hover(markdown);
    }
}
