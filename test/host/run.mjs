import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { removeFixtureDirectorySync } from '../fixture-cleanup.cjs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { runTests as launchTests } from '@vscode/test-electron';
import workspaceTrace from './workspace-trace.cjs';
import reviewableTextHost from './suite/reviewable-text.test.cjs';

const extensionDevelopmentPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const extensionTestsPath = path.join(extensionDevelopmentPath, 'test', 'host', 'suite', 'index.cjs');
const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'diff-tracker-host-'));
const workspacePath = path.join(tempRoot, 'workspace 中文');
const secondRoot = path.join(tempRoot, 'second root');
const workspaceFile = path.join(tempRoot, 'host.code-workspace');
const restartStorage = path.join(tempRoot, 's4d-restart-storage');
const userDataPath = path.join(tempRoot, 'user-data');
const nativeUserDataPath = path.join(tempRoot, 'native-user-data');
async function runTests(options) {
    if (process.env.DIFF_TRACKER_HOST_TRACE_WORKSPACE !== '1' || options.extensionTestsEnv?.DIFF_TRACKER_HOST_PHASE !== 'prepare') {
        return launchTests(options);
    }
    const collector = workspaceTrace.createLogCollector({ workspaceFile, roots: [workspacePath, secondRoot] });
    try {
        return await launchTests({ ...options, launchArgs: [...options.launchArgs, '--log', 'trace'],
            stdout: collector.stdout, stderr: collector.stderr });
    } finally { collector.finish(userDataPath); }
}
const git = (...args) => execFileSync('git', args, {
    cwd: workspacePath,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
});

async function availableLoopbackPort() {
    const server = createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    return port;
}

