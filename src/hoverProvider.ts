import { t } from './l10n';
import * as vscode from 'vscode';
import { DiffTracker, LineChange } from './diffTracker';

// Keep a hover small even for a large deletion or a minified source line.
// Reserve room for both sides of a replacement; the full review stays in its
// existing editor. Every source line gets a diff prefix, so even backticks
// and HTML from workspace files remain literal inside the Markdown fence.
function previewSide(texts: string[], prefix: '- ' | '+ ', bothSides: boolean): { rows: string[]; shortened: boolean } {
    const rowLimit = bothSides ? 12 : 24;
    let remaining = bothSides ? 2048 : 4096;
    const rows: string[] = [];
    for (const text of texts) {
        for (const line of text.split(/\r\n|\r|\n/)) {
            if (rows.length === rowLimit || remaining <= prefix.length) {
                return { rows, shortened: true };
            }
            const available = remaining - prefix.length;
            if (line.length > available) {
                rows.push(prefix + line.slice(0, Math.max(0, available - 1)) + '…');
                return { rows, shortened: true };
            }
            rows.push(prefix + line);
            remaining -= prefix.length + line.length + 1;
        }
    }
    return { rows, shortened: false };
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
        const old = previewSide(oldTexts, '- ', bothSides);
        const next = previewSide(newTexts, '+ ', bothSides);
        const rows = [...old.rows, ...next.rows];
        if (!rows.length) { return null; }

        const raw = '```diff\n' + rows.join('\n') + '\n```';
        const shortened = old.shortened || next.shortened ? '\n\n' + t('Preview shortened. Open the full diff to review all changes.') : '';
        const markdown = new vscode.MarkdownString(raw + shortened);
        markdown.isTrusted = false;
        markdown.supportHtml = false;
        return new vscode.Hover(markdown);
    }
}
