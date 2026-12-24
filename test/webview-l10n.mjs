import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function loadHost(language) {
    const warnings = [];
    const vscode = {
        env: { language },
        Uri: { joinPath: (base, ...parts) => [base.fsPath, ...parts].join('/') },
        workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
        window: {
            activeColorTheme: {kind: 1},
            showWarningMessage: async (message, options, answer) => {
                warnings.push({message, options, answer}); return answer;
            }
        },
        ColorThemeKind: {Light: 1}
    };
    const modules = new Map();
    function load(filename) {
        if (filename.endsWith('.json')) return JSON.parse(fs.readFileSync(filename,'utf8'));
        if (!filename.endsWith('.ts')) filename += '.ts';
        filename = path.resolve(filename);
        if (modules.has(filename)) return modules.get(filename).exports;
        const module = {exports:{}};
        modules.set(filename,module);
        vm.runInNewContext(ts.transpileModule(fs.readFileSync(filename,'utf8'), {
            compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}
        }).outputText, {
            module, exports:module.exports, console, process, Buffer,
            require: name => name === 'vscode' ? vscode
                : name.startsWith('.') ? load(path.resolve(path.dirname(filename),name)) : require(name)
        }, {filename});
        return module.exports;
    }
    return {load: name=>load(path.join(repo, 'src',name)),warnings,vscode};
}

class Element {
    children = [];
    listeners = {};
    value = '';
    checked = false;
    textContent = '';
    parentElement = { querySelector: () => new Element() };
    classList = { toggle() {} };
    get innerHTML(){return this.html??'';}
    set innerHTML(value){this.html=value;this.children=[];}
    addEventListener(event, listener){this.listeners[event]=listener;}
    appendChild(child){this.children.push(child);}
    append(child){this.appendChild(child);}
    replaceChildren(){this.children=[];}
    querySelector(){return undefined;}
    querySelectorAll(){return [];}
}
function scopeDOM(html) {
    const elements = new Map(), sent=[], listeners={};
    const dictionary = html.match(/<meta id="difftracker-webview-l10n" content="([^"]*)">/)[1]
        .replace(/&quot;/g,'"').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
    const element = id => {
        if (!elements.has(id)) {
            const item=new Element();
            if(id==='difftracker-webview-l10n') item.getAttribute=()=>dictionary;
            elements.set(id,item);
        }
        return elements.get(id);
    };
    vm.runInNewContext(fs.readFileSync(path.join(repo,'webview/watchExcludePanel.js'),'utf8'),{
        document:{getElementById:element,createElement:()=>new Element()},
        window:{addEventListener:(event,listener)=>{listeners[event]=listener;}},
        acquireVsCodeApi:()=>({ postMessage:message=>sent.push(message) })
    });
    return {element,sent,receive:data=>listeners.message({data})};
}
function diffDOM(html) {
    const elements=new Map(), captured=[], listeners={};
    const shadowLabels={
        unmodified:new Element(), newline:new Element(), code:new Element()
    };
    shadowLabels.unmodified.textContent='25 unmodified lines';
    shadowLabels.newline.textContent='No newline at end of file';
    shadowLabels.code.textContent='No newline at end of file'; // user file content; never translate
    const shadowRoot={
        querySelectorAll(selector){
            return selector==='[data-unmodified-lines]'?[shadowLabels.unmodified]
                : selector==='[data-no-newline] [data-column-content], [data-error-stack]'?[shadowLabels.newline] : [];
        }
    };
    const observers=[];
    const element=id=>{
        if(!elements.has(id)){
            const item=new Element();
            if(id==='diff-container')item.querySelector=selector=>selector==='diffs-container'?{shadowRoot}:undefined;
            elements.set(id,item);
        }
        return elements.get(id);
    };
    const scripts=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scripts.length,1,'file content cannot inject another script');
    const context={
        document:{getElementById:element,createElement:()=>new Element(),
            addEventListener:(name,listener)=>{listeners[name]=listener;}},
        ResizeObserver:class {observe(){}},
        window:{
            PierreDiffs:{
                parseDiffFromFile:(before,after)=>{captured.push([before.contents,after.contents]);return {hunks:[]};},
                FileDiff:class { render(){} }
            },
            addEventListener:(name,listener)=>{listeners[name]=listener;}
        },
        MutationObserver:class {
            constructor(callback){this.callback=callback;observers.push(this);}
            observe(){}
            disconnect(){this.disconnected=true;}
        },
        acquireVsCodeApi:()=>({postMessage(){}}),
        console:{debug(){},warn(){}}
    };
    vm.runInNewContext(fs.readFileSync(path.join(repo,'webview/currentTextEditor.js'),'utf8'),context);
    vm.runInNewContext(scripts[0][1],context);
    return {element,captured,shadowLabels,observers,receive:data=>listeners.message({data})};
}

