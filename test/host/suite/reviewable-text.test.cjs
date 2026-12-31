const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { removeFixtureDirectory } = require('../../fixture-cleanup.cjs');
const { gzipSync } = require('node:zlib');

const cacheNames = ['__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache'];
const defaults = [
    ['manuscript.tex', '\\section{Test}\n', true],
    ['references.bib', '@misc{sample}\n', true],
    ['LICENSE', 'Example\n', true],
    ['readme.md', '# Preview is optional\n', true],
    ['hidden-binary.txt', Buffer.from([65, 0, 66]), false],
    ['vector.svg', '<svg/>\n'],
    ['notebook.ipynb', '{"cells":[],"nbformat":4}', false]
];

async function verifyNativeDirectoryTextFilter(workspace, until) {
    const vscode = require('vscode');
    const { DiffTracker } = require('../../../out/diffTracker.js');
    const { validateAndCanonicalizeScope } = require('../../../out/monitoringScope.js');
    const root = vscode.Uri.file(path.join(workspace, 'native-text-filter-observer')).fsPath;
    const directory = path.join(root, 'existing');
    const text = path.join(directory, 'unproven.tex');
    const pdf = path.join(directory, 'report.pdf');
    const gzip = path.join(directory, 'report.synctex.gz');
    const disguised = path.join(directory, 'binary.txt');
    const placeholder = path.join(directory, 'generated.no-known-suffix');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(text, 'unproven text\n');
    fs.writeFileSync(pdf, Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0,255,1])]));
    fs.writeFileSync(gzip, gzipSync('SyncTeX Version:1\n'));
    fs.writeFileSync(disguised, Buffer.from([65,0,66]));
    fs.writeFileSync(placeholder, '');
    const tracker = new DiffTracker();
    const nativeWatch = fs.watch;
    let metadataEvents = 0;
    // These files exist before watcher installation; no exact child create
    // is synthesized. Observe the real native parent directory notification.
    fs.watch = function(target, ...args) {
        const listener = args[args.length - 1];
        if (String(target) === root && typeof listener === 'function') {
            args[args.length - 1] = (kind, filename) => {
                if (String(filename) === 'existing') { metadataEvents++; }
                listener(kind, filename);
            };
        }
        return nativeWatch.call(this, target, ...args);
    };
    try {
        const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root));
        assert.ok(folder);
        const checked = validateAndCanonicalizeScope({ mode: 'rules',
            includes: [{ scope: 'folder', folder: folder.name, path: 'native-text-filter-observer' }], excludes: [] },
        tracker.currentWorkspaceRootIdentities());
        assert.equal(checked.ok, true);
        tracker.effectiveMonitoringScope = { kind: 'configured', ...checked.scope };
        tracker.sessionWorkspaceRoots = tracker.getWorkspaceRoots();
        tracker.isRecording = true;
        tracker.externalWatcherEnabled = true;
        tracker.snapshotInitialized = true;
        await tracker.installSupplementalCoverageTargets([root], tracker.sessionEpoch, true);
        tracker.commitSupplementalCoverageTargets([root]);
        assert.equal(tracker.fileWatchers.length, 0, 'this scenario uses only real native directory observation');
        fs.utimesSync(directory, new Date(), new Date(Date.now() + 2000));
        await until('native unproven directory observation', () =>
            metadataEvents > 0 && tracker.getUnknownReviewToken(text) && tracker.getUnknownReviewToken(placeholder) &&
            tracker.directoryObservations.size === 0 && tracker.getSubtreeCoverageGaps().length === 0);
        assert.equal(tracker.getOriginalContent(text), undefined, 'text without a before-image is still Unknown');
        for (const target of [pdf, gzip, disguised]) {
            const review = tracker.getTrackedChange(target);
            assert.equal(review, undefined,
                `${path.basename(target)}: native directory observation must filter stable non-text; ${review?.reviewReason ?? ''}`);
            assert.equal(tracker.getOriginalContent(target), undefined);
        }
        const bytes = Buffer.from([0x50,0x4b,3,4,0,255]);
        fs.writeFileSync(placeholder, bytes);
        fs.utimesSync(directory, new Date(), new Date(Date.now() + 4000));
        await until('native fresh generated placeholder reclassified', () =>
            !tracker.getTrackedChange(placeholder) && tracker.getOriginalContent(placeholder) === undefined &&
            tracker.directoryObservations.size === 0);
        assert.deepEqual(fs.readFileSync(placeholder), bytes);
        assert.ok(tracker.getUnknownReviewToken(text), 'unverified real text is still Unknown');
        console.log('PASS HOST ISSUE-123 native directory-only placeholder settles to binary without ghost review');
        const unknown = tracker.getUnknownReviewToken(text);
        fs.writeFileSync(text, 'later native edit\n');
        await until('continued native Unknown observation', () =>
            tracker.getUnknownReviewToken(text)?.reviewRevision !== unknown.reviewRevision &&
            !!tracker.getUnknownReviewToken(text));
        assert.equal(tracker.getOriginalContent(text), undefined);
        console.log('PASS HOST ISSUE-120 native-only directory discovery filters PDF, gzip and disguised binary while text remains Unknown');
    } finally {
        fs.watch = nativeWatch;
        await tracker.dispose();
        await removeFixtureDirectory(root);
    }
}

