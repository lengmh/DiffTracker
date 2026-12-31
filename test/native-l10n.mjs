import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const readJson = file => JSON.parse(readFileSync(path.join(root, file), 'utf8'));
const manifest = readJson('package.json');
const english = readJson('package.nls.json');
const chinese = readJson('package.nls.zh-cn.json');
const zhUi = readJson('l10n/bundle.l10n.zh-cn.json');
const zhReasons = readJson('l10n/core.zh-cn.json');
const unknown = 'Directory observation discovered a file without proven creation; before-image is unknown';

function loadRuntime(locale) {
    class ThemeIcon { constructor(id) { this.id = id; } }
    ThemeIcon.File = new ThemeIcon('file');
    const vscode = {
        env: { language: locale },
        EventEmitter: class { event = () => ({}); fire() {} dispose() {} },
        TreeItem: class { constructor(label, collapsibleState) { Object.assign(this, { label, collapsibleState }); } },
        TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
        ThemeIcon,
        Uri: { file: fsPath => ({ fsPath }) },
        workspace: { workspaceFolders: [], getWorkspaceFolder: () => undefined }
    };
    const cache = new Map();
    function load(file) {
        if (cache.has(file)) { return cache.get(file).exports; }
        const module = { exports: {} };
        cache.set(file, module);
        const requireFromFile = createRequire(file);
        const require = specifier => {
            if (specifier === 'vscode') { return vscode; }
            if (!specifier.startsWith('.') || specifier.endsWith('.json')) { return requireFromFile(specifier); }
            const relative = path.resolve(path.dirname(file), specifier + '.js');
            return existsSync(relative) ? load(relative) : requireFromFile(specifier);
        };
        vm.runInNewContext(readFileSync(file, 'utf8'), { module, exports: module.exports, process, Buffer, require },
            { filename: file });
        return module.exports;
    }
    return {
        l10n: load(path.join(root, 'out', 'l10n.js')),
        tree: load(path.join(root, 'out', 'diffTreeView.js'))
    };
}

test('all localized command, view, configuration and trust strings resolve in both manifests', () => {
    const keys = new Set();
    function inspect(value) {
        if (typeof value === 'string') {
            const key = /^%([^%]+)%$/.exec(value)?.[1];
            if (key) { keys.add(key); }
        } else if (value && typeof value === 'object') {
            Object.values(value).forEach(inspect);
        }
    }
    inspect(manifest);
    assert.deepEqual([...keys].sort(), Object.keys(english).sort());
    assert.deepEqual(Object.keys(english).sort(), Object.keys(chinese).sort());
    for (const key of keys) {
        assert.ok(english[key].trim(), key);
        assert.match(chinese[key], /\p{Script=Han}/u, key);
    }
    for (const command of manifest.contributes.commands) {
        assert.equal(command.title, '%command.' + command.command.slice('diffTracker.'.length) + '%');
    }
    assert.equal(english['command.resetUnknownBaseline'], 'Reset Unknown Baseline (Current Disk State)');
    assert.equal(chinese['view.changesView'], '更改记录');
    // The runtime already accepts these two explicit Simplified Chinese
    // locale variants. VS Code's static scanner needs an actual matching
    // package catalog, not just the runtime fallback.
    for (const alias of ['zh-hans','zh-sg']) {
        assert.deepEqual(readJson('package.nls.'+alias+'.json'),chinese);
    }
    // Do not add a generic zh manifest catalog: the host's prefix fallback
    // would otherwise translate unsupported Traditional Chinese locales.
    assert.equal(existsSync(path.join(root,'package.nls.zh.json')),false);
    assert.equal(chinese['command.clearDiffs'], '清除待审差异');
});

test('catalogs preserve interpolation data and do not translate unrecognized diagnostics', () => {
    const slots = text => [...text.matchAll(/\{\d+\}/g)].map(m => m[0]).sort();
    for (const [source, translated] of Object.entries({ ...zhReasons, ...zhUi })) {
        assert.deepEqual(slots(translated), slots(source), source);
    }
    for (const locale of ['zh-cn', 'zh-Hans']) {
        const { l10n: { t, localizeReason } } = loadRuntime(locale);
        const name = '/home/Original {0} <untouched>.tex';
        const history = 'Could not confirm the updated Undo history. Reload the window and check the review before using Undo again.';
        assert.equal(t('{0} {1} file(s); {2} not completed.', t('Restored'), 1, 0), '已恢复 1 个文件；0 个未完成。');
        assert.equal(localizeReason(history), '无法确认撤销记录是否已更新。请重新加载窗口，核对审阅状态后再撤销。');
        assert.equal(t('Review Snapshot: {0}', name), '审阅快照：' + name);
        assert.equal(t('Change Recording'), '更改记录');
        assert.equal(t('Check Observation Coverage'), '检查监听覆盖');
        assert.equal(t('Rebuild Observation Coverage'), '重建监听覆盖');
        assert.equal(localizeReason(unknown), zhReasons[unknown]);
        assert.equal(localizeReason('Git branch changed from main to study'), 'Git 分支从 main 变更为 study');
        assert.equal(localizeReason('unmapped OS error: ' + name), 'unmapped OS error: ' + name);
    }
    for (const locale of ['en', 'fr']) {
        const { l10n: { t, localizeReason } } = loadRuntime(locale);
        assert.equal(t('Start Recording'), 'Start Recording');
        assert.equal(localizeReason(unknown), unknown);
    }
});


