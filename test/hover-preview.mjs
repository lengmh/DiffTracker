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
test('ISSUE-107 plain previews use one diff fence and retain whitespace for every change type', () => {
    const plain = {highlightWordChanges:false};
    preview(render([{lineNumber:2,type:'added',newText:'  new'}],{...plain,line:2}),['+   new']);
    preview(render([{lineNumber:3,anchorLineNumber:2,type:'deleted',originalLineNumber:3,oldText:'\told'}],{...plain,line:2}),['- \told']);
    preview(render([{lineNumber:1,type:'modified',originalLineNumber:1,oldText:'',newText:'  replacement'}],plain),['- ','+   replacement']);
});
test('ISSUE-107 mixed start-of-file anchor retains both deleted and added evidence in original order', () => {
    const changes=[
        {lineNumber:1,type:'modified',originalLineNumber:3,oldText:'  third',newText:'updated'},
        {lineNumber:1,anchorLineNumber:0,type:'deleted',originalLineNumber:1,oldText:'first'},
        {lineNumber:1,anchorLineNumber:0,type:'deleted',originalLineNumber:2,oldText:''},
        {lineNumber:1,type:'added',newText:'additional'}
    ];
    const rows = ['- first','- ','-   third','+ updated','+ additional'];
    preview(render(changes, {highlightWordChanges:false}),rows);
    const result = highlighted(render(changes));
    assert.deepEqual(result.rows, rows);
    assert.deepEqual(result.words, [[],[],['  third'],['updated'],[]]);
});
test('ISSUE-107 source fences, HTML and command markdown remain literal, untrusted diff lines', () => {
    const value='\x60\x60\x60\x60\n<img src=x onerror=alert(1)>\n[link](command:diffTracker.clearDiffs)';
    const changes = [{lineNumber:1,type:'modified',oldText:value,newText:'\x60\x60\x60'}];
    const rows = [
        '- \x60\x60\x60\x60','- <img src=x onerror=alert(1)>','- [link](command:diffTracker.clearDiffs)','+ \x60\x60\x60'
    ];
    preview(render(changes, {highlightWordChanges:false}),rows);
    const result = highlighted(render(changes));
    assert.deepEqual(result.rows, rows);
    assert.doesNotMatch(result.value, /<img/);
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
    const change = [{lineNumber:1,type:'modified',oldText:long,newText:'new'}];
    const hover = render(change, {highlightWordChanges:false});
    const value = hover.contents.value;
    assert.ok(value.length < 2300, value.length);
    assert.match(value, /…\n\+ new\n/);
    assert.match(value, /Preview shortened/);
    const result = highlighted(render(change));
    assert.ok(result.value.length < 2300);
    assert.match(result.rows[0], /^- x+…$/);
    assert.equal(result.rows[1], '+ new');
    assert.match(result.value, /Preview shortened/);
});

// Observe the visible rows and changed words, independently of any diff algorithm.
function highlighted(hover) {
    assert.ok(hover);
    const {value, isTrusted, supportHtml} = hover.contents;
    assert.equal(isTrusted, false);
    assert.equal(supportHtml, true);
    const block = /^<div>([\s\S]+)<\/div>(?:\n\nPreview shortened\. Open the full diff to review all changes\.)?$/.exec(value);
    assert.ok(block, 'only the original rows, no separate change summary: ' + value.slice(0, 180));
    const text = html => html.replace(/<[^>]+>/g, '').replace(/\u00a0/g, ' ')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const rows = block[1].split('<br>');
    return {value, rows: rows.map(text), words: rows.map(row =>
        Array.from(row.matchAll(/<strong>(.*?)<\/strong>/g), match => text(match[1])))};
}

test('ISSUE-132 word changes use the theme backgrounds in both original rows without an extra summary', () => {
    const change = [{lineNumber:1,type:'modified',oldText:'alpha=old',newText:'alpha=NEW'}];
    const rows = ['- alpha=old','+ alpha=NEW'];
    const plain = preview(render(change, {highlightWordChanges:false}), rows);
    assert.equal(plain, '```diff\n- alpha=old\n+ alpha=NEW\n```');
    const result = highlighted(render(change));
    assert.deepEqual(result.rows, rows);
    assert.deepEqual(result.words, [['old'], ['NEW']]);
    assert.match(result.value, /removedLineBackground.*- alpha=.*removedTextBackground.*<strong>old<\/strong>/);
    assert.match(result.value, /insertedLineBackground.*\+ alpha=.*insertedTextBackground.*<strong>NEW<\/strong>/);
});

