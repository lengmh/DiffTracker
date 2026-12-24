import * as path from 'path';
import * as vscode from 'vscode';
import ignore, { Ignore } from 'ignore';

type EditorContribution = {
    priority?: string | { textEditor?: string };
    selector?: { filenamePattern?: string }[];
};

/** Classify new resources without opening editors or activating their extensions. */
export class TextEditorPolicy {
    private selectors?: string[];
    private readonly patterns = new Map<string, Ignore>();

    constructor(private readonly expand: (pattern: string) => string[] | undefined) {}

    public invalidate(): void {
        this.selectors = undefined;
        this.patterns.clear();
    }

    private defaultSelectors(): string[] {
        if (this.selectors) { return this.selectors; }
        const patterns = new Set<string>();
        // PDF and gzip are container formats even if a generator has only
        // created an empty file or written an ASCII prefix so far. Treat them
        // as non-text defaults on every supported Host. An explicit text
        // suffix or editor association can opt genuine text in, but binary
        // bytes still must pass the separate content classifier.
        patterns.add('*.pdf');
        patterns.add('*.gz');
        // VS Code 1.144 moved media-preview into the workbench. Its selectors
        // no longer appear in extensions.all. Older hosts can open SVG as text.
        const [major, minor] = (vscode.version ?? '').split('.', 2).map(Number);
        if (major > 1 || (major === 1 && minor >= 144)) {
            const media = '*.{jpg,jpe,jpeg,png,bmp,gif,ico,webp,avif,svg,mp4,webm,mp3,wav,ogg,oga}';
            for (const pattern of this.expand(media) ?? []) { patterns.add(pattern); }
        }
        for (const extension of vscode.extensions?.all ?? []) {
            const contributions = extension.packageJSON?.contributes;
            for (const group of [contributions?.customEditors, contributions?.notebooks]) {
                if (!Array.isArray(group)) { continue; }
                for (const editor of group as EditorContribution[]) {
                    const priority = typeof editor?.priority === 'object' ? editor.priority?.textEditor : editor?.priority;
                    if (priority === 'option' || priority === 'never' || !Array.isArray(editor?.selector)) { continue; }
                    for (const selector of editor.selector) {
                        if (typeof selector?.filenamePattern !== 'string') { continue; }
                        for (const variant of this.expand(selector.filenamePattern) ?? []) { patterns.add(variant); }
                    }
                }
            }
        }
        this.selectors = [...patterns];
        return this.selectors;
    }

    private matches(pattern: string, uri: vscode.Uri, relative: string, editor: boolean): boolean {
        if (!pattern || /[\r\n\0]/.test(pattern)) { return false; }
        // The common *.ext selectors need no per-path glob cache during scans.
        if (editor && /^\*\.[\w+.-]+$/.test(pattern)) {
            return path.basename(uri.fsPath).toLowerCase().endsWith(pattern.slice(1).toLowerCase());
        }
        const glob = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
        const target = !glob.includes('/') ? path.basename(uri.fsPath)
            : path.isAbsolute(pattern) ? uri.fsPath.replace(/\\/g, '/').replace(/^\/+/, '') : relative;
        const key = `${editor}:${glob}`;
        let matcher = this.patterns.get(key);
        if (!matcher) {
            // Anchor the last component too. A parent named "x.ipynb" must
            // not select a notebook editor for "x.ipynb/notes.tex".
            const variants = this.expand(glob.replace(/^\/+/, ''));
            if (!variants) { return false; }
            matcher = ignore({ ignorecase: editor || process.platform !== 'linux' })
                .add(variants.map(value => `/${value}/__file__`));
            this.patterns.set(key, matcher);
        }
        return matcher.ignores(`${target}/__file__`);
    }

    public isReadOnly(uri: vscode.Uri): boolean {
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        if (!folder || vscode.workspace.fs.isWritableFileSystem?.('file') === false) { return true; }
        const relative = path.relative(folder.uri.fsPath, uri.fsPath).replace(/\\/g, '/');
        const settings = vscode.workspace.getConfiguration('files', uri);
        const matches = (key: string) => Object.entries(settings.get<Record<string, boolean>>(key, {}))
            .some(([pattern, enabled]) => enabled && this.matches(pattern, uri, relative, false));
        return matches('readonlyInclude') && !matches('readonlyExclude');
    }

    public allows(uri: vscode.Uri): boolean {
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        if (!folder || this.isReadOnly(uri)) { return false; }
        const name = path.basename(uri.fsPath).toLowerCase();
        const extra = vscode.workspace.getConfiguration('diffTracker', uri).get<unknown>('reviewableTextExtensions', []);
        if (Array.isArray(extra) && extra.some(value => {
            if (typeof value !== 'string' || !/^\.?[\w+-]+(?:\.[\w+-]+)*$/.test(value)) { return false; }
            return name.endsWith('.' + value.replace(/^\./, '').toLowerCase());
        })) { return true; }
        const relative = path.relative(folder.uri.fsPath, uri.fsPath).replace(/\\/g, '/');
        const matches = (pattern: string) => this.matches(pattern, uri, relative, true);
        const settings = vscode.workspace.getConfiguration('workbench', uri);
        const layers = settings.inspect?.<Record<string, string>>('editorAssociations');
        const associations = {
            ...layers?.workspaceFolderValue,
            ...layers?.workspaceValue,
            ...settings.get<Record<string, string>>('editorAssociations', {})
        };
        // As in the workbench resolver, longer matching globs win. Preserve
        // workspace-first declaration order for equally specific patterns.
        let selected: string | undefined;
        let length = 0;
        for (const [pattern, editor] of Object.entries(associations)) {
            if (pattern.length > length && typeof editor === 'string' && editor && matches(pattern)) {
                selected = editor;
                length = pattern.length;
            }
        }
        if (selected) { return selected === 'default'; }
        return !this.defaultSelectors().some(matches);
    }
}
