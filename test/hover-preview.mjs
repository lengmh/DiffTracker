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
    unavailableReason, baseline = 'known baseline', current = 'known current', documentText = current } = {}) {
    class MarkdownString { constructor(value) { this.value = value ?? ''; this.isTrusted = false; this.supportHtml = false; } }
    class Hover { constructor(contents) { this.contents = contents; } }
    const filePath = '/workspace/preview.tex';
    const vscode = { MarkdownString, Hover };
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