const dangerous = '</script><script>throw Error("injected")</script>&\u2028';
const filePath = '/workspace/<test>.tex';
for (const language of ['en','zh-cn','zh-Hans','fr']) test('WebView locale ' + language, async () => {
    const zh=language.startsWith('zh');
    const h=loadHost(language);
    const helper=h.load('utils/webviewL10n.ts');
    const scope=Object.create(h.load('watchExcludePanel.ts').WatchExcludePanel.prototype);
    const sent=[];
    const sharedPanel={webview:{cspSource:'example-source',asWebviewUri:uri=>uri,postMessage:message=>sent.push(message)}};
    Object.assign(scope,{extensionUri:{fsPath:'/extension'},panel:sharedPanel});
    const scopeHtml=scope.getHtmlContent();
    assert.match(scopeHtml,zh?/<html lang="zh-CN">/:/<html lang="en">/);
    assert.ok(scopeHtml.includes(zh?'保存并应用':'Save and Apply'));
    assert.ok(scopeHtml.includes(zh?'规则模式下忽略的缓存目录':'Ignored cache directories in Rules'));
    assert.match(scopeHtml,/script-src example-source;/,'scope CSP stays unchanged');
    assert.match(scopeHtml,/value="wholeWorkspace"/,'primary protocol value stays unchanged');
    assert.equal(await scope.confirmScopeProposal({expansionReasons:['No path provided'],affectedReviewPaths:[dangerous]}),true);
    assert.equal(h.warnings.at(-1).answer,zh?'确认并应用':'Confirm and Apply');
    assert.ok(h.warnings.at(-1).options.detail.includes(dangerous),'path is preserved literally in native dialog');
    const display=helper.webviewDiagnostics({
        rawRequested:{mode:'rules',reason:'No path provided'},
        operationOutcome:{status:'failed',reason:'No path provided'}
    });
    assert.equal(display.rawRequested.reason,'No path provided');
    assert.equal(display.operationOutcome.status,'failed');
    assert.equal(display.operationOutcome.reason,zh?'未提供路径':'No path provided');
    assert.equal(helper.webviewReason('Restore did not complete: '+dangerous),zh?'恢复未完成：'+dangerous:'Restore did not complete: '+dangerous);
    const scopeUI=scopeDOM(scopeHtml);
    scopeUI.receive({command:'scopeStatus',requestVersion:'base',rawRequested:{mode:'rules',includes:[],excludes:[]}});
    assert.equal(scopeUI.element('cache-directories').textContent,zh?'已关闭所有默认缓存排除':'No cache defaults enabled');
    assert.equal(scopeUI.element('draft-state').textContent,zh?'编辑器内容与已保存的范围请求一致。':'Editor matches the saved monitoring request.');
    const pending = {command:'scopeStatus', requestVersion:'base', rawRequested:{mode:'rules',includes:[],excludes:[]},
        requested:{ok:true,scopeRevision:'new'}, effective:{kind:'configured',scopeRevision:'old'},
        coverageGaps:[['generated','Unverified']]};
    scopeUI.receive(pending);
    const notice = scopeUI.element('pending-scope');
    assert.equal(notice.hidden, false);
    assert.match(notice.textContent, zh ? /应用已保存的请求/ : /Apply Saved Request/);
    assert.match(notice.textContent, zh ? /恢复有效配置/ : /Restore Effective Configuration/);
    scopeUI.receive({...pending, effective:{kind:'configured',scopeRevision:'new'}});
    assert.equal(notice.hidden, true);
    scopeUI.element('suffix-md').checked=true;
    scopeUI.element('suffix-md').listeners.change();
    scopeUI.element('save-apply').listeners.click();
    assert.equal(scopeUI.sent.at(-1).command,'saveAndApply');
    assert.equal(scopeUI.sent.at(-1).mode,'rules');
    assert.equal(scopeUI.sent.at(-1).excludes[0].pattern,'**/*.md');
    assert.ok(scopeUI.element('draft-state').textContent.includes(zh?'正在执行':'in progress'));
    scopeUI.receive({command:'scopeProgress',progress:{version:1,active:{id:1,phase:'preparing-rules',elapsedMs:9000,phaseElapsedMs:8000}}});
    assert.equal(scopeUI.element('scope-progress-phase').textContent,zh?'正在准备监控规则和忽略策略':'Preparing monitoring rules and ignore policy');
    assert.match(scopeUI.element('scope-progress-details').textContent,zh?/已用时 0:09/:/Elapsed 0:09/);
    scopeUI.receive({command:'testResult',reason:dangerous,ignored:false});
    assert.equal(scopeUI.element('test-result').textContent,dangerous);

    const current={filePath,originalContent:dangerous,currentContent:'No newline at end of file',reviewKind:'text'};
    const token={filePath,baselineRevision:'before',currentRevision:'after'};
    const tracker={
        getTrackedChanges:()=>[current],
        getOriginalContent:()=>current.originalContent,
        getChangeBlocks:()=>[],
        getReviewToken:()=>token,
        getOpaqueReviewToken:()=>undefined
    };
    const diff=Object.create(h.load('webviewDiffPanel.ts').WebviewDiffPanel.prototype);
    Object.assign(diff,{filePath,diffTracker:tracker,panel:sharedPanel,extensionUri:{fsPath:'/extension'},
        currentStyle:'split',currentWrap:false,currentExpandAll:false,viewGeneration:0});
    const diffHtml=diff.getHtmlContent();
    assert.ok(diffHtml.includes(zh?'全部撤销':'Reject All'));
    assert.ok(diffHtml.indexOf('id="btn-reject-all"') < diffHtml.indexOf('class="file-navigation"'));
    assert.ok(diffHtml.includes(`id="btn-prev-file" disabled>${zh?'上一份':'Previous'}</button>`));
    assert.ok(diffHtml.includes(`id="btn-next-file" disabled>${zh?'下一份':'Next'}</button>`));
    assert.equal(h.load('l10n.ts').t('↑ Previous'),zh?'↑ 上一处':'↑ Previous');
    assert.equal(h.load('l10n.ts').t('↓ Next'),zh?'↓ 下一处':'↓ Next');
    assert.ok(diffHtml.includes(zh?'编辑当前文本':'Edit current'));
    assert.ok(diffHtml.includes(zh?'双击当前行可原地编辑':'Double-click a current line to edit it here'));
    assert.ok(diffHtml.includes(zh?'原始文本':'Original text'));
    assert.equal(helper.webviewText('Resume editing'),zh?'继续编辑':'Resume editing');
    assert.ok(diffHtml.includes(zh?'在编辑器中继续':'Continue in editor'));
    assert.ok(diffHtml.includes(zh?'放弃草稿':'Discard draft'));
    assert.equal(helper.webviewText('Previous change'),zh?'上一处':'Previous change');
    assert.equal(helper.webviewText('Next change'),zh?'下一处':'Next change');
    assert.equal(diffHtml.includes(dangerous),false,'do not interpolate unescaped file contents');
    const diffUI=diffDOM(diffHtml);
    assert.equal(diffUI.element('btn-keep-all').textContent,zh?'全部保留':'Keep All');
    assert.equal(diffUI.element('btn-keep-all').title,zh?'保留此文件中的全部文本更改':'Accept all text changes in this file');
    assert.equal(diffUI.captured[0][0],dangerous,'round trip exact source text');
    assert.equal(diffUI.captured[0][1],current.currentContent);
    assert.equal(diffUI.shadowLabels.newline.textContent,zh?'文件末尾没有换行符':'No newline at end of file');
    assert.equal(diffUI.shadowLabels.code.textContent,'No newline at end of file');
    assert.equal(diffUI.shadowLabels.unmodified.textContent,zh?'25 行未更改':'25 unmodified lines');
    if(zh) {
        diffUI.shadowLabels.unmodified.textContent='1 unmodified line';
        diffUI.observers[0].callback();
        assert.equal(diffUI.shadowLabels.unmodified.textContent,'1 行未更改');
    }
    current.reviewKind='unknown';
    current.unavailableReason='Directory observation discovered a file without proven creation; before-image is unknown';
    const translated=helper.webviewReason(current.unavailableReason);
    assert.equal(translated===current.unavailableReason,!zh,'real directory observation reason follows locale');
    const expected=(zh?'审阅状态未知：':'Review status unknown: ')+translated;
    const unknownUI=diffDOM(diff.getHtmlContent());
    assert.equal(unknownUI.element('diff-container').children[0].textContent,expected);
    // Live refresh is localized without changing the review kind/token or source bytes.
    diff.sendDataUpdate();
    assert.equal(sent.at(-1).reviewKind,'unknown');
    assert.equal(sent.at(-1).reviewToken.baselineRevision,'before');
    assert.equal(sent.at(-1).oldContents,dangerous);
    diffUI.receive(sent.at(-1));
    assert.equal(diffUI.element('diff-container').children[0].textContent,expected);
    assert.equal(current.unavailableReason,'Directory observation discovered a file without proven creation; before-image is unknown');
});