test('ISSUE-132 a wrapping paragraph keeps late changes in the same rows, not a horizontally scrolling pre', () => {
    const prefix = '在相同条件下重复测试。'.repeat(13);
    const oldText = prefix + '时延降低了 20%。';
    const newText = prefix + '时延降低了 45%。';
    const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
    assert.deepEqual(result.rows, ['- '+oldText,'+ '+newText]);
    assert.deepEqual(result.words, [['20'], ['45']]);
});

test('ISSUE-132 trimming a long shared prefix or suffix keeps the same word boundaries as a short line', () => {
    for (const prefix of ['', '相同的测试条件下。'.repeat(60)]) {
        const oldText = prefix + 'sample=abc123; delay=20%。';
        const newText = prefix + 'sample=abc456; delay=30%。';
        const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
        assert.deepEqual(result.words, [['abc123','20'], ['abc456','30']]);
    }
});

test('ISSUE-132 only the edited occurrence of a repeated word has a background overlay', () => {
    const oldText = 'foo + foo + foo';
    const newText = 'foo + bar + foo';
    const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
    assert.deepEqual(result.words, [['foo'], ['bar']]);
    assert.match(result.value, /- foo \+[^<]*<span [^>]*><strong>foo<\/strong><\/span>[^<]*\+ foo/);
});

test('ISSUE-132 a leading shared token cannot swallow the first edit of a clipped replacement', () => {
    const oldText = 'key.' + 'x'.repeat(6000);
    const newText = 'key:' + 'y'.repeat(6000);
    const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
    assert.match(result.words[0][0], /^\.x+$/);
    assert.match(result.words[1][0], /^:y+$/);
});

test('ISSUE-132 windowing a large insertion or deletion never marks an unchanged short suffix as edited', () => {
    for (const count of [256, 257, 5000]) {
        const short = 'key=value;';
        const long = 'key=' + '中'.repeat(count) + 'value;';
        for (const [oldText, newText, unchanged] of [[short,long,0], [long,short,1]]) {
            const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
            assert.deepEqual(result.words[unchanged], []);
            assert.equal(result.rows[unchanged].slice(2),short);
            assert.match(result.words[1-unchanged][0], /^中+$/);
        }
    }
});

test('ISSUE-132 clipped deletions at the same anchor do not hide either half of the modified line', () => {
    for (const prior of [Array.from({length:15},(_,i)=>`removed ${i}`), ['&'.repeat(800)]]) {
        const changes = prior.map((oldText,i)=>({lineNumber:1,type:'deleted',anchorLineNumber:0,originalLineNumber:i+1,oldText}));
        changes.push({lineNumber:1,type:'modified',originalLineNumber:prior.length+1,oldText:'test=old',newText:'test=NEW'});
        const result = highlighted(render(changes));
        assert.deepEqual(result.rows.slice(-2),['- test=old','+ test=NEW']);
        assert.deepEqual(result.words.slice(-2),[['old'],['NEW']]);
        assert.ok(result.rows.length <= 13 && result.value.length <= 4200);
        assert.match(result.value, /Preview shortened/);
    }
});

test('ISSUE-132 shortening a modified line leaves space for following deletions at the same anchor', () => {
    const result = highlighted(render([
        {lineNumber:1,type:'modified',originalLineNumber:1,oldText:'k='+'a'.repeat(255),newText:'k=b'},
        {lineNumber:1,type:'deleted',anchorLineNumber:0,originalLineNumber:2,oldText:'also removed'}
    ]));
    assert.match(result.rows[0], /^- k=a+…$/);
    assert.deepEqual(result.rows.slice(1), ['- also removed', '+ k=b']);
    assert.match(result.value, /Preview shortened/);
});

