import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { removeFixtureDirectorySync } from './fixture-cleanup.cjs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const helperPath = require.resolve('./host/suite/s4d-whole-workspace.test.cjs');
const watcherPattern = 's4d-whole-workspace/watcher-excluded/**';

// Exercise the actual Host helper against real files and Git. Only VS Code's
// configuration/command boundary is modeled; no fixture logic is copied here.
async function withFixture(run) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'difftracker-host-setup-'));
    const workspacePath = path.join(root, 'primary');
    const secondRoot = path.join(root, 'second');
    fs.mkdirSync(path.join(workspacePath, 's4d-whole-workspace', 'watcher-excluded'), { recursive: true });
    fs.mkdirSync(secondRoot);
    execFileSync('git', ['init', '--quiet'], { cwd: workspacePath });
    const primaryFolder = { uri: { fsPath: workspacePath } };
    let primary = { [watcherPattern]: true };
    let secondary = {};
    let inherited = {};
    let isRecording = false;
    const updates = [];
    const delays = [];
    const vscode = {
        Uri: { file: filePath => ({ fsPath: filePath }) },
        ConfigurationTarget: { WorkspaceFolder: 3 },
        workspace: {
            textDocuments: [],
            getConfiguration(section, uri) {
                assert.equal(section, 'files');
                const isPrimary = uri.fsPath === workspacePath;
                assert.ok(isPrimary || uri.fsPath === secondRoot);
                return {
                    inspect(key) {
                        assert.equal(key, 'watcherExclude');
                        return { workspaceFolderValue: isPrimary ? primary : secondary };
                    },
                    get(key) {
                        assert.equal(key, 'watcherExclude');
                        return { ...inherited, ...(isPrimary ? primary : secondary) };
                    },
                    async update(key, value, target) {
                        updates.push({ key, value, target, isPrimary });
                        if (isPrimary) { primary = value; } else { secondary = value; }
                    }
                };
            }
        },
        commands: { executeCommand() { throw new Error('Setup must not invoke tracker commands'); } }
    };
    const originalLoad = Module._load;
    let prepare;
    try {
        Module._load = function (id, ...args) {
            return id === 'vscode' ? vscode : originalLoad.call(this, id, ...args);
        };
        delete require.cache[helperPath];
        prepare = require(helperPath);
    } finally { Module._load = originalLoad; }
    try {
        await run({
            prepare: () => prepare({
                workspacePath, secondRoot, primaryFolder,
                state: async () => ({ isRecording }),
                delay: async milliseconds => delays.push(milliseconds),
                untilStable: () => { throw new Error('Setup must not inspect outcome stability'); }
            }),
            workspacePath, updates, delays,
            get primary() { return primary; },
            set primary(value) { primary = value; },
            set secondary(value) { secondary = value; },
            set inherited(value) { inherited = value; },
            set isRecording(value) { isRecording = value; }
        });
    } finally { removeFixtureDirectorySync(root); }
}

test('S4 fixture preparation verifies preseeded folder settings without a live configuration write', async () => {
    await withFixture(async fixture => {
        await fixture.prepare();
        assert.deepEqual(fixture.updates, [], 'preparation must not queue a settings save in the main Host');
        assert.deepEqual(fixture.delays, [500], 'preserve the existing fixture settling interval');
    });
});

test('S4 cleanup removes only its owned exclusion and preserves current unrelated folder entries', async () => {
    await withFixture(async fixture => {
        fixture.primary = { [watcherPattern]: true, 'unrelated/**': true };
        const proof = await fixture.prepare();
        fixture.primary = { [watcherPattern]: true, 'unrelated/**': false, 'added-later/**': true };
        await proof.restoreWatcherExclude();
        assert.deepEqual(fixture.primary, { 'unrelated/**': false, 'added-later/**': true });
        assert.deepEqual(fixture.updates, [{
            key: 'watcherExclude', value: { 'unrelated/**': false, 'added-later/**': true },
            target: 3, isPrimary: true
        }]);
    });
});

