import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { englishL10n } from './english-l10n-fixture.mjs';

// Execute the production HoverProvider. Only the VS Code presentation boundary
// and the already-observed line evidence are substituted here.
function render(changes, { line = 1, lineCount = 5, scheme = 'file', recording = true, reviewKind = 'text',
    unavailableReason, baseline = 'known baseline', current = 'known current', documentText = current, highlightWordChanges } = {}) {
    class MarkdownString { constructor(value) { this.value = value ?? ''; this.isTrusted = false; this.supportHtml = false; } }
    class Hover { constructor(contents) { this.contents = contents; } }
    const filePath = '/workspace/preview.tex';
    const vscode = { MarkdownString, Hover, workspace: {
        getConfiguration: section => ({
            get: (key, fallback) => section === 'diffTracker' && key === 'highlightWordChanges' ? highlightWordChanges ?? fallback : fallback
        })
    } };
    const tracker = {
        getIsRecording: () => recording,
        getLineChanges: () => changes,
        getTrackedChange: () => ({ filePath, reviewKind, unavailableReason, originalContent: baseline, currentContent: current }),
        getOriginalContent: () => baseline,
        getReviewToken: () => reviewKind === 'text' && !unavailableReason && baseline !== undefined ? { filePath, epoch: 1 } : undefined
    };
    const filename = path.resolve('out/hoverProvider.js');
    const require = createRequire(filename);
    const module = { exports: {} };
    vm.runInNewContext(readFileSync(filename, 'utf8'), {
        module, exports: module.exports,
        require: name => name === 'vscode' ? vscode : name === './l10n' ? englishL10n : require(name)
    }, { filename });
    const provider = new module.exports.DiffHoverProvider(tracker);
    return provider.provideHover({ uri:{ scheme, fsPath:filePath }, lineCount, getText: () => documentText }, { line:line-1, character:0 }, {});
}
function preview(hover, expected) {
    assert.ok(hover, 'a real tracked text change has a preview');
    const value = hover.contents.value;
    // Both backticks and tildes are legal Markdown fences. Never permit any
    // second fenced block or plain-text representation of the old/new rows.
    const match = /^(\x60{3,}|~{3,})diff\n([\s\S]*?)\n\1(?:\n|$)/.exec(value);
    assert.ok(match, 'one diff-language Markdown code block: '+value.slice(0,180));
    assert.equal(match[2], expected.join('\n'));
    assert.equal((value.match(/^(?:\x60{3,}|~{3,})diff$/gm)||[]).length,1);
    assert.equal(hover.contents.isTrusted, false);
    assert.equal(hover.contents.supportHtml, false);
    return value;
}
test('ISSUE-107 added, deleted and replaced lines use one diff fence and retain whitespace', () => {
    preview(render([{lineNumber:2,type:'added',newText:'  new'}],{line:2}),['+   new']);
    preview(render([{lineNumber:3,anchorLineNumber:2,type:'deleted',originalLineNumber:3,oldText:'\told'}],{line:2}),['- \told']);
    preview(render([{lineNumber:1,type:'modified',originalLineNumber:1,oldText:'',newText:'  replacement'}]),['- ','+   replacement']);
});
test('ISSUE-107 mixed start-of-file anchor retains both deleted and added evidence in original order', () => {
    const changes=[
        {lineNumber:1,type:'modified',originalLineNumber:3,oldText:'  third',newText:'updated'},
        {lineNumber:1,anchorLineNumber:0,type:'deleted',originalLineNumber:1,oldText:'first'},
        {lineNumber:1,anchorLineNumber:0,type:'deleted',originalLineNumber:2,oldText:''},
        {lineNumber:1,type:'added',newText:'additional'}
    ];
    preview(render(changes),['- first','- ','-   third','+ updated','+ additional']);
});
test('ISSUE-107 source fences, HTML and command markdown remain literal, untrusted diff lines', () => {
    const value='\x60\x60\x60\x60\n<img src=x onerror=alert(1)>\n[link](command:diffTracker.clearDiffs)';
    preview(render([{lineNumber:1,type:'modified',oldText:value,newText:'\x60\x60\x60'}]),[
        '- \x60\x60\x60\x60','- <img src=x onerror=alert(1)>','- [link](command:diffTracker.clearDiffs)','+ \x60\x60\x60'
    ]);
});
test('ISSUE-107 stopped, unknown, opaque, virtual and stale source views have no live hover', () => {
    const changes=[{lineNumber:1,type:'added',newText:'new'}];
    for (const scenario of [{recording:false},{reviewKind:'unknown'},{reviewKind:'opaque'},
        {unavailableReason:'unproven before-image'},{scheme:'diff-tracker-inline'},{scheme:'diff-tracker-review-base'},
        {scheme:'untitled'},{documentText:'changed since last observation'}]) {
        assert.equal(render(changes,scenario),null,JSON.stringify(scenario));
    }
});