test('ISSUE-132 unpaired lines keep just their own line color, even when escaping expands the preview', () => {
    const added = highlighted(render([{lineNumber:1,type:'added',newText:'\t<tag>&'}]));
    assert.deepEqual(added.rows, ['+     <tag>&']);
    assert.match(added.value, /insertedLineBackground/);
    assert.doesNotMatch(added.value, /removedLineBackground|TextBackground|<tag>/);
    const deleted = highlighted(render([{lineNumber:1,type:'deleted',oldText:'&'.repeat(5000)}]));
    assert.match(deleted.value, /removedLineBackground/);
    assert.doesNotMatch(deleted.value, /insertedLineBackground|TextBackground|&(?!amp;)/);
    assert.match(deleted.rows[0], /^- &+…$/);
    assert.ok(deleted.value.length <= 4200);
});

test('ISSUE-129 distinct numeric, LaTeX and Chinese edits keep local context outside the emphasis', () => {
    const oldText = '频率=3.14，\\alpha{旧值}';
    const newText = '频率=3.15，\\beta{新值}';
    const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
    assert.deepEqual(result.rows, ['- '+oldText,'+ '+newText]);
    assert.deepEqual(result.words, [['14','alpha','旧'], ['15','beta','新']]);
});

test('ISSUE-129 inline insertions, deletions and whitespace changes are distinguishable', () => {
    const oldText = 'left=a; right=; indent=  x';
    const newText = 'left=; right=b; indent=\tx';
    const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
    assert.deepEqual(result.words, [['a','··'], ['b','⇥']]);
    assert.deepEqual(result.rows, ['- left=a; right=; indent=··x','+ left=; right=b; indent=⇥x']);
});

test('ISSUE-132 a literal whitespace marker is distinct from the space or tab it replaces', () => {
    for (const [space, literal] of [[' ', '·'], ['\t', '⇥']]) {
        for (const [oldText, newText, marker] of [[`A${space}B`,`A${literal}B`,1],[`A${literal}B`,`A${space}B`,0]]) {
            const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
            assert.deepEqual(result.words[marker],[literal]);
            assert.ok(result.words[1-marker][0].trim());
            assert.notDeepEqual(result.words[0],result.words[1]);
        }
    }
});

test('ISSUE-129 backticks, links, images and HTML are shown verbatim and never become markup', () => {
    const oldText = '``foo=';
    const newText = '``foo=`[x](command:test)![y](https://example.org)</span></div><img>&lt;``';
    const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
    assert.deepEqual(result.rows, ['- '+oldText,'+ '+newText]);
    assert.doesNotMatch(result.value, /<(?:a |img|script)|<\/div>.*<\/div>/i);
    assert.ok(result.value.includes('&lt;/span&gt;&lt;/div&gt;&lt;img&gt;&amp;lt;'));
});

test('ISSUE-129 very long lines show the actual edit, not two identical truncated prefixes', () => {
    const prefix = 'x'.repeat(100_000) + '; alpha=';
    const oldText = prefix + 'old;';
    const newText = prefix + 'NEW;';
    const change = [{lineNumber:1,type:'modified',oldText,newText}];
    const result = highlighted(render(change));
    assert.match(result.rows[0], /^- …x+; alpha=old;$/);
    assert.match(result.rows[1], /^\+ …x+; alpha=NEW;$/);
    assert.deepEqual(result.words, [['old'], ['NEW']]);
    assert.match(result.value, /Preview shortened/);
    assert.ok(result.rows.join('\n').length < 500);
    const plain = render(change, {highlightWordChanges:false}).contents.value;
    assert.match(plain, /^```diff\n- x+…\n\+ x+…\n```/);
});

test('ISSUE-129 many edits stay within the two-sided budget, including all background markup', () => {
    const oldText = 'a,'.repeat(5000);
    const newText = 'b,'.repeat(5000);
    const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
    assert.ok(result.value.length <= 4200, result.value.length);
    assert.match(result.rows[0], /^- (a,)+a?…$/);
    assert.match(result.rows[1], /^\+ (b,)+b?…$/);
    assert.ok(result.words[0].length && result.words[0].every(word => word === 'a'));
    assert.ok(result.words[1].length && result.words[1].every(word => word === 'b'));
    assert.equal(result.value.match(/<span /g).length, result.value.match(/<\/span>/g).length);
    assert.match(result.value, /Preview shortened/);
});