module.exports = async function reviewableTextHost() {
    const vscode = require('vscode');
    const root = process.env.DIFF_TRACKER_HOST_WORKSPACE;
    const binary = path.join(root, 'reviewable-text-host.pdf');
    const text = path.join(root, 'reviewable-text-host.txt');
    const binaryPath = vscode.Uri.file(binary).fsPath;
    const textPath = vscode.Uri.file(text).fsPath;
    const readState = () => vscode.commands.executeCommand('diffTracker._testState');
    const until = async (description, predicate) => {
        const deadline = Date.now() + 12_000;
        while (Date.now() < deadline) {
            const value = await predicate();
            if (value) { return value; }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new Error('Timed out waiting for ' + description);
    };
    const config = () => vscode.workspace.getConfiguration('diffTracker');
    const key = 'onlyRecordReviewableText';
    const previous = config().inspect(key)?.globalValue;
    const extraKey = 'reviewableTextExtensions';
    const previousExtensions = config().inspect(extraKey)?.globalValue;
    const cacheKey = 'ignoredCacheDirectories';
    const previousCaches = config().inspect(cacheKey)?.globalValue;
    const previousScope = config().inspect('monitoringScope')?.workspaceValue;
    const files = vscode.workspace.getConfiguration('files', vscode.Uri.file(root));
    const previousWatcherExclude = files.inspect('watcherExclude')?.workspaceValue;
    const fixture = name => path.join(root, name);
    const original = name => vscode.commands.executeCommand('diffTracker._testOriginalContent', vscode.Uri.file(fixture(name)).fsPath);
    const originalWarning = vscode.window.showWarningMessage;
    const prompts = [];
    let choice;
    // VS Code's DialogService rejects prompts when running with
    // --extensionTestsPath, before it selects the native or browser renderer.
    // Stub only this modal's answer, not the command, file watcher, settings,
    // classification, or history. Ordinary notifications retain their real API.
    vscode.window.showWarningMessage = async function(message, ...args) {
        if (!message.startsWith('Reviewable text only:') || !args[0]?.modal) {
            return originalWarning.call(this, message, ...args);
        }
        prompts.push({ message, options: args[0], buttons: args.slice(1) });
        return choice;
    };
    const writeBinary = bytes => fs.writeFileSync(binary, Buffer.from(bytes));
    try {
        assert.equal(previous, undefined, 'fresh profile must exercise the manifest default');
        // A settings write during onStartupFinished invalidates the initial
        // scope transaction. Prove the unconfigured scope before any writes.
        await vscode.extensions.getExtension('lengmh.code-diff-tracker').activate();
        const activated = (await readState()).effectiveMonitoringScope;
        assert.equal(activated.mode, 'rules', `initial scope was ${activated.kind}`);
        // As in the S4-A fixture, make every directory in this disposable
        // workspace observable before testing Whole Workspace eligibility.
        const visible = Object.fromEntries(Object.keys(files.get('watcherExclude', {})).map(pattern => [pattern, false]));
        await files.update('watcherExclude', visible, vscode.ConfigurationTarget.Workspace);
        assert.equal(config().get(key), true);
        assert.deepEqual(config().get(extraKey), []);
        assert.deepEqual(config().get(cacheKey), cacheNames);
        // Media Preview added SVG after the minimum supported release. Ask the
        // workbench itself, independently of the tracker's selector classifier.
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(fixture('vector.svg')));
        const svgInput = await until('default SVG editor', () => {
            const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
            return input?.uri?.fsPath === vscode.Uri.file(fixture('vector.svg')).fsPath && input;
        });
        assert.ok(svgInput instanceof vscode.TabInputText || svgInput instanceof vscode.TabInputCustom);
        const svgText = svgInput instanceof vscode.TabInputText;
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        assert.equal(await vscode.commands.executeCommand('diffTracker.startRecording'), true);
        await until('Ready baseline', async () => (await readState()).baselineState === 'ready');
        assert.equal((await readState()).effectiveMonitoringScope.mode, 'rules');
        for (const [name, contents, eligible = svgText] of defaults) {
            assert.equal(await original(name), eligible ? contents : undefined, `default eligibility of ${name}`);
        }
        // Check the two policies independently in the same fresh profile.
        // Whole Workspace expands paths. The text-only filter still decides
        // which new resources can enter review.
        const setScope = async mode => {
            // In this single-folder fixture settings.json is itself monitored.
            // Finish the configuration change before installing the next watcher.
            await vscode.commands.executeCommand('diffTracker.stopRecording');
            await config().update('monitoringScope', mode, vscode.ConfigurationTarget.Workspace);
            const applied = await vscode.commands.executeCommand('diffTracker._testApplyMonitoringScope',
                { grantConsent: mode === 'wholeWorkspace' });
            assert.equal(applied.status, 'applied', applied.reason);
            assert.equal((await readState()).effectiveMonitoringScope.mode, mode);
            assert.equal(await vscode.commands.executeCommand('diffTracker._testStartRecordingAfterPrechecks'), true);
            await until('fresh baseline for ' + mode, async () => (await readState()).baselineState === 'ready');
        };
        await setScope('wholeWorkspace');
        const wholeText = path.join('__pycache__', 'record.txt');
        const wholeBinary = path.join('__pycache__', 'whole-binary.txt');
        assert.equal(config().inspect(key)?.globalValue, undefined);
        assert.equal(config().get(key), true);
        assert.equal(await original(wholeText), 'cache fixture\n');
        fs.writeFileSync(fixture(wholeBinary), Buffer.from([65, 0, 66]));
        fs.writeFileSync(fixture(wholeText), 'eligible in whole workspace\n');
        await until('whole-workspace text change in a Rules cache directory', async () =>
            (await readState()).trackedChanges.some(c => c.filePath === vscode.Uri.file(fixture(wholeText)).fsPath &&
                c.currentContent === 'eligible in whole workspace\n'));
        const wholeBinaryReview=(await readState()).trackedChanges.find(c => c.filePath === vscode.Uri.file(fixture(wholeBinary)).fsPath);
        assert.equal(wholeBinaryReview,undefined, `whole-workspace binary must not enter review: ${JSON.stringify({
            kind:wholeBinaryReview?.reviewKind, reason:wholeBinaryReview?.unavailableReason ?? wholeBinaryReview?.reviewReason
        })}`);
        const pdf = path.join('__pycache__', 'generated-report.pdf');
        const gzip = path.join('__pycache__', 'generated-report.synctex.gz');
        fs.writeFileSync(fixture(pdf), '%PDF-1.7\n');
        fs.writeFileSync(fixture(gzip), '');
        fs.writeFileSync(fixture(wholeText), 'observe generator placeholders\n');
        await until('generator placeholders beside pending text', async () =>
            (await readState()).trackedChanges.some(c => c.filePath === vscode.Uri.file(fixture(wholeText)).fsPath &&
                c.currentContent === 'observe generator placeholders\n'));
        for (const generated of [pdf, gzip]) {
            assert.equal(await original(generated),undefined, 'a container placeholder is not a text before-image');
            assert.ok(!(await readState()).trackedChanges.some(c=>c.filePath===vscode.Uri.file(fixture(generated)).fsPath));
        }
        fs.writeFileSync(fixture(pdf), Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0,255,1])]));
        fs.writeFileSync(fixture(gzip), gzipSync('SyncTeX Version:1\n'));
        fs.writeFileSync(fixture(wholeText), 'observe completed generator outputs\n');
        await until('completed generator outputs beside pending text', async () =>
            (await readState()).trackedChanges.some(c=>c.filePath===vscode.Uri.file(fixture(wholeText)).fsPath &&
                c.currentContent==='observe completed generator outputs\n'));
        for (const generated of [pdf, gzip]) {
            assert.equal(await original(generated),undefined);
            assert.ok(!(await readState()).trackedChanges.some(c=>c.filePath===vscode.Uri.file(fixture(generated)).fsPath));
            fs.rmSync(fixture(generated), { force: true });
        }
        console.log('PASS HOST ISSUE-120 generated PDF and SyncTeX gzip placeholders and completed outputs remain outside text review');
        const verifyFreshGenerator = async (name, prefix) => {
            const target = fixture(name), targetPath = vscode.Uri.file(target).fsPath;
            fs.writeFileSync(target, prefix);
            await until('observed fresh text-looking generator ' + name, async () =>
                (await readState()).trackedChanges.some(c => c.filePath === targetPath &&
                    (c.reviewKind === 'text' || c.reviewKind === 'unknown')));
            const contents = Buffer.from([0x50,0x4b,3,4,0,255]);
            fs.writeFileSync(target, contents);
            await until('stable non-text filtered ' + name, async () =>
                !(await readState()).trackedChanges.some(c => c.filePath === targetPath) &&
                await original(name) === undefined);
            assert.deepEqual(fs.readFileSync(target), contents);
            fs.rmSync(target, { force: true });
        };
        await verifyFreshGenerator(path.join('__pycache__', 'pptA5C5.tmp'), '');
        await verifyFreshGenerator(path.join('__pycache__', 'generator.no-known-suffix'), 'short textual prefix');
        console.log('PASS HOST ISSUE-123 Whole Workspace fresh text-looking generators settle outside review');
        fs.writeFileSync(fixture(wholeText), 'cache fixture\n');
        await until('restored whole-workspace text', async () =>
            !(await readState()).trackedChanges.some(c => c.filePath === vscode.Uri.file(fixture(wholeText)).fsPath));
        await setScope('rules');
        assert.equal(await original(wholeText), undefined);
        await verifyFreshGenerator('ppt1234.tmp', '');
        await verifyFreshGenerator('generator.unidentified', 'text-looking prefix');
        console.log('PASS HOST ISSUE-123 Rules fresh generators with ordinary/unknown suffixes settle outside review');
        console.log('PASS HOST REVIEWABLE TEXT Whole Workspace expands paths while the default text filter stays enabled');
        await config().update(extraKey, ['.svg', '.ipynb', '.txt'], vscode.ConfigurationTarget.Global);
        assert.equal(await vscode.commands.executeCommand('diffTracker._testClearDiffs'), true);
        assert.equal(await original('vector.svg'), '<svg/>\n');
        assert.equal(await original('hidden-binary.txt'), undefined);
        assert.equal(await original('notebook.ipynb'), '{"cells":[],"nbformat":4}');
        assert.equal(config().inspect(key)?.globalValue, undefined);
        console.log(`PASS HOST REVIEWABLE TEXT factory default, SVG text editor=${svgText}, notebook allowance and binary refusal`);

        // Establish a fresh mixed-resource baseline for the cleanup dialog.
        await config().update(key, false, vscode.ConfigurationTarget.Global);
        assert.equal(await vscode.commands.executeCommand('diffTracker._testClearDiffs'), true);
        for (const cache of cacheNames) {
            assert.equal(await original(path.join(cache, 'record.txt')), undefined, cache);
            fs.writeFileSync(fixture(path.join(cache, 'live.txt')), 'generated during recording\n');
        }
        writeBinary([0, 2, 3]);
        fs.writeFileSync(text, 'pending text\n');
        await until('both review kinds', async () => {
            const changes = (await readState()).trackedChanges;
            return changes.some(c => c.filePath === binaryPath && c.reviewKind !== 'text') &&
                changes.some(c => c.filePath === textPath && c.reviewKind === 'text');
        });

        for (const decision of ['Enable and Keep Existing Reviews', 'Enable and Stop Tracking Listed Items']) {
            if (config().get(key)) { await vscode.commands.executeCommand('diffTracker.toggleSetting', key); }
            choice = decision;
            const count = prompts.length;
            await vscode.commands.executeCommand('diffTracker.toggleSetting', key);
            assert.equal(prompts.length, count + 1, 'one confirmation for this setting change');
            const prompt = prompts.at(-1);
            assert.match(prompt.message, /1 existing item/);
            assert.match(prompt.options.detail, /reviewable-text-host\.pdf/);
            assert.doesNotMatch(prompt.options.detail, /reviewable-text-host\.txt/);
            assert.deepEqual(prompt.buttons, ['Enable and Stop Tracking Listed Items', 'Enable and Keep Existing Reviews']);
            assert.equal(config().get(key), true);
            const changes = (await readState()).trackedChanges;
            assert.equal(changes.some(c => c.filePath === binaryPath), decision === 'Enable and Keep Existing Reviews');
            assert.ok(changes.some(c => c.filePath === textPath && c.reviewKind === 'text'));
        }
        assert.deepEqual(fs.readFileSync(binary), Buffer.from([0, 2, 3]));
        writeBinary([0, 4, 5, 6]);
        fs.writeFileSync(text, 'observe later text\n');
        await until('later external recording', async () => (await readState()).trackedChanges.some(
            c => c.filePath === textPath && c.currentContent === 'observe later text\n'));
        assert.ok(!(await readState()).trackedChanges.some(c => c.filePath === binaryPath));
        console.log('PASS HOST REVIEWABLE TEXT setting command requests one confirmation and removes only approved unsupported reviews');

        for (const cache of cacheNames) {
            assert.equal(await original(path.join(cache, 'record.txt')), undefined, cache);
            assert.equal(await original(path.join(cache, 'live.txt')), undefined, cache);
            assert.ok(!(await readState()).trackedChanges.some(c => c.filePath.includes(`${path.sep}${cache}${path.sep}`)));
        }
        const policy = (await readState()).policyFingerprint;
        await config().update(cacheKey, cacheNames.slice(1), vscode.ConfigurationTarget.Global);
        await until('cache preference takes effect', async () => (await readState()).policyFingerprint !== policy);
        const fresh = path.join('__pycache__', 'opted-in.txt');
        fs.writeFileSync(fixture(fresh), 'new file while opted in\n');
        await until('ordinary cache creation after opt-out without a reset', async () =>
            (await readState()).trackedChanges.some(c => c.filePath === vscode.Uri.file(fixture(fresh)).fsPath &&
                c.reviewKind === 'text' && c.currentContent === 'new file while opted in\n'));
        assert.equal(await vscode.commands.executeCommand('diffTracker._testClearDiffs'), true);
        assert.equal(await original(path.join('__pycache__', 'record.txt')), 'cache fixture\n');
        assert.equal(await original(path.join('.pytest_cache', 'record.txt')), undefined);
        const target = path.join('__pycache__', 'record.txt');
        fs.writeFileSync(fixture(target), 'pending in cache\n');
        await until('opted-in cache edit', async () => (await readState()).trackedChanges.some(
            c => c.filePath === vscode.Uri.file(fixture(target)).fsPath && c.currentContent === 'pending in cache\n'));
        await config().update(cacheKey, previousCaches, vscode.ConfigurationTarget.Global);
        await until('default restored with retained pending cache review', async () =>
            (await readState()).retainedReviewPaths.includes(vscode.Uri.file(fixture(target)).fsPath));
        await until('clean cache baseline released', async () => await original(fresh) === undefined);
        assert.equal(await original(target), 'cache fixture\n');
        assert.equal(fs.readFileSync(fixture(target), 'utf8'), 'pending in cache\n');
        const cachePath = vscode.Uri.file(fixture(target)).fsPath;
        const token = (await readState()).reviewTokens.find(entry => entry.filePath === cachePath);
        assert.ok(token);
        const kept = await vscode.commands.executeCommand('diffTracker.keepAllBlocksInFile', cachePath, token);
        assert.equal(kept.status, 'success', kept.reason);
        assert.equal(await original(target), undefined);
        assert.ok(!(await readState()).trackedChanges.some(c => c.filePath === cachePath));
        const restored = await vscode.commands.executeCommand('diffTracker.undoLastKeep');
        assert.equal(restored?.status, 'success', restored?.reason);
        assert.equal(await original(target), 'cache fixture\n');
        assert.ok((await readState()).retainedReviewPaths.includes(cachePath));
        assert.equal(fs.readFileSync(fixture(target), 'utf8'), 'pending in cache\n');
        console.log('PASS HOST CACHE Rules ignores four defaults, individual opt-out and pending review retention');
        await vscode.commands.executeCommand('diffTracker.stopRecording');
        assert.equal(config().get(key),true);
        await verifyNativeDirectoryTextFilter(root, until);
    } finally {
        vscode.window.showWarningMessage = originalWarning;
        await vscode.commands.executeCommand('diffTracker.stopRecording');
        await files.update('watcherExclude', previousWatcherExclude, vscode.ConfigurationTarget.Workspace);
        await config().update('monitoringScope', previousScope, vscode.ConfigurationTarget.Workspace);
        await config().update(key, previous, vscode.ConfigurationTarget.Global);
        await config().update(extraKey, previousExtensions, vscode.ConfigurationTarget.Global);
        if (config().inspect(cacheKey)?.globalValue !== previousCaches) {
            await config().update(cacheKey, previousCaches, vscode.ConfigurationTarget.Global);
        }
        for (const [name] of defaults) { fs.rmSync(fixture(name), { force: true }); }
        fs.rmSync(binary, { force: true });
        fs.rmSync(text, { force: true });
    }
};

// The initial scope needs a probeable root. Creating inputs after activation
// can also deliver delayed create events during the first Windows scan.
module.exports.seedWorkspace = function seedWorkspace(root) {
    for (const cache of cacheNames) {
        fs.mkdirSync(path.join(root, cache), { recursive: true });
        fs.writeFileSync(path.join(root, cache, 'record.txt'), 'cache fixture\n');
    }
    fs.writeFileSync(path.join(root, 'reviewable-text-host.txt'), 'baseline\n');
    fs.writeFileSync(path.join(root, 'reviewable-text-host.pdf'), Buffer.from([0, 1]));
    for (const [name, contents] of defaults) { fs.writeFileSync(path.join(root, name), contents); }
};