test('S4 setup refuses a missing offline watcher target rather than creating it in the Host', async () => {
    await withFixture(async fixture => {
        const target = path.join(fixture.workspacePath, 's4d-whole-workspace', 'watcher-excluded');
        fs.rmSync(target, { recursive: true });
        await assert.rejects(fixture.prepare, /launcher must preseed.*directory/i);
        assert.equal(fs.existsSync(target), false);
        assert.deepEqual(fixture.updates, []);
    });
});

test('S4 setup refuses to mutate its fixtures while recording', async () => {
    await withFixture(async fixture => {
        fixture.isRecording = true;
        await assert.rejects(fixture.prepare, /prepare.*only while stopped/i);
        assert.equal(fs.existsSync(path.join(fixture.workspacePath, 's4d-whole-workspace', 'normal')), false);
        assert.deepEqual(fixture.updates, []);
    });
});

for (const [name, value] of [['missing', undefined], ['disabled', { [watcherPattern]: false }]]) {
    test(`S4 setup rejects ${name} folder settings even when the effective value is inherited`, async () => {
        await withFixture(async fixture => {
            fixture.primary = value;
            fixture.inherited = { [watcherPattern]: true };
            await assert.rejects(fixture.prepare, /preseed.*primary folder level/i);
            assert.deepEqual(fixture.updates, [], 'no fallback configuration write is allowed');
        });
    });
}

test('S4 setup preserves the second-root exclusion isolation check', async () => {
    await withFixture(async fixture => {
        fixture.secondary = { [watcherPattern]: true };
        await assert.rejects(fixture.prepare, /must not introduce a missing target in the second root/i);
        assert.deepEqual(fixture.updates, []);
    });
});

test('S4 repeated preparation fails its original fixture precondition without rewriting settings', async () => {
    await withFixture(async fixture => {
        await fixture.prepare();
        await assert.rejects(fixture.prepare, /fixture must start absent/);
        assert.deepEqual(fixture.updates, []);
    });
});

test('S4 stopped cleanup removes the folder setting when no unrelated exclusions remain', async () => {
    await withFixture(async fixture => {
        const proof = await fixture.prepare();
        fixture.isRecording = true;
        await assert.rejects(() => proof.restoreWatcherExclude(), /only while stopped/);
        assert.deepEqual(fixture.updates, []);
        fixture.isRecording = false;
        await proof.restoreWatcherExclude();
        assert.equal(fixture.primary, undefined);
        assert.deepEqual(fixture.updates, [{ key: 'watcherExclude', value: undefined, target: 3, isPrimary: true }]);
    });
});