test('ISSUE-129 a long unchanged suffix must not appear as a second edit at the window boundary', () => {
    const oldText = 'key=' + 'x'.repeat(10_000);
    const newText = 'key=extra' + 'x'.repeat(10_000);
    const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
    assert.deepEqual(result.words, [[], ['extra']]);
    assert.match(result.rows[0], /^- key=x+…$/);
    assert.match(result.rows[1], /^\+ key=extrax+…$/);
});

test('ISSUE-129 a long replacement with no matching tokens still highlights its first differences', () => {
    for (const size of [3000, 6000]) {
        const oldText = 'field=' + 'x'.repeat(size);
        const newText = 'field=' + 'y'.repeat(size);
        const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
        assert.match(result.rows[0], /^- field=x+…$/);
        assert.match(result.rows[1], /^\+ field=y+…$/);
        assert.match(result.words[0][0], /^x+$/);
        assert.match(result.words[1][0], /^y+$/);
        assert.ok(result.rows.every(row => row.length <= 192), 'a long rewrite keeps the focused preview limit');
    }
});

test('ISSUE-129 a change in the middle of a minified line stays near its emphasis even with a long suffix', () => {
    const pair = 'x'.repeat(3000);
    const oldText = pair + 'left=' + 'old;' + pair;
    const newText = pair + 'left=' + 'NEW;' + pair;
    const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
    assert.match(result.rows[0], /^- …x+left=old;x+…$/);
    assert.match(result.rows[1], /^\+ …x+left=NEW;x+…$/);
    assert.deepEqual(result.words, [['old'],['NEW']]);
    assert.ok(result.rows.join('\n').length < 500);
});

test('ISSUE-129 clipping a changed fragment keeps non-BMP characters intact', () => {
    const oldText = 'field=';
    const newText = oldText + '𠮷'.repeat(5000);
    const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
    assert.equal(result.rows[0], '- field=');
    assert.match(result.rows[1], /^\+ field=𠮷+…$/u);
    assert.match(result.words[1][0], /^𠮷+$/u);
});

test('ISSUE-129 a dense paragraph rewrite keeps its concluding value in the visible highlights', () => {
    const shared = '测试报告记录了多个实验条件。'.repeat(42);
    const oldText = shared + '旧项目在 16~MHz 时的实测平均时延为 2.74~ms，相较独立的对照项目降低约 0.84~ms。';
    const newText = shared + '与同类型的独立项目相比，新版设备的平均时延降低了约 45%。';
    const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
    const [removed, added] = result.rows;
    assert.ok(removed.length + added.length < 420, 'a small modification should not be hidden behind unchanged characters');
    assert.match(removed, /实测平均时延.*2\.74~ms.*0\.84~ms。$/);
    assert.match(added, /与同类型的独立.*平均时延.*45%。$/);
    assert.ok(result.words[0].includes('实测') && result.words[0].includes('0.84~ms'));
    assert.ok(result.words[1].includes('与同类型的独立') && result.words[1].includes('45%'));
    assert.ok(!result.words.flat().some(word => word.includes('平均时延')));
    assert.doesNotMatch(removed, /45%/);
    assert.doesNotMatch(added, /2\.74|0\.84/);
    assert.match(result.value, /Preview shortened/);
});

test('ISSUE-129 a leading insertion and a distant edit do not invent a deletion at the preview boundary', () => {
    for (const [prefix, count] of [['', 90], ['相同条件下。'.repeat(70), 50], ['相同条件下。'.repeat(70), 90], ['', 5000]]) {
        const middle = '中文正文'.repeat(count);
        const oldText = prefix + '公式=' + middle + '；编号=1';
        const newText = prefix + '公式=新增' + middle + '；编号=2';
        const result = highlighted(render([{lineNumber:1,type:'modified',oldText,newText}]));
        assert.deepEqual(result.words, count === 5000 ? [[],['新增']] : [['1'],['新增','2']]);
        assert.ok(result.rows.every(row => row.length <= 192), 'fold distant unchanged text before losing the last edit');
        assert.match(result.value, /Preview shortened/);
    }
});