try {
    // VS Code 1.80 on Linux otherwise uses an OS-native context menu, which
    // cannot be inspected through the renderer. Select the real workbench's
    // custom menu at startup (these application settings require a restart).
    mkdirSync(path.join(nativeUserDataPath, 'User'), { recursive: true });
    writeFileSync(path.join(nativeUserDataPath, 'User', 'settings.json'), JSON.stringify({
        'window.titleBarStyle': 'custom',
        'window.menuStyle': 'custom',
        'diffTracker.onlyRecordReviewableText': false
    }));
    // Native fallback and the main recovery suite intentionally exercise
    // opaque resources. The separate text-only profile tests factory defaults.
    mkdirSync(path.join(userDataPath, 'User'), { recursive: true });
    writeFileSync(path.join(userDataPath, 'User', 'settings.json'), JSON.stringify({
        'diffTracker.onlyRecordReviewableText': false
    }));
    mkdirSync(workspacePath, { recursive: true });
    for (const [name, content] of [
        ['existing.txt', 'base\n'],
        ['virtual-baseline.txt', 'alpha\nbeta\nomega\n'],
        ['crlf.txt', 'one\r\ntwo\r\n'],
        ['deleted.txt', 'delete baseline\n'],
        ['batch-a.txt', 'batch a\n'],
        ['batch-b.txt', 'batch b\n'],
        ['native-a.txt', 'header\nalpha value=old\nseparator\nbeta value=old\nfooter\n'],
        ['native-b.txt', 'b header\nbeta value=old\nb footer\n'],
        ['audit-source.txt', 'base\n'],
        ['audit-target.txt', 'edit\n'],
        ['audit-recovery.txt', 'base\n'],
        ['node_modules/audit-ignored.txt', 'ignored dependency\n'],
        ['out/audit-ignored.txt', 'ignored output\n'],
        ['audit-parent-file/nested/child.txt', 'parent baseline\n'],
        ['audit-parent-batch/nested/child.txt', 'parent baseline\n']
    ]) {
        mkdirSync(path.dirname(path.join(workspacePath, name)), { recursive: true });
        writeFileSync(path.join(workspacePath, name), content);
        if (name === 'deleted.txt' && process.platform !== 'win32') { chmodSync(path.join(workspacePath, name), 0o755); }
    }
    mkdirSync(path.join(secondRoot, '.vscode'), { recursive: true });
    for (const folder of [workspacePath, secondRoot]) {
        for (const name of ['scope-files.txt', 'scope-watcher.txt', 'scope-search.txt']) {
            writeFileSync(path.join(folder, name), 'scope baseline\n');
        }
    }
    // Known before-images for the later nested recovery scenario must exist
    // before any Host watcher starts; in-Host setup creates may arrive late.
    const nestedRecheckRoot = path.join(secondRoot, 'excluded-recheck', 'container', 'nested');
    mkdirSync(path.join(nestedRecheckRoot, 'selected'), { recursive: true });
    writeFileSync(path.join(nestedRecheckRoot, 'ProbeName'), 'synthetic');
    for (const [index, name] of ['one.txt', 'two.txt'].entries()) {
        writeFileSync(path.join(nestedRecheckRoot, 'selected', name), `baseline ${index}`);
    }
    writeFileSync(path.join(secondRoot, 'recheck-independent.txt'), 'independent baseline');
    writeFileSync(path.join(secondRoot, '.vscode', 'settings.json'), JSON.stringify({
        'files.exclude': { 'scope-files.txt': true },
        'files.watcherExclude': {
            'scope-watcher.txt': true,
            'excluded-tree/**': true
        },
        'search.exclude': { 'scope-search.txt': true }
    }));
    writeFileSync(workspaceFile, JSON.stringify({ folders: [{ path: workspacePath }, { path: secondRoot }] }));
    git('init', '-b', 'main');
    git('config', 'user.email', 'diff-tracker@example.invalid');
    git('config', 'user.name', 'Diff Tracker Host Test');
    git('config', 'core.autocrlf', 'false');
    git('add', '.');
    git('commit', '-m', 'host baseline');

    // This resource belongs only to Native fallback acceptance, not to the
    // shared Git baseline or the later scope/recovery fixtures.
    const nativeOpaquePath = path.join(workspacePath, 'native-opaque.bin');
    writeFileSync(nativeOpaquePath, Buffer.from([0, 1, 2, 3]));
    const nativeKeysPath = path.join(workspacePath, 'native-webview-keys.txt');
    const nativeKeysBase = 'header\nalpha=old\nseparator one\nbeta=old\nseparator two\ngamma=old\nfooter\n';
    writeFileSync(nativeKeysPath, nativeKeysBase);

    // Test-only renderer access for actual Quick Diff menu clicks and Multi
    // Diff child focus. The helper runs with this Node, not the old Host's Node.
    // Nothing is registered in production or included in the VSIX.
    const cdpPort = await availableLoopbackPort();
    const hostOptions = {
        version: process.env.DIFF_TRACKER_VSCODE_VERSION || 'stable',
        vscodeExecutablePath: process.env.DIFF_TRACKER_VSCODE_EXECUTABLE,
        extensionDevelopmentPath,
        extensionTestsPath,
        extensionTestsEnv: {
            DIFF_TRACKER_HOST_WORKSPACE: workspacePath,
            DIFF_TRACKER_HOST_SECOND_ROOT: secondRoot,
            DIFF_TRACKER_HOST_RESTART_STORAGE: restartStorage,
            DIFF_TRACKER_HOST_CDP_PORT: String(cdpPort),
            DIFF_TRACKER_HOST_NODE: process.execPath
        },
        launchArgs: [
            workspaceFile,
            `--user-data-dir=${userDataPath}`,
            `--extensions-dir=${path.join(tempRoot, 'extensions')}`,
            '--remote-debugging-address=127.0.0.1',
            `--remote-debugging-port=${cdpPort}`,
            '--locale=en',
            '--disable-workspace-trust',
            '--skip-welcome',
            '--skip-release-notes'
        ]
    };
    // Native acceptance owns a distinct temporary session. Its cleanup restores
    // file bytes but must not rebuild through still-queued save/watcher events.
    // Await process exit before the original fresh prepare/restore pair starts.
    await runTests({
        ...hostOptions,
        launchArgs: hostOptions.launchArgs.map(argument => argument.startsWith('--user-data-dir=')
            ? `--user-data-dir=${nativeUserDataPath}` : argument),
        extensionTestsEnv: { ...hostOptions.extensionTestsEnv, DIFF_TRACKER_HOST_PHASE: 'native' }
    });
    assert.equal(readFileSync(path.join(workspacePath, 'native-a.txt'), 'utf8'),
        'header\nalpha value=old\nseparator\nbeta value=old\nfooter\n');
    assert.equal(readFileSync(path.join(workspacePath, 'native-b.txt'), 'utf8'),
        'b header\nbeta value=old\nb footer\n');
    assert.deepEqual(readFileSync(nativeOpaquePath), Buffer.from([0, 1, 2, 3]));
    assert.equal(readFileSync(nativeKeysPath, 'utf8'), nativeKeysBase);
    rmSync(nativeKeysPath);
    rmSync(nativeOpaquePath);
    assert.equal(existsSync(nativeOpaquePath), false, 'Native-only opaque fixture must not enter the main Host');

    // Real right-bottom notification actions use an isolated profile and
    // ordinary working file; no activity from this phase leaks into scope tests.
    const notificationWorkspace = path.join(tempRoot,'monitoring-notifications-workspace');
    const notificationWorkspaceFile = path.join(tempRoot,'monitoring-notifications.code-workspace');
    const notificationUserData = path.join(tempRoot,'monitoring-notifications-user-data');
    mkdirSync(notificationWorkspace,{recursive:true});
    mkdirSync(path.join(notificationUserData,'User'),{recursive:true});
    // Save configuration outside the watched root, so the fixture does not
    // introduce incidental .vscode/settings.json events during recheck.
    writeFileSync(notificationWorkspaceFile,JSON.stringify({folders:[{path:notificationWorkspace}]}));
    writeFileSync(path.join(notificationUserData,'User','settings.json'),JSON.stringify({
        'workbench.startupEditor':'none','workbench.enableExperiments':false,'chat.disableAIFeatures':true
    }));
    writeFileSync(path.join(notificationWorkspace,'observed.txt'),'baseline\n');
    await runTests({
        ...hostOptions,
        launchArgs:hostOptions.launchArgs.map((argument,index)=>index===0?notificationWorkspaceFile:
            argument.startsWith('--user-data-dir=')?`--user-data-dir=${notificationUserData}`:argument),
        extensionTestsEnv:{...hostOptions.extensionTestsEnv,DIFF_TRACKER_HOST_WORKSPACE:notificationWorkspace,
            DIFF_TRACKER_HOST_PHASE:'monitoring-notifications'}
    });

    // A single-folder workspace stores Workspace configuration inside its
    // monitored root. Keep this real settings/notification checkpoint separate
    // from the original 150-second main scenario and its restart fixture.
    const settingsWorkspace = path.join(tempRoot,'scope-settings-workspace');
    mkdirSync(path.join(settingsWorkspace,'.vscode'),{recursive:true});
    for (const name of ['prior-cache','generated-cache','second-cache','quick-cache','saved-cache']) {
        mkdirSync(path.join(settingsWorkspace,name));
        writeFileSync(path.join(settingsWorkspace,name,'existing.txt'),'cache baseline\n');
    }
    writeFileSync(path.join(settingsWorkspace,'watched.txt'),'baseline\n');
    writeFileSync(path.join(settingsWorkspace,'.vscode','settings.json'),JSON.stringify({
        'diffTracker.watchExclude':[{scope:'all',pattern:'/prior-cache/'}]
    }));
    await runTests({
        ...hostOptions,
        launchArgs:hostOptions.launchArgs.map((argument,index)=>index===0?settingsWorkspace:
            argument.startsWith('--user-data-dir=')?`--user-data-dir=${path.join(tempRoot,'scope-settings-user-data')}`:argument),
        extensionTestsEnv:{...hostOptions.extensionTestsEnv,DIFF_TRACKER_HOST_WORKSPACE:settingsWorkspace,
            DIFF_TRACKER_HOST_PHASE:'scope-settings'}
    });

    // Keep the confirmation scenario isolated from other recording sessions.
    const textOnlyWorkspace = path.join(tempRoot, 'text-only-workspace');
    const textOnlyUserData = path.join(tempRoot, 'text-only-user-data');
    mkdirSync(textOnlyWorkspace, { recursive: true });
    reviewableTextHost.seedWorkspace(textOnlyWorkspace);
    await runTests({
        ...hostOptions,
        launchArgs: hostOptions.launchArgs.map((argument, index) => index === 0 ? textOnlyWorkspace :
            argument.startsWith('--user-data-dir=') ? `--user-data-dir=${textOnlyUserData}` : argument),
        extensionTestsEnv: { ...hostOptions.extensionTestsEnv, DIFF_TRACKER_HOST_WORKSPACE: textOnlyWorkspace,
            DIFF_TRACKER_HOST_PHASE: 'reviewable-text' }
    });

    const lifecycleWorkspace=path.join(tempRoot,'lifecycle-workspace');
    mkdirSync(path.join(lifecycleWorkspace,'.vscode'),{recursive:true});
    writeFileSync(path.join(lifecycleWorkspace,'ProbeName'),'synthetic case identity');
    writeFileSync(path.join(lifecycleWorkspace,'.vscode','settings.json'),JSON.stringify({
        'diffTracker.monitoringScope':'rules','diffTracker.watchInclude':[],'diffTracker.watchExclude':[]
    }));
    await runTests({
        ...hostOptions,
        launchArgs:hostOptions.launchArgs.map((argument,index)=>index===0?lifecycleWorkspace:
            argument.startsWith('--user-data-dir=')?`--user-data-dir=${path.join(tempRoot,'lifecycle-user-data')}`:argument),
        extensionTestsEnv:{...hostOptions.extensionTestsEnv,DIFF_TRACKER_HOST_WORKSPACE:lifecycleWorkspace,
            DIFF_TRACKER_HOST_PHASE:'lifecycle-diagnostics'}
    });

    const recreateWorkspace=path.join(tempRoot,'restore-recreate-workspace');
    mkdirSync(path.join(recreateWorkspace,'.vscode'),{recursive:true});
    writeFileSync(path.join(recreateWorkspace,'ProbeName'),'synthetic case identity');
    writeFileSync(path.join(recreateWorkspace,'.vscode','settings.json'),JSON.stringify({
        'files.watcherExclude':{'restored-recreate-host/**':true}
    }));
    await runTests({
        ...hostOptions,
        launchArgs:hostOptions.launchArgs.map((argument,index)=>index===0?recreateWorkspace:
            argument.startsWith('--user-data-dir=')?`--user-data-dir=${path.join(tempRoot,'restore-recreate-user-data')}`:argument),
        extensionTestsEnv:{...hostOptions.extensionTestsEnv,DIFF_TRACKER_HOST_WORKSPACE:recreateWorkspace,
            DIFF_TRACKER_HOST_PHASE:'restore-recreate'}
    });

    // Round-trip real comments and their deleted-source diff in a fresh
    // single-folder workspace. This runs on each supported CI Host.
    const commentsWorkspace = path.join(tempRoot, 'review-comments-workspace');
    const commentsNestedSource = path.join(commentsWorkspace, 'deleted-directory', 'nested');
    mkdirSync(commentsNestedSource, { recursive: true });
    const ordinaryCommentsPath = path.join(commentsWorkspace, 'notes', '.difftracker');
    mkdirSync(ordinaryCommentsPath, { recursive: true });
    writeFileSync(path.join(ordinaryCommentsPath, 'chapter.tex'), 'ordinary same-name directory\n');
    writeFileSync(path.join(commentsNestedSource, 'deleted.tex'), 'An actual recorded before-image\n');
    writeFileSync(path.join(commentsWorkspace, '章节.tex'), '\\section{背景}\n需要修改的内容\n');
    await runTests({
        ...hostOptions,
        extensionTestsPath: path.join(extensionDevelopmentPath, 'test', 'host', 'suite', 'review-comments.test.cjs'),
        extensionTestsEnv: { EXPECTED_COMMENT_LOCALE: 'en' },
        launchArgs: [
            commentsWorkspace, '--locale=en', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes',
            `--user-data-dir=${path.join(tempRoot, 'review-comments-user-data')}`,
            `--extensions-dir=${path.join(tempRoot, 'review-comments-extensions')}`
        ]
    });

    // Seed the final S4 folder configuration only after Native has exited and
    // restored its fixtures. A live settings update in prepare can deliver late
    // create/save events during Whole Workspace Apply. Keep these writes offline.
    const s4WatcherTarget = path.join(workspacePath, 's4d-whole-workspace', 'watcher-excluded');
    const primarySettingsPath = path.join(workspacePath, '.vscode', 'settings.json');
    assert.equal(existsSync(s4WatcherTarget), false, 'S4 watcher target must start absent');
    assert.equal(existsSync(primarySettingsPath), false, 'S4 seed must not overwrite existing folder settings');
    mkdirSync(s4WatcherTarget, { recursive: true });
    mkdirSync(path.dirname(primarySettingsPath), { recursive: true });
    writeFileSync(primarySettingsPath, JSON.stringify({
        'files.watcherExclude': { 's4d-whole-workspace/watcher-excluded/**': true }
    }), { flag: 'wx' });
    // Both sides of the recursive watcher contract must already exist when
    // the workspace is watched. Do not test a live directory registration race.
    mkdirSync(path.join(secondRoot, 'excluded-tree'));
    mkdirSync(path.join(secondRoot, 'visible-tree'));
    writeFileSync(path.join(secondRoot, 'visible-tree', 'control.txt'), 'visible baseline\n', { flag: 'wx' });
    const prepare = {
        ...hostOptions,
        extensionTestsEnv: { ...hostOptions.extensionTestsEnv, DIFF_TRACKER_HOST_PHASE: 'prepare' }
    };
    if (process.platform === 'win32' || process.platform === 'linux') {
        // The direct-tracker suites use their own storage and mutate workspace
        // membership and watcher hooks. Give them a separate process and two
        // offline fixture roots, not a concurrent tracker in the recording Host.
        const coverageRoot = path.join(tempRoot, 'coverage');
        const primary = path.join(coverageRoot, path.basename(workspacePath));
        const secondary = path.join(coverageRoot, path.basename(secondRoot));
        const workspace = path.join(coverageRoot, 'coverage.code-workspace');
        mkdirSync(coverageRoot);
        // Keep the Unicode workspace name, but avoid Node 22's native
        // recursive cpSync path on Windows. Finish both copies before launch.
        await cp(workspacePath, primary, { recursive: true });
        await cp(secondRoot, secondary, { recursive: true });
        writeFileSync(workspace, JSON.stringify({ folders: [{ path: primary }, { path: secondary }] }));
        const coverage = {
            ...hostOptions,
            launchArgs: [
                workspace, `--user-data-dir=${path.join(coverageRoot, 'user-data')}`,
                `--extensions-dir=${path.join(coverageRoot, 'extensions')}`,
                '--locale=en', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes'
            ],
            extensionTestsEnv: {
                DIFF_TRACKER_HOST_PHASE: 'coverage',
                DIFF_TRACKER_HOST_WORKSPACE: primary,
                DIFF_TRACKER_HOST_SECOND_ROOT: secondary
            }
        };
        // Both halves share the original wall-clock budget, including startup.
        // Wait for both processes even on failure before touching either fixture.
        const deadline = String(Date.now() + 150_000);
        const coverageExited = path.join(coverageRoot, 'host-exited');
        coverage.extensionTestsEnv.DIFF_TRACKER_HOST_DEADLINE = deadline;
        prepare.extensionTestsEnv.DIFF_TRACKER_HOST_DEADLINE = deadline;
        prepare.extensionTestsEnv.DIFF_TRACKER_HOST_COVERAGE_EXIT = coverageExited;
        // Only the launcher observes process exit. A marker from the suite
        // itself would still race the closing window during native Undo.
        const results = await Promise.allSettled([
            runTests(coverage).finally(() => mkdirSync(coverageExited)),
            runTests(prepare)
        ]);
        const failures = results.filter(result => result.status === 'rejected');
        if (failures.length) {
            throw new AggregateError(failures.map(result => result.reason), 'Parallel Extension Host scenario failed');
        }
    } else {
        await runTests(prepare);
    }
    console.log('PASS Code Diff Tracker real Extension Host scenario');

    // runTests resolves only after the prepare VS Code process exits. Keep the
    // same workspace, user-data, extensions and dedicated session storage, and
    // make the offline edit here rather than from either Extension Host.
    const manifestPath = path.join(restartStorage, 'restart-fixture.json');
    const restart = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.equal(restart.phase, 'prepared');
    assert.equal(path.resolve(restart.workspace), path.resolve(workspacePath));
    const offlineFile = path.join(workspacePath, 's4d-restart-owner', 'readme.txt');
    assert.equal(path.relative(offlineFile, restart.offlineFile), '',
        'the offline edit must target the known fixture, including Windows drive-letter normalization');
    assert.equal(readFileSync(offlineFile, 'utf8'), restart.baseline[0]);
    writeFileSync(offlineFile, restart.offlineContent);
    writeFileSync(manifestPath, JSON.stringify({ ...restart, phase: 'offline-edited' }));
    await runTests({
        ...hostOptions,
        extensionTestsEnv: { ...hostOptions.extensionTestsEnv, DIFF_TRACKER_HOST_PHASE: 'restore' }
    });
    assert.equal(existsSync(restartStorage), false, 'second Host must clean up restart fixture storage');
} catch (error) {
    console.error('Code Diff Tracker Extension Host tests failed.', error);
    process.exitCode = 1;
} finally {
    try { removeFixtureDirectorySync(tempRoot, { nonWindowsRetries: 5 }); }
    catch (error) {
        console.warn(`Unable to remove host-test workspace ${tempRoot}:`, error);
        if (process.platform === 'win32') { process.exitCode = 1; }
    }
}