test('ISSUE-107 a long mixed preview is bounded and reserves space for both sides', () => {
    const long = 'x'.repeat(5000);
    const hover = render([{lineNumber:1,type:'modified',oldText:long,newText:'new'}]);
    const value = hover.contents.value;
    assert.ok(value.length < 2300, value.length);
    assert.match(value, /…\n\+ new\n/);
    assert.match(value, /Preview shortened/);
});

test('ISSUE-129 highlightWordChanges highlights only the replacement beside the original diff', () => {
    const change = [{lineNumber:1,type:'modified',oldText:'alpha=old',newText:'alpha=NEW'}];
    const rows = ['- alpha=old','+ alpha=NEW'];
    const plain = preview(render(change, {highlightWordChanges:false}), rows);
    assert.equal(plain, '```diff\n- alpha=old\n+ alpha=NEW\n```');
    const value = preview(render(change), rows);
    assert.ok(value.includes('**`old`** → **`NEW`**'), value);
});

test('ISSUE-129 distinct numeric, LaTeX and Chinese edits keep local context outside the emphasis', () => {
    const oldText = '频率=3.14，\\alpha{旧值}';
    const newText = '频率=3.15，\\beta{新值}';
    const value = preview(render([{lineNumber:1,type:'modified',oldText,newText}]), ['- '+oldText,'+ '+newText]);
    const summary = value.split('\n```')[1];
    assert.ok(summary.includes('`频率=3.` **`14`** → **`15`**'), summary);
    assert.ok(summary.includes('**`alpha`** → **`beta`**'), summary);
    assert.ok(summary.includes('**`旧`** → **`新`**'), summary);
});

test('ISSUE-129 inline insertions, deletions and whitespace changes are distinguishable', () => {
    const oldText = 'left=a; right=; indent=  x';
    const newText = 'left=; right=b; indent=\tx';
    const value = preview(render([{lineNumber:1,type:'modified',oldText,newText}]), ['- '+oldText,'+ '+newText]);
    assert.ok(value.includes('\\- **`a`**'), value);
    assert.ok(value.includes('\\+ **`b`**'), value);
    assert.ok(value.includes('**`··`** → **`⇥`**'), value);
});

test('ISSUE-129 backticks cannot terminate a summary code span to introduce links, images or HTML', () => {
    const oldText = '``foo=';
    const newText = '``foo=`[x](command:test)![y](https://example.org)<img>``';
    const value = preview(render([{lineNumber:1,type:'modified',oldText,newText}]), ['- '+oldText,'+ '+newText]);
    assert.ok(value.endsWith('`ˋˋfoo=` \\+ **`ˋ[x](command:test)![y](https://example.org)<img>ˋˋ`**'), value);
});

test('ISSUE-129 very long lines show the actual edit, not two identical truncated prefixes', () => {
    const prefix = 'x'.repeat(100_000) + '; alpha=';
    const oldText = prefix + 'old;';
    const newText = prefix + 'NEW;';
    const change = [{lineNumber:1,type:'modified',oldText,newText}];
    const value = render(change).contents.value;
    assert.match(value, /- …x+; alpha=old;\n\+ …x+; alpha=NEW;\n/);
    assert.ok(value.includes('**`old`** → **`NEW`**'), value);
    assert.match(value, /Preview shortened/);
    assert.ok(value.length < 500, value.length);
    const plain = render(change, {highlightWordChanges:false}).contents.value;
    assert.match(plain, /^```diff\n- x+…\n\+ x+…\n```/);
});

