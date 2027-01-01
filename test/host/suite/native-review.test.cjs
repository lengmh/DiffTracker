const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const vscode = require('vscode');
const { observeScopePublication, workspaceFixtureSettings } = require('../scope-publication-probe.cjs');

const A = 'native-a.txt', B = 'native-b.txt';
const KEYS = 'native-webview-keys.txt';
const BASE_KEYS = 'header\nalpha=old\nseparator one\nbeta=old\nseparator two\ngamma=old\nfooter\n';
const CURRENT_KEYS = BASE_KEYS.replace(/=old/g,'=NEW');
const KEPT_KEYS = BASE_KEYS.replace('beta=old','beta=NEW');
const BASE_A = 'header\nalpha value=old\nseparator\nbeta value=old\nfooter\n';
const BASE_B = 'b header\nbeta value=old\nb footer\n';
const CURRENT_A = 'header\nalpha value=NEW\nseparator\nbeta value=NEW\nfooter\n';
const CURRENT_B = 'b header\nbeta value=NEW\nb footer\n';
const KEPT_A = 'header\nalpha value=NEW\nseparator\nbeta value=old\nfooter\n';
const CURRENT_SCHEME = 'diff-tracker-review-current';
const BASE_SCHEME = 'diff-tracker-review-base';
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