test('ISSUE-130 device preference, workspace verification and cleanup counts are distinct in Chinese', () => {
    const { l10n: { t } } = loadRuntime('zh-cn');
    assert.equal(t('Storage'), '存储');
    assert.equal(t('Use SQLite (device)'), '使用 SQLite（设备级）');
    assert.equal(t('Current workspace'), '当前工作区');
    assert.equal(t('Clean Up Legacy JSON…'), '清理旧版 JSON 数据…');
    assert.match(t('Restart to verify both SQLite databases before cleaning up old JSON copies.'), /重启.*核验.*清理/);
    assert.match(t('Removed file size: {0} bytes.', 77), /77 字节/);
});

test('read-only acknowledgements and cross-branch Keep explain their different effects', () => {
    const acknowledge = 'Acknowledge advances only the saved file identity. It does not write, delete, restore, or copy read-only file content.';
    const keep = ' Keep advances text review baselines without changing workspace files. Revert across branches remains blocked.';
    const { l10n: { t } } = loadRuntime('zh-cn');
    assert.match(t(acknowledge), /只更新保存的文件身份信息/);
    assert.match(t(acknowledge), /不会写入、删除、恢复或复制只读文件的内容/);
    assert.match(t(keep), /更新文本审阅基线/);
    assert.match(t(keep), /仍不能跨 Git 分支撤销/);
});

test('localized pending scope links to the manager and preserves coverage details', async () => {
    const {tree} = loadRuntime('zh-cn');
    const tracker = {
        getTrackedChanges: () => [], getReviewTokens: () => [], getOpaqueReviewTokens: () => [],
        getUnknownReviewTokens: () => [], getBaselineState: () => 'ready', getIsRecording: () => true,
        getPendingMonitoringScope: () => ({scopeRevision:'pending'}),
        getExplicitlyExcludedPendingReviewPaths: () => ['sample.ttf'],
        getObservationCoverageRecheckBlocker: () => 'Pending',
        getSubtreeCoverageGaps: () => [{targetPath:'/test/cache',reasonCode:'directory-runtime-coverage-gap',reason:'Original reason'}]
    };
    const rows = await new tree.DiffTreeDataProvider(tracker).getChildren();
    const notice = rows.find(row => row.label === '监控范围待应用');
    assert.equal(notice.command.command, 'diffTracker.manageMonitoringScope');
    assert.match(notice.tooltip, /应用已保存的请求.*恢复有效配置/);
    assert.match(notice.tooltip, /丢弃 1 项待审记录/);
    const diagnostic = rows.find(row => row.label === '监听覆盖受限').children[0];
    assert.match(diagnostic.tooltip, /Original reason/);
    assert.match(diagnostic.tooltip, /请先处理待应用的监控范围/);
});

test('Change Recording localizes a real Unknown item and preserves review tokens and file paths', async () => {
    const token = { filePath: '/test/Original << untouched.tex', reviewRevision: 'source-token', epoch: 3 };
    const tracker = {
        getTrackedChanges: () => [{ filePath: token.filePath, reviewKind: 'unknown', unavailableReason: unknown }],
        getReviewTokens: () => [], getOpaqueReviewTokens: () => [], getUnknownReviewTokens: () => [token],
        getSubtreeCoverageGaps: () => [], getBaselineState: () => 'ready',
        getReviewToken: () => undefined, getOpaqueReviewToken: () => undefined, getUnknownReviewToken: () => token
    };
    for (const [locale, expected] of [['en', unknown], ['zh-cn', zhReasons[unknown]]]) {
        const { tree } = loadRuntime(locale);
        const Provider = Object.values(tree).find(x => typeof x === 'function' && x.prototype?.getChildren);
        assert.ok(Provider, 'actual Change Recording provider must load');
        const items = await new Provider(tracker).getChildren();
        const row = Array.from(items).find(x => x.filePath === token.filePath);
        assert.ok(row, 'tracker path must not change');
        assert.match(row.tooltip, new RegExp(expected));
        assert.equal(row.contextValue, 'unknownFile');
        assert.equal(row.command.command, 'diffTracker.showWebviewDiff');
        assert.equal(row.unknownReviewToken, token);
    }
});