test('S4 settings are seeded after Native exits and restores its files, before the prepare Host launches', () => {
    const separateCoverage = process.platform === 'win32' || process.platform === 'linux';
    // Load the unchanged launcher with only its external runTests boundary
    // replaced. No VS Code process starts, and no source text is rewritten.
    // Encoding the large boundary three times can exceed Windows' process
    // argument limit before the fixture starts. Keep its nested URL compact.
    const asModule = source => `data:text/javascript,${encodeURIComponent(source)}`;
    const hostBoundary = 'data:text/javascript;base64,' + Buffer.from(`
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import path from 'node:path';
        let coverage;
        let coverageExit;
        export async function runTests(options) {
            const env = options.extensionTestsEnv;
            const separateComments = path.basename(options.extensionTestsPath) === 'review-comments.test.cjs';
            const workspace = separateComments ? options.launchArgs[0] : env.DIFF_TRACKER_HOST_WORKSPACE;
            const settings = path.join(workspace, '.vscode', 'settings.json');
            const target = path.join(workspace, 's4d-whole-workspace', 'watcher-excluded');
            const storage = env.DIFF_TRACKER_HOST_RESTART_STORAGE;
            const offlineFile = path.join(workspace, 's4d-restart-owner', 'readme.txt');
            const phase = separateComments ? 'review-comments' : env.DIFF_TRACKER_HOST_PHASE;
            if (phase === 'native') {
                assert.equal(fs.existsSync(settings), false, 'do not alter the earlier Native fixture');
                assert.equal(fs.existsSync(target), false, 'do not alter the earlier Native fixture');
                assert.equal(fs.existsSync(path.join(workspace, 'native-opaque.bin')), true);
                await new Promise(resolve => setImmediate(resolve));
                assert.equal(fs.existsSync(settings), false, 'wait for Native exit before seeding settings');
                assert.equal(fs.existsSync(target), false, 'wait for Native exit before seeding the target');
                assert.equal(fs.existsSync(path.join(workspace, 'native-opaque.bin')), true,
                    'wait for Native exit before removing its fixture');
            } else if (phase === 'monitoring-notifications') {
                assert.equal(path.basename(options.launchArgs[0]),'monitoring-notifications.code-workspace');
                assert.notEqual(path.dirname(options.launchArgs[0]),workspace,
                    'scope settings belong outside the monitored notification fixture');
                assert.deepEqual(JSON.parse(fs.readFileSync(options.launchArgs[0],'utf8')).folders,[{path:workspace}]);
                assert.deepEqual(fs.readdirSync(workspace),['observed.txt']);
                assert.equal(fs.readFileSync(path.join(workspace,'observed.txt'),'utf8'),'baseline\\n');
                assert.ok(options.launchArgs.some(value=>value.includes('monitoring-notifications-user-data')));
            } else if (phase === 'scope-settings') {
                assert.equal(path.resolve(options.launchArgs[0]),path.resolve(workspace),
                    'the configuration checkpoint must use a real single-folder workspace');
                assert.deepEqual(JSON.parse(fs.readFileSync(settings,'utf8')),{
                    'diffTracker.watchExclude':[{scope:'all',pattern:'/prior-cache/'}]
                });
                assert.equal(fs.existsSync(path.join(workspace,'native-a.txt')),false,
                    'scope configuration work must not share Native or restart fixture files');
                assert.equal(fs.readFileSync(path.join(workspace,'watched.txt'),'utf8'),'baseline\\n');
            } else if (phase === 'reviewable-text') {
                assert.equal(path.resolve(options.launchArgs[0]), path.resolve(workspace));
                assert.equal(fs.existsSync(settings), false, 'the default scope must be unconfigured');
                assert.equal(fs.existsSync(path.join(workspace, 'watched.txt')), false, 'text-only workspace is isolated');
                assert.equal(fs.readFileSync(path.join(workspace, 'manuscript.tex'), 'utf8'), '\\\\section{Test}\\n');
                assert.deepEqual(fs.readFileSync(path.join(workspace, 'hidden-binary.txt')), Buffer.from([65, 0, 66]));
                assert.equal(fs.readFileSync(path.join(workspace, '__pycache__', 'record.txt'), 'utf8'), 'cache fixture\\n');
                assert.ok(options.launchArgs.some(value=>value.includes('text-only-user-data')),
                    'text-only confirmation needs a fresh host profile');
            } else if (phase === 'lifecycle-diagnostics') {
                assert.equal(path.resolve(options.launchArgs[0]),path.resolve(workspace));
                assert.deepEqual(JSON.parse(fs.readFileSync(settings,'utf8')),{
                    'diffTracker.monitoringScope':'rules','diffTracker.watchInclude':[],'diffTracker.watchExclude':[]
                });
                assert.equal(fs.existsSync(path.join(workspace,'native-a.txt')),false,
                    'recovery diagnostics must not share Native review or restart fixture files');
                assert.equal(fs.existsSync(offlineFile),false);
                assert.ok(options.launchArgs.some(value=>value.includes('lifecycle-user-data')),
                    'recovery diagnostics need a fresh host profile');
            } else if (phase === 'restore-recreate') {
                assert.equal(path.resolve(options.launchArgs[0]),path.resolve(workspace));
                assert.deepEqual(JSON.parse(fs.readFileSync(settings,'utf8')),{
                    'files.watcherExclude':{'restored-recreate-host/**':true}
                });
                assert.equal(fs.existsSync(path.join(workspace,'native-a.txt')),false);
                assert.equal(fs.existsSync(offlineFile),false);
                assert.ok(options.launchArgs.some(value=>value.includes('restore-recreate-user-data')));
            } else if (phase === 'review-comments') {
                assert.equal(path.resolve(options.launchArgs[0]), path.resolve(workspace));
                assert.equal(path.basename(options.extensionTestsPath), 'review-comments.test.cjs');
                assert.equal(env.EXPECTED_COMMENT_LOCALE, 'en');
                assert.deepEqual(fs.readdirSync(workspace).sort(), ['deleted-directory', 'notes', '章节.tex']);
                assert.deepEqual(fs.readdirSync(path.join(workspace, 'notes')), ['.difftracker']);
                const ordinary = path.join(workspace, 'notes', '.difftracker');
                assert.deepEqual(fs.readdirSync(ordinary), ['chapter.tex']);
                assert.equal(fs.readFileSync(path.join(ordinary, 'chapter.tex'), 'utf8'), 'ordinary same-name directory\\n',
                    'the unowned same-name directory must be present before recording starts');
                assert.equal(fs.readFileSync(path.join(workspace, 'deleted-directory', 'nested', 'deleted.tex'), 'utf8'),
                    'An actual recorded before-image\\n', 'the deletion before-image must be seeded before the Host starts');
                assert.ok(options.launchArgs.some(value => value.includes('review-comments-user-data')));
            } else if (phase === 'coverage') {
                assert.ok(${separateCoverage}, 'this platform uses an isolated coverage Host');
                assert.equal(storage, undefined, 'coverage must not own restart storage');
                assert.equal(path.basename(workspace), 'workspace 中文');
                assert.equal(fs.statSync(target).isDirectory(), true, 'preserve the empty watcher target');
                assert.equal(fs.readFileSync(path.join(workspace, '.git', 'HEAD'), 'utf8').trim(), 'ref: refs/heads/main');
                const secondary = env.DIFF_TRACKER_HOST_SECOND_ROOT;
                assert.deepEqual(JSON.parse(fs.readFileSync(options.launchArgs[0], 'utf8')).folders,
                    [{ path: workspace }, { path: secondary }]);
                assert.equal(fs.readFileSync(path.join(workspace, 'audit-source.txt'), 'utf8'), 'base\\n');
                assert.equal(fs.readFileSync(path.join(secondary, 'excluded-recheck', 'container',
                    'nested', 'selected', 'one.txt'), 'utf8'), 'baseline 0');
                assert.equal(fs.existsSync(path.join(workspace, 'native-opaque.bin')), false);
                const remaining = Number(env.DIFF_TRACKER_HOST_DEADLINE) - Date.now();
                assert.ok(remaining > 0 && remaining <= 150_000);
                coverage = options;
                if (process.env.DT_FIXTURE_FAIL_COVERAGE === '1') { throw new Error('coverage failed deliberately'); }
                await new Promise(resolve => setImmediate(resolve));
                assert.ok(coverageExit, 'both Hosts must be launched before either is awaited');
                assert.equal(fs.existsSync(coverageExit), false, 'coverage has not exited yet');
            } else if (phase === 'prepare') {
                if (${separateCoverage}) {
                    assert.ok(coverage, 'the independent coverage Host must also run');
                    const other = coverage.extensionTestsEnv;
                    assert.equal(env.DIFF_TRACKER_HOST_DEADLINE, other.DIFF_TRACKER_HOST_DEADLINE);
                    assert.notEqual(workspace, other.DIFF_TRACKER_HOST_WORKSPACE);
                    assert.notEqual(env.DIFF_TRACKER_HOST_SECOND_ROOT, other.DIFF_TRACKER_HOST_SECOND_ROOT);
                    for (const prefix of ['--user-data-dir=', '--extensions-dir=']) {
                        const location = host => host.launchArgs.find(arg => arg.startsWith(prefix));
                        assert.ok(location(coverage) && location(options));
                        assert.notEqual(location(coverage), location(options));
                    }
                    coverageExit = env.DIFF_TRACKER_HOST_COVERAGE_EXIT;
                    assert.ok(coverageExit);
                    await new Promise(resolve => setImmediate(resolve));
                    assert.equal(fs.statSync(coverageExit).isDirectory(), true, 'signal coverage exit even on failure');
                }
                assert.equal(fs.existsSync(path.join(workspace, 'native-opaque.bin')), false,
                    'Native fixture cleanup must finish first');
                assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), {
                    'files.watcherExclude': { 's4d-whole-workspace/watcher-excluded/**': true }
                }, 'final settings must already exist before the prepare Host');
                assert.equal(fs.statSync(target).isDirectory(), true);
                const secondSettings = JSON.parse(fs.readFileSync(
                    path.join(env.DIFF_TRACKER_HOST_SECOND_ROOT, '.vscode', 'settings.json'), 'utf8'));
                assert.equal(secondSettings['files.watcherExclude']['s4d-whole-workspace/watcher-excluded/**'], undefined);
                assert.equal(secondSettings['files.watcherExclude']['excluded-tree/**'], true);
                assert.deepEqual(fs.readdirSync(path.join(env.DIFF_TRACKER_HOST_SECOND_ROOT, 'excluded-tree')), []);
                assert.equal(fs.readFileSync(path.join(env.DIFF_TRACKER_HOST_SECOND_ROOT, 'visible-tree', 'control.txt'),
                    'utf8'), 'visible baseline\\n');
                fs.mkdirSync(storage, { recursive: true });
                fs.mkdirSync(path.dirname(offlineFile), { recursive: true });
                fs.writeFileSync(offlineFile, 'restart baseline');
                fs.writeFileSync(path.join(storage, 'restart-fixture.json'), JSON.stringify({
                    phase: 'prepared', workspace, offlineFile, baseline: ['restart baseline'], offlineContent: 'offline edit'
                }));
            } else {
                assert.equal(phase, 'restore');
                assert.equal(fs.readFileSync(offlineFile, 'utf8'), 'offline edit');
                fs.rmSync(storage, { recursive: true });
            }
            console.log('FIXTURE-PHASE ' + phase);
        }
    `).toString('base64');
    const loader = asModule(`
        export async function resolve(specifier, context, nextResolve) {
            return specifier === '@vscode/test-electron'
                ? { url: ${JSON.stringify(hostBoundary)}, shortCircuit: true }
                : nextResolve(specifier, context);
        }
    `);
    const preload = asModule(`import { register } from 'node:module'; register(${JSON.stringify(loader)});`);
    const launch = (env = process.env) => spawnSync(process.execPath, [
        '--import', preload, fileURLToPath(new URL('./host/run.mjs', import.meta.url))
    ], {
        encoding: 'utf8', timeout: 15000, env
    });
    const result = launch();
    assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
    assert.deepEqual(result.stdout.match(/FIXTURE-PHASE [\w-]+/g), [
        'FIXTURE-PHASE native', 'FIXTURE-PHASE monitoring-notifications', 'FIXTURE-PHASE scope-settings', 'FIXTURE-PHASE reviewable-text', 'FIXTURE-PHASE lifecycle-diagnostics', 'FIXTURE-PHASE restore-recreate', 'FIXTURE-PHASE review-comments',
        ...(separateCoverage ? ['FIXTURE-PHASE coverage'] : []),
        'FIXTURE-PHASE prepare', 'FIXTURE-PHASE restore'
    ]);
    if (separateCoverage) {
        const failed = launch({ ...process.env, DT_FIXTURE_FAIL_COVERAGE: '1' });
        assert.equal(failed.status, 1, failed.stderr);
        assert.match(failed.stderr, /coverage failed deliberately/);
        assert.match(failed.stdout, /FIXTURE-PHASE prepare/, 'wait for the other Host before cleanup');
        assert.doesNotMatch(failed.stdout, /^FIXTURE-PHASE restore$|^PASS Code Diff Tracker real Extension Host scenario/m);
    }
});