// All projections and writes go through production commands and stable VS Code
// APIs. The two existing test commands below observe backend state only. Native
// Quick Diff payloads are supplied by its actual rendered toolbar, never here.
module.exports = async function nativeReviewCheckpoint() {
    const deadline = Date.now() + 75_000;
    const workspacePath = process.env.DIFF_TRACKER_HOST_WORKSPACE;
    assert.ok(workspacePath, 'the disposable Host workspace is required');
    const extension = vscode.extensions.getExtension('lengmh.code-diff-tracker');
    assert.ok(extension, 'the production development extension is required');
    await extension.activate();
    const extensionPath = extension.extensionPath;
    const uri = name => vscode.Uri.file(path.join(workspacePath, name));
    const read = name => fs.readFileSync(uri(name).fsPath, 'utf8');
    const write = (name, content) => fs.writeFileSync(uri(name).fsPath, content);
    const state = () => vscode.commands.executeCommand('diffTracker._testState');
    const original = name => vscode.commands.executeCommand('diffTracker._testOriginalContent', uri(name).fsPath);
    const run = (command, ...args) => vscode.commands.executeCommand(`diffTracker.nativeReview.${command}`, ...args);
    const until = async (description, predicate, timeout = 10_000) => {
        const end = Math.min(deadline, Date.now() + timeout);
        while (Date.now() < end) {
            const result = await predicate();
            if (result) { return result; }
            await delay(100);
        }
        throw new Error(`Native Review Host timed out: ${description}`);
    };
    const ui = async (operation, argument) => {
        assert.ok(process.env.DIFF_TRACKER_HOST_NODE, 'launcher Node path is required');
        assert.ok(process.env.DIFF_TRACKER_HOST_CDP_PORT, 'loopback renderer port is required');
        const args = [path.join(extensionPath, 'test', 'host', 'native-ui-driver.mjs'),
            process.env.DIFF_TRACKER_HOST_CDP_PORT, operation];
        if (argument) { args.push(argument); }
        try {
            const { stdout } = await promisify(execFile)(process.env.DIFF_TRACKER_HOST_NODE, args, {
                timeout: Math.max(1, Math.min(25_000, deadline - Date.now())), maxBuffer: 1024 * 1024
            });
            return JSON.parse(stdout);
        } catch (error) {
            throw new Error(`Native UI ${operation} failed: ${error.message}\n${error.stderr || ''}`);
        }
    };
    const review = async (name, content) => until(`reviewable ${name}`, async () => {
        const current = await state();
        const change = current.trackedChanges.find(item => item.filePath === uri(name).fsPath);
        const token = current.reviewTokens.find(item => item.filePath === uri(name).fsPath);
        return current.baselineState === 'ready' && change && !change.unavailableReason && token &&
            (content === undefined || change.currentContent === content) ? { change, token } : undefined;
    });
    const cleared = name => until(`${name} review cleared`, async () =>
        !(await state()).trackedChanges.some(item => item.filePath === uri(name).fsPath));
    const active = name => until(`focused current snapshot for ${name}`, () => {
        const editor = vscode.window.activeTextEditor;
        return editor?.document.uri.scheme === CURRENT_SCHEME && editor.document.uri.fsPath === uri(name).fsPath
            ? editor : undefined;
    });
    const activeEvidence = () => {
        const editor = vscode.window.activeTextEditor;
        return editor ? { uri: editor.document.uri.toString(), viewColumn: editor.viewColumn,
            selections: editor.selections.map(selection => ({
                start: [selection.start.line, selection.start.character],
                end: [selection.end.line, selection.end.character]
            })) } : null;
    };
    const focusMulti = async (name, token) => {
        const before = activeEvidence();
        let physical;
        try {
            physical = await ui('focus-multi-diff', name);
            assert.equal(physical.clicked, true);
            const editor = await active(name);
            assert.deepEqual(JSON.parse(editor.document.uri.query), token);
            console.log('Native Review physical focus evidence:', JSON.stringify({
                name, before, after: activeEvidence(), domFocusObserved: physical.domFocusObserved,
                target: physical.before.focusTarget
            }));
            return editor;
        } catch (error) {
            console.error('Native Review physical focus failure:', JSON.stringify({
                name, before, after: activeEvidence(), physical
            }));
            throw error;
        }
    };
    const open = async name => {
        await vscode.commands.executeCommand('diffTracker.openDiffDefault', uri(name));
        return active(name);
    };
    const selectLine = (editor, line, start = 0) => {
        editor.selection = new vscode.Selection(line, start, line, editor.document.lineAt(line).text.length);
    };
    const conflict = async (command, context) => {
        const result = await run(command, context);
        assert.equal(result?.status, 'conflict', `${command}: ${JSON.stringify(result)}`);
    };
    const saveRealDocument = async (name, expected) => {
        const document = await vscode.workspace.openTextDocument(uri(name));
        assert.equal(document.getText(), expected);
        assert.equal(await document.save(), true);
        assert.equal(read(name), expected);
        return document;
    };
    assert.equal(vscode.workspace.getConfiguration('diffTracker').get('autoStartRecording'), false);
    assert.equal((await state()).isRecording, false, 'fresh workspace stays stopped by default');
    assert.equal(await vscode.commands.executeCommand('diffTracker.startRecording'), true);
    await until('initial Ready baseline', async () => (await state()).baselineState === 'ready');
    const initial = await state();
    assert.equal(initial.isRecording, true);
    assert.equal(initial.trackedChanges.length, 0, 'checkpoint must run before other scenarios create reviews');
    const windowConfig = vscode.workspace.getConfiguration('window');
    assert.equal(windowConfig.get('titleBarStyle'), 'custom', 'disposable Host must load its custom-menu fixture');
    if (!/^1\.80\./.test(vscode.version)) {
        assert.equal(windowConfig.get('menuStyle'), 'custom', 'Stable must load its custom-menu fixture');
    }
    console.log('Native Review menu fixture:', JSON.stringify({ version: vscode.version,
        titleBarStyle: windowConfig.get('titleBarStyle'), menuStyle: windowConfig.get('menuStyle') }));
    const defaults = vscode.workspace.getConfiguration('diffTracker');
    assert.equal(defaults.get('defaultOpenMode'), 'webview', 'factory open mode remains Webview');
    assert.equal(defaults.get('nativeQuickDiff'), false, 'native Quick Diff is opt-in');
    assert.equal(await original(A), BASE_A);
    assert.equal(await original(B), BASE_B);

    // Hover, CodeLens and Native Review all write the same .code-workspace
    // file. Sequence fixture writes as in the scope suite and fail on any
    // folder change, even if the original roots are subsequently restored.
    const publication = observeScopePublication(vscode);
    const fixtureSettings = workspaceFixtureSettings(vscode, publication);
    const config = fixtureSettings.configuration('diffTracker');
    const previousOpenMode = config.inspect('defaultOpenMode')?.workspaceValue;
    const previousQuickDiff = config.inspect('nativeQuickDiff')?.workspaceValue;
    const previousReveal = config.inspect('autoRevealNextChange')?.workspaceValue;
    let scenarioFailure;
    try {
        // Actual Webview keyboard acceptance runs before the Native snapshot
        // scenarios, on its own captured fixture. The CDP driver observes UI
        // state and sends trusted key presses, never backend commands/tokens.
        assert.equal(await original(KEYS), BASE_KEYS);
        const keyDoc = await vscode.workspace.openTextDocument(uri(KEYS));
        const keyEdit = new vscode.WorkspaceEdit();
        keyEdit.replace(keyDoc.uri, new vscode.Range(keyDoc.positionAt(0), keyDoc.positionAt(BASE_KEYS.length)), CURRENT_KEYS);
        assert.equal(await vscode.workspace.applyEdit(keyEdit), true);
        await saveRealDocument(KEYS, CURRENT_KEYS);
        await review(KEYS, CURRENT_KEYS);
        await config.update('autoRevealNextChange', true, vscode.ConfigurationTarget.Workspace);
        await vscode.commands.executeCommand('diffTracker.openDiffDefault', uri(KEYS));
        await until('Webview keyboard review tab', () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputWebview);
        const keyboard = await ui('webview-keyboard-review', KEYS);
        assert.equal(keyboard.completed, true);
        assert.deepEqual(keyboard.observations.map(item=>item.selection),
            ['Change 1 of 3','Change 2 of 3','Change 3 of 3','Change 3 of 3','Change 2 of 3','Change 2 of 2','Change 1 of 1']);
        await cleared(KEYS);
        assert.equal(read(KEYS), KEPT_KEYS, 'only selected beta is kept; gamma and alpha revert');
        assert.equal(await original(KEYS), KEPT_KEYS, 'keyboard Keep advances only the explicitly selected baseline');
        const { WebviewDiffPanel: KeyPanel } = require('../../../out/webviewDiffPanel.js');
        KeyPanel.currentPanel?.dispose();
        console.log('PASS HOST-WEBVIEW keyboard input, split/unified, manual bounds, Keep/Revert and successful auto advance', JSON.stringify(keyboard.observations));

        // The real Webview Undo is intentionally distinct from a global
        // Recovery command: Keep restores the baseline, Revert restores the
        // source buffer, leaving the previous disk save untouched.
        assert.equal(vscode.workspace.getConfiguration('files', keyDoc.uri).get('autoSave'), 'off');
        const replaceKeyText = async content => {
            const edit = new vscode.WorkspaceEdit();
            edit.replace(keyDoc.uri, new vscode.Range(keyDoc.positionAt(0), keyDoc.positionAt(keyDoc.getText().length)), content);
            assert.equal(await vscode.workspace.applyEdit(edit), true);
        };
        await replaceKeyText(CURRENT_KEYS);
        await saveRealDocument(KEYS, CURRENT_KEYS);
        await review(KEYS, CURRENT_KEYS);
        await vscode.commands.executeCommand('diffTracker.openDiffDefault', uri(KEYS));
        await until('Webview keyboard Undo tab', () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputWebview);
        const undoTracker = KeyPanel.currentPanel.diffTracker;
        const originalUndo = undoTracker.undoWebviewBlock;
        const undoResults = [];
        // Observation only: run the exact production dispatch and mutation,
        // record its result and source/disk evidence independently of DOM.
        undoTracker.undoWebviewBlock = async function(receipt, stillOpen) {
            const result = await originalUndo.apply(this, [receipt, stillOpen]);
            undoResults.push({ kind: receipt.kind, status: result.status, reason: result.reason,
                bufferChanged: result.bufferChanged, bufferNeedsSave: result.bufferNeedsSave,
                sourceDirty: keyDoc.isDirty, sourceRestored: keyDoc.getText()===CURRENT_KEYS,
                diskMatchesRevert: read(KEYS)===CURRENT_KEYS.replace('alpha=NEW','alpha=old') });
            console.log('Native Webview Undo real core result:', JSON.stringify(undoResults.at(-1)));
            return result;
        };
        let keyboardUndo;
        try { keyboardUndo = await ui('webview-keyboard-undo', KEYS); }
        finally { undoTracker.undoWebviewBlock=originalUndo; }
        assert.equal(keyboardUndo.completed, true);
        assert.deepEqual(undoResults.map(item=>[item.kind,item.status]),
            [['keepBlock','success'],['revertBlock','success']], 'native keys reach two and only two successful production Undo actions');
        assert.deepEqual(keyboardUndo.observations.filter(item => item.action).map(item => [item.action, item.count]),
            [['Undo Keep',2],['Undo Revert',2]]);
        assert.equal(await original(KEYS), KEPT_KEYS, 'Undo Keep restored the exact baseline');
        assert.equal(keyDoc.getText(), CURRENT_KEYS, 'Undo Revert restored the exact source buffer');
        assert.equal(keyDoc.isDirty, true, 'Webview Undo Revert matches native editor Undo and does not save');
        assert.equal(read(KEYS), CURRENT_KEYS.replace('alpha=NEW','alpha=old'),
            'Undo Revert leaves the previous disk save untouched');
        await review(KEYS, CURRENT_KEYS);
        console.log('PASS HOST-WEBVIEW Ctrl+Z exact Keep baseline and Revert dirty source buffer, one-step Undo', JSON.stringify(keyboardUndo.observations));
        // Restore the keyboard fixture and settings for the existing scenarios.
        KeyPanel.currentPanel?.dispose();
        await replaceKeyText(KEPT_KEYS);
        await saveRealDocument(KEYS, KEPT_KEYS);
        await cleared(KEYS);
        await config.update('autoRevealNextChange', previousReveal, vscode.ConfigurationTarget.Workspace);

        // Native UI acceptance needs two acknowledged working-document edits.
        // Unopened native notification delivery is exercised by its dedicated
        // Host contracts; a raw setup write has no watcher-registration fence.
        const edits=new vscode.WorkspaceEdit();
        for(const [name,before,content] of [[A,BASE_A,CURRENT_A],[B,BASE_B,CURRENT_B]]){
            const document=await vscode.workspace.openTextDocument(uri(name));
            assert.equal(document.getText(),before,'fixture document must match its captured before-image');
            edits.replace(document.uri,new vscode.Range(document.positionAt(0),document.positionAt(before.length)),content);
        }
        assert.equal(await vscode.workspace.applyEdit(edits),true);
        await saveRealDocument(A,CURRENT_A);await saveRealDocument(B,CURRENT_B);
        const firstA = await review(A, CURRENT_A), firstB = await review(B, CURRENT_B);
        // Exercise both modes on the same live source without reactivating the extension.
        const hoverContent = async marker => {
            const hovered = await vscode.commands.executeCommand('vscode.executeHoverProvider', uri(A), new vscode.Position(1, 0));
            const matches = hovered.flatMap(hover => hover.contents).filter(item => item.value?.includes(marker));
            assert.equal(matches.length, 1, `expected one ${marker} preview`);
            assert.notEqual(matches[0].isTrusted, true);
            return matches[0];
        };
        const diffHover = await hoverContent('diffEditor-removedLineBackground');
        assert.equal(diffHover.value.replace(/<br>/g, '\n').replace(/<[^>]*>/g, ''), '- alpha value=old\n+ alpha value=NEW');
        assert.match(diffHover.value, /<strong>old<\/strong>.*<strong>NEW<\/strong>/);
        const previousWords = config.inspect('highlightWordChanges')?.workspaceValue;
        try {
            await config.update('highlightWordChanges', false, vscode.ConfigurationTarget.Workspace);
            const plain = await hoverContent('```diff');
            assert.equal(plain.value, '```diff\n- alpha value=old\n+ alpha value=NEW\n```');
            assert.notEqual(plain.supportHtml, true);
        } finally {
            await config.update('highlightWordChanges', previousWords, vscode.ConfigurationTarget.Workspace);
        }
        console.log('PASS HOST ISSUE-132 ordinary source Hover switches between inline highlights and one plain diff');
        await vscode.commands.executeCommand('diffTracker.openDiffDefault', uri(A));
        await until('default Webview tab', () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputWebview);
        // Drive the real panel's message boundary. The DOM contract is checked
        // separately, while edits, save, focus and Ctrl+Z run in this Host.
        const { WebviewDiffPanel } = require('../../../out/webviewDiffPanel.js');
        const panel = WebviewDiffPanel.currentPanel;
        const files = fixtureSettings.configuration('files');
        const trim = files.inspect('trimTrailingWhitespace')?.workspaceValue;
        const sourceA = await vscode.workspace.openTextDocument(uri(A));
        const trailing = CURRENT_A.replace('beta value=NEW', 'beta value=NEW   ');
        const replaceA = async text => {
            const edit = new vscode.WorkspaceEdit();
            edit.replace(uri(A), new vscode.Range(sourceA.positionAt(0), sourceA.positionAt(sourceA.getText().length)), text);
            assert.equal(await vscode.workspace.applyEdit(edit), true);
            await saveRealDocument(A, text);
            return review(A, text);
        };
        const spaced = await replaceA(trailing);
        try {
            await files.update('trimTrailingWhitespace', true, vscode.ConfigurationTarget.Workspace);
            assert.equal(vscode.workspace.getConfiguration('files', uri(A)).get('trimTrailingWhitespace'), true);
            const blocks = panel.diffTracker.getChangeBlocks(uri(A).fsPath);
            assert.equal(blocks.length, 2);
            const refused = await panel.diffTracker.revertBlock(uri(A).fsPath, blocks[0].blockId, spaced.token);
            assert.equal(refused.status, 'conflict');
            assert.equal(read(A), trailing, 'the other block must retain all trailing spaces');
            assert.equal(sourceA.getText(), trailing);
            assert.equal(sourceA.isDirty, false);
            assert.deepEqual((await review(A, trailing)).token, spaced.token);
            assert.equal(read(B), CURRENT_B);
        } finally {
            await files.update('trimTrailingWhitespace', trim, vscode.ConfigurationTarget.Workspace);
        }
        assert.deepEqual((await replaceA(CURRENT_A)).token, firstA.token);
        console.log('PASS HOST-NATIVE block Revert refuses save settings that would trim another block');

        const target = { filePath: uri(A).fsPath, viewGeneration: panel.viewGeneration, reviewToken: firstA.token };
        await panel.handleMessage({ ...target, command: 'beginEdit', requestId: 'editable-A' });
        assert.equal(panel.currentEdit?.id, 'editable-A');
        const working = panel.currentEdit.draft.document;
        const updated = CURRENT_A.replace('alpha value=NEW', 'alpha value=edited');
        const originalEdit = panel.diffTracker.applyCurrentTextEdit;
        let editResult;
        const beforeTabs = vscode.window.tabGroups.all.flatMap(group => group.tabs);
        const opened = [];
        const observedTabs = vscode.window.tabGroups.onDidChangeTabs(event => {
            for (const tab of event.opened) {
                opened.push({ label: tab.label, active: tab.isActive, dirty: tab.isDirty,
                    source: tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath === working.uri.fsPath });
            }
        });
        const saves = [];
        const observedSaves = vscode.workspace.onWillSaveTextDocument(event => saves.push(event.document.uri.fsPath));
        assert.ok(!vscode.window.visibleTextEditors.some(editor => editor.document === working));
        panel.diffTracker.applyCurrentTextEdit = async function(...args) {
            editResult = await originalEdit.apply(this, args);
            return editResult;
        };
        try {
            await panel.handleMessage({ ...target, command: 'applyEdit', editId: 'editable-A',
                requestId: 'save-A', text: updated, save: true });
        } finally {
            observedTabs.dispose();
            observedSaves.dispose();
            delete panel.diffTracker.applyCurrentTextEdit;
        }
        assert.equal(editResult?.status, 'success', editResult?.reason);
        assert.deepEqual(opened, [], `Unexpected tabs during Webview Save: ${JSON.stringify(opened)}`);
        assert.deepEqual(vscode.window.tabGroups.all.flatMap(group => group.tabs), beforeTabs);
        assert.deepEqual(saves, [working.uri.fsPath], 'run save participants exactly once, on the edited file');
        assert.equal(panel.currentEdit?.id, undefined);
        assert.equal(working.isDirty, false);
        assert.equal(read(A), updated);
        assert.equal(await original(A), BASE_A);
        await review(A, updated);
        // 1.80 can finish focusing the initializing Webview iframe after
        // showTextDocument. Close that tab before testing the source editor.
        assert.ok(vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputWebview);
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        await vscode.window.showTextDocument(working, { preview: false });
        await ui('undo-in-editor');
        await until('native Undo after Webview Save', () => working.getText() === CURRENT_A && working.isDirty);
        assert.equal(read(A), updated);
        await saveRealDocument(A, CURRENT_A);
        assert.deepEqual((await review(A, CURRENT_A)).token, firstA.token);
        assert.equal(read(B), CURRENT_B);
        console.log('PASS HOST-NATIVE Webview Save edits only the working document and is undoable with Ctrl+Z');
        const readonly = 'workbench.action.files.setActiveEditorReadonlyInSession';
        const resetReadonly = 'workbench.action.files.resetActiveEditorReadonlyInSession';
        const commands = await vscode.commands.getCommands(true);
        if (commands.includes(readonly) && commands.includes(resetReadonly)) {
            await vscode.commands.executeCommand(readonly);
            try {
                const version = working.version;
                await vscode.commands.executeCommand('diffTracker.openDiffDefault', uri(A));
                await until('session-readonly source behind the Webview', () =>
                    vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputWebview);
                const current = WebviewDiffPanel.currentPanel;
                const selected = { ...target, viewGeneration: current.viewGeneration };
                await current.handleMessage({ ...selected, command: 'beginEdit', requestId: 'readonly-A' });
                if (current.currentEdit) {
                    for (const save of [false, true]) {
                        await current.handleMessage({ ...selected, command: 'applyEdit', editId: 'readonly-A',
                            requestId: `readonly-apply-${save}`, text: updated, save });
                        assert.equal(current.currentEdit?.id, 'readonly-A', 'the rejected draft stays available');
                        assert.equal(working.getText(), CURRENT_A);
                        assert.equal(working.version, version);
                        assert.equal(working.isDirty, false);
                        assert.equal(read(A), CURRENT_A);
                    }
                    await current.handleMessage({ ...selected, command: 'cancelEdit', editId: 'readonly-A' });
                }
                assert.deepEqual((await review(A, CURRENT_A)).token, firstA.token);
                console.log('PASS HOST-NATIVE session-readonly source resists Webview Apply and Save');
            } finally {
                await vscode.window.showTextDocument(working, { preview: false });
                await vscode.commands.executeCommand(resetReadonly);
            }
        }
        const executeFirstLens = async (editor, command) => {
            const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', editor.document.uri, 50);
            const matching = lenses.filter(lens => lens.command?.command === `diffTracker.${command}`);
            assert.equal(matching.length, 2, JSON.stringify(lenses.map(lens => lens.command?.command)));
            const lens = matching[0].command;
            const result = await vscode.commands.executeCommand(lens.command, ...lens.arguments);
            assert.equal(result?.status, 'success', result?.reason);
        };
        const sourceEditor = vscode.window.activeTextEditor;
        assert.equal(sourceEditor.document, working);
        assert.equal(config.get('autoRevealNextChange'), false);
        sourceEditor.selection = new vscode.Selection(0, 0, 0, 0);
        const manualLenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', sourceEditor.document.uri, 50);
        const manual = manualLenses.filter(lens => lens.command?.command === 'diffTracker.goToBlock');
        assert.deepEqual(manual.map(lens => [lens.range.start.line, lens.command.title]),
            [[1, '↓ Next'], [3, '↑ Previous']]);
        for (const [lens, expected] of [[manual[0].command, 3], [manual[1].command, 1]]) {
            await vscode.commands.executeCommand(lens.command, ...lens.arguments);
            await until('manual CodeLens adjacent block', () => sourceEditor.selection.active.line === expected);
        }
        assert.equal(read(A), CURRENT_A);
        assert.deepEqual((await review(A, CURRENT_A)).token, firstA.token);
        console.log('PASS HOST ISSUE-107 native labelled CodeLens navigation moves only the source cursor');
        sourceEditor.selection = new vscode.Selection(0, 0, 0, 0);
        await executeFirstLens(sourceEditor, 'keepBlock');
        assert.equal(sourceEditor.selection.active.line, 0, 'auto navigation defaults off');
        assert.equal((await vscode.commands.executeCommand('diffTracker.undoLastKeep')).status, 'success');
        assert.deepEqual((await review(A, CURRENT_A)).token, firstA.token);
        await config.update('autoRevealNextChange', true, vscode.ConfigurationTarget.Workspace);
        await executeFirstLens(sourceEditor, 'revertBlock');
        assert.equal(vscode.window.activeTextEditor, sourceEditor);
        await until('source CodeLens jumps to next block', () => sourceEditor.selection.active.line === 3);
        assert.equal(read(A), CURRENT_A.replace('alpha value=NEW', 'alpha value=old'));
        assert.equal((await vscode.commands.executeCommand('diffTracker._testUndoLastRevert')).succeeded, 1);
        assert.deepEqual((await review(A, CURRENT_A)).token, firstA.token);
        await vscode.commands.executeCommand('diffTracker.showInlineDiff', uri(A).fsPath);
        const inline = vscode.window.activeTextEditor;
        assert.equal(inline.document.uri.scheme, 'diff-tracker-inline');
        await executeFirstLens(inline, 'keepBlock');
        await until('refreshed virtual CodeLens jumps to the beta deletion row', () =>
            inline.selection.active.line === 3 && inline.document.lineAt(3).text === 'beta value=old');
        assert.equal(vscode.window.activeTextEditor, inline);
        assert.equal(inline.document.isDirty, false);
        assert.equal(read(A), CURRENT_A);
        assert.equal(await original(A), KEPT_A);
        assert.equal((await vscode.commands.executeCommand('diffTracker.undoLastKeep')).status, 'success');
        assert.deepEqual((await review(A, CURRENT_A)).token, firstA.token);
        await config.update('autoRevealNextChange', previousReveal, vscode.ConfigurationTarget.Workspace);
        console.log('PASS HOST-NATIVE source and read-only inline CodeLens actions reveal the refreshed successor only when enabled');
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        await config.update('defaultOpenMode', 'nativeReview', vscode.ConfigurationTarget.Workspace);
        let selectedEditor = await open(A);
        const selectedDiff = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
        assert.ok(selectedDiff instanceof vscode.TabInputTextDiff);
        assert.equal(selectedDiff.original.scheme, BASE_SCHEME);
        assert.equal(selectedDiff.modified.scheme, CURRENT_SCHEME);
        assert.deepEqual(JSON.parse(selectedEditor.document.uri.query), firstA.token);
        assert.equal(selectedEditor.document.getText(), CURRENT_A);
        assert.equal((await vscode.workspace.openTextDocument(selectedDiff.original)).getText(), BASE_A);
        assert.equal(await original(A), BASE_A);
        assert.equal(vscode.workspace.getConfiguration('diffTracker').get('nativeQuickDiff'), false);
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        const opaquePath = uri('native-opaque.bin');
        fs.writeFileSync(opaquePath.fsPath, Buffer.from([0, 4, 5, 6]));
        await until('opaque pending review', async () => (await state()).trackedChanges.some(change =>
            change.filePath === opaquePath.fsPath && change.reviewKind === 'opaque'));
        await vscode.commands.executeCommand('diffTracker.openDiffDefault', opaquePath);
        await until('opaque Webview fallback tab', () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputWebview);
        assert.deepEqual(fs.readFileSync(opaquePath.fsPath), Buffer.from([0, 4, 5, 6]));
        assert.equal((await state()).reviewTokens.some(token => token.filePath === opaquePath.fsPath), false);
        assert.equal(vscode.workspace.getConfiguration('diffTracker').get('defaultOpenMode'), 'nativeReview');
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        console.log('PASS HOST-NATIVE settings ordinary-open selects immutable Native Review, retains Webview default and safely falls back for opaque without enabling Quick Diff');
        await config.update('nativeQuickDiff', true, vscode.ConfigurationTarget.Workspace);
        assert.equal(vscode.workspace.getConfiguration('diffTracker').get('nativeQuickDiff'), true);

        const fileEditor = await vscode.window.showTextDocument(uri(A));
        selectLine(fileEditor, 1);
        const canFocusWindow = process.platform === 'win32' &&
            (await vscode.commands.getCommands(true)).includes('workbench.action.focusWindow');
        let restoredEditorFocus = false;
        await until('real Quick Diff widget', async () => {
            // Quick Diff resolves the focused code editor, not just the active
            // document. Restore editor focus once within the existing wait.
            if (process.platform === 'win32' && !vscode.window.state.focused && !restoredEditorFocus) {
                if (canFocusWindow) { await vscode.commands.executeCommand('workbench.action.focusWindow'); }
                await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
                restoredEditorFocus = true;
            }
            if (canFocusWindow && !vscode.window.state.focused) { return false; }
            assert.ok(vscode.window.activeTextEditor?.document === fileEditor.document,
                'Quick Diff must target the working fixture editor');
            await vscode.commands.executeCommand('editor.action.dirtydiff.next');
            return (await ui('quick-diff-state')).state.quickDiff.length === 1;
        });
        const clicked = await ui('click-quick-diff');
        assert.equal(clicked.clicked, true);
        assert.equal(clicked.provider, 'Code Diff Tracker Review');
        assert.ok(clicked.before.quickDiff[0].actions.some(action =>
            action.enabled && action.label.includes('Open Native Review Snapshot')));
        let editor = await active(A);
        const firstUri = editor.document.uri;
        const diffInput = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
        assert.ok(diffInput instanceof vscode.TabInputTextDiff, 'real menu must open a native Diff tab');
        assert.equal(diffInput.original.scheme, BASE_SCHEME);
        assert.equal(diffInput.modified.toString(), firstUri.toString());
        assert.equal(diffInput.original.query, firstUri.query);
        assert.deepEqual(JSON.parse(firstUri.query), firstA.token);
        assert.equal((await vscode.workspace.openTextDocument(diffInput.original)).getText(), BASE_A);
        assert.equal(editor.document.getText(), CURRENT_A);
        assert.equal(editor.selection.isEmpty, true, 'Quick Diff hunk coordinates are not action authorization');
        assert.deepEqual([editor.selection.start.line, editor.selection.start.character], [0, 0]);
        assert.deepEqual((await review(A, CURRENT_A)).token, firstA.token);
        assert.equal(read(A), CURRENT_A);
        assert.equal(await original(A), BASE_A);
        console.log('PASS HOST-NATIVE real Quick Diff menu opens a fresh immutable snapshot with no implicit selection/action');

        await conflict('keepSelectedBlock', firstUri); // empty selection
        for (const command of ['keepFile', 'revertFile', 'keepSelectedBlock', 'revertSelectedBlock']) {
            await conflict(command); // active editor alone is insufficient
        }
        selectLine(editor, 1, 1);
        await conflict('keepSelectedBlock', firstUri); // partial line
        const baselineEditor = await vscode.window.showTextDocument(diffInput.original);
        selectLine(baselineEditor, 1);
        await conflict('revertSelectedBlock', baselineEditor.document.uri);
        assert.deepEqual((await review(A, CURRENT_A)).token, firstA.token);
        assert.equal(await original(A), BASE_A);
        console.log('PASS HOST-NATIVE empty/partial selections, missing context and baseline-side actions refuse without mutation');

        editor = await open(A);
        const duplicate = await vscode.window.showTextDocument(editor.document, {
            viewColumn: vscode.ViewColumn.Beside, preview: false
        });
        await until('same snapshot visible in two editor groups', () => vscode.window.visibleTextEditors
            .filter(candidate => candidate.document.uri.toString() === firstUri.toString()).length > 1);
        selectLine(duplicate, 1);
        await conflict('keepSelectedBlock', duplicate.document.uri);
        assert.equal(await original(A), BASE_A);
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        await vscode.commands.executeCommand('notifications.clearAll');
        console.log('PASS HOST-NATIVE duplicate visible snapshot instances refuse selection ambiguity');

        const supportsMulti = (await vscode.commands.getCommands(true)).includes('vscode.changes');
        assert.equal(supportsMulti, !/^1\.80\./.test(vscode.version),
            'the declared matrix must exercise real Multi Diff on Stable and its absence on VS Code 1.80');
        const opening = run('openChanges');
        let otherUri;
        if (supportsMulti) {
            assert.deepEqual(await opening, { mode: 'multi-diff', count: 2 });
            const rendered = await until('two rendered Multi Diff entries', async () => {
                const probe = (await ui('multi-diff-state')).state;
                return [A, B].every(name => probe.multiDiff.some(entry => entry.names.includes(name))) ? probe : undefined;
            });
            assert.equal(rendered.multiDiffRoots, 1);
            otherUri = (await focusMulti(B, firstB.token)).document.uri;
            editor = await focusMulti(A, firstA.token);
            console.log('PASS HOST-NATIVE real two-file Multi Diff renders both snapshots and exposes the physically focused modified child');
        } else {
            const picked = await ui('pick-native-file', A);
            assert.equal(picked.clicked, true);
            assert.equal(picked.selectedLabel, A);
            assert.deepEqual(await opening, { mode: 'single-diff-fallback', count: 2 });
            assert.ok(vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff);
            assert.equal((await ui('multi-diff-state')).state.multiDiffRoots, 0);
            otherUri = (await open(B)).document.uri;
            editor = await open(A);
            console.log('PASS HOST-NATIVE minimum Host uses the real file picker and native single-Diff fallback');
        }
        selectLine(editor, 1);
        await conflict('keepSelectedBlock', otherUri);
        assert.deepEqual((await review(B, CURRENT_B)).token, firstB.token);
        assert.equal(await original(A), BASE_A);
        console.log('PASS HOST-NATIVE another resource context cannot authorize the focused snapshot');

        const beforeKeepUri = editor.document.uri;
        const keptThroughMenu = await ui('click-native-action', 'Keep Selected Whole Block');
        assert.equal(keptThroughMenu.clicked, true);
        assert.ok(keptThroughMenu.before.contextMenus.some(menu => menu.some(action =>
            action.enabled && action.label === 'Keep Selected Whole Block')));
        // A physical menu click does not await the async command. Keep stages
        // its snapshot before persistence, then refreshes the review projection.
        await until('real editor/context Keep to commit and refresh its reviewed block', async () => {
            const current = await state();
            const change = current.trackedChanges.find(item => item.filePath === uri(A).fsPath);
            return current.baselineState === 'ready' && (await original(A)) === KEPT_A &&
                change?.originalContent === KEPT_A && change.currentContent === CURRENT_A;
        });
        assert.equal(await original(A), KEPT_A);
        assert.equal((await review(A, CURRENT_A)).change.originalContent, KEPT_A);
        assert.equal(editor.document.getText(), CURRENT_A, 'Keep cannot rewrite the immutable displayed snapshot');
        assert.equal(read(B), CURRENT_B);
        await conflict('keepSelectedBlock', beforeKeepUri);
        console.log('PASS HOST-NATIVE real editor/context full-block Keep receives the snapshot URI, changes only that block and refuses the old review afterward');

        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        editor = await open(A);
        selectLine(editor, 3);
        const revertedBlock = await run('revertSelectedBlock', editor.document.uri);
        assert.equal(revertedBlock.status, 'success', revertedBlock.reason);
        const realA = await vscode.workspace.openTextDocument(uri(A));
        assert.equal(vscode.workspace.getConfiguration('files', realA.uri).get('autoSave'), 'off');
        assert.equal(realA.isDirty, false);
        assert.equal(realA.getText(), KEPT_A);
        assert.equal(read(A), KEPT_A);
        await cleared(A);
        await vscode.window.showTextDocument(realA, { preview: false });
        await ui('undo-in-editor');
        await until('Ctrl+Z restores pre-Revert text', () => realA.getText() === CURRENT_A && realA.isDirty);
        assert.equal(read(A), KEPT_A);
        await vscode.commands.executeCommand('redo');
        await until('native redo of block Revert', () => realA.getText() === KEPT_A);
        await saveRealDocument(A, KEPT_A);
        await cleared(A);
        console.log('PASS HOST-NATIVE block Revert saves with Auto Save off and Ctrl+Z restores the original edit');

        editor = await open(B);
        const keptFile = await run('keepFile', editor.document.uri);
        assert.equal(keptFile.status, 'success', keptFile.reason);
        await cleared(B);
        assert.equal(await original(B), CURRENT_B);
        const realB = await vscode.workspace.openTextDocument(uri(B));
        await vscode.window.showTextDocument(realB, { preview: false });
        const versionB = realB.version;
        await ui('undo-in-editor');
        const restored = await review(B, CURRENT_B);
        assert.equal(restored.change.originalContent, BASE_B);
        assert.equal(await original(B), BASE_B);
        assert.equal(realB.version, versionB);
        assert.equal(realB.isDirty, false);
        assert.equal(read(B), CURRENT_B);
        const again = await vscode.commands.executeCommand('diffTracker.keepAllBlocksInFile', uri(B).fsPath, restored.token);
        assert.equal(again.status, 'success', again.reason);
        await cleared(B);
        // Spaces can separate native undo groups. Type exactly one word.
        await vscode.commands.executeCommand('type', { text: 'later' });
        await until('native editor input after Keep', () => realB.getText().includes('later'));
        await ui('undo-in-editor');
        await until('Ctrl+Z targets later typing', () => realB.getText() === CURRENT_B);
        assert.equal(await original(B), CURRENT_B);
        assert.equal(read(B), CURRENT_B);
        await cleared(B);
        console.log('PASS HOST-NATIVE Ctrl+Z after Keep restores only the review, later typing uses native Undo');

        write(B, 'b header\nb footer\n');
        await review(B, 'b header\nb footer\n');
        editor = await open(B);
        selectLine(editor, 1);
        await conflict('revertSelectedBlock', editor.document.uri);
        assert.equal(read(B), 'b header\nb footer\n');
        const revertedDeletion = await run('revertFile', editor.document.uri);
        assert.equal(revertedDeletion.status, 'success', revertedDeletion.reason);
        assert.equal(read(B), CURRENT_B);
        await cleared(B);
        fs.unlinkSync(uri(B).fsPath);
        const missingReview = await review(B, '');
        assert.equal(missingReview.change.isDeleted, true);
        editor = await open(B);
        assert.equal(editor.document.getText(), '');
        const restoredDeletion = await run('revertFile', editor.document.uri);
        assert.equal(restoredDeletion.status, 'success', restoredDeletion.reason);
        assert.equal(read(B), CURRENT_B);
        await cleared(B);
        console.log('PASS HOST-NATIVE deleted-line selections refuse; reviewed-file Revert restores line and file deletion');

        const earlier = KEPT_A.replace('beta value=old', 'beta value=NOW');
        const later = KEPT_A.replace('beta value=old', 'beta value=NXT');
        write(A, earlier); await review(A, earlier);
        editor = await open(A);
        const staleUri = editor.document.uri;
        selectLine(editor, 3);
        write(A, later);
        await review(A, later);
        await conflict('keepSelectedBlock', staleUri);
        assert.equal(editor.document.getText(), earlier, 'external edits cannot refresh an old URI in place');
        assert.equal(read(A), later);
        assert.equal(await original(A), KEPT_A);
        console.log('PASS HOST-NATIVE same-coordinate external replacement invalidates the old snapshot');

        const workingA = await vscode.workspace.openTextDocument(uri(A));
        await vscode.window.showTextDocument(workingA, { preview: false });
        editor = await open(A);
        const beforeDirtyUri = editor.document.uri;
        await until('working document reload before dirty edit', () => workingA.getText() === later && !workingA.isDirty);
        const dirtyEdit = new vscode.WorkspaceEdit();
        dirtyEdit.replace(uri(A), new vscode.Range(3, 0, 3, workingA.lineAt(3).text.length), 'beta value=DIRTY');
        assert.equal(await vscode.workspace.applyEdit(dirtyEdit), true);
        assert.equal(workingA.isDirty, true);
        await conflict('keepFile', beforeDirtyUri);
        assert.equal(read(A), later);
        assert.equal(workingA.lineAt(3).text, 'beta value=DIRTY');
        assert.equal(await original(A), KEPT_A);
        // Restore only the test edit, then explicitly save it before further UI
        // actions or cleanup. This is not a backend mutation/test injection.
        const undoDirty = new vscode.WorkspaceEdit();
        undoDirty.replace(uri(A), new vscode.Range(3, 0, 3, workingA.lineAt(3).text.length), 'beta value=NXT');
        assert.equal(await vscode.workspace.applyEdit(undoDirty), true);
        await saveRealDocument(A, later);
        await review(A, later);
        console.log('PASS HOST-NATIVE dirty real working documents block snapshot writes and preserve both disk and buffer');

        editor = await open(A);
        await vscode.commands.executeCommand('diffTracker.stopRecording');
        await conflict('keepFile', editor.document.uri);
        assert.equal((await state()).isRecording, false);
        assert.equal(read(A), later);
        assert.equal(await original(A), KEPT_A);
        console.log('PASS HOST-NATIVE session transition invalidates previously reviewed snapshots');
    } catch (error) {
        scenarioFailure = error;
        // Cleanup must never replace the first failed acceptance assertion or
        // hide the renderer's diagnostics (especially on the minimum Host).
        console.error('Native Review primary scenario failure:', error.stack || error);
        try {
            const failedState = await state();
            console.error('Native Review state before cleanup:', JSON.stringify({
                activeEditor: activeEvidence(), isRecording: failedState.isRecording,
                baselineState: failedState.baselineState, reviewTokens: failedState.reviewTokens,
                fixtureReviews: failedState.trackedChanges.filter(change =>
                    [uri(A).fsPath, uri(B).fsPath].includes(change.filePath)),
                originalA: (await original(A)) ?? null, originalB: (await original(B)) ?? null,
                diskA:read(A),diskB:read(B),
                workingDocuments:vscode.workspace.textDocuments.filter(document=>document.uri.scheme==='file' &&
                    [uri(A).fsPath,uri(B).fsPath].includes(document.uri.fsPath)).map(document=>({name:path.basename(document.uri.fsPath),
                        dirty:document.isDirty,length:document.getText().length,version:document.version}))
            }));
        } catch (diagnosticError) {
            console.error('Native Review pre-cleanup diagnostics failed:', diagnosticError.stack || diagnosticError);
        }
        throw error;
    } finally {
        try {
            // This phase owns a separate user-data/session. Restore the physical
            // fixtures, then exit while stopped. The launcher waits for process
            // exit before starting the main suite's untouched fresh profile.
            await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
            await vscode.commands.executeCommand('diffTracker.stopRecording');
            for (const [name, content] of [[A, BASE_A], [B, BASE_B], [KEYS, BASE_KEYS]]) {
                const document = vscode.workspace.textDocuments.find(candidate => candidate.uri.scheme === 'file' &&
                    candidate.uri.fsPath === uri(name).fsPath && !candidate.isClosed);
                if (document) {
                    const edit = new vscode.WorkspaceEdit();
                    edit.replace(uri(name), new vscode.Range(0, 0, document.lineCount, 0), content);
                    assert.equal(await vscode.workspace.applyEdit(edit), true);
                    assert.equal(await document.save(), true);
                } else { write(name, content); }
                assert.equal(read(name), content);
            }
            fs.writeFileSync(uri('native-opaque.bin').fsPath, Buffer.from([0, 1, 2, 3]));
            await config.update('defaultOpenMode', previousOpenMode, vscode.ConfigurationTarget.Workspace);
            await config.update('autoRevealNextChange', previousReveal, vscode.ConfigurationTarget.Workspace);
            await config.update('nativeQuickDiff', previousQuickDiff, vscode.ConfigurationTarget.Workspace);
            await fixtureSettings.assertSettled();
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            await vscode.commands.executeCommand('notifications.clearAll');
            assert.equal((await state()).isRecording, false, 'isolated Native phase must exit while stopped');
            assert.equal(read(A), BASE_A);
            assert.equal(read(B), BASE_B);
            assert.equal(vscode.workspace.textDocuments.some(document => document.uri.scheme === 'file' &&
                [uri(A).fsPath, uri(B).fsPath].includes(document.uri.fsPath) && document.isDirty), false);
            assert.equal(vscode.workspace.getConfiguration('diffTracker').get('defaultOpenMode'), 'webview');
            assert.equal(vscode.workspace.getConfiguration('diffTracker').get('nativeQuickDiff'), false);
        } catch (cleanupError) {
            console.error('Native Review cleanup failure:', cleanupError.stack || cleanupError);
            try {
                const cleanupState = await state();
                console.error('Native Review cleanup state:', JSON.stringify({
                    isRecording: cleanupState.isRecording, baselineState: cleanupState.baselineState,
                    reviewTokens: cleanupState.reviewTokens, coverageGaps: cleanupState.coverageGaps,
                    subtreeCoverageGaps: cleanupState.subtreeCoverageGaps,
                    unknownReviewPaths: cleanupState.unknownReviewPaths,
                    fixtureReviews: cleanupState.trackedChanges.filter(change =>
                        [uri(A).fsPath, uri(B).fsPath].includes(change.filePath)).map(change => ({
                        filePath: change.filePath, kind: change.reviewKind, reason: change.reviewReason,
                        unavailableReason: change.unavailableReason
                    })),
                    originalA: (await original(A)) ?? null, originalB: (await original(B)) ?? null,
                diskA:read(A),diskB:read(B),
                workingDocuments:vscode.workspace.textDocuments.filter(document=>document.uri.scheme==='file' &&
                    [uri(A).fsPath,uri(B).fsPath].includes(document.uri.fsPath)).map(document=>({name:path.basename(document.uri.fsPath),
                        dirty:document.isDirty,length:document.getText().length,version:document.version}))
                }));
            } catch (diagnosticError) {
                console.error('Native Review cleanup diagnostics failed:', diagnosticError.stack || diagnosticError);
            }
            if (!scenarioFailure) { throw cleanupError; }
        } finally {
            fixtureSettings.dispose();
            publication.finish();
        }
    }
};