test('ISSUE-129 many edits stay within a compact summary and the existing two-sided budget', () => {
    const oldText = 'a,'.repeat(5000);
    const newText = 'b,'.repeat(5000);
    const value = render([{lineNumber:1,type:'modified',oldText,newText}]).contents.value;
    assert.ok(value.length <= 4200, value.length);
    assert.match(value, /- (a,)+a?…\n\+ (b,)+b?…\n/);
    const summary = value.split('\n```\n\n')[1].split('\n\n')[0];
    assert.ok(summary.includes('**`a`** → **`b`**'), summary);
    assert.ok(summary.endsWith('…') && summary.length <= 180, summary.length);
});

test('ISSUE-129 a long unchanged suffix must not appear as a second edit at the window boundary', () => {
    const oldText = 'key=' + 'x'.repeat(10_000);
    const newText = 'key=extra' + 'x'.repeat(10_000);
    const value = render([{lineNumber:1,type:'modified',oldText,newText}]).contents.value;
    assert.equal(value.split('\n```\n\n')[1].split('\n\n')[0], '`key=` \\+ **`extra`**');
});

test('ISSUE-129 a long replacement with no matching tokens still highlights its first differences', () => {
    const oldText = 'field=' + 'x'.repeat(6000);
    const newText = 'field=' + 'y'.repeat(6000);
    const value = render([{lineNumber:1,type:'modified',oldText,newText}]).contents.value;
    assert.match(value, /`field=` \*\*`x+…`\*\* → \*\*`y+…`\*\* …/);
    assert.ok(value.length < 700, value.length);
});

test('ISSUE-129 a change in the middle of a minified line stays near its emphasis even with a long suffix', () => {
    const pair = 'x'.repeat(3000);
    const oldText = pair + 'left=' + 'old;' + pair;
    const newText = pair + 'left=' + 'NEW;' + pair;
    const value = render([{lineNumber:1,type:'modified',oldText,newText}]).contents.value;
    assert.match(value, /- …x+left=old;x+…\n\+ …x+left=NEW;x+…\n/);
    const index = value.indexOf('**`old`** → **`NEW`**');
    assert.ok(index > 0 && index < 500, index);
});

test('ISSUE-129 clipping a changed fragment keeps non-BMP characters intact', () => {
    const oldText = 'field=';
    const newText = oldText + '𠮷'.repeat(40);
    const value = preview(render([{lineNumber:1,type:'modified',oldText,newText}]), ['- '+oldText,'+ '+newText]);
    assert.match(value, /\*\*`𠮷+…`\*\*/u);
});

test('ISSUE-129 a dense paragraph rewrite keeps its concluding value in the visible highlights', () => {
    const shared = '测试报告记录了多个实验条件。'.repeat(42);
    const oldText = shared + '旧项目在 16~MHz 时的实测平均时延为 2.74~ms，相较独立的对照项目降低约 0.84~ms。';
    const newText = shared + '与同类型的独立项目相比，新版设备的平均时延降低了约 45%。';
    const value = render([{lineNumber:1,type:'modified',oldText,newText}]).contents.value;
    const [rows, highlight] = value.split('\n```\n\n');
    assert.ok(rows.length < 420, 'a small modification should not push its highlights behind hundreds of unchanged characters');
    assert.match(rows, /0\.84~ms。/);
    assert.match(rows, /45%。/);
    const [removed, added] = highlight.split('\n');
    assert.match(removed, /^\\- .*\*\*`实测`\*\* 平均时延 .*2\.74~ms.*\*\*`0\.84~ms`\*\*/);
    assert.match(added, /^\\\+ .*\*\*`与同类型的独立`\*\*.* 平均时延 .*\*\*`45%`\*\*/);
    assert.doesNotMatch(removed, /45%/);
    assert.doesNotMatch(added, /2\.74|0\.84/);
    assert.match(value, /Preview shortened/);
});

test('ISSUE-129 a leading insertion and a distant edit do not invent a deletion at the preview boundary', () => {
    for (const count of [90, 5000]) {
        const middle = '中文正文'.repeat(count);
        const oldText = '公式=' + middle + '；编号=1';
        const newText = '公式=新增' + middle + '；编号=2';
        const value = render([{lineNumber:1,type:'modified',oldText,newText}]).contents.value;
        const emphasis = value.split('\n```\n\n')[1];
        assert.match(emphasis, /\\\+ \*\*`新增`\*\*/);
        assert.doesNotMatch(emphasis, /\\- |\*\*`[中文正]+`\*\*/);
        if (count === 90) { assert.match(emphasis, /\*\*`1`\*\* → \*\*`2`\*\*/); }
    }
});
