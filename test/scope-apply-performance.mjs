/** Production scope Apply benchmark. Real filesystem and tracker/controller,
 * VS Code configuration, events and workspace FS adapter are controlled.
 * Run on Windows as well as Linux for local path-identity measurements. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeFixtureDirectorySync } from './fixture-cleanup.cjs';
import {pathToFileURL} from 'node:url';
import Module,{createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'scope-apply-perf-'));
const root=path.join(temp,'workspace'),storage=path.join(temp,'storage');
fs.mkdirSync(root);fs.mkdirSync(storage);
const cell=process.argv[2]??'normal';
const fileCount=50,includeCount=cell==='many-rules'?40:0;
const noiseCount=cell==='excluded-tree'?2_000:0;
const files=[];
for(let i=0;i<fileCount;i++){
    const file=path.join(root,'text-'+Math.floor(i/10),'chapter-'+i+'.tex');
    fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'A chapter on filters.\n');files.push(file);
}
for(let i=0;i<noiseCount;i++){
    const file=path.join(root,'generated','case-'+Math.floor(i/50),'artifact-'+i+'.bin');
    fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,Buffer.from([0,1,2]));
}
const settings={monitoringScope:'rules',watchInclude:[],watchExclude:[{scope:'all',pattern:'/generated/'}]};
let scopeConfig=false;
class Emitter{listeners=new Set();event=listener=>{this.listeners.add(listener);return{dispose:()=>this.listeners.delete(listener)}};fire(value){for(const listener of this.listeners)listener(value);}dispose(){this.listeners.clear();}}
const noop=()=>({dispose(){}});
class Uri {
    constructor(file){this.fsPath=path.resolve(file);this.path=this.fsPath.replace(/\\/g,'/');this.scheme='file';}
    static file(file){return new Uri(file);}static joinPath(uri,...parts){return new Uri(path.join(uri.fsPath,...parts));}
    toString(){return pathToFileURL(this.fsPath).toString();}
}
const folder={uri:Uri.file(root),name:'performance'};
const configEvent=new Emitter();
const vscode={
    env:{language:'en'},extensions:{all:[]},EventEmitter:Emitter,Uri,
    ConfigurationTarget:{Global:1,Workspace:2,WorkspaceFolder:3},
    FileType:{File:1,Directory:2,SymbolicLink:64},FilePermission:{Readonly:1},
    RelativePattern:class{constructor(base,pattern){Object.assign(this,{base,pattern});}},
    workspace:{
        isTrusted:true,textDocuments:[],workspaceFolders:[folder],
        getWorkspaceFolder:uri=>{const rel=path.relative(root,uri.fsPath);return rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel)?undefined:folder;},
        getConfiguration:()=>({
            get:(key,fallback)=>scopeConfig&&key in settings?settings[key]:fallback,
            inspect:key=>({workspaceValue:scopeConfig?settings[key]:undefined}),
            update:async(key,value)=>{settings[key]=value;configEvent.fire({affectsConfiguration:name=>name==='diffTracker.'+key});}
        }),
        onDidChangeTextDocument:noop,onDidOpenTextDocument:noop,onWillSaveTextDocument:noop,
        onDidSaveTextDocument:noop,onDidCreateFiles:noop,onDidChangeWorkspaceFolders:noop,
        onDidChangeConfiguration:configEvent.event,
        findFiles:async pattern=>pattern.pattern==='**/*'?files.map(Uri.file):[],
        createFileSystemWatcher:()=>({onDidChange:noop,onDidCreate:noop,onDidDelete:noop,dispose(){}}),
        fs:{
            isWritableFileSystem:()=>true,
            async stat(uri){const stat=await fs.promises.stat(uri.fsPath);return{type:stat.isDirectory()?2:1,size:stat.size,mtime:stat.mtimeMs};},
            readFile:uri=>fs.promises.readFile(uri.fsPath),
            writeFile:(uri,bytes)=>fs.promises.writeFile(uri.fsPath,bytes),
            createDirectory:uri=>fs.promises.mkdir(uri.fsPath,{recursive:true}),
            rename:(source,target)=>fs.promises.rename(source.fsPath,target.fsPath),
            copy:(source,target)=>fs.promises.copyFile(source.fsPath,target.fsPath),
            delete:uri=>fs.promises.unlink(uri.fsPath)
        }
    },
    window:{showWarningMessage:async()=>undefined,showErrorMessage:async()=>undefined,visibleTextEditors:[]}
};
const originalLoad=Module._load;Module._load=function(id,...args){return id==='vscode'?vscode:originalLoad.call(this,id,...args);};
let DiffTracker,MonitoringScopeController;
try{({DiffTracker}=require('../out/diffTracker.js'));({MonitoringScopeController}=require('../out/monitoringScopeController.js'));}
finally{Module._load=originalLoad;}
const tracker=new DiffTracker(Uri.file(storage));
let controller;
const metrics={};
const timeMethod=(object,name,async=false)=>{
    const method=object[name]?.bind(object);
    if(!method)return;
    const bucket=metrics[name]??={calls:0,ms:0};
    object[name]=async?async(...args)=>{
        bucket.calls++;const start=performance.now();try{return await method(...args);}finally{bucket.ms+=performance.now()-start;}
    }:(...args)=>{
        bucket.calls++;const start=performance.now();try{return method(...args);}finally{bucket.ms+=performance.now()-start;}
    };
};
const reset=()=>Object.values(metrics).forEach(v=>{v.calls=0;v.ms=0;});
try{
    tracker.startRecording();
    const deadline=Date.now()+30_000;
    while(tracker.getBaselineState()!=='ready'&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(tracker.getBaselineState(),'ready');
    scopeConfig=true;
    const state=new Map();
    controller=new MonitoringScopeController({workspaceState:{get:key=>state.get(key),update:async(key,value)=>state.set(key,value)}},tracker);
    const initial=await controller.saveAndApplyScope({mode:'rules',includes:[],excludes:settings.watchExclude},async()=>true);
    assert.equal(initial.status,'applied',JSON.stringify(initial));
    // Pending reviews are realistic input to the affected-review safety guard.
    for(const file of files){fs.appendFileSync(file,'Updated paragraph.\n');await tracker.readFileAndUpdate(file,Uri.file(file));}
    assert.equal(tracker.getTrackedChanges().length,fileCount);
    await tracker.flushPendingPersistence();
    for(const name of ['preflightConfiguredMonitoringScope','drainDeferredScopeApplyEvents','refreshIgnoreMatchers',
        'loadIgnoreMatchers','readConfiguredIgnoreMatcher','installSupplementalCoverageTargets','captureConfiguredIncludeBaselines',
        'captureConfiguredExpansionBaselines','enumerateConfiguredCandidateFiles','flushPersistState','commitPreparedScopePersistence',
        'readCurrentFileState'])timeMethod(tracker,name,true);
    for(const name of ['getExplicitlyExcludedPendingReviewPaths','getExplicitlyExcludedReviewRevision'])timeMethod(tracker,name);
    for(const name of ['getRequestedScope','getWorkspaceRoots','getRequestVersion'])timeMethod(controller,name);
    const target={mode:'rules',includes:files.slice(0,includeCount).map(file=>({scope:'all',path:path.relative(root,file).replace(/\\/g,'/')})),
        excludes:[...settings.watchExclude,{scope:'all',pattern:'**/*.tmp'}]};
    // Exact saved-request entry used by the Manage panel.
    Object.assign(settings,{watchInclude:target.includes,watchExclude:target.excludes});
    controller.reconcileRequestedScope();reset();
    const start=performance.now();
    const outcome=await controller.saveAndApplyScope(controller.getRequestedRawScope(),async()=>true);
    const elapsed=performance.now()-start;
    assert.equal(outcome.status,'applied',JSON.stringify(outcome));
    assert.equal(tracker.getTrackedChanges().length,fileCount,'no pending review lost');
    const receipt=controller.getStatus().operationProgress?.last;
    console.log(JSON.stringify({cell,platform:process.platform,fileCount,includeCount,noiseCount,
        elapsedMs:Math.round(elapsed),receipt,metrics:Object.fromEntries(Object.entries(metrics).map(([k,v])=>[k,{calls:v.calls,ms:Math.round(v.ms*10)/10}]))},null,2));
} finally {
    controller?.dispose();
    await tracker.dispose();
    removeFixtureDirectorySync(temp);
}
