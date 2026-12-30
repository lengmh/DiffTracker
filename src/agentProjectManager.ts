import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { initializeProject, verifyProject } from './agentIntegration';
import { InstructionChange, planInstructions, recheckInstructions } from './agentInstructions';
import { t, tr } from './l10n';

export const workspaceRoots = () => (vscode.workspace.workspaceFolders ?? [])
    .filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
export const isDirty = (file: string) => vscode.workspace.textDocuments.some(doc =>
    doc.isDirty && doc.uri.scheme === 'file' && path.relative(doc.uri.fsPath, file) === '');

const consentKey = (root: string) => `diffTracker.comments.project.v1:${vscode.Uri.file(root).toString()}`;
const scheme = 'difftracker-instruction-preview';

type Action = 'enable' | 'disable' | 'instructions' | 'remove' | 'migrate' | 'check' | 'protocol' | 'copy';
type Choice = vscode.QuickPickItem & { action: Action };

/** A project file may identify storage, but cannot opt a workspace into using it. */
export class AgentProjectManager implements vscode.Disposable {
    private readonly provider: vscode.Disposable;
    private readonly previews = new Map<string, string>();
    private nextPreview = 0;
    private disposed = false;

    constructor(private readonly state: vscode.Memento, private readonly hasProjectEdits: (root: string) => boolean) {
        this.provider = vscode.workspace.registerTextDocumentContentProvider(scheme, {
            provideTextDocumentContent: uri => this.previews.get(uri.path)
        });
    }

    dispose() { this.disposed = true; this.provider.dispose(); this.previews.clear(); }

    id(root: string) { return this.state.get<string>(consentKey(root)); }

    current(root: string, id: string | undefined) {
        return !this.disposed && vscode.workspace.isTrusted && workspaceRoots().includes(root) && this.id(root) === id;
    }

    private requireCurrent(root: string, id: string | undefined) {
        if (!this.current(root, id)) { throw new Error('The workspace folder is unavailable.'); }
    }

    private async choose(root: string, enabled: boolean, count: number, pending: number): Promise<Action | undefined> {
        const choices: Choice[] = enabled ? [
            { action: 'check', label: t('Check project storage and Git status') },
            { action: 'protocol', label: t('View the agent protocol') },
            { action: 'copy', label: t('Copy instructions for this project') },
            { action: 'instructions', label: t('Preview adding or updating AGENTS.md') },
            { action: 'migrate', label: t('Move existing comments into this project…') },
            { action: 'disable', label: t('Disable project comments without deleting them…') }
        ] : [{ action: 'enable', label: t('Enable project comments and create the agent protocol…') }];
        choices.push({ action: 'remove', label: t('Preview removing the DiffTracker block from AGENTS.md') });
        const status = enabled ? t('Project comments enabled') : t('Private comments only');
        return (await vscode.window.showQuickPick(choices, {
            title: tr`${status} · ${count} comments · ${pending} awaiting replies`, placeHolder: root
        }))?.action;
    }

    private async confirm(root: string, enable: boolean) {
        const action = enable ? t('Enable Project Comments') : t('Use Private Comments');
        const detail = enable
            ? t('Create or reopen .difftracker/. Local tools can read project paths, selected text and discussions. Existing project threads will appear and pending replies will be imported. Private and old-format comments will not be moved. AGENTS.md will not change.')
            : t('Submit or copy any unsent replies before continuing. New comments will be private. Existing project comments will be hidden until re-enabled. This does not delete files or revoke file access. Remove the AGENTS.md block separately if needed.');
        return await vscode.window.showWarningMessage(tr`${action}: ${root}`, { modal: true, detail }, action) === action;
    }

    async manage(root: string, count: number, pending: number, migrate: () => Promise<void>, copy: () => Promise<void>) {
        const id = this.id(root);
        this.requireCurrent(root, id);
        const action = await this.choose(root, !!id, count, pending);
        this.requireCurrent(root, id);
        if (!action) { return; }
        if (action === 'remove') { return this.instructions(root, id, true); }
        if (action === 'enable' || action === 'disable') {
            const enable = action === 'enable';
            if (enable === !!id || !await this.confirm(root, enable)) { return; }
            this.requireCurrent(root, id);
            const next = enable ? await initializeProject(root, isDirty) : undefined;
            this.requireCurrent(root, id);
            if (!enable && this.hasProjectEdits(root)) {
                throw new Error('Save or cancel edits in this project before disabling project comments.');
            }
            await this.state.update(consentKey(root), next);
            this.requireCurrent(root, next);
            void vscode.window.showInformationMessage(enable
                ? t('Project comments enabled. Use Manage Agent Integration to preview AGENTS.md or move existing comments.')
                : t('Project comments disabled. Existing conversations were kept.'));
            return;
        }
        if (!id) { return; }
        await verifyProject(root, id);
        this.requireCurrent(root, id);
        switch (action) {
            case 'instructions': return this.instructions(root, id, false);
            case 'migrate': return migrate();
            case 'copy': return copy();
            case 'protocol':
                await vscode.window.showTextDocument(vscode.Uri.file(path.join(root, '.difftracker', 'README.md')));
                break;
            case 'check':
                void vscode.window.showInformationMessage(tr`Project storage checks passed: ${root}`);
                break;
        }
    }

    private async preview(plan: InstructionChange, remove: boolean) {
        const key = ++this.nextPreview;
        const uri = (side: string) => vscode.Uri.from({ scheme, path: `/${key}/${side}/AGENTS.md` });
        const left = uri('before'), right = uri('after');
        this.previews.set(left.path, plan.before);
        this.previews.set(right.path, plan.after);
        try {
            await vscode.commands.executeCommand('vscode.diff', left, right, t('DiffTracker: AGENTS.md Preview'));
            return await this.confirmInstructions(plan, remove);
        } finally {
            this.previews.delete(left.path);
            this.previews.delete(right.path);
        }
    }

    private async confirmInstructions(plan: InstructionChange, remove: boolean) {
        const action = remove ? t('Remove Block in Editor') : plan.exists ? t('Apply in Editor') : t('Create AGENTS.md');
        return await vscode.window.showWarningMessage(tr`${action}: ${plan.file}`, {
            modal: true, detail: plan.exists
                ? t('Only the previewed block will be edited. Review and save the editor to persist it.')
                : t('Create this file only if it is still absent. Restart your agent session to load the instructions.')
        }, action) === action;
    }

    private async instructions(root: string, id: string | undefined, remove: boolean) {
        const plan = await planInstructions(root, remove, isDirty);
        if (plan.before === plan.after) {
            void vscode.window.showInformationMessage(t('No changes to AGENTS.md are needed.'));
            return;
        }
        if (!await this.preview(plan, remove)) { return; }
        this.requireCurrent(root, id);
        if (!remove) { await verifyProject(root, id); }
        const editor = plan.exists ? await vscode.window.showTextDocument(vscode.Uri.file(plan.file), { preview: false }) : undefined;
        await recheckInstructions(plan, remove, isDirty);
        this.requireCurrent(root, id);
        if (!editor) {
            await fs.writeFile(plan.file, plan.after, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
            return;
        }
        const doc = editor.document;
        if (doc.isClosed || doc.isDirty || doc.getText() !== plan.before ||
            !await editor.edit(edit => edit.replace(new vscode.Range(doc.positionAt(plan.start), doc.positionAt(plan.end)), plan.replacement))) {
            throw new Error('AGENTS.md changed during preview. Review the new contents and try again.');
        }
        void vscode.window.showInformationMessage(t('Review and save AGENTS.md, then restart your agent session.'));
    }
}
