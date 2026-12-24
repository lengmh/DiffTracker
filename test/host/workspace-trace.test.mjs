import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import trace from './workspace-trace.cjs';
import lifecycle from './suite/host-lifecycle-trace.cjs';

test('workspace observation distinguishes its own empty, invalid, valid and failed reads without raw values', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-trace-'));
    const roots = ['first', 'second'].map(name => path.join(directory, name));
    roots.forEach(root => fs.mkdirSync(root));
    const file = path.join(directory, 'fixture.code-workspace');
    const seed = () => fs.writeFileSync(file, JSON.stringify({ folders: roots.map(root => ({ path: root })),
        settings: { privateSyntheticValue: 'DO_NOT_PUBLISH_SYNTHETIC_SENTINEL' } }));
    seed();
    let notify, published;
    const workspace = { workspaceFile: { fsPath: file }, workspaceFolders: roots.map(root => ({ uri: { fsPath: root } })),
        onDidChangeWorkspaceFolders(listener) { notify = listener; return { dispose() {} }; } };
    const prior = process.env.DIFF_TRACKER_HOST_TRACE_WORKSPACE, log = console.log;
    process.env.DIFF_TRACKER_HOST_TRACE_WORKSPACE = '1';
    console.log = (prefix, data) => { assert.equal(prefix, 'HOST-WORKSPACE-OBSERVATION'); published = data; };
    let observation;
    try {
        observation = trace.observeWorkspace({ workspace });
        fs.writeFileSync(file, ''); notify({ added: [], removed: [] });
        fs.writeFileSync(file, '{'); notify({ added: [], removed: [] });
        fs.unlinkSync(file); notify({ added: [], removed: [] });
        seed(); observation.finish();
        const data = JSON.parse(published);
        assert.equal(data.source, 'extension-host-disk');
        assert.deepEqual(data.events.map(event => event.disk.status), ['valid-json', 'empty', 'invalid-json', 'read-error', 'valid-json']);
        assert.equal(data.events[0].disk.expectedRoots, true);
        assert.equal(data.events[3].disk.error, 'ENOENT');
        assert.equal(published.includes(directory), false);
        assert.equal(published.includes('DO_NOT_PUBLISH'), false);
    } finally {
        observation?.finish(); console.log = log;
        if (prior === undefined) { delete process.env.DIFF_TRACKER_HOST_TRACE_WORKSPACE; }
        else { process.env.DIFF_TRACKER_HOST_TRACE_WORKSPACE = prior; }
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('standard Host trace emits only fixed metadata and keeps actual workbench reads explicitly unknown', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-trace-'));
    const workspaceFile = path.join(directory, 'fixture.code-workspace');
    const root = path.join(directory, 'first'), output = [];
    const profile = path.join(directory, 'profile');
    fs.mkdirSync(path.join(profile, 'logs', 'window1'), { recursive: true });
    fs.writeFileSync(path.join(profile, 'logs', 'window1', 'renderer.log'), [
        `Unable to read file '${workspaceFile}' SECRET_ALPHA`,
        `Ignoring the error while validating workspace folder ${root} SECRET_BETA`,
        'Error while parsing settings file unscoped-id SECRET_GAMMA',
        'unrelated credential=SECRET_DELTA'
    ].join('\n'));
    const collector = trace.createLogCollector({ workspaceFile, roots: [root], emit: (...args) => output.push(args.join(' ')) });
    try {
        collector.stdout.write('PASS HOST-S3 SECRET_CHECKPOINT\n');
        collector.stderr.write(`Unable to read file '${workspaceFile}' SECRET_STDERR\n`);
        collector.stdout.write(`[trace] File Watcher ${workspaceFile} read event error field SECRET_WATCHER\n`);
        collector.stdout.write('HOST-WORKSPACE-OBSERVATION {"source":"extension-host-disk","events":[{"kind":"folders","current":0,"password":"SECRET_JSON","disk":{"status":"empty","bytes":0}}]}\n');
        collector.stdout.write('X'.repeat(70 * 1024)); collector.stdout.write('SECRET_OVERSIZE\n');
        collector.finish(profile);
        const all = output.join('\n');
        assert.equal(all.includes('SECRET'), false);
        assert.equal(all.includes(directory), false);
        const summary = JSON.parse(output.find(line => line.startsWith('HOST-WORKSPACE-STANDARD-TRACE ')).slice(30));
        assert.equal(summary.counts['profile:workspace-read-error'], 1);
        assert.equal(summary.counts['stderr:workspace-read-error'], 1);
        assert.equal(summary.counts['profile:root-validation-warning'], 1);
        assert.equal(summary.counts['profile:configuration-parser-exception-unscoped'], 1);
        assert.equal(summary.oversizedLines, 1);
        assert.deepEqual(summary.capabilities, { actualReadContent: false, parserResult: false, successfulRootValidation: false });
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('workspace observation is disabled by default and does not access the workspace', () => {
    const prior = process.env.DIFF_TRACKER_HOST_TRACE_WORKSPACE;
    delete process.env.DIFF_TRACKER_HOST_TRACE_WORKSPACE;
    try { trace.observeWorkspace({ get workspace() { throw new Error('must not read'); } }).finish(); }
    finally { if (prior !== undefined) { process.env.DIFF_TRACKER_HOST_TRACE_WORKSPACE = prior; } }
});

test('traced Host failures retain the assertion or timeout call site, never the exception payload', () => {
    const output = [];
    const collector = trace.createLogCollector({ workspaceFile: path.resolve('fixture.code-workspace'), roots: [],
        emit: (label, value) => output.push([label, value]) });
    const error = new Error('Timed out waiting for stable SECRET_DESCRIPTION');
    error.stack = `${error.message}\n    at untilStable (/SECRET/test/host/suite/extension.test.cjs:37:11)\n` +
        '    at async run (C:\\SECRET\\test\\host\\suite\\s4d-whole-workspace.test.cjs:215:28)\n' +
        '    at /SECRET/test/host/suite/private-name.cjs:7:2';
    const failure = trace.describeFailure(error);
    assert.deepEqual(failure, { kind: 'wait-timeout', frames: [
        { file: 'extension.test.cjs', line: 37 }, { file: 's4d-whole-workspace.test.cjs', line: 215 }
    ] });
    assert.equal(trace.describeFailure(new assert.AssertionError({ message: 'SECRET_MESSAGE' })).kind, 'assertion');
    collector.stdout.write('HOST-WORKSPACE-FAIL');
    collector.stdout.write(`URE ${JSON.stringify({ ...failure, message: 'SECRET_MESSAGE' })}\n`);
    collector.stderr.write(`SECRET_RAW ${'x'.repeat(70000)}\n`);
    collector.stdout.write('HOST-WORKSPACE-S4D {"observationCount":12,"rows":[{"cohort":"watcher-excluded",' +
        '"kind":"opaque","operation":"create","mismatches":["token","SECRET_REASON"],"path":"SECRET_PATH"}]}\n');
    collector.stdout.write('HOST-WORKSPACE-FAILURE {"kind":"SECRET_VALUE","frames":[{"file":"SECRET_FILE"}]}\n');
    collector.stdout.write('HOST-WORKSPACE-FAILURE not-json SECRET\n');
    collector.finish(path.resolve('absent-test-profile'));
    assert.deepEqual(JSON.parse(output.find(([key]) => key === 'HOST-WORKSPACE-FAILURE')[1]), failure);
    const detail = JSON.parse(output.find(([key]) => key === 'HOST-WORKSPACE-S4D')[1]);
    assert.equal(detail.observationCount, 12);
    assert.deepEqual(detail.rows, [{ cohort: 'watcher-excluded', kind: 'opaque', operation: 'create',
        mismatches: ['token', 'redacted'] }]);
    assert.doesNotMatch(JSON.stringify(output), /SECRET|private-name/);
});

test('traced Git branch publication preserves only safe focus, fixture HEAD and status evidence', () => {
    const output=[];
    const collector=trace.createLogCollector({workspaceFile:path.resolve('fixture.code-workspace'),roots:[],
        emit:(label,value)=>output.push([label,value])});
    const label='HOST-GIT branch publication';
    collector.stdout.write(label+' '+JSON.stringify({focused:false,initialHead:'main',backgroundStatus:'completed',
        head:'host-feature',paused:true,elapsedMs:1234,privatePath:'SECRET_PATH'})+'\n');
    collector.stdout.write(label+' '+JSON.stringify({focused:'SECRET_FOCUS',initialHead:'SECRET_BRANCH',
        backgroundStatus:'SECRET_STATUS',head:'SECRET_HEAD',paused:false,elapsedMs:999})+'\n');
    collector.finish(path.resolve('absent-test-profile'));
    const entries=output.filter(([key])=>key===label).map(([,value])=>JSON.parse(value));
    assert.deepEqual(entries,[
        {focused:false,initialHead:'main',backgroundStatus:'completed',head:'host-feature',paused:true,elapsedMs:1234},
        {focused:null,initialHead:'other',backgroundStatus:'other',head:'other',paused:false,elapsedMs:999}
    ]);
    assert.doesNotMatch(JSON.stringify(output),/SECRET/);
});

test('#90 distinguishes a transient publication from a cleared or unreadable settings file and a dirty buffer', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-trace-'));
    const file = path.join(directory, 'settings.json');
    const before = { monitoringScope: 'rules', watchExclude: [{ scope: 'all', pattern: '/SECRET/' }] };
    const expected = { ...before, watchInclude: [] };
    const encode = settings => JSON.stringify(Object.fromEntries(Object.entries(settings)
        .map(([key, value]) => [`diffTracker.${key}`, value])));
    let published = before;
    const doc = { uri: { scheme: 'file', fsPath: file }, isDirty: true, version: 3, getText: () => encode(expected) };
    const workspace = { textDocuments: [doc],
        getConfiguration: () => ({ inspect: key => ({ workspaceValue: published[key] }) }) };
    fs.writeFileSync(file, encode(before));
    const probe = lifecycle.observeSettingsWrite({ workspace }, file, performance.now());
    try {
        probe.begin('watchInclude', before, expected);
        probe.sample('api-start');
        published = {};
        probe.sample('configuration');
        for (const text of ['{}', '', '{', encode(expected)]) {
            fs.writeFileSync(file, text);
            probe.sample('file-notification');
        }
        published = expected;
        doc.isDirty = false;
        probe.sample('api-response');
        fs.unlinkSync(file);
        probe.sample('file-notification');
        const result = probe.finish();
        assert.equal(result.workbenchReadObserved, false);
        assert.deepEqual(result.events.map(event => event.disk),
            ['before', 'before', 'all-unset', 'empty', 'invalid-json', 'expected', 'expected', 'read-error']);
        assert.equal(result.events[1].published, 'all-unset');
        assert.deepEqual(result.events[1].document, { version: 3, dirty: true, state: 'expected' });
        assert.equal(result.events[6].published, 'expected');
        assert.doesNotMatch(JSON.stringify(result), /SECRET|settings-trace-/);
    } finally {
        probe.finish();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('#90 correlates separate API calls without assigning a file event to its apparent writer', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-proof-'));
    const file = path.join(directory, 'settings.json');
    const folder = { watchExclude: [{ scope: 'all', pattern: '/PRIVATE_FIXTURE/' }] };
    const expected = { ...folder, watchInclude: [] };
    const workspace = { textDocuments: [], getConfiguration: () => ({
        inspect: key => ({ workspaceValue: folder[key] })
    }) };
    fs.writeFileSync(file, JSON.stringify({ 'diffTracker.watchExclude': folder.watchExclude }));
    const probe = lifecycle.observeSettingsWrite({ workspace, ConfigurationTarget: {Workspace: 2} }, file, performance.now());
    try {
        probe.begin('watchInclude', folder, expected);
        probe.sample('api-start', ['watchInclude', [], 2]);
        probe.sample('file-notification');
        probe.begin('watchInclude', folder, expected);
        probe.sample('api-start', ['watchInclude', ['PRIVATE_FIXTURE'], 2]);
        probe.sample('api-start', ['watchInclude', [], 3]);
        probe.sample('api-start', ['watchExclude', [], 2]);
        const result = probe.finish();
        assert.deepEqual(result.events.map(event => [event.writeId, event.requestMatches]), [
            [1, true], [1, undefined], [2, false], [2, false], [2, false]
        ]);
        assert.ok(result.events.every(event => Number.isSafeInteger(event.wallMs)));
        assert.equal(result.workbenchReadObserved, false);
        assert.equal(result.writerIdentified, false);
        assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FIXTURE|settings-proof-/);
    } finally {
        probe.finish();
        fs.rmSync(directory, {recursive:true, force:true});
    }
});
