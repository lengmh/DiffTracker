import { englishL10n } from './english-l10n-fixture.mjs';
import { registerEmptyWindowGit } from './empty-window-git.mjs';
import { registerLargeFileReminders } from './large-file-reminders.mjs';
import { symlinkSkipReason } from './symlink-probe.cjs';
import { removeFixtureDirectorySync } from './fixture-cleanup.cjs';
import { registerIssue41SelectedOpaque } from './issue41-selected-opaque.mjs';
import { registerIssue41GitResume } from './issue41-git-resume.mjs';
import { registerIssue41AckRecovery } from './issue41-ack-recovery.mjs';
import { registerKeepCountSnapshot } from './keep-count-snapshot.mjs';
import { registerCrossBranchKeep } from './cross-branch-keep.mjs';
import { registerArchivedGitReview } from './archived-git-review.mjs';
import { registerPR12BoundedInvariants } from './pr12-bounded-invariants.mjs';
import { registerNativeReviewInvariants } from './native-review-invariants.mjs';
import { registerPR11ReviewRegressions } from './pr11-review-regressions.mjs';
import { registerStoppedReviewFreeze } from './stopped-review-freeze.mjs';
import { registerStoppedReviewActions } from './stopped-review-actions.mjs';
/** Production regression tests. Only the VS Code API boundary is faked.
 * No diff, existence, acceptance or recovery algorithm is copied into this test.
 * DT_SOURCE may point at an archived baseline source for red/green comparison.
 */
import { registerOpaqueBaselineInvariants } from './opaque-baseline-invariants.mjs';
import { registerStateSchemaCompatibility } from './state-schema-compatibility.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'difftracker-safety-'));
// The first tracker is constructed before its test creates any files. Give the
// real case-sensitivity probe a name to inspect even when running one test.
fs.mkdirSync(path.join(root, 'case-probe'));
const faults = new Map();
const barriers = new Map();
function deferred() { let resolve; const promise=new Promise(r=>{resolve=r;}); return {promise,resolve}; }
function pause(p, operation, matches) {
    const entered = deferred(), release = deferred();
    barriers.set(`${p}:${operation}`, { entered, release, matches });
    return { entered: entered.promise, release: release.resolve };
}
async function boundary(p, operation, bytes) {
    const key = `${p}:${operation}`, barrier = barriers.get(key);
    if (!barrier || (barrier.matches && !barrier.matches(bytes))) { return; }
    barriers.delete(key);
    barrier.entered.resolve();
    await barrier.release.promise;
}
const policyNativeOpen=fs.promises.open;
fs.promises.open=async(target,...args)=>{
    const handle=await policyNativeOpen(target,...args);
    if(path.basename(String(target))==='.gitignore'||String(target).endsWith(path.join('.git','info','exclude'))){
        const read=handle.read.bind(handle);
        handle.read=async(...readArgs)=>{fault(String(target),'read');const result=await read(...readArgs);await boundary(String(target),'read');return result;};
    }
    return handle;
};
const policyNativeOpendir=fs.promises.opendir;
fs.promises.opendir=async(...args)=>{await boundary(root,'ignoreScan');return policyNativeOpendir(...args);};
let automationOnly=false;
let watchExclude=[];
let listedFiles=[];
let listedIgnores=[];
let vscodeExcludes={};
// Mixed-resource fixtures exercise both text and opaque paths intentionally.
// The default-policy cases below use the extension's unconfigured fallback.
let mixedResourceFixture = true;
let workspaceChanged;
let configurationChanged;
let workspaceFilesCreated;
const docs = [];
const watcherInstances = [];
const counters = { apply: 0, save: 0, write: 0 };
const nativeDirectoryWatchers = [];
const nativeWriteFileSync = fs.writeFileSync.bind(fs);
const policyArtifacts = new Set();
fs.writeFileSync = function(target,...args) {
    const resolved=path.resolve(String(target));
    if(path.basename(resolved)==='.gitignore' ||
        resolved.endsWith(path.join('.git','info','exclude'))) {
        policyArtifacts.add(resolved);
    }
    return nativeWriteFileSync(target,...args);
};
const clearPriorPolicyArtifacts=()=>{
    for(const policy of policyArtifacts) fs.rmSync(policy,{force:true});
    policyArtifacts.clear();
};

const nativeWatch = fs.watch;
fs.watch = (directory, options, listener) => {
    fault(root, 'watcher');
    const actual = process.env.DT_REAL_DIRECTORY_WATCH ? nativeWatch(directory, options, listener) : undefined;
    const watcher = {directory, listener, active:true, close(){this.active=false;actual?.close();}, on(event,handler){this[event]=handler;actual?.on(event,handler);return this;}};
    nativeDirectoryWatchers.push(watcher);return watcher;
};
const nativeLink = fs.promises.link;
fs.promises.link = async (source, destination) => {
    await boundary(destination,'publish');fault(destination,'publish');
    await nativeLink(source,destination);
    await boundary(destination,'afterPublish');
};
const noopEvent = () => ({ dispose() {} });
function createWatcher(pattern) {
    fault(root,'watcher');
    const handlers = { change: [], create: [], delete: [] };
    const watcher = {
        active: true, pattern,
        onDidChange(handler) { handlers.change.push(handler); return { dispose() {} }; },
        onDidCreate(handler) { handlers.create.push(handler); return { dispose() {} }; },
        onDidDelete(handler) { handlers.delete.push(handler); return { dispose() {} }; },
        emit(kind, uri) { if(this.active) for(const handler of handlers[kind]) handler(uri); },
        dispose() { this.active=false; }
    };
    watcherInstances.push(watcher);
    return watcher;
}
function emitWatcher(kind, uri) { for(const watcher of watcherInstances) watcher.emit(kind,uri); }
async function waitUntil(predicate, timeoutMs=1000) {
    const deadline=Date.now()+timeoutMs;
    while(!predicate()) { if(Date.now()>=deadline) throw new Error('Timed out waiting for test condition'); await new Promise(resolve=>setTimeout(resolve,5)); }
}
class Emitter {
    listeners = new Set();
    event = listener => {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
    };
    fire(value) { for (const listener of [...this.listeners]) listener(value); }
    dispose() { this.listeners.clear(); }
}
class Uri {
    constructor(p) { this.fsPath = p; this.path = p; this.scheme = 'file'; }
    static file(p) { return new Uri(p); }
    static joinPath(uri, ...parts) { return new Uri(path.join(uri.fsPath, ...parts)); }
    toString() { return `file://${this.fsPath}`; }
}
class Position { constructor(line, character) { this.line = line; this.character = character; } }
class Range {
    constructor(a,b,c,d) {
        this.start = typeof a === 'number' ? new Position(a,b) : a;
        this.end = typeof a === 'number' ? new Position(c,d) : b;
    }
}
class WorkspaceEdit {
    ops = [];
    replace(uri, range, text) { this.ops.push({ type:'replace', uri, range, text }); }
    createFile(uri, options) {
        if (options && Object.prototype.hasOwnProperty.call(options,'contents')) {
            throw new Error('VS Code 1.80 WorkspaceEdit.createFile does not support contents');
        }
        this.ops.push({ type:'create', uri, options });
    }
    deleteFile(uri, options) { this.ops.push({ type:'delete', uri, options }); }
    insert(uri, position, text) { this.ops.push({ type:'replace', uri, text }); }
}
const error = (code) => Object.assign(new Error(code), { code });
function fault(p, operation) {
    const value = faults.get(p)?.[operation];
    if (value instanceof Error) throw value;
    return value;
}
function document(p) {
    let doc = docs.find(d => d.uri.fsPath === p);
    if (doc) return doc;
    fault(p, 'open');
    const text = fs.readFileSync(p, 'utf8');
    doc = {
        uri: Uri.file(p), text, isDirty: false, version: 1, eol: text.includes('\r\n') ? 2 : 1,
        getText() { return this.text; },
        get lineCount() { return this.text.split('\n').length; },
        lineAt(i) {
            const lines = this.text.split('\n');
            const end = i + 1 < lines.length ? new Position(i+1,0) : new Position(i,lines[i].length);
            return { text: lines[i], range: new Range(i,0,i,lines[i].length), rangeIncludingLineBreak:new Range(new Position(i,0),end) };
        },
        async save() {
            if (!this.isDirty) {
                await boundary(p, 'cleanSave');
                return !fault(p, 'sessionReadonly');
            }
            counters.save++;
            await boundary(p,'save');
            if (fault(p,'save') === false) return false;
            fs.writeFileSync(p,this.text); this.isDirty = false; return true;
        }
    };
    docs.push(doc); return doc;
}
const vscode = {
    version: '1.80.2',
    extensions: { all: [] },
    EventEmitter: Emitter, Uri, Range, Position, WorkspaceEdit,
    ConfigurationTarget: { Global:1, Workspace:2, WorkspaceFolder:3 },
    RelativePattern:class {
        constructor(base,pattern){
            if (base instanceof Uri) throw new Error('VS Code 1.80 RelativePattern does not accept Uri');
            Object.assign(this,{base,pattern});
        }
    },
    FileType: { File:1, Directory:2, SymbolicLink:64 },
    FilePermission: { Readonly: 1 },
    EndOfLine: { LF: 1, CRLF: 2 },
    FileSystemError: { FileNotFound:()=>error('FileNotFound'), NoPermissions:()=>error('NoPermissions') },
    ViewColumn: { Beside: -2 },
    window: {
        showWarningMessage:async()=>undefined, showErrorMessage:async()=>undefined,
        visibleTextEditors: [],
        async showTextDocument(doc) {
            await boundary(doc.uri.fsPath, 'show');
            return {
                document: doc,
                async edit(change) {
                    const edit = new WorkspaceEdit();
                    change({ replace: (range, text) => edit.replace(doc.uri, range, text) });
                    // A session-readonly editor can acknowledge an edit without changing its model.
                    if (fault(doc.uri.fsPath, 'sessionReadonly')) { return true; }
                    return vscode.workspace.applyEdit(edit);
                }
            };
        }
    },
    workspace: {
        isTrusted: true,
        textDocuments: docs,
        workspaceFolders:[{ uri:Uri.file(root), name:'test' }],
        getWorkspaceFolder:uri => {
            // Native path.relative preserves Windows case-insensitive membership.
            const relative=path.relative(root,uri.fsPath);
            return relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
                ? { uri:Uri.file(root), name:'test' } : undefined;
        },
        getConfiguration:()=>({ get:(key, fallback)=>key==='onlyTrackAutomatedChanges'?automationOnly:key==='watchExclude'?watchExclude:
            key in vscodeExcludes?vscodeExcludes[key]:key==='onlyRecordReviewableText' && mixedResourceFixture?false:fallback }),
        onDidChangeTextDocument:noopEvent, onDidOpenTextDocument:noopEvent,
        onWillSaveTextDocument:noopEvent, onDidSaveTextDocument:noopEvent,
        onDidCreateFiles:handler=>{workspaceFilesCreated=handler;return {dispose(){}};},
        onDidChangeConfiguration:handler=>{configurationChanged=handler;return {dispose(){}};},
        onDidChangeWorkspaceFolders:handler=>{workspaceChanged=handler;return {dispose(){}};},
        findFiles:async pattern=>{if(pattern.pattern!=='**/*') await boundary(root,'ignoreScan');return pattern.pattern==='**/*'?listedFiles:pattern.pattern==='**/.gitignore'?listedIgnores:[];},
        createFileSystemWatcher:createWatcher,
        async openTextDocument(uri) { await boundary(uri.fsPath,'open'); return document(uri.fsPath); },
        async applyEdit(edit) {
            counters.apply++;
            // Keep the compatibility seam conservative: resource creation and
            // document text edits must also work on hosts/providers that reject a
            // mixed WorkspaceEdit even though each operation is supported alone.
            if (edit.ops.some(op=>op.type==='create') && edit.ops.some(op=>op.type==='replace')) return false;
            for (const op of edit.ops) {
                await boundary(op.uri.fsPath,'apply');
                if (fault(op.uri.fsPath,'apply') === false) return false;
            }
            for (const op of edit.ops) {
                const p=op.uri.fsPath;
                if (op.type==='delete') fs.rmSync(p,{force:!!op.options?.ignoreIfNotExists});
                else if (op.type==='create') { fs.mkdirSync(path.dirname(p),{recursive:true}); fs.writeFileSync(p,op.options?.contents??''); }
                else { const doc=document(p); doc.text=op.text; doc.isDirty=true; doc.version++; }
            }
            for(const op of edit.ops) if(fault(op.uri.fsPath,'afterApply')===false) return false;
            return true;
        },
        fs: {
            isWritableFileSystem: scheme => scheme === 'file',
            async stat(uri) { await boundary(uri.fsPath,'stat'); fault(uri.fsPath,'stat'); const stat=fs.statSync(uri.fsPath); return {type:stat.isDirectory()?2:1,permissions:fault(uri.fsPath,'permissions'),size:fault(uri.fsPath,'size')??stat.size,mtime:fault(uri.fsPath,'mtime')??stat.mtimeMs}; },
            async readFile(uri) { fault(uri.fsPath,'read'); const bytes=new Uint8Array(fs.readFileSync(uri.fsPath)); await boundary(uri.fsPath,'read'); return bytes; },
            async writeFile(uri, bytes) { counters.write++; fault(uri.fsPath,'write'); await boundary(uri.fsPath,'write',bytes); fs.writeFileSync(uri.fsPath,bytes); },
            async createDirectory(uri) { fs.mkdirSync(uri.fsPath,{recursive:true}); },
            async delete(uri) { await boundary(uri.fsPath,'delete'); fault(uri.fsPath,'delete'); fs.rmSync(uri.fsPath); await boundary(uri.fsPath,'afterDelete'); },
            async rename(source, target, options) {
                await boundary(source.fsPath,'rename');
                fault(source.fsPath,'rename');
                if (options?.overwrite) fs.rmSync(target.fsPath,{force:true});
                fs.renameSync(source.fsPath,target.fsPath);
            },
            async copy(source, target, options) {
                await boundary(source.fsPath,'copy');
                fault(source.fsPath,'copy');
                if (!options?.overwrite && fs.existsSync(target.fsPath)) throw error('FileExists');
                fs.copyFileSync(source.fsPath,target.fsPath);
            }
        }
    }
};
const originalLoad = Module._load;
Module._load = function(id,...args) { return id==='vscode' ? vscode : originalLoad.call(this,id,...args); };
let DiffTracker;
try {
    if (process.env.DT_SOURCE) {
        const ts=require('typescript');
        const source=fs.readFileSync(process.env.DT_SOURCE,'utf8');
        const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true}}).outputText;
        const mod=new Module(path.resolve('out/baseline-diffTracker.js'));
        mod.filename=mod.id;
        mod.paths=Module._nodeModulePaths(path.resolve('out'));
        mod._compile(code,mod.id); DiffTracker=mod.exports.DiffTracker;
    } else ({DiffTracker}=require('../out/diffTracker.js'));
} finally { Module._load=originalLoad; }
// Preserve the modeled read failure/completion boundary around the real local
// bounded reader; do not replace its byte-limit or descriptor implementation.
const realBoundedFileRead = DiffTracker.prototype.readLocalFileBytesBounded;
if (realBoundedFileRead) {
    DiffTracker.prototype.readLocalFileBytesBounded = async function(uri, maxBytes) {
        fault(uri.fsPath, 'read');
        const bytes = await realBoundedFileRead.call(this, uri, maxBytes);
        await boundary(uri.fsPath, 'read');
        return bytes;
    };
}
const tests=[];
function test(name,run) { tests.push({name,run}); }
class SymlinkUnavailable extends Error {}
function requireSymlink(target, probe, type) {
    const reason = symlinkSkipReason(target, probe, type);
    if (reason) { throw new SymlinkUnavailable(reason); }
}
function requireWindowsSymlink(target, linkPath, type) {
    if (process.platform === 'win32') {
        requireSymlink(target, `${linkPath}.symlink-probe`, type);
    }
}
const succeeded = r => r===true || r?.status==='success';
let tracker;
let index=0;
function file(name='sample.m') { return path.join(root,`${index++}-${name}`); }
function seed(p,baseline,current=baseline,exists=true) {
    tracker.fileSnapshots.set(p,baseline);
    if(exists) tracker.baselineExistingFiles.add(p);
    fs.writeFileSync(p,current);
}
async function scan(p) { await tracker.readFileAndUpdate(p,Uri.file(p)); }
function pending(p) { return tracker.getTrackedChanges().find(c=>c.filePath===p); }
function subtreeGap(p) { return tracker.coverageGaps.get(path.resolve(p))?.subtree; }
function disk(p) { return fs.readFileSync(p,'utf8'); }

test('DT-02 nonempty → empty Keep → write → Revert preserves existing empty file',async()=>{
    const p=file(); seed(p,'old\n',''); await scan(p);
    assert.equal(pending(p)?.isDeleted,false);
    assert.ok(succeeded(await tracker.keepAllChangesInFile(p)));
    assert.ok(tracker.baselineExistingFiles.has(p));
    fs.writeFileSync(p,'next\n'); await scan(p);
    assert.ok(succeeded(await tracker.revertFile(p))); assert.equal(disk(p),''); assert.equal(pending(p),undefined);
});
test('DT-02 empty new file remains pending until manual deletion',async()=>{
    const p=file(); fs.writeFileSync(p,''); await tracker.onExternalFileCreated(Uri.file(p));
    assert.ok(pending(p)); assert.equal(pending(p).isDeleted,false);
    assert.equal((await tracker.revertFile(p)).status,'conflict');assert.equal(disk(p),'');assert.ok(pending(p));
    fs.unlinkSync(p);await tracker.onExternalFileDeleted(Uri.file(p));assert.equal(pending(p),undefined);
});
test('DT-02 deleting baseline empty file has pending and Revert recreates it',async()=>{
    const p=file(); seed(p,''); fs.unlinkSync(p); await tracker.onExternalFileDeleted(Uri.file(p));
    assert.equal(pending(p)?.isDeleted,true); assert.ok(succeeded(await tracker.revertFile(p))); assert.equal(disk(p),'');
});
test('DT-02 unaccepted new file Revert preserves content and dispatches no edit',async()=>{
    const p=file(); fs.writeFileSync(p,'new\n'); await tracker.onExternalFileCreated(Uri.file(p));
    const before=counters.apply;assert.equal((await tracker.revertFile(p)).status,'conflict');assert.equal(disk(p),'new\n');assert.equal(counters.apply,before);assert.ok(pending(p));
});
test('DT-02 VS Code create event repairs a change-first new text file',async()=>{
    const p=file('workspace-created.txt');fs.writeFileSync(p,'new text');
    await tracker.onExternalFileChanged(Uri.file(p));await waitUntil(()=>!!pending(p)?.unavailableReason);
    workspaceFilesCreated({files:[Uri.file(p)]});
    await waitUntil(()=>!!pending(p)&&pending(p).unavailableReason===undefined);
    assert.equal(tracker.getOriginalContent(p),'');assert.equal(tracker.baselineExistingFiles.has(p),false);
    assert.ok(succeeded(await tracker.keepAllChangesInFile(p)));
});
for(const activity of ['settles-after-read','continues-through-read','superseded-creation'])
test(`PR60 lifecycle creation reconciles unstable first snapshot once (${activity})`,async()=>{
    const p=file('creation-release.txt'),open=fs.promises.open;
    let publication;
    if(activity==='superseded-creation'){
        const storage=file('creation-superseded-storage');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
        publication=pause(path.join(storage,'session-state.tmp.json'),'write');
    }
    // VS Code metadata may expose a coarse mtime. Size changes make ongoing
    // writes observable without relying on the platform clock's resolution.
    fs.writeFileSync(p,'');faults.set(p,{mtime:1});let opens=0;
    fs.promises.open=async(target,...args)=>{
        const handle=await open(target,...args);
        if(String(target)===p){
            const pass=++opens,read=handle.read.bind(handle);let changed=false;
            handle.read=async(...input)=>{
                const result=await read(...input);
                if(!changed&&(pass===1||activity==='continues-through-read')){
                    changed=true;fs.writeFileSync(p,`settled creation text ${pass}${'!'.repeat(pass-1)}`);
                }
                return result;
            };
        }
        return handle;
    };
    const creating=tracker.onExternalFileCreatedEvent(Uri.file(p));
    try{
        if(publication){
            await publication.entered;await tracker.onExternalFileCreatedEvent(Uri.file(p));
            assert.equal(pending(p)?.reviewKind,'text');assert.equal(pending(p)?.currentContent,'settled creation text 1');
        }
    }finally{try{publication?.release();await creating;}finally{fs.promises.open=open;}}
    assert.equal(tracker.getOriginalContent(p),'');assert.equal(tracker.baselineExistingFiles.has(p),false);
    assert.ok(opens<=(publication?3:2),'creation recovery must remain bounded without an extra notification');
    if(activity!=='continues-through-read'){
        assert.equal(pending(p)?.reviewKind,'text');assert.equal(pending(p)?.unavailableReason,undefined);
        assert.equal(pending(p)?.currentContent,'settled creation text 1');assert.ok(tracker.getReviewToken(p));
    }else{assert.equal(pending(p)?.reviewKind,'unknown');assert.ok(pending(p)?.unavailableReason);}
});
test('PR60 lifecycle creation rechecks a stable snapshot after publication',async()=>{
    const p=file('creation-release-stable.txt'),storage=file('creation-release-storage');
    tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();fs.writeFileSync(p,'');
    const gate=pause(path.join(storage,'session-state.tmp.json'),'write');
    const creating=tracker.onExternalFileCreated(Uri.file(p));
    try{await gate.entered;fs.writeFileSync(p,'text written during publication');}finally{gate.release();await creating;}
    assert.equal(tracker.getOriginalContent(p),'');assert.equal(tracker.baselineExistingFiles.has(p),false);
    assert.equal(pending(p)?.currentContent,'text written during publication');assert.ok(tracker.getReviewToken(p));
});
test('S1 change-first binary addition stays unknown until create provenance upgrades it to opaque',async()=>{
    const p=file('change-first-image.png');fs.writeFileSync(p,Buffer.from([0x89,0x50,0x4e,0x47,0x00,0x01]));
    await tracker.onExternalFileChanged(Uri.file(p));
    await waitUntil(()=>pending(p)?.reviewKind==='unknown',2000);
    assert.ok(tracker.unresolvedBaselineFiles.has(p));
    assert.equal(tracker.getReviewToken(p),undefined);
    assert.equal(tracker.fileSnapshots.has(p),false);

    await tracker.onExternalFileCreated(Uri.file(p));
    await waitUntil(()=>pending(p)?.reviewKind==='opaque',2000);
    assert.equal(tracker.getOriginalContent(p),'');
    assert.equal(tracker.baselineExistingFiles.has(p),false);
    assert.equal(tracker.unresolvedBaselineFiles.has(p),false);
    assert.equal(pending(p)?.baselineExists,false);
    assert.equal(pending(p)?.currentExists,true);
    assert.equal(tracker.getReviewToken(p),undefined);
});
test('S1 newly created binary files remain visible as read-only opaque review',async()=>{
    const p=file('image.png');fs.writeFileSync(p,Buffer.from([0x89,0x50,0x4e,0x47,0x00,0x01]));
    await tracker.onExternalFileCreated(Uri.file(p));
    const change=pending(p);
    assert.equal(change?.reviewKind,'opaque');
    assert.equal(change?.baselineExists,false);
    assert.equal(change?.currentExists,true);
    assert.equal(change?.currentSize,6);
    assert.match(change?.currentFingerprint ?? '',/^[a-f0-9]{64}$/);
    assert.equal(change?.unavailableReason,undefined);
    assert.equal(tracker.getReviewToken(p),undefined);
    assert.equal(tracker.getOriginalContent(p),'');
    assert.equal(tracker.baselineExistingFiles.has(p),false);
});
test('S1 text-to-opaque review fingerprints both existing identities',async()=>{
    const p=file('text-to-opaque.bin'),baseline='baseline text\r\n';
    seed(p,baseline,baseline);
    const current=Buffer.from([0x41,0x00,0x42,0x43]);
    fs.writeFileSync(p,current);await scan(p);
    const change=pending(p);
    assert.equal(change?.reviewKind,'opaque');
    assert.equal(change?.baselineExists,true);
    assert.equal(change?.currentExists,true);
    assert.equal(change?.baselineFingerprint,createHash('sha256').update(baseline,'utf8').digest('hex'));
    assert.equal(change?.currentFingerprint,createHash('sha256').update(current).digest('hex'));
});
test('S1 opaque-to-text review fingerprints both existing identities',async()=>{
    const p=file('opaque-to-text.dat');
    const baseline=Buffer.from([0xef,0xbb,0xbf,0x61]);
    fs.writeFileSync(p,baseline);listedFiles=[Uri.file(p)];
    assert.equal(await tracker.resetBaselineToCurrentState(),true);
    const accepted=tracker.opaqueBaselineFiles.get(p);assert.ok(accepted?.fingerprint);
    const current='ordinary text after opaque baseline\n';
    fs.writeFileSync(p,current);await scan(p);
    const change=pending(p);
    assert.equal(change?.reviewKind,'opaque');
    assert.equal(change?.baselineExists,true);
    assert.equal(change?.currentExists,true);
    assert.equal(change?.baselineFingerprint,createHash('sha256').update(baseline).digest('hex'));
    assert.equal(change?.baselineFingerprint,accepted.fingerprint);
    assert.equal(change?.currentFingerprint,createHash('sha256').update(current,'utf8').digest('hex'));
});
test('S2 Acknowledge accepts a reliable binary identity without writing workspace bytes or creating Undo',async()=>{
    const p=file('ack-binary.png'),storage=file('storage'),bytes=Buffer.from([0x89,0x50,0x4e,0x47,0,1,2]);
    fs.writeFileSync(p,bytes);await tracker.onExternalFileCreated(Uri.file(p));tracker.storageUri=Uri.file(storage);
    const token=tracker.getOpaqueReviewToken(p);assert.ok(token);
    const before={...counters},history=tracker.revertHistory.length;
    const result=await tracker.acknowledgeOpaqueChange(p,token);
    assert.equal(result.status,'success',result.reason);assert.deepEqual(fs.readFileSync(p),bytes);
    assert.equal(counters.apply,before.apply);assert.equal(counters.save,before.save);
    assert.ok(counters.write>before.write,'Acknowledge must durably persist session state');
    assert.equal(tracker.revertHistory.length,history);
    assert.equal(pending(p),undefined);assert.equal(tracker.opaqueBaselineFiles.get(p)?.fingerprint,createHash('sha256').update(bytes).digest('hex'));
    assert.equal(await tracker.flushPendingPersistence(),true);await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(pending(p),undefined);
});
test('S2 Acknowledge notifies baseline-backed original views when text baseline becomes opaque',async()=>{
    const p=file('ack-text-to-opaque-view.bin'),storage=file('storage'),baseline='old text baseline';
    seed(p,baseline,baseline);tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    fs.writeFileSync(p,Buffer.from([0x41,0x00,0x42]));await scan(p);
    assert.equal(pending(p)?.reviewKind,'opaque');
    const events=[];tracker._onDidTrackChanges.fire=event=>events.push(event);
    const result=await tracker.acknowledgeOpaqueChange(p);
    assert.equal(result.status,'success',result.reason);
    assert.equal(tracker.getOriginalContent(p),undefined);
    assert.ok(tracker.opaqueBaselineFiles.has(p));
    assert.ok(events.some(event=>event.baselineChanged&&event.changedFiles.includes(p)),
        'Acknowledge must invalidate existing original-content views for the accepted baseline');
});
test('S2 Acknowledge deletion advances an opaque baseline to known absence without deleting anything',async()=>{
    const p=file('ack-deleted-opaque.dat'),bytes=Buffer.from([0xef,0xbb,0xbf,0x61]);
    fs.writeFileSync(p,bytes);listedFiles=[Uri.file(p)];assert.equal(await tracker.resetBaselineToCurrentState(),true);
    fs.unlinkSync(p);await tracker.onExternalFileDeleted(Uri.file(p));assert.equal(pending(p)?.reviewKind,'opaque');
    const result=await tracker.acknowledgeOpaqueChange(p);assert.equal(result.status,'success',result.reason);
    assert.equal(fs.existsSync(p),false);assert.equal(tracker.opaqueBaselineFiles.has(p),false);
    assert.equal(tracker.getOriginalContent(p),'');assert.equal(tracker.baselineExistingFiles.has(p),false);assert.equal(pending(p),undefined);
});
test('S2 Acknowledge opaque-to-text promotes current UTF-8 text to a text baseline',async()=>{
    const p=file('ack-opaque-to-text.dat'),bytes=Buffer.from([0xef,0xbb,0xbf,0x61]);
    fs.writeFileSync(p,bytes);listedFiles=[Uri.file(p)];assert.equal(await tracker.resetBaselineToCurrentState(),true);
    fs.writeFileSync(p,'accepted text\n');await scan(p);assert.equal(pending(p)?.reviewKind,'opaque');
    assert.equal((await tracker.acknowledgeOpaqueChange(p)).status,'success');
    assert.equal(tracker.getOriginalContent(p),'accepted text\n');assert.equal(tracker.baselineExistingFiles.has(p),true);
    fs.writeFileSync(p,'later text\n');await scan(p);assert.equal(pending(p)?.reviewKind,'text');
});
test('S2 stale opaque token cannot acknowledge a newer binary identity',async()=>{
    const p=file('ack-stale.bin');fs.writeFileSync(p,Buffer.from([0,1,2]));await tracker.onExternalFileCreated(Uri.file(p));
    const token=tracker.getOpaqueReviewToken(p);assert.ok(token);
    fs.writeFileSync(p,Buffer.from([0,9,8]));await scan(p);
    const before=tracker.opaqueBaselineFiles.get(p);
    const result=await tracker.acknowledgeOpaqueChange(p,token);
    assert.equal(result.status,'conflict');assert.equal(tracker.opaqueBaselineFiles.get(p),before);assert.ok(pending(p));
});
test('S2 Acknowledge rolls back when the reviewed opaque identity changes during persistence',async()=>{
    const p=file('ack-race.bin'),storage=file('storage');seed(p,'baseline','baseline');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    fs.writeFileSync(p,Buffer.from([0,1,2]));await scan(p);const token=tracker.getOpaqueReviewToken(p);assert.ok(token);
    const temp=path.join(storage,'session-state.tmp.json'),gate=pause(temp,'write');
    const op=tracker.acknowledgeOpaqueChange(p,token);await gate.entered;
    fs.writeFileSync(p,Buffer.from([0,9,8]));await tracker.readFileAndUpdate(p,Uri.file(p));
    assert.notEqual(tracker.getOpaqueReviewToken(p)?.reviewRevision,token.reviewRevision);
    gate.release();const result=await op;
    assert.equal(result.status,'failed');assert.equal(tracker.getOriginalContent(p),'baseline');
    assert.equal(pending(p)?.reviewKind,'opaque');
    assert.equal(pending(p)?.currentFingerprint,createHash('sha256').update(Buffer.from([0,9,8])).digest('hex'));
});
test('S2 failed Acknowledge persistence rolls back the prior baseline and keeps review pending',async()=>{
    const p=file('ack-persist.bin'),storage=file('storage');seed(p,'text baseline','text baseline');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    fs.writeFileSync(p,Buffer.from([0,1,2,3]));await scan(p);const token=tracker.getOpaqueReviewToken(p);assert.ok(token);
    faults.set(path.join(storage,'session-state.tmp.json'),{write:error('NoPermissions')});
    const result=await tracker.acknowledgeOpaqueChange(p,token);assert.equal(result.status,'failed');
    faults.clear();assert.equal(tracker.getOriginalContent(p),'text baseline');assert.ok(pending(p));assert.equal(pending(p)?.reviewKind,'opaque');
});
test('S2 mixed Accept accepts text, acknowledges opaque, and leaves unknown pending',async()=>{
    const textFile=file('mixed-text.txt'),opaqueFile=file('mixed.bin'),unknownFile=file('mixed-unknown.txt');
    seed(textFile,'old','new');await scan(textFile);
    fs.writeFileSync(opaqueFile,Buffer.from([0,1,2]));await tracker.onExternalFileCreated(Uri.file(opaqueFile));
    seed(unknownFile,'before','after');await scan(unknownFile);faults.set(unknownFile,{read:error('NoPermissions')});await scan(unknownFile);
    const result=await tracker.acceptAllPendingChanges();
    assert.equal(result.accepted,1);assert.equal(result.acknowledged,1);assert.equal(result.needsAttention,1);assert.equal(result.succeeded,2);
    assert.equal(pending(textFile),undefined);assert.equal(pending(opaqueFile),undefined);assert.equal(pending(unknownFile)?.reviewKind,'unknown');
    faults.delete(unknownFile);
});
test('S2 mixed Revert changes only text and reports opaque and unknown separately',async()=>{
    const textFile=file('mixed-revert.txt'),opaqueFile=file('mixed-revert.bin'),unknownFile=file('mixed-revert-unknown.txt');
    seed(textFile,'old','new');await scan(textFile);
    fs.writeFileSync(opaqueFile,Buffer.from([0,1,2]));await tracker.onExternalFileCreated(Uri.file(opaqueFile));
    seed(unknownFile,'before','after');await scan(unknownFile);faults.set(unknownFile,{read:error('NoPermissions')});await scan(unknownFile);
    const opaqueBytes=fs.readFileSync(opaqueFile);
    const result=await tracker.revertAllPendingChanges();
    assert.equal(result.reverted,1);assert.equal(result.needsConfirmation,1);assert.equal(result.needsAttention,1);assert.equal(result.succeeded,1);
    assert.equal(disk(textFile),'old');assert.deepEqual(fs.readFileSync(opaqueFile),opaqueBytes);
    assert.equal(pending(opaqueFile)?.reviewKind,'opaque');assert.equal(pending(unknownFile)?.reviewKind,'unknown');
    faults.delete(unknownFile);
});
test('DT-02 hunk Keep on a new file establishes existence for later Revert',async()=>{
    const p=file(); fs.writeFileSync(p,'accepted\n'); await tracker.onExternalFileCreated(Uri.file(p));
    const block=tracker.getChangeBlocks(p)[0]; assert.ok(block);
    assert.ok(succeeded(await tracker.keepBlock(p,block.blockId))); assert.ok(tracker.baselineExistingFiles.has(p));
    fs.writeFileSync(p,'accepted\nremaining\n'); await scan(p);
    assert.ok(succeeded(await tracker.revertFile(p))); assert.equal(disk(p),'accepted\n');
});
test('DT-02 accepted deletion followed by recreation requires manual deletion',async()=>{
    const p=file(); seed(p,'old\n'); fs.unlinkSync(p); await tracker.onExternalFileDeleted(Uri.file(p));
    assert.ok(succeeded(await tracker.keepAllChangesInFile(p))); assert.equal(tracker.baselineExistingFiles.has(p),false);
    fs.writeFileSync(p,'reborn\n'); await tracker.onExternalFileCreated(Uri.file(p));
    assert.equal((await tracker.revertFile(p)).status,'conflict');assert.equal(disk(p),'reborn\n');assert.ok(pending(p));
});
test('DT-02 clean cached document cannot hide disk deletion',async()=>{
    const p=file(); seed(p,'old\n'); document(p); fs.unlinkSync(p);
    assert.equal((await tracker.readCurrentFileState(p)).kind,'missing');
});
for(const [label,inject,kind] of [
    ['permission',p=>faults.set(p,{read:error('NoPermissions')}),'unknown'],
    ['binary',p=>fs.writeFileSync(p,Buffer.from([65,0,66])),'opaque'],
    ['invalid UTF-8',p=>fs.writeFileSync(p,Buffer.from([0xc3,0x28])),'opaque'],
    ['size limit',p=>faults.set(p,{size:6*1024*1024}),'opaque']
]) test(`DT-03 ${label} retains baseline and pending as ${kind} on change/create`,async()=>{
    const p=file(); seed(p,'baseline\n','pending\n'); await scan(p); inject(p);
    assert.equal((await tracker.readCurrentFileState(p)).kind,'unavailable');
    await scan(p);
    assert.equal(tracker.getOriginalContent(p),'baseline\n');
    assert.equal(pending(p)?.reviewKind,kind);
    if(kind==='unknown') assert.ok(pending(p)?.unavailableReason);
    else { assert.equal(pending(p)?.unavailableReason,undefined); assert.ok(pending(p)?.reviewReason); }
    await tracker.onExternalFileCreated(Uri.file(p));
    assert.equal(tracker.getOriginalContent(p),'baseline\n'); assert.ok(tracker.baselineExistingFiles.has(p)); assert.equal(pending(p)?.reviewKind,kind);
    assert.equal(succeeded(await tracker.keepAllChangesInFile(p)),false); assert.equal(succeeded(await tracker.revertFile(p)),false); assert.ok(pending(p));
});
for(const save of [false,error('NoPermissions')]) test(`DT-03 save ${save===false?'false':'throws'} keeps pending and baseline; no write fallback`,async()=>{
    const p=file(); seed(p,'baseline\n','changed\n'); await scan(p); faults.set(p,{save});
    const before=counters.write; const result=await tracker.revertFile(p);
    assert.equal(succeeded(result),false); assert.equal(result.bufferChanged,true);
    assert.equal(disk(p),'changed\n'); assert.equal(document(p).getText(),'baseline\n'); assert.equal(document(p).isDirty,true);
    assert.equal(counters.write,before); assert.equal(tracker.getOriginalContent(p),'baseline\n'); assert.ok(pending(p));
    assert.equal(tracker.revertHistory.length,1,'a partial buffer mutation must retain its durable recovery record');
    tracker.processDocumentChange(document(p)); await scan(p); assert.ok(pending(p), 'save failure pending survives buffer and watcher refresh');
});
test('S1 Revert succeeds when its own write observation clears the old review after reaching baseline',async()=>{
    const p=file('own-write-clear.m');seed(p,'baseline\n','changed\n');await scan(p);
    const token=tracker.getReviewToken(p);assert.ok(token);
    const restore=tracker.restoreFileToContent.bind(tracker);
    tracker.restoreFileToContent=async(...args)=>{
        const result=await restore(...args);
        if(result.status==='success') tracker.clearFileReview(p);
        return result;
    };
    try {
        const result=await tracker.revertFile(p,token);
        assert.equal(result.status,'success',result.reason);
        assert.equal(disk(p),'baseline\n');
        assert.equal(pending(p),undefined);
    } finally {
        tracker.restoreFileToContent=restore;
    }
});
test('S1 Revert may clear a stale text projection once authoritative state exactly matches baseline',async()=>{
    const p=file('late-text-projection-after-revert.m');seed(p,'baseline\n','changed\n');await scan(p);
    const token=tracker.getReviewToken(p);assert.ok(token);
    const restore=tracker.restoreFileToContent.bind(tracker);
    tracker.restoreFileToContent=async(...args)=>{
        const result=await restore(...args);
        if(result.status==='success'){
            tracker.setTrackedChange(p,{
                ...pending(p),
                filePath:p,fileName:path.basename(p),originalContent:'baseline\n',currentContent:'stale projection\n',
                isDeleted:false,reviewKind:'text',changes:[],timestamp:new Date()
            });
        }
        return result;
    };
    try {
        const result=await tracker.revertFile(p,token);
        assert.equal(result.status,'success',result.reason);
        assert.equal(disk(p),'baseline\n');
        assert.equal(pending(p),undefined);
    } finally {
        tracker.restoreFileToContent=restore;
    }
});
test('S1 Revert clears a stale late unknown projection after authoritative state matches baseline',async()=>{
    const p=file('late-unknown-after-revert.m');seed(p,'baseline\n','changed\n');await scan(p);
    const token=tracker.getReviewToken(p);assert.ok(token);
    const restore=tracker.restoreFileToContent.bind(tracker);
    tracker.restoreFileToContent=async(...args)=>{
        const result=await restore(...args);
        if(result.status==='success') tracker.markFileUnavailable(p,'Late review uncertainty after revert write');
        return result;
    };
    try {
        const result=await tracker.revertFile(p,token);
        assert.equal(result.status,'success',result.reason);
        assert.equal(disk(p),'baseline\n');
        assert.equal(pending(p),undefined);
    } finally {
        tracker.restoreFileToContent=restore;
    }
});
test('S1 Revert refuses to clear review when the final authoritative reread becomes unavailable',async()=>{
    const p=file('final-reread-unavailable.m');seed(p,'baseline\n','changed\n');await scan(p);
    const token=tracker.getReviewToken(p);assert.ok(token);
    const restore=tracker.restoreFileToContent.bind(tracker);
    tracker.restoreFileToContent=async(...args)=>{
        const result=await restore(...args);
        if(result.status==='success') faults.set(p,{read:error('NoPermissions')});
        return result;
    };
    try {
        const result=await tracker.revertFile(p,token);
        assert.equal(result.status,'conflict');
        assert.match(result.reason??'',/does not match the baseline/);
        assert.equal(disk(p),'baseline\n');
        assert.ok(pending(p),'pending review must remain when final state cannot be proven');
    } finally {
        faults.delete(p);
        tracker.restoreFileToContent=restore;
    }
});
test('DT-09 save failure retains its recovery record in durable session state',async()=>{
    const p=file(); seed(p,'baseline','changed'); await scan(p); faults.set(p,{save:false});
    const storage=path.join(root,`storage-${index++}`); tracker.storageUri=Uri.file(storage);
    const result=await tracker.revertFile(p); assert.equal(result.bufferChanged,true);
    const saved=JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'));
    assert.equal(saved.revertHistory.length,1); assert.equal(saved.revertHistory[0].items[0].before.content,'changed');
});
test('DT-03 applyEdit false never saves and keeps pending',async()=>{
    const p=file(); seed(p,'baseline','changed'); await scan(p); faults.set(p,{apply:false}); const before=counters.save;
    assert.equal(succeeded(await tracker.revertFile(p)),false); assert.equal(counters.save,before); assert.equal(disk(p),'changed'); assert.ok(pending(p));
});
test('DT-03 arbitrary open failure cannot rebuild/overwrite existing file',async()=>{
    const p=file(); seed(p,'baseline','changed'); await scan(p); faults.set(p,{open:error('NoPermissions')}); const before=counters.write;
    assert.equal(succeeded(await tracker.revertFile(p)),false); assert.equal(disk(p),'changed'); assert.equal(counters.write,before); assert.ok(pending(p));
});
test('DT-03 dirty document is skipped without apply/save or acceptance',async()=>{
    const p=file(); seed(p,'baseline','changed'); await scan(p); const doc=document(p); doc.text='unsaved manual'; doc.isDirty=true;
    const before={...counters}; const revert=await tracker.revertFile(p);const keep=await tracker.keepAllChangesInFile(p);
    assert.equal(succeeded(revert),false);assert.equal(succeeded(keep),false);
    assert.match(revert.reason??'',/save/i);assert.match(keep.reason??'',/save/i);
    assert.deepEqual(counters,before); assert.equal(doc.text,'unsaved manual'); assert.equal(disk(p),'changed');
    assert.equal(pending(p)?.currentContent,'unsaved manual','rejected actions must retain the dirty buffer as the pending review');
});
test('DT-03 three-file batch removes only successes, save-false remains pending',async()=>{
    const files=[file('first.m'),file('second.m'),file('third.m')];
    for(const p of files){seed(p,'baseline','changed'); await scan(p);}
    faults.set(files[1],{save:false}); const result=await tracker.revertAllChanges();
    assert.equal(result.succeeded??result,2); assert.equal(pending(files[0]),undefined); assert.ok(pending(files[1])); assert.equal(pending(files[2]),undefined);
    assert.equal(disk(files[0]),'baseline'); assert.equal(disk(files[1]),'changed'); assert.equal(disk(files[2]),'baseline');
});
test('DT-03 three-file batch success/failure/dirty conflict reports true counts',async()=>{
    const files=[file(),file(),file()]; for(const p of files){seed(p,'base','changed'); await scan(p);}
    faults.set(files[1],{apply:false}); document(files[2]).isDirty=true;
    const result=await tracker.revertAllChanges(); assert.equal(result.succeeded??result,1);
    assert.equal(pending(files[0]),undefined); assert.ok(pending(files[1])); assert.ok(pending(files[2]));
});
test('DT-02 deleted nonempty file is recreated with exact baseline content',async()=>{
    const p=file(); seed(p,'恢复内容\r\nnext'); fs.unlinkSync(p); await tracker.onExternalFileDeleted(Uri.file(p));
    assert.ok(succeeded(await tracker.revertFile(p))); assert.equal(disk(p),'恢复内容\r\nnext');
});
test('DT-02 Keep empty creation establishes an existing empty baseline',async()=>{
    const p=file(); fs.writeFileSync(p,''); await tracker.onExternalFileCreated(Uri.file(p));
    assert.ok(succeeded(await tracker.keepAllChangesInFile(p))); assert.ok(tracker.baselineExistingFiles.has(p));
    fs.unlinkSync(p); await tracker.onExternalFileDeleted(Uri.file(p)); assert.equal(pending(p)?.isDeleted,true);
    assert.ok(succeeded(await tracker.revertFile(p))); assert.equal(disk(p),'');
});
for(const configured of [false,true]) for(const contents of ['', 'new contents'])
test(`DT-02 duplicate create preserves the current creation read (configured=${configured}, empty=${contents===''})`,async()=>{
    await tracker.dispose();tracker=new DiffTracker(Uri.file(file('duplicate-storage')));
    tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
    if(configured){
        const {validateAndCanonicalizeScope}=require('../out/monitoringScope.js');
        const scope=validateAndCanonicalizeScope({mode:'rules',includes:[],excludes:[]},tracker.currentWorkspaceRootIdentities());
        assert.equal(scope.ok,true);tracker.effectiveMonitoringScope={kind:'configured',...scope.scope};
    }
    const p=file(),events=[],createdEvent=tracker.onExternalFileCreatedEvent;
    tracker.onExternalFileCreatedEvent=function(...args){
        const operation=createdEvent.apply(this,args);if(args[0].fsPath===p){events.push(operation);}return operation;
    };
    tracker.activateExternalWatchers(tracker.createExternalWatchers(tracker.sessionEpoch));
    const watcher=watcherInstances.find(w=>w.active&&(typeof w.pattern==='string'?w.pattern:w.pattern.pattern)==='**/*');
    assert.ok(watcher,'register the production callback before physically creating the candidate');
    fs.writeFileSync(p,contents);
    const save=pause(path.join(tracker.storageUri.fsPath,'session-state.tmp.json'),'write');
    const original=tracker.readFileAndUpdate,readCurrent=[];let read,second,reads=0;
    tracker.readFileAndUpdate=function(...args){
        if(args[0]===p){readCurrent.push(args[2]?.());if(++reads===1){read=pause(p,'read');}}
        return original.apply(this,args);
    };
    watcher.emit('create',Uri.file(p));const first=events[0];assert.ok(first);
    try{
        await save.entered;watcher.emit('create',Uri.file(p));second=events[1];assert.ok(second);
        await waitUntil(()=>!!read);await read.entered;
        save.release();await first;read.release();await second;
        assert.deepEqual(readCurrent,[true,false],'the old creation was already invalid when its read began');
        assert.equal(tracker.getOriginalContent(p),'');assert.equal(tracker.baselineExistingFiles.has(p),false);
        assert.equal(pending(p)?.currentContent,contents,'a duplicate notification cannot hide a genuine creation');
        assert.equal(pending(p)?.currentExists,true);assert.ok(tracker.getReviewToken(p));
        assert.equal((await tracker.keepAllChangesInFile(p)).status,'success');assert.equal(tracker.baselineExistingFiles.has(p),true);
    }finally{save.release();read?.release();await Promise.all([first,second]);tracker.readFileAndUpdate=original;tracker.onExternalFileCreatedEvent=createdEvent;}
});
test('DT-03 stat permission failure is unavailable, not missing',async()=>{
    const p=file(); seed(p,'old','pending'); await scan(p); faults.set(p,{stat:error('NoPermissions')});
    assert.equal((await tracker.readCurrentFileState(p)).kind,'unavailable'); await scan(p);
    assert.ok(pending(p)); assert.equal(tracker.getOriginalContent(p),'old');
});
test('DT-03 Keep All accepts readable clean files only',async()=>{
    const files=[file(),file(),file()]; for(const p of files){ seed(p,'old','pending'); await scan(p); }
    faults.set(files[1],{read:error('NoPermissions')}); document(files[2]).isDirty=true;
    const result=await tracker.keepAllChanges(); assert.equal(result.succeeded??result,1);
    assert.equal(tracker.getOriginalContent(files[0]),'pending'); assert.equal(pending(files[0]),undefined);
    for(const p of files.slice(1)){ assert.equal(tracker.getOriginalContent(p),'old'); assert.ok(pending(p)); }
});
test('existing V1 persistence preserves absent versus empty baseline and paused session',async()=>{
    const empty=file(); const absent=file(); seed(empty,''); seed(absent,'','new',false);
    const storage=path.join(root,`storage-${index++}`); tracker.storageUri=Uri.file(storage); tracker.isRecording=false;
    await tracker.flushPersistState();
    const saved=JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'));
    assert.equal(saved.version,5); assert.equal(saved.isRecording,false); assert.equal(saved.baselineState,'ready');
    const candidate=await tracker.sessionStore.load();
    assert.equal(candidate.kind,'primary');
    const loaded=candidate.state; assert.equal(loaded.isRecording,false);
    assert.ok(loaded.baselineExistingFiles.includes(empty)); assert.equal(loaded.baselineExistingFiles.includes(absent),false);
    assert.ok(loaded.fileSnapshots.some(([p,t])=>p===absent&&t===''));
});
test('DT-06 atomic persistence keeps a last-good state and recovers a corrupted primary',async()=>{
    const p=file(); seed(p,'baseline','pending'); await scan(p);
    // Resolve root identity after the fixture exists so this regression also
    // works alone, without relying on files left by earlier harness cases.
    tracker.effectiveMonitoringScope=tracker.createLegacyEffectiveScopeForRoots(tracker.getWorkspaceRoots());
    const storage=path.join(root,`storage-${index++}`); tracker.storageUri=Uri.file(storage);
    assert.equal(await tracker.flushPersistState(),true);
    const primary=path.join(storage,'session-state.json');
    const backup=path.join(storage,'session-state.last-good.json');
    assert.equal(fs.existsSync(backup),true);
    const valid=JSON.parse(fs.readFileSync(backup,'utf8')); assert.equal(valid.version,5);
    fs.writeFileSync(primary,'{"version":2,');

    tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),'recovered',tracker.getPersistenceIssue());
    assert.equal(tracker.getOriginalContent(p),'baseline'); assert.equal(pending(p)?.currentContent,'pending');
    assert.match(tracker.getPersistenceIssue()??'',/last-good/i);
});
// Compare incremental writes with the independent legacy JSON writer.
function changeFixture() {
    const { SessionChanges, assembleSession } = require('../out/sessionChanges.js');
    const changes = new SessionChanges();
    tracker.storageUri = Uri.file(file('changes-storage'));
    tracker.effectiveMonitoringScope = tracker.createLegacyEffectiveScopeForRoots(tracker.getWorkspaceRoots());
    const limits = { maxPersistedBytes: tracker.maxPersistedBytes, maxPersistedSnapshots: tracker.maxPersistedSnapshots };
    const capture = () => changes.capture(tracker.captureSessionHeader());
    const prepare = (input = capture()) => changes.prepare(input, limits);
    const check = write => {
        const expected = tracker.buildPersistedState();
        assert.equal(write.logicalBytes, expected ? Buffer.byteLength(JSON.stringify(expected)) : 0);
        assert.equal(write.snapshotCount, expected?.fileSnapshots.length ?? 0);
    };
    const committed = [];
    const verify = write => {
        try {
            check(write);
            const rows = [...committed, ...write.edits];
            const actual = write.capture.header === undefined ? undefined : assembleSession(write.capture.header, rows);
            const state = tracker.buildPersistedState();
            assert.deepEqual(actual, state && JSON.parse(JSON.stringify(state)));
            return actual;
        } catch (error) {
            changes.invalidate();
            throw error;
        }
    };
    const publish = write => {
        const state = verify(write);
        assert.equal(changes.publish(write), true);
        if (state) { committed.push(...write.edits); }
        else { committed.length = 0; }
        return state;
    };
    return { changes, limits, capture, prepare, check, verify, publish };
}

test('SESSION-RECOVERY a quiet workspace folds at ten minutes, a busy one at fifty sealed deltas', () => {
    const { recoveryDelay } = require('../out/sessionRecovery.js');
    const firstIncrementAt = 1700000000000;
    const window = { increments: 49, firstIncrementAt };
    assert.equal(recoveryDelay({ increments: 0 }, firstIncrementAt), undefined);
    assert.equal(recoveryDelay(window, firstIncrementAt + 599999), 1);
    assert.equal(recoveryDelay(window, firstIncrementAt + 600000), 0);
    assert.equal(recoveryDelay({ ...window, increments: 50 }, firstIncrementAt), 0);
    assert.equal(recoveryDelay({ ...window, incrementBytes: 16 * 1024 * 1024 - 1 }, firstIncrementAt), 600000);
    assert.equal(recoveryDelay({ ...window, incrementBytes: 16 * 1024 * 1024 }, firstIncrementAt), 0);
    assert.throws(() => recoveryDelay({ ...window, incrementBytes: -1 }, firstIncrementAt));
    assert.equal(recoveryDelay({ ...window, increments: 1 }, firstIncrementAt + 7 * 86400000), 0);
    assert.equal(recoveryDelay(window, firstIncrementAt - 3600000), 600000);
    assert.throws(() => recoveryDelay({ increments: 1 }, firstIncrementAt));
    assert.throws(() => recoveryDelay({ ...window, increments: -1 }, firstIncrementAt));
});

test('SESSION-RECOVERY two folds preserve long-lived baselines, partial Undo, an archive and deletion', () => {
    const { planRecoveryFold, recoverySnapshot } = require('../out/sessionRecovery.js');
    const { assembleSession } = require('../out/sessionChanges.js');
    const { changes, prepare, publish } = changeFixture();
    const stable = file('stable.txt'), hot = file('hot.txt'), removed = file('removed.txt');
    const set = (p, text) => {
        tracker.fileSnapshots.set(p, text);
        changes.put('fileSnapshots', p, [p, text]);
    };
    const item = filePath => ({
        filePath, baselineRevision: 'rev', saveMode: 'disk',
        before: { exists: true, content: `before ${filePath}` }, after: { exists: true, content: 'base' }
    });
    let frames = [];
    const read = frame => assembleSession(frame.header, frame.edits);
    const save = seq => {
        changes.setHistory(tracker.revertHistory);
        const write = prepare();
        const state = publish(write);
        frames.push({ seq, op: `save-${seq}`, parent: `save-${seq - 1}`, sealed: true,
            header: write.capture.header, edits: write.edits, bytes: write.logicalBytes, snapshotCount: write.snapshotCount });
        return state;
    };
    set(stable, '\ufeff不变\r\n\ud800');
    set(hot, 'base');
    set(removed, '');
    tracker.revertHistory = [{ id: 'batch', createdAt: '2026-01-01', items: [item(stable), item(hot)] }];
    let current = save(1);
    const archive = recoverySnapshot(frames);
    const archived = current;
    for (let seq = 2; seq <= 101; seq++) {
        const previous = current;
        set(hot, `change ${seq}`);
        if (seq === 51) {
            tracker.fileSnapshots.delete(removed);
            changes.remove('fileSnapshots', removed);
            tracker.revertHistory[0].items.pop();
        }
        if (seq === 101) { set(removed, 'recreated'); }
        current = save(seq);
        if (seq === 52) {
            const tombstone = frames[1].edits.find(row => row.key === removed);
            const stale = { ...tombstone, json: JSON.stringify([removed, '']) };
            const replay = { ...frames[2], edits: [...frames[2].edits, stale],
                bytes: frames[2].bytes + Buffer.byteLength(stale.json) + 1, snapshotCount: 3 };
            assert.throws(() => planRecoveryFold([frames[0], frames[1], replay]), /stale/i);
        }
        if (seq !== 51 && seq !== 101) { continue; }
        const fold = planRecoveryFold(frames);
        assert.deepEqual(read(fold.previous), previous);
        assert.deepEqual(read(fold.current), current);
        assert.deepEqual(read(archive), archived);
        assert.equal(fold.current.edits.find(row => row.key === stable), archive.edits.find(row => row.key === stable));
        frames = [fold.previous, fold.latest];
    }
    assert.deepEqual(read(recoverySnapshot(frames)), current);
    assert.equal(current.revertHistory[0].items.length, 1);
    assert.equal(read(archive).revertHistory[0].items.length, 2);
    const [base, last] = frames;
    for (const change of [{ sealed: false }, { seq: last.seq + 1 }, { parent: 'foreign' },
        { bytes: last.bytes - 1 }, { snapshotCount: 0 }, { edits: [...last.edits, last.edits[0]] }]) {
        assert.throws(() => planRecoveryFold([base, { ...last, ...change }]));
    }
});

test('SESSION-RECOVERY clearing a session cannot bring back earlier rows on a later fold', () => {
    const { planRecoveryFold } = require('../out/sessionRecovery.js');
    const { changes, prepare, publish } = changeFixture();
    const frames = [];
    const save = () => {
        const write = prepare();
        publish(write);
        const seq = frames.length + 1;
        frames.push({ seq, op: String(seq), parent: String(seq - 1), sealed: true, header: write.capture.header,
            edits: write.edits, bytes: write.logicalBytes, snapshotCount: write.snapshotCount });
    };
    const old = file('old.txt'), fresh = file('new.txt');
    tracker.fileSnapshots.set(old, 'old');
    changes.put('fileSnapshots', old, [old, 'old']);
    save();
    tracker.isRecording = false;
    tracker.snapshotInitialized = false;
    tracker.fileSnapshots.clear();
    save();
    assert.equal(planRecoveryFold(frames).current.header, undefined);
    tracker.isRecording = true;
    tracker.snapshotInitialized = true;
    tracker.fileSnapshots.set(fresh, 'new');
    changes.put('fileSnapshots', fresh, [fresh, 'new']);
    save();
    const { previous, current } = planRecoveryFold(frames);
    assert.deepEqual(previous.edits, []);
    assert.deepEqual(current.edits.map(edit => edit.key), [fresh]);
});

// The test runner can provide SQLite without changing the desktop extension's
// runtime requirements. Older extension hosts exercise the portable cases above.
if (Module.isBuiltin('node:sqlite')) {
    const sessionDirectory = storage => {
        const home = path.join(storage.fsPath, 'review-sessions-v1');
        return path.join(home, JSON.parse(disk(path.join(home, 'current.json'))).directory);
    };
    async function legacyFixture(version = 5) {
        const target = file('pending.txt'), storage = Uri.file(file('legacy-storage'));
        seed(target, 'original\n', 'pending\n');
        tracker.effectiveMonitoringScope = tracker.createLegacyEffectiveScopeForRoots(tracker.getWorkspaceRoots());
        tracker.storageUri = storage;
        const source = tracker.buildPersistedState();
        tracker.storageUri = undefined;
        await tracker.dispose();
        fs.mkdirSync(storage.fsPath);
        const primary = path.join(storage.fsPath, 'session-state.json');
        const backup = path.join(storage.fsPath, 'session-state.last-good.json');
        const archive = path.join(storage.fsPath, 'session-state.archive.json');
        const bytes = JSON.stringify(version === 1 ? {
            version, isRecording: true, fileSnapshots: source.fileSnapshots, baselineExistingFiles: [target]
        } : { ...source, version, migratedFromV1: true });
        fs.writeFileSync(primary, bytes);
        fs.writeFileSync(backup, bytes);
        fs.writeFileSync(archive, JSON.stringify({ ...source, fileSnapshots: [[target, 'archived\n']] }));
        tracker = new DiffTracker(storage, 'sqlite');
        return { storage, target, primary, archive, backup, bytes };
    }

    for (const version of [1, 2, 3, 4, 5]) {
        test(`SESSION-SQLITE migrates V${version} and a separate archive without granting false provenance`, async () => {
            const { storage, target, primary, backup, archive, bytes } = await legacyFixture(version);
            assert.equal(await tracker.restorePersistedState(), 'restored', tracker.getPersistenceIssue());
            assert.equal(tracker.sessionStore.incremental, true);
            assert.equal(tracker.mayAdoptLegacyGitContexts, version === 1);
            assert.equal(tracker.getOriginalContent(target), 'original\n');
            assert.equal(pending(target)?.currentContent, 'pending\n');
            assert.equal(await tracker.previewLegacyCleanup(), undefined, 'no cleanup on the migration startup');
            const directory = sessionDirectory(storage);
            for (const source of [primary, backup, archive]) {
                assert.ok(!fs.existsSync(source));
                const preserved = disk(path.join(directory, 'legacy', path.basename(source)));
                if (source !== archive) { assert.equal(preserved, bytes); }
            }
            assert.ok(succeeded(await tracker.keepAllChangesInFile(target)));
            await tracker.dispose();
            const old = new DiffTracker(storage);
            try { assert.equal(await old.restorePersistedState(), 'blocked', 'a downgraded client cannot reopen old progress'); }
            finally { await old.dispose(); }
            tracker = new DiffTracker(storage, 'sqlite');
            assert.equal(await tracker.restorePersistedState(), 'restored', tracker.getPersistenceIssue());
            assert.equal(tracker.mayAdoptLegacyGitContexts, false);
            assert.equal(tracker.getOriginalContent(target), 'pending\n');
            const saved = await tracker.sessionStore.readArchive();
            assert.equal(saved.kind, 'valid');
            assert.equal(new Map(saved.state.fileSnapshots).get(target), 'archived\n');
        });
    }

    test('ISSUE-130 storage reports the active workspace, not the device preference or a same-host restart', async () => {
        const { storage } = await legacyFixture();
        await tracker.dispose();
        for (const [mode, backend, cleanup] of [
            ['existing', 'json', 'none'], ['sqlite', 'sqlite', 'restart'], ['existing', 'sqlite', 'restart']
        ]) {
            tracker = new DiffTracker(storage, mode);
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.deepEqual(tracker.getReviewStorageStatus(), { backend, cleanup });
            await tracker.dispose();
        }
    });

    test('ISSUE-130 migration reports real import, verification and handoff counts only on the switching launch', async () => {
        const { storage, target } = await legacyFixture();
        const updates = [];
        const result = await tracker.restorePersistedState(update => {
            updates.push(update);
            if (update.phase === 'archive') { throw new Error('UI closed'); }
        });
        assert.equal(result, 'restored');
        assert.equal(tracker.getOriginalContent(target), 'original\n');
        const phases = updates.map(update => update.phase);
        assert.ok(phases.includes('archive') && phases.includes('session'), phases.join());
        assert.ok(phases.indexOf('verify') > phases.indexOf('session'));
        assert.ok(phases.indexOf('activate') > phases.indexOf('verify'));
        assert.deepEqual(updates.filter(update => update.phase === 'handoff' && update.completed)
            .map(update => [update.completed, update.total]), [[1, 3], [2, 3], [3, 3]]);
        await tracker.dispose();
        tracker = new DiffTracker(storage, 'sqlite');
        const reopened = [];
        assert.equal(await tracker.restorePersistedState(update => reopened.push(update)), 'restored');
        assert.deepEqual(reopened, [], 'ordinary SQLite recovery is not a new JSON migration');
    });

    test('SESSION-SQLITE disabling new migrations preserves JSON until opt-in and never reopens a stale copy', async () => {
        const { storage, target, primary } = await legacyFixture();
        await tracker.dispose();
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(tracker.sessionStore.incremental, false);
        assert.equal(fs.existsSync(path.join(storage.fsPath, 'review-sessions-v1')), false);
        await tracker.dispose();
        assert.equal(new Map(JSON.parse(disk(primary)).fileSnapshots).get(target), 'original\n');
        tracker = new DiffTracker(storage, 'sqlite');
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.ok(succeeded(await tracker.keepAllChangesInFile(target)));
        await tracker.dispose();
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(tracker.sessionStore.incremental, true);
        assert.equal(tracker.getOriginalContent(target), 'pending\n');
        assert.equal(fs.existsSync(primary), false);
        await tracker.dispose();
        const home = path.dirname(sessionDirectory(storage));
        fs.renameSync(path.join(home, 'current.json'), path.join(home, 'current.offline'));
        fs.renameSync(path.join(storage.fsPath, 'session-state.unsaved'), path.join(home, 'fence.offline'));
        fs.writeFileSync(primary, 'old client');
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'blocked');
        assert.equal(await tracker.discardRecoveryState(), false);
        assert.equal(disk(primary), 'old client');
    });

    async function activatedFixture() {
        const { storage, primary, target } = await legacyFixture();
        assert.equal(await tracker.restorePersistedState(), 'restored');
        await tracker.dispose();
        const directory = sessionDirectory(storage);
        const home = path.dirname(directory);
        const marker = name => path.join(name === 'session-state.unsaved' ? storage.fsPath : home, name);
        const main = path.join(directory, 'main.sqlite');
        const backup = path.join(directory, 'recovery.sqlite');
        const hashes = () => [main, backup].map(file => createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
        const blocked = async () => {
            tracker = new DiffTracker(storage, 'existing');
            assert.equal(await tracker.restorePersistedState(), 'blocked');
            assert.equal(tracker.isRecoveryBlocked(), true);
            return tracker.previewStorageRepair();
        };
        return { marker, main, backup, hashes, blocked, primary, target, storage };
    }

    for (const name of ['current.json', 'activated', 'session-state.unsaved']) {
        test(`SESSION-SQLITE only explicit verified repair recreates missing ${name}`, async () => {
            const { marker, hashes, blocked, target } = await activatedFixture();
            const file = marker(name);
            const before = fs.readFileSync(file);
            const originals = hashes();
            fs.renameSync(file, file + '.offline');
            const preview = await blocked();
            assert.equal(preview?.name, name);
            assert.deepEqual(hashes(), originals, 'the preview does not rewrite either database');
            assert.equal(fs.existsSync(file), false);
            let checks = 0;
            const declined = await tracker.retrySavedSessionRecovery({ ...preview, current: () => ++checks === 1 });
            assert.equal(declined.status, 'blocked', 'the last host check may still withdraw consent');
            assert.equal(checks, 2);
            assert.equal(fs.existsSync(file), false);
            assert.deepEqual(hashes(), originals);
            const result = await tracker.retrySavedSessionRecovery({ ...preview, current: () => true });
            assert.equal(result.status, 'restored', result.reason);
            assert.equal(tracker.isRecoveryBlocked(), false);
            assert.equal(tracker.getIsRecording(), false);
            assert.equal(tracker.getOriginalContent(target), 'original\n');
            assert.equal(pending(target)?.currentContent, 'pending\n');
            assert.equal((await tracker.sessionStore.readArchive()).kind, 'valid');
            assert.deepEqual(fs.readFileSync(file), before);
            assert.deepEqual(fs.readFileSync(file + '.offline'), before);
            assert.equal(await tracker.previewStorageRepair(), undefined);
        });

        test(`SESSION-SQLITE a changed or linked ${name} is not a missing marker`, async () => {
            const { marker, hashes, blocked } = await activatedFixture();
            const file = marker(name);
            const originals = hashes();
            fs.renameSync(file, file + '.original');
            fs.writeFileSync(file, name === 'activated' ? 'a'.repeat(64) : 'incomplete');
            assert.equal(await blocked(), undefined);
            await tracker.dispose();
            assert.equal(disk(file), name === 'activated' ? 'a'.repeat(64) : 'incomplete');
            fs.renameSync(file, file + '.damaged');
            fs.linkSync(file + '.original', file);
            assert.equal(await blocked(), undefined);
            await tracker.dispose();
            assert.deepEqual(hashes(), originals);
            assert.equal(fs.statSync(file).nlink, 2);
        });
    }

    test('SESSION-SQLITE marker repair refuses a stale preview, legacy fork or missing second witness', async () => {
        const { marker, hashes, blocked, primary, backup } = await activatedFixture();
        const originals = hashes();
        const current = marker('current.json');
        const activated = marker('activated');
        fs.renameSync(current, current + '.offline');
        const preview = await blocked();
        assert.ok(preview);
        fs.renameSync(activated, activated + '.offline');
        assert.equal(await tracker.previewStorageRepair(), undefined, 'one witness is not enough');
        fs.copyFileSync(activated + '.offline', activated);
        const stale = await tracker.retrySavedSessionRecovery({ ...preview, current: () => true });
        assert.equal(stale.status, 'blocked', 'identical contents do not authorize a substituted file');
        assert.equal(fs.existsSync(current), false);
        const next = await tracker.previewStorageRepair();
        assert.ok(next);
        let checked = false;
        const changed = await tracker.retrySavedSessionRecovery({
            ...next, current: () => {
                if (checked) { fs.writeFileSync(primary, 'downgraded writer'); }
                checked = true;
                return true;
            }
        });
        assert.equal(changed.status, 'blocked');
        assert.equal(disk(primary), 'downgraded writer');
        assert.equal(await tracker.previewStorageRepair(), undefined);
        fs.renameSync(primary, primary + '.offline');
        fs.renameSync(backup, backup + '.offline');
        assert.equal(await tracker.previewStorageRepair(), undefined);
        assert.equal(fs.existsSync(backup), false, 'do not repair the database to prove marker ownership');
        fs.renameSync(backup + '.offline', backup);
        assert.deepEqual(hashes(), originals);
        const witness = marker('activation.json');
        fs.renameSync(witness, witness + '.offline');
        assert.equal(await tracker.previewStorageRepair(), undefined);
        assert.equal(fs.existsSync(current), false);
    });

    test('SESSION-SQLITE marker repair cannot choose between split receipts, a damaged body or an incomplete save', async () => {
        const { DatabaseSync } = require('node:sqlite');
        const { marker, main, blocked } = await activatedFixture();
        const file = marker('session-state.unsaved');
        fs.renameSync(file, file + '.offline');
        const incomplete = marker('incomplete');
        fs.writeFileSync(incomplete, disk(marker('activated')));
        assert.equal(await blocked(), undefined);
        fs.renameSync(incomplete, incomplete + '.offline');
        assert.ok(await tracker.previewStorageRepair());
        // Finish each out-of-band edit before the product's read-only check.
        const edit = action => {
            const db = new DatabaseSync(main);
            try { return action(db); } finally { db.close(); }
        };
        const head = edit(db => {
            const head = db.prepare('SELECT head FROM store').get().head;
            db.prepare('UPDATE store SET head=?').run('different');
            return head;
        });
        assert.equal(await tracker.previewStorageRepair(), undefined);
        edit(db => {
            db.prepare('UPDATE store SET head=?').run(head);
            db.exec('UPDATE body SET data=zeroblob(len)');
        });
        assert.equal(await tracker.previewStorageRepair(), undefined);
        assert.equal(fs.existsSync(file), false);
    });

    test('SESSION-SQLITE losing every top-level switch record cannot reactivate a stale JSON branch', async () => {
        const { marker, primary, storage, hashes } = await activatedFixture();
        const before = hashes();
        const legacy = path.join(sessionDirectory(storage), 'legacy', 'session-state.json');
        for (const name of ['current.json', 'activation.json', 'activated', 'session-state.unsaved']) {
            fs.renameSync(marker(name), marker(name) + '.offline');
        }
        fs.copyFileSync(legacy, primary);
        for (const mode of ['existing', 'sqlite']) {
            tracker = new DiffTracker(storage, mode);
            assert.equal(await tracker.restorePersistedState(), 'blocked', mode);
            assert.equal(await tracker.previewStorageRepair(), undefined);
            assert.equal(await tracker.discardRecoveryState(), false);
            await tracker.dispose();
            assert.deepEqual(hashes(), before);
            assert.equal(disk(primary), disk(legacy));
            assert.equal(fs.existsSync(marker('current.json')), false);
        }
    });

    test('SESSION-SQLITE repairing an empty store does not invent a baseline or keep recovery blocked', async () => {
        const storage = Uri.file(file('empty-storage'));
        await tracker.dispose();
        tracker = new DiffTracker(storage, 'sqlite');
        assert.equal(await tracker.restorePersistedState(), 'absent');
        await tracker.dispose();
        const marker = path.join(storage.fsPath, 'review-sessions-v1', 'activated');
        fs.renameSync(marker, marker + '.offline');
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'blocked');
        const preview = await tracker.previewStorageRepair();
        assert.equal(preview?.name, 'activated');
        const result = await tracker.retrySavedSessionRecovery({ ...preview, current: () => true });
        assert.equal(result.status, 'absent', result.reason);
        assert.equal(tracker.isRecoveryBlocked(), false);
        assert.equal(tracker.getIsRecording(), false);
        assert.equal(tracker.getTrackedChanges().length, 0);
        assert.equal(disk(marker), disk(marker + '.offline'));
    });

    test('SESSION-SQLITE early shutdown and repeated disposal never restore the JSON writer', async () => {
        const { storage, primary, bytes, target } = await legacyFixture();
        await tracker.dispose(true);
        assert.equal(disk(primary), bytes, 'shutdown before discovery must leave the old session intact');
        tracker = new DiffTracker(storage, 'sqlite');
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.ok(succeeded(await tracker.keepAllChangesInFile(target)));
        await Promise.all([tracker.dispose(true), tracker.dispose()]);
        await tracker.dispose(true);
        assert.equal(fs.existsSync(primary), false);
        assert.equal(await tracker.flushPendingPersistence(), false);
        assert.equal(fs.existsSync(primary), false);
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'restored', tracker.getPersistenceIssue());
        assert.equal(tracker.getOriginalContent(target), 'pending\n');
    });

    test('SESSION-SQLITE skips corrupted primary, excludes changed files and refuses a new legacy branch', async () => {
        const { storage, target, primary, bytes } = await legacyFixture();
        fs.writeFileSync(primary, 'bad JSON');
        assert.equal(await tracker.restorePersistedState(), 'recovered', tracker.getPersistenceIssue());
        assert.ok(succeeded(await tracker.keepAllChangesInFile(target)));
        await tracker.dispose();
        const folder = sessionDirectory(storage);
        assert.equal(disk(path.join(folder, 'legacy', path.basename(primary))), 'bad JSON');
        fs.writeFileSync(primary, bytes);
        tracker = new DiffTracker(storage, 'sqlite');
        assert.equal(await tracker.restorePersistedState(), 'blocked');
        assert.equal(await tracker.flushPendingPersistence(), false);
        assert.equal(await tracker.discardRecoveryState(), false);
        assert.equal(disk(primary), bytes);
        fs.renameSync(primary, primary + '.conflict');
        assert.equal((await tracker.retrySavedSessionRecovery()).status, 'restored');
        assert.equal(tracker.getOriginalContent(target), 'pending\n');
    });

    test('SESSION-SQLITE competing writer cannot discard, load stale JSON or write over a retry', async () => {
        const { storage, target } = await legacyFixture();
        assert.equal(await tracker.restorePersistedState(), 'restored');
        const other = new DiffTracker(storage, 'sqlite');
        try {
            assert.equal(await other.restorePersistedState(), 'blocked');
            assert.equal(await other.discardRecoveryState(), false);
            assert.ok(succeeded(await tracker.keepAllChangesInFile(target)));
            await tracker.dispose();
            tracker = other;
            const result = await tracker.retrySavedSessionRecovery();
            assert.equal(result.status, 'restored', result.reason);
            assert.equal(tracker.getOriginalContent(target), 'pending\n');
        } finally { if (tracker !== other) { await other.dispose(); } }
    });

    test('SESSION-SQLITE stale batch member preserves the accepted prefix and other eligible files', async () => {
        const { storage, target } = await legacyFixture();
        assert.equal(await tracker.restorePersistedState(), 'restored');
        const stale = file('second.txt'), valid = file('third.txt'), binary = file('resource.bin');
        seed(stale, 'initial', 'review');
        seed(valid, 'third', 'accepted');
        await scan(stale);
        await scan(valid);
        const content = Buffer.from([0, 9, 0, 8]);
        fs.writeFileSync(binary, content);
        await tracker.onExternalFileCreated(Uri.file(binary));
        const tokens = [target, stale, valid].map(name => tracker.getReviewToken(name));
        fs.writeFileSync(stale, 'later');
        await scan(stale);
        const result = await tracker.acceptAllPendingChanges(tokens, [tracker.getOpaqueReviewToken(binary)], []);
        assert.equal(result.accepted, 2, JSON.stringify(result));
        assert.equal(result.acknowledged, 1);
        assert.equal(result.conflicts, 1);
        await tracker.dispose();
        tracker = new DiffTracker(storage, 'sqlite');
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(tracker.getOriginalContent(target), 'pending\n');
        assert.equal(tracker.getOriginalContent(valid), 'accepted');
        assert.equal(tracker.getOriginalContent(stale), 'initial');
        assert.equal(pending(stale)?.currentContent, 'later');
        assert.equal(tracker.opaqueBaselineFiles.get(binary)?.fingerprint, createHash('sha256').update(content).digest('hex'));
        assert.deepEqual(fs.readFileSync(binary), content);
    });

    // The store's message handler releases the shared decision synchronously.
    // A second listener can interrupt after the grant but before either reply
    // is processed, without relying on disk speed or sleeping in the host.
    function interruptGrantedSave(interrupt) {
        const worker = tracker.sessionStore.worker.worker;
        let grants = 0;
        const observe = ({ ready }) => {
            if (!ready || Atomics.load(ready, 0) !== 1) { return; }
            worker.off('message', observe);
            ++grants;
            interrupt();
        };
        worker.on('message', observe);
        return () => assert.equal(grants, 1, 'must interrupt a positive decision');
    }

    for (const transition of ['stop', 'dispose']) {
        test(`SESSION-ORDER ${transition} cannot replace an authorized scope before its receipts`, async () => {
            const { storage } = await legacyFixture();
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.ok(await tracker.flushPendingPersistence());
            const scope = { mode: 'rules', roots: tracker.currentWorkspaceRootIdentities(), includes: [], excludes: [] };
            const scopeRevision = createHash('sha256').update(JSON.stringify({ model: 1, ...scope })).digest('hex');
            let closing;
            const check = interruptGrantedSave(() => {
                if (transition === 'stop') { tracker.stopRecording(); }
                else { closing = tracker.dispose(true); }
            });
            const applied = await tracker.applyConfiguredMonitoringScope(
                { kind: 'configured', ...scope, scopeRevision }, false, () => true);
            check();
            assert.equal(applied.status, 'applied', JSON.stringify(applied));
            await closing;
            assert.equal(tracker.getEffectiveMonitoringScope().scopeRevision, scopeRevision);
            if (transition === 'stop') {
                assert.equal(tracker.getIsRecording(), false);
                assert.ok(await tracker.flushPendingPersistence());
            }
            await tracker.dispose();
            tracker = new DiffTracker(storage, 'existing');
            assert.equal(await tracker.restorePersistedState(), 'restored', tracker.getPersistenceIssue());
            assert.equal(tracker.getEffectiveMonitoringScope().scopeRevision, scopeRevision);
            if (transition === 'stop') { assert.equal(tracker.getIsRecording(), false); }
        });
    }

    test('SESSION-ORDER Stop during a granted Keep freezes the accepted baseline and other pending paths', async () => {
        const { storage, target } = await legacyFixture();
        assert.equal(await tracker.restorePersistedState(), 'restored');
        const other = file('other.txt');
        seed(other, 'before', 'pending when stopped');
        await scan(other);
        assert.ok(await tracker.flushPendingPersistence());
        const check = interruptGrantedSave(() => tracker.stopRecording());
        const result = await tracker.keepAllChangesInFile(target);
        check();
        assert.ok(succeeded(result), JSON.stringify(result));
        assert.equal(tracker.getIsRecording(), false);
        assert.equal(tracker.getOriginalContent(target), 'pending\n');
        assert.equal(pending(target), undefined);
        assert.ok(await tracker.flushPendingPersistence(), tracker.getPersistenceIssue());
        await tracker.dispose();
        fs.writeFileSync(other, 'different after Stop');
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'restored', tracker.getPersistenceIssue());
        assert.equal(tracker.getIsRecording(), false);
        assert.equal(tracker.getOriginalContent(target), 'pending\n');
        assert.equal(pending(target), undefined);
        assert.equal(pending(other)?.currentContent, 'pending when stopped');
    });

    for (const finish of ['debounce', 'shutdown', 'reset', 'start', 'lost receipt', 'worker exit']) {
        test(`SESSION-ORDER mandatory coverage pause during a granted Keep: ${finish}`, async () => {
            const { storage, target } = await legacyFixture();
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.ok(await tracker.flushPendingPersistence());
            const marker = path.join(storage.fsPath, 'review-sessions-v1', 'incomplete');
            const find = vscode.workspace.findFiles;
            const worker = tracker.sessionStore.worker;
            const request = worker.request.bind(worker);
            let closing, head, denyReplacement = false;
            const lost = finish === 'lost receipt' || finish === 'worker exit';
            if (finish === 'worker exit') {
                const drop = reply => {
                    if (!reply.value?.saved) { return; }
                    worker.worker.off('message', drop);
                    head = reply.value.head;
                    reply.id = -1;
                    worker.worker.postMessage({ request: { type: 'close' }, id: -1 });
                };
                worker.worker.prependListener('message', drop);
            }
            const listener = tracker.onDidChangeRecordingState(recording => {
                if (!recording && finish === 'shutdown') { closing = tracker.dispose(true); }
            });
            worker.request = async (message, authorize) => {
                const result = await request(message, denyReplacement && message.type === 'save' ? () => false : authorize);
                if (!head && message.type === 'save' && result.saved) {
                    // Hold delivery, not the database decision. The pause must
                    // be observed before the Keep owner receives its result.
                    head = result.head;
                    await waitUntil(() => !tracker.getIsRecording(), 3000);
                    if (finish === 'lost receipt') { throw new Error('lost Keep receipt'); }
                }
                return result;
            };
            try {
                const check = interruptGrantedSave(() => {
                    vscode.workspace.findFiles = async (pattern, ...args) => {
                        if (pattern.pattern === '**/.gitignore') { throw error('NoPermissions'); }
                        return find(pattern, ...args);
                    };
                    emitWatcher('change', Uri.file(path.join(root, '.gitignore')));
                });
                assert.equal(succeeded(await tracker.keepAllChangesInFile(target)), !lost);
                check();
                if (finish === 'worker exit') {
                    // Exit and policy discovery finish independently. Keep the
                    // failing policy in place until its pause has been observed.
                    assert.match(worker.failure.message, /worker exited/);
                    await waitUntil(() => !tracker.getIsRecording(), 3000);
                }
                assert.equal(tracker.getIsRecording(), false);
                if (!lost) { assert.equal(tracker.getOriginalContent(target), 'pending\n'); }
                assert.match(head, /^approved:/);
            } finally {
                vscode.workspace.findFiles = find;
                listener.dispose();
            }
            if (finish === 'shutdown') {
                assert.ok(closing);
                await closing;
            } else {
                await tracker.persistStateWriteQueue;
                assert.ok(fs.existsSync(marker));
                if (lost) {
                    assert.equal(tracker.sessionStore.blocked, true);
                    assert.equal(await tracker.flushPendingPersistence(), false);
                } else if (finish === 'debounce') {
                    await waitUntil(() => !tracker.persistTimer, 3000);
                    await tracker.persistStateWriteQueue;
                    assert.match(tracker.getPersistenceIssue() ?? '', /monitoring policy refresh/i);
                    assert.equal(await tracker.flushPendingPersistence(), false);
                    const paused = await request({ type: 'load' });
                    assert.equal(paused.incomplete, true);
                    assert.equal(paused.head, head, 'a pause is not permission to publish another generation');
                } else if (finish === 'reset') {
                    denyReplacement = true;
                    assert.equal(await tracker.resetBaselineToCurrentState(), false);
                    assert.ok(fs.existsSync(marker), 'a rejected replacement must leave the barrier intact');
                    denyReplacement = false;
                    assert.ok(await tracker.resetBaselineToCurrentState());
                } else {
                    listedFiles = [Uri.file(target)];
                    assert.ok(tracker.startRecording());
                    await waitUntil(() => tracker.getBaselineState() === 'ready', 10000);
                }
                await tracker.dispose();
            }
            if (lost) { fs.writeFileSync(target, 'unobserved after pause'); }
            const replaced = finish === 'reset' || finish === 'start';
            assert.equal(fs.existsSync(marker), !replaced);
            tracker = new DiffTracker(storage, 'existing');
            assert.equal(await tracker.restorePersistedState(), replaced ? 'restored' : 'blocked');
            assert.equal(tracker.isRecoveryBlocked(), !replaced);
            assert.equal(tracker.getIsRecording(), finish === 'start');
            if (lost) {
                assert.equal(pending(target), undefined);
                assert.equal(disk(target), 'unobserved after pause');
            }
        });
    }

    for (const changed of ['active writer', 'later commit', 'missing lease', 'new lease', 'missing control', 'lost witness', 'cancelled']) {
        test(`SESSION-ORDER a late coverage marker cannot bypass ${changed}`, async () => {
            const { storage, target } = await legacyFixture();
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.ok(await tracker.flushPendingPersistence());
            const store = tracker.sessionStore;
            const worker = store.worker;
            const home = path.join(storage.fsPath, 'review-sessions-v1');
            const lease = path.join(home, 'owner.sqlite');
            const control = path.join(home, changed === 'lost witness' ? 'activation.json' : 'activated');
            const fence = path.join(storage.fsPath, 'session-state.unsaved');
            const savedFence = disk(fence);
            await worker.close();
            await waitUntil(() => !!worker.failure, 5000);
            let other;
            try {
                if (changed === 'missing lease' || changed === 'new lease') {
                    fs.renameSync(lease, lease + '.old');
                    if (changed === 'new lease') { fs.copyFileSync(lease + '.old', lease); }
                } else if (changed === 'missing control' || changed === 'lost witness') {
                    fs.renameSync(control, control + '.old');
                } else if (changed !== 'cancelled') {
                    other = new DiffTracker(storage, 'existing');
                    assert.equal(await other.restorePersistedState(), 'restored');
                    if (changed === 'later commit') {
                        assert.ok(succeeded(await other.keepAllChangesInFile(target)));
                        await other.dispose();
                    }
                }
                let current = true;
                const attempt = store.retainFailureMarker('pause', () => current);
                if (changed === 'cancelled') {
                    current = false;
                    assert.equal(await attempt, false);
                } else { await assert.rejects(attempt); }
                assert.equal(fs.existsSync(path.join(home, 'incomplete')), false);
                assert.equal(fs.existsSync(lease), changed !== 'missing lease');
                assert.equal(fs.existsSync(control), changed !== 'missing control' && changed !== 'lost witness');
                assert.equal(disk(fence), savedFence);
                if (changed === 'active writer') { assert.ok(succeeded(await other.keepAllChangesInFile(target))); }
            } finally { await other?.dispose(); }
        });
    }

    test('SESSION-ORDER a newer observation before Stop survives a granted Keep without a later disk read', async () => {
        const { storage, target } = await legacyFixture();
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.ok(await tracker.flushPendingPersistence());
        const check = interruptGrantedSave(() => {
            tracker.updateTrackedDiff(target, 'newer observation\n', { currentExists: true });
            tracker.stopRecording();
            fs.writeFileSync(target, 'not part of the frozen review');
        });
        assert.ok(succeeded(await tracker.keepAllChangesInFile(target)));
        check();
        assert.equal(tracker.getOriginalContent(target), 'pending\n');
        assert.equal(pending(target)?.currentContent, 'newer observation\n');
        assert.ok(await tracker.flushPendingPersistence());
        await tracker.dispose();
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(pending(target)?.originalContent, 'pending\n');
        assert.equal(pending(target)?.currentContent, 'newer observation\n');
    });

    test('SESSION-ORDER Stop during a granted Acknowledge does not restore the accepted resource', async () => {
        const { storage } = await legacyFixture();
        assert.equal(await tracker.restorePersistedState(), 'restored');
        const target = file('acknowledged.bin');
        const bytes = Buffer.from([0, 2, 0, 3]);
        fs.writeFileSync(target, bytes);
        await tracker.onExternalFileCreated(Uri.file(target));
        assert.ok(await tracker.flushPendingPersistence());
        const check = interruptGrantedSave(() => tracker.stopRecording());
        const result = await tracker.acknowledgeOpaqueChange(target, tracker.getOpaqueReviewToken(target));
        check();
        assert.ok(succeeded(result), JSON.stringify(result));
        assert.equal(pending(target), undefined);
        assert.ok(await tracker.flushPendingPersistence());
        await tracker.dispose();
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(tracker.getIsRecording(), false);
        assert.equal(pending(target), undefined);
        assert.equal(tracker.opaqueBaselineFiles.get(target)?.fingerprint, createHash('sha256').update(bytes).digest('hex'));
    });

    for (const lost of [false, true]) {
        test(`SESSION-ORDER Stop during Undo Keep preserves the reviewed evidence, lost reply=${lost}`, async () => {
            const { storage, target } = await legacyFixture();
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.ok(succeeded(await tracker.keepAllChangesInFile(target)));
            assert.equal(pending(target), undefined);
            assert.ok(await tracker.flushPendingPersistence());
            const worker = tracker.sessionStore.worker;
            const request = worker.request.bind(worker);
            if (lost) {
                worker.request = async (message, authorize) => {
                    const receipt = await request(message, authorize);
                    if (message.type === 'save' && receipt.saved) { throw new Error('lost Undo receipt'); }
                    return receipt;
                };
            }
            const check = interruptGrantedSave(() => tracker.stopRecording());
            const result = await tracker.undoLastKeep();
            check();
            assert.equal(succeeded(result), !lost);
            assert.equal(tracker.getIsRecording(), false);
            assert.equal(tracker.getOriginalContent(target), lost ? 'pending\n' : 'original\n');
            assert.equal(pending(target)?.currentContent, lost ? undefined : 'pending\n');
            assert.equal(await tracker.flushPendingPersistence(), !lost);
            await tracker.dispose();
            if (!lost) { fs.writeFileSync(target, 'unobserved after Stop'); }
            tracker = new DiffTracker(storage, 'existing');
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.equal(tracker.getOriginalContent(target), 'original\n');
            assert.equal(pending(target)?.currentContent, 'pending\n');
        });
    }

    test('SESSION-ORDER a newer clean observation supersedes the missing Undo row at Stop', async () => {
        const { storage, target } = await legacyFixture();
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.ok(succeeded(await tracker.keepAllChangesInFile(target)));
        assert.ok(await tracker.flushPendingPersistence());
        const check = interruptGrantedSave(() => {
            tracker.updateTrackedDiff(target, 'original\n', { currentExists: true });
            tracker.stopRecording();
        });
        assert.ok(succeeded(await tracker.undoLastKeep()));
        check();
        assert.equal(tracker.getOriginalContent(target), 'original\n');
        assert.equal(pending(target), undefined);
        await tracker.dispose();
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(tracker.getIsRecording(), false);
        assert.equal(pending(target), undefined);
    });

    for (const reason of ['stop', 'expired']) {
        test(`SESSION-ORDER ${reason} before authorization cannot publish a prepared Keep`, async () => {
            const { storage, target } = await legacyFixture();
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.ok(await tracker.flushPendingPersistence());
            const worker = tracker.sessionStore.worker.worker;
            let gate;
            const beforeDecision = message => {
                if (!message.ready) { return; }
                worker.off('message', beforeDecision);
                gate = message.ready;
                if (reason === 'stop') { tracker.stopRecording(); }
                else { message.expiresAt = 0; }
            };
            worker.prependListener('message', beforeDecision);
            const result = await tracker.keepAllChangesInFile(target);
            assert.equal(succeeded(result), false);
            assert.equal(Atomics.load(gate, 0), -1);
            assert.equal(tracker.getOriginalContent(target), 'original\n');
            assert.ok(await tracker.flushPendingPersistence(), tracker.getPersistenceIssue());
            await tracker.dispose();
            tracker = new DiffTracker(storage, 'existing');
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.equal(tracker.getOriginalContent(target), 'original\n');
            assert.equal(pending(target)?.currentContent, 'pending\n');
        });
    }

    test('SESSION-ORDER mandatory coverage pause after the archive worker exits before delivery', async () => {
        const { storage, target } = await legacyFixture();
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.ok(await tracker.flushPendingPersistence());
        const worker = tracker.sessionStore.worker;
        const find = vscode.workspace.findFiles;
        let archived;
        const drop = reply => {
            if (typeof reply.value !== 'string' || !reply.value.startsWith('archive:')) { return; }
            worker.worker.off('message', drop);
            archived = reply.value;
            reply.id = -1;
            vscode.workspace.findFiles = async (pattern, ...args) => {
                if (pattern.pattern === '**/.gitignore') { throw error('NoPermissions'); }
                return find(pattern, ...args);
            };
            emitWatcher('change', Uri.file(path.join(root, '.gitignore')));
            worker.worker.postMessage({ request: { type: 'close' }, id: -1 });
        };
        worker.worker.prependListener('message', drop);
        try {
            assert.equal(await tracker.archiveCurrentSession(), false);
            assert.match(archived, /^archive:/);
            assert.match(worker.failure.message, /worker exited/);
            await waitUntil(() => !tracker.getIsRecording(), 3000);
            await tracker.persistStateWriteQueue;
        } finally { vscode.workspace.findFiles = find; }
        await tracker.dispose();
        fs.writeFileSync(target, 'after forced pause');
        tracker = new DiffTracker(storage, 'existing');
        const opened = await tracker.restorePersistedState();
        assert.equal(opened, 'blocked');
        assert.equal(tracker.getIsRecording(), false);
        assert.equal(fs.existsSync(path.join(storage.fsPath, 'review-sessions-v1', 'incomplete')), true);
        assert.equal(disk(target), 'after forced pause');
    });

    test('SESSION-ORDER a previously absent activation witness stays absent after fencing a repaired pair', async () => {
        const { storage } = await legacyFixture();
        assert.equal(await tracker.restorePersistedState(), 'restored');
        await tracker.dispose();
        const home = path.join(storage.fsPath, 'review-sessions-v1');
        const activation = path.join(home, 'activation.json');
        const recovery = path.join(sessionDirectory(storage), 'recovery.sqlite');
        fs.renameSync(activation, activation + '.prior');
        fs.renameSync(recovery, recovery + '.prior');
        tracker = new DiffTracker(storage, 'existing');
        const outcome = await tracker.restorePersistedState();
        assert.equal(outcome, 'recovered');
        assert.equal(fs.existsSync(activation), false);
        const store = tracker.sessionStore;
        const worker = store.worker;
        await worker.close();
        await waitUntil(() => !!worker.failure, 5000);
        assert.equal(await store.retainFailureMarker('pause', () => true), true);
        assert.equal(fs.existsSync(activation), false);
        await tracker.dispose();
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'blocked');
        assert.equal(tracker.getIsRecording(), false);
    });

    test('SESSION-ORDER a lost archive receipt blocks writes until a verified reopen', async () => {
        const { storage, target } = await legacyFixture();
        assert.equal(await tracker.restorePersistedState(), 'restored');
        const worker = tracker.sessionStore.worker;
        const request = worker.request.bind(worker);
        let archived = false, laterWrites = 0;
        worker.request = async (message, authorize) => {
            if (archived && message.type === 'save') { ++laterWrites; }
            const result = await request(message, authorize);
            if (message.type === 'archive') { archived = true; throw new Error('lost archive receipt'); }
            return result;
        };
        assert.equal(await tracker.archiveCurrentSession(), false);
        assert.ok(archived);
        assert.equal(await tracker.flushPendingPersistence(), false);
        assert.equal(laterWrites, 0, 'must not publish with an unknown parent');
        await tracker.dispose();
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(tracker.getOriginalContent(target), 'original\n');
        assert.equal((await tracker.sessionStore.readArchive()).kind, 'valid');
    });

    for (const outcome of ['confirmed', 'write failed', 'lost reply', 'partial batch']) {
        test(`SESSION-UNDO reports file changes separately from history: ${outcome}`, async () => {
            const { storage, target } = await legacyFixture();
            assert.equal(await tracker.restorePersistedState(), 'restored');
            const partial = outcome === 'partial batch';
            const other = file('conflict.txt');
            if (partial) {
                seed(other, 'before', 'after');
                await scan(other);
                assert.equal((await tracker.revertAllChanges()).succeeded, 2);
                fs.writeFileSync(other, 'newer edit');
            } else { assert.ok(succeeded(await tracker.revertFile(target))); }
            assert.equal(disk(target), 'original\n');
            assert.ok(await tracker.flushPendingPersistence());

            const worker = tracker.sessionStore.worker;
            const request = worker.request.bind(worker);
            const marker = path.join(storage.fsPath, 'review-sessions-v1', 'activated');
            let attempts = 0;
            worker.request = async (message, authorize) => {
                if (message.type !== 'save' || !message.delta.edits.some(row => row.table === 'revertItems')) {
                    return request(message, authorize);
                }
                attempts++;
                if (outcome === 'write failed' || partial) {
                    fs.renameSync(marker, marker + '.offline');
                    try { return await request(message, authorize); }
                    finally { fs.renameSync(marker + '.offline', marker); }
                }
                if (outcome === 'lost reply') {
                    // Drop the committed reply before the request sees it.
                    // The real worker exit must reject the outstanding save.
                    const lose = reply => {
                        if (!reply.value?.saved) { return; }
                        worker.worker.off('message', lose);
                        reply.id = -1;
                        worker.worker.postMessage({ request: { type: 'close' }, id: -1 });
                    };
                    worker.worker.prependListener('message', lose);
                }
                return request(message, authorize);
            };
            const result = await tracker.undoLastRevert();
            assert.equal(attempts, 1);
            assert.equal(result.succeeded, 1);
            assert.equal(result.failed, Number(partial));
            assert.equal(result.results.find(row => row.filePath === target).status, 'success');
            assert.equal(disk(target), 'pending\n');
            if (partial) {
                assert.equal(disk(other), 'newer edit');
                assert.equal(result.results.find(row => row.filePath === other).status, 'conflict');
            }
            if (outcome === 'confirmed') { assert.equal(result.persistenceIssue, undefined); }
            else {
                assert.match(result.persistenceIssue, /Undo history.*[Rr]eload/);
                assert.equal(tracker.sessionStore.blocked, true);
                if (outcome === 'lost reply') { assert.match(worker.failure.message, /worker exited/); }
            }
            await tracker.dispose();
            tracker = new DiffTracker(storage, 'existing');
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.equal(tracker.revertHistory.length, Number(outcome === 'write failed' || partial));
            assert.equal(pending(target)?.currentContent, 'pending\n');
            assert.equal(disk(target), 'pending\n');
            if (partial) { assert.equal(disk(other), 'newer edit'); }
        });
    }

    test('SESSION-ORDER a flush issued during archive takes its parent from the archive receipt', async () => {
        const { storage, target } = await legacyFixture();
        assert.equal(await tracker.restorePersistedState(), 'restored');
        const worker = tracker.sessionStore.worker;
        const request = worker.request.bind(worker);
        let stopped;
        worker.request = (message, authorize) => {
            const result = request(message, authorize);
            if (message.type === 'archive') {
                tracker.stopRecording();
                stopped = tracker.flushPendingPersistence();
            }
            return result;
        };
        assert.ok(await tracker.archiveCurrentSession());
        assert.ok(stopped);
        assert.ok(await stopped, tracker.getPersistenceIssue());
        await tracker.dispose();
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(tracker.getIsRecording(), false);
        assert.equal(pending(target)?.currentContent, 'pending\n');
        const archive = await tracker.sessionStore.readArchive();
        assert.equal(archive.kind, 'valid');
        assert.equal(archive.state.isRecording, true);
    });

    for (const approve of [false, true]) {
        test(`SESSION-ORDER queued restoration compares against the actual parent, first grant=${approve}`, async () => {
            const { storage, target } = await legacyFixture();
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.ok(await tracker.flushPendingPersistence());
            const worker = tracker.sessionStore.worker;
            const request = worker.request.bind(worker);
            const load = () => request({ type: 'load' }).then(result => result.saved);
            const before = await load();
            const edits = [];
            let decisions = 0;
            worker.request = (message, authorize) => {
                if (message.type !== 'save') { return request(message, authorize); }
                edits.push(message.delta.edits.map(row => row.key));
                return request(message, () => (++decisions > 1 || approve) && authorize());
            };
            tracker.fileSnapshots.set(target, 'modified\n');
            const first = tracker.flushPendingPersistence();
            tracker.fileSnapshots.set(target, 'original\n');
            const back = tracker.flushPendingPersistence();
            assert.equal(await first, approve);
            assert.ok(await back);
            assert.equal(decisions, 2, 'even a net-zero capture needs final authorization');
            assert.deepEqual(edits, [[target], approve ? [target] : []]);
            const after = await load();
            assert.equal(after.seq, before.seq + (approve ? 2 : 0));
            if (!approve) { assert.equal(after.op, before.op); }
            tracker.fileSnapshots.set(target, 'modified\n');
            assert.ok(await tracker.flushPendingPersistence());
            assert.equal((await load()).seq, after.seq + 1, 'a later real change still commits');
            await tracker.dispose();
            tracker = new DiffTracker(storage, 'existing');
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.equal(tracker.getOriginalContent(target), 'modified\n');
        });
    }

    function inStorageProcess(storage, body, expected = 0) {
        const script = `
            const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
            const { SessionMigration } = require('./out/sessionMigration.js');
            const root = process.argv[1];
            const store = new SessionMigration(root, {maxPersistedBytes:50 * 1024 * 1024, maxPersistedSnapshots:10000});
            (async () => { try { ${body} } finally { await store.close(); } })()
                .catch(error => { console.error(error); process.exitCode = 1; });
        `;
        const result = spawnSync(process.execPath, ['-e', script, storage.fsPath], {
            cwd: path.dirname(path.dirname(require.resolve('../out/sessionMigration.js'))),
            encoding: 'utf8', windowsHide: true, timeout: 30_000
        });
        assert.equal(result.status, expected, result.error?.message ?? result.stderr);
    }

    function legacyImport(primary, archive) {
        const entry = name => {
            const raw = fs.readFileSync(name);
            return { state: tracker.parsePersistedState(JSON.parse(raw)), digest: createHash('sha256').update(raw).digest('hex') };
        };
        return { session: { ...entry(primary), recovered: false }, archive: entry(archive) };
    }

    function interruptSetup(storage, input, role, point) {
        inStorageProcess(storage, `
            assert.equal(store.open(), 'import');
            const { SqliteDatabase } = require('./out/sqliteDatabase.js');
            const exec = SqliteDatabase.prototype.exec;
            const point = ${JSON.stringify(point)};
            SqliteDatabase.prototype.exec = function (sql) {
                if (path.basename(this.file) !== '${role}.sqlite') { return exec.call(this, sql); }
                if (point === 'empty' || (point === 'before-schema' && sql.includes('CREATE TABLE store(')) ||
                    (point === 'before-commit' && sql === 'COMMIT')) { process.exit(86); }
                const result = exec.call(this, sql);
                if (point === 'after-commit' && sql === 'COMMIT') { process.exit(86); }
                return result;
            };
            store.migrate(${JSON.stringify(input)});
        `, 86);
    }

    for (const role of ['main', 'recovery']) {
        for (const point of ['empty', 'before-schema', 'before-commit', 'after-commit']) {
            test(`SESSION-SETUP resumes an interrupted ${role} creation at ${point}`, async () => {
                const { storage, target, primary, backup, archive } = await legacyFixture();
                const sources = [primary, backup, archive].map(file => [file, disk(file)]);
                interruptSetup(storage, legacyImport(primary, archive), role, point);
                const home = path.join(storage.fsPath, 'review-sessions-v1');
                const reservation = disk(path.join(home, 'preparing.json'));
                const original = path.join(home, JSON.parse(reservation).directory);
                const file = path.join(original, role + '.sqlite');
                const before = fs.readFileSync(file);
                const journals = fs.readdirSync(original).filter(name => /-(wal|journal)$/.test(name))
                    .map(name => [name, fs.readFileSync(path.join(original, name))]);
                assert.equal(before.length === 0, point === 'empty');
                for (const [name, bytes] of sources) { assert.equal(disk(name), bytes); }
                assert.ok(!fs.existsSync(path.join(home, 'handoff.json')) && !fs.existsSync(path.join(home, 'current.json')));

                assert.equal(await tracker.restorePersistedState(), 'restored', tracker.getPersistenceIssue());
                const active = sessionDirectory(storage);
                if (point === 'after-commit') {
                    assert.equal(active, original, 'committed schema, including one still in WAL, must be reused');
                } else {
                    assert.notEqual(active, original);
                    assert.deepEqual(fs.readFileSync(file), before, 'do not overwrite an unidentified database');
                    for (const [name, bytes] of journals) {
                        assert.deepEqual(fs.readFileSync(path.join(original, name)), bytes, name);
                    }
                    const retained = fs.readdirSync(home).filter(name => name.startsWith('retained-'));
                    assert.equal(retained.length, 1);
                    assert.equal(disk(path.join(home, retained[0])), reservation);
                }
                for (const [name, bytes] of sources) { assert.equal(disk(path.join(active, 'legacy', path.basename(name))), bytes); }
                assert.equal(await tracker.previewLegacyCleanup(), undefined);
                await tracker.dispose();
                tracker = new DiffTracker(storage, 'existing');
                assert.equal(await tracker.restorePersistedState(), 'restored');
                assert.equal(sessionDirectory(storage), active);
                assert.equal(tracker.getOriginalContent(target), 'original\n');
                assert.equal(pending(target)?.currentContent, 'pending\n');
                const saved = await tracker.sessionStore.readArchive();
                assert.equal(saved.kind, 'valid');
                assert.equal(new Map(saved.state.fileSnapshots).get(target), 'archived\n');
            });
        }
    }

    test('SESSION-SETUP the empty recovery and its verified main stay reserved through retirement', async () => {
        const { storage, target, primary, archive } = await legacyFixture();
        const input = legacyImport(primary, archive);
        interruptSetup(storage, input, 'recovery', 'before-commit');
        inStorageProcess(storage, `
            assert.equal(store.open(), 'import');
            const rename = fs.renameSync;
            let checked = 0;
            fs.renameSync = (from, to) => {
                if (path.basename(from) === 'preparing.json' && path.basename(to).startsWith('retained-')) {
                    const dir = JSON.parse(fs.readFileSync(from, 'utf8')).directory;
                    for (const role of ['main', 'recovery']) {
                        const file = path.join(path.dirname(from), dir, role + '.sqlite');
                        const probe = require('node:child_process').spawnSync(process.execPath, ['-e', \`
                            const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
                            try { require('node:assert/strict').throws(() => db.exec('PRAGMA user_version=99'), /locked/); }
                            finally { db.close(); }
                        \`, file], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
                        assert.equal(probe.status, 0, probe.stderr);
                        checked++;
                    }
                }
                return rename(from, to);
            };
            store.migrate(${JSON.stringify(input)});
            assert.equal(checked, 2);
        `);
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(tracker.getOriginalContent(target), 'original\n');
    });

    test('SESSION-SETUP a foreign schema version is not evidence of a fresh reservation', async () => {
        const { storage, primary, archive, bytes } = await legacyFixture();
        interruptSetup(storage, legacyImport(primary, archive), 'main', 'before-schema');
        const home = path.join(storage.fsPath, 'review-sessions-v1');
        const reservation = disk(path.join(home, 'preparing.json'));
        const file = path.join(home, JSON.parse(reservation).directory, 'main.sqlite');
        const { SqliteDatabase } = require('../out/sqliteDatabase.js');
        const other = new SqliteDatabase(file, false);
        try { other.exec('PRAGMA user_version=99'); }
        finally { other.close(); }
        const before = fs.readFileSync(file);
        assert.equal(await tracker.restorePersistedState(), 'blocked');
        assert.equal(disk(path.join(home, 'preparing.json')), reservation);
        assert.deepEqual(fs.readFileSync(file), before);
        assert.equal(disk(primary), bytes);
        assert.equal(fs.existsSync(path.join(home, 'current.json')), false);
    });

    for (const point of ['archive5', 'clear', 'before-journal', 'journal', 'first-file', 'switch']) {
        test(`SESSION-SQLITE interrupted migration resumes exactly once at ${point}`, async () => {
            const { storage, target, primary, backup, archive, bytes } = await legacyFixture();
            const input = legacyImport(primary, archive);
            const stop = { 'before-journal': 'handoff.json', journal: 'handoff.json',
                'first-file': 'session-state.json', switch: 'current.json' }[point];
            const interrupt = () => inStorageProcess(storage, `
                assert.equal(store.open(), 'import');
                const { SqliteSession } = require('./out/sqliteSession.js');
                const save = SqliteSession.prototype.save;
                SqliteSession.prototype.save = function (...args) {
                    const result = save.apply(this, args);
                    if (args[2] === ${JSON.stringify(point)}) { process.exit(86); }
                    return result;
                };
                const rename = fs.renameSync;
                fs.renameSync = (from, to) => {
                    if (${point === 'before-journal'} && path.basename(to) === 'handoff.json') { process.exit(86); }
                    rename(from, to);
                    if (path.basename(to) === ${JSON.stringify(stop)}) { process.exit(86); }
                };
                store.migrate(${JSON.stringify(input)});
            `, 86);
            interrupt();
            if (point === 'before-journal') {
                const home = path.join(storage.fsPath, 'review-sessions-v1');
                const candidates = () => fs.readdirSync(home).filter(name => name.startsWith('store-'));
                const [first] = candidates();
                const copies = () => ['main', 'recovery'].map(role => {
                    const file = path.join(home, first, `${role}.sqlite`);
                    const stat = fs.statSync(file, { bigint: true });
                    return [stat.ino, stat.size, createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
                });
                const written = copies();
                interrupt();
                assert.deepEqual(candidates(), [first], 'retry must not make another unregistered pair');
                assert.deepEqual(copies(), written, 'retry must reuse the verified import without rewriting it');
                assert.equal(fs.existsSync(path.join(home, 'handoff.json')), false);
                assert.equal(fs.existsSync(path.join(storage.fsPath, 'session-state.unsaved')), false);
            }
            if (point !== 'first-file' && point !== 'switch') {
                assert.equal(disk(primary), bytes);
                assert.equal(disk(backup), bytes);
            }
            assert.equal(await tracker.restorePersistedState(), 'restored', tracker.getPersistenceIssue());
            const directory = sessionDirectory(storage);
            assert.equal(tracker.getOriginalContent(target), 'original\n');
            assert.equal(pending(target)?.currentContent, 'pending\n');
            assert.equal(fs.readdirSync(path.join(directory, 'legacy')).length, 3);
            assert.equal(fs.readdirSync(path.dirname(directory)).filter(name => name.startsWith('store-')).length, 1);
            assert.ok(!fs.existsSync(primary) && !fs.existsSync(backup) && !fs.existsSync(archive));
            assert.equal(disk(path.join(directory, 'legacy', path.basename(primary))), bytes);
            const witness = JSON.parse(disk(path.join(path.dirname(directory), 'activation.json')));
            assert.equal(witness.raw, disk(path.join(path.dirname(directory), 'current.json')));
            assert.equal(witness.switchedBy, process.pid, 'resuming an import is not a post-switch restart');
            await tracker.dispose();
            tracker = new DiffTracker(storage, 'sqlite');
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.equal(await tracker.previewLegacyCleanup(), undefined, 'a new worker in the same host cannot offer cleanup');
            assert.equal(sessionDirectory(storage), directory);
            assert.equal(tracker.getOriginalContent(target), 'original\n');
        });
    }

    function interruptBeforeHandoff(storage, input) {
        inStorageProcess(storage, `
            assert.equal(store.open(), 'import');
            const rename = fs.renameSync;
            fs.renameSync = (from, to) => {
                if (path.basename(to) === 'handoff.json') { process.exit(86); }
                rename(from, to);
            };
            store.migrate(${JSON.stringify(input)});
        `, 86);
    }

    for (const damage of ['empty', 'malformed']) {
        test(`SESSION-SETUP a verified import can still repair the recovery file when ${damage}`, async () => {
            const { storage, target, primary, archive } = await legacyFixture();
            interruptBeforeHandoff(storage, legacyImport(primary, archive));
            const home = path.join(storage.fsPath, 'review-sessions-v1');
            const folder = path.join(home, JSON.parse(disk(path.join(home, 'preparing.json'))).directory);
            fs.writeFileSync(path.join(folder, 'recovery.sqlite'), damage === 'empty' ? '' : 'not a database');
            assert.equal(await tracker.restorePersistedState(), 'restored', tracker.getPersistenceIssue());
            assert.equal(sessionDirectory(storage), folder);
            assert.equal(tracker.getOriginalContent(target), 'original\n');
            assert.equal((await tracker.sessionStore.readArchive()).kind, 'valid');
        });
    }

    test('SESSION-SQLITE an interrupted import cannot reuse changed legacy data or a substituted directory', async () => {
        const { storage, target, primary, backup, archive, bytes } = await legacyFixture();
        interruptBeforeHandoff(storage, legacyImport(primary, archive));
        const home = path.join(storage.fsPath, 'review-sessions-v1');
        const reserved = JSON.parse(disk(path.join(home, 'preparing.json')));
        const folder = path.join(home, reserved.directory);
        const old = folder + '.parked';
        fs.renameSync(folder, old);
        fs.mkdirSync(folder);
        assert.equal(await tracker.restorePersistedState(), 'blocked');
        assert.equal(disk(primary), bytes);
        assert.deepEqual(fs.readdirSync(folder), []);
        await tracker.dispose();
        fs.renameSync(folder, folder + '.substitute');
        fs.renameSync(old, folder);
        const updated = { ...JSON.parse(bytes), fileSnapshots: [[target, 'new source\n']] };
        fs.writeFileSync(primary, JSON.stringify(updated));
        tracker = new DiffTracker(storage, 'sqlite');
        assert.equal(await tracker.restorePersistedState(), 'restored', tracker.getPersistenceIssue());
        assert.equal(tracker.getOriginalContent(target), 'new source\n');
        assert.notEqual(sessionDirectory(storage), folder);
        assert.ok(fs.existsSync(path.join(folder, 'main.sqlite')));
        assert.ok(fs.existsSync(path.join(folder, 'recovery.sqlite')));
        assert.equal(disk(path.join(sessionDirectory(storage), 'legacy', path.basename(backup))), bytes);
        const retained = fs.readdirSync(home).filter(name => name.startsWith('retained-'));
        assert.equal(retained.length, 1);
        assert.deepEqual(JSON.parse(disk(path.join(home, retained[0]))), reserved);
    });

    for (const operation of ['keep', 'restore']) {
        test(`SESSION-SQLITE resolves a verified legacy ${operation} intent before taking inventory`, async () => {
            const { storage, primary, target, bytes } = await legacyFixture();
            const before = path.join(storage.fsPath, `session-state.pre-${operation}.json`);
            const intent = path.join(storage.fsPath, `session-state.${operation}-in-progress.json`);
            const candidate = JSON.parse(bytes);
            candidate.fileSnapshots = [[target, 'unapproved\n']];
            fs.writeFileSync(primary, JSON.stringify(candidate));
            fs.writeFileSync(before, bytes);
            fs.writeFileSync(intent, JSON.stringify({ version: 1, backupSha256: createHash('sha256').update(bytes).digest('hex') }));
            fs.writeFileSync(path.join(storage.fsPath, 'session-state.unsaved'), 'interrupted');
            assert.equal(await tracker.restorePersistedState(), 'recovered', tracker.getPersistenceIssue());
            assert.equal(tracker.sessionStore.incremental, true);
            assert.equal(tracker.getOriginalContent(target), 'original\n');
            assert.equal(fs.existsSync(intent), false);
            assert.equal(fs.existsSync(primary), false);
            await tracker.dispose();
            tracker = new DiffTracker(storage, 'existing');
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.equal(pending(target)?.currentContent, 'pending\n');
        });
    }

    test('SESSION-SQLITE dual legacy intents block migration without altering any source', async () => {
        const { storage, primary, backup, bytes } = await legacyFixture();
        for (const kind of ['keep', 'restore']) {
            fs.writeFileSync(path.join(storage.fsPath, `session-state.${kind}-in-progress.json`), 'unknown');
        }
        assert.equal(await tracker.restorePersistedState(), 'blocked');
        assert.equal(await tracker.flushPendingPersistence(), false);
        assert.equal(disk(primary), bytes);
        assert.equal(disk(backup), bytes);
        assert.equal(fs.existsSync(path.join(storage.fsPath, 'review-sessions-v1', 'current.json')), false);
    });

    test('SESSION-SQLITE process death at the archive decision never publishes an unapproved candidate', async () => {
        const { storage, target } = await legacyFixture();
        assert.equal(await tracker.restorePersistedState(), 'restored');
        await tracker.dispose();
        inStorageProcess(storage, `
            assert.equal(store.open(), 'active');
            const pair = store.session;
            const current = pair.read();
            const row = current.edits.find(entry => entry.table === 'fileSnapshots');
            const json = JSON.stringify([row.key, 'unapproved']);
            store.markFailure(pair.head);
            await pair.publish({
                bytes: current.bytes + Buffer.byteLength(json) - Buffer.byteLength(row.json),
                snapshotCount: current.snapshotCount, header: current.header, edits: [{ ...row, json }]
            }, () => process.exit(87));
        `, 87);
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'restored', tracker.getPersistenceIssue());
        assert.equal(tracker.getOriginalContent(target), 'original\n');
        assert.equal(pending(target)?.currentContent, 'pending\n');
        assert.equal((await tracker.sessionStore.readArchive()).kind, 'valid');
    });

    for (const point of ['prepared', 'decision', 'confirmed', 'complete']) {
        test(`SESSION-SQLITE resident archive switch keeps the primary decision at ${point}`, async () => {
            const { storage, target } = await activatedFixture();
            inStorageProcess(storage, `
                assert.equal(await store.open(true), 'active');
                const pair = store.session;
                const peer = pair.replica;
                const send = peer.request.bind(peer);
                const prior = await pair.readActive();
                const old = await pair.readActiveArchive();
                assert.notEqual(old.op, prior.op);
                peer.request = async message => {
                    if (message.type === 'confirmArchive' && '${point}' === 'decision') { process.exit(86); }
                    const result = await send(message);
                    if (message.type === 'stageArchive' && '${point}' === 'prepared') { process.exit(86); }
                    if (message.type === 'confirmArchive' && '${point}' === 'confirmed') { process.exit(86); }
                    return result;
                };
                await pair.archiveActive(() => store.checkActive());
                assert.equal(pair.replica, peer);
                assert.equal((await pair.readActiveArchive()).op, pair.head);
                assert.equal((await pair.readActive()).seq, prior.seq + 1);
            `, point === 'complete' ? 0 : 86);
            tracker = new DiffTracker(storage, 'existing');
            assert.equal(await tracker.restorePersistedState(), 'restored', tracker.getPersistenceIssue());
            assert.equal(tracker.getOriginalContent(target), 'original\n');
            const archived = await tracker.sessionStore.readArchive();
            assert.equal(archived.kind, 'valid');
            assert.equal(new Map(archived.state.fileSnapshots).get(target), point === 'prepared' ? 'archived\n' : 'original\n');
            assert.equal(pending(target)?.currentContent, 'pending\n');
        });
    }

    for (const resident of [false, true]) {
        test(`SESSION-SQLITE archive rejects lost ownership after staging with resident=${resident}`, async () => {
            const { storage, target } = await activatedFixture();
            inStorageProcess(storage, `
                assert.equal(await store.open(${resident}), 'active');
                const pair = store.session;
                const prior = await pair.readActive();
                const old = await pair.readActiveArchive();
                assert.notEqual(old.op, prior.op);
                const stage = pair.main.stage.bind(pair.main);
                const fence = path.join(root, 'session-state.unsaved');
                let prepared = false;
                pair.main.stage = (...args) => {
                    const receipt = stage(...args);
                    fs.renameSync(fence, fence + '.held');
                    prepared = true;
                    return receipt;
                };
                try {
                    await assert.rejects(pair.archiveActive(() => store.checkActive()));
                    assert.equal(prepared, true);
                } finally {
                    if (prepared) { fs.renameSync(fence + '.held', fence); }
                }
                await assert.rejects(pair.readActive(), 'must reopen before trusting either decision');
            `);
            tracker = new DiffTracker(storage, 'existing');
            assert.equal(await tracker.restorePersistedState(), 'restored', tracker.getPersistenceIssue());
            assert.equal(tracker.getOriginalContent(target), 'original\n');
            const archived = await tracker.sessionStore.readArchive();
            assert.equal(archived.kind, 'valid');
            assert.equal(new Map(archived.state.fileSnapshots).get(target), 'archived\n');
            assert.equal(pending(target)?.currentContent, 'pending\n');
        });
    }

    async function restartWithLegacyCopies() {
        const fixture = await legacyFixture();
        const { storage, primary, archive } = fixture;
        inStorageProcess(storage, `
            assert.equal(store.open(), 'import');
            store.migrate(${JSON.stringify(legacyImport(primary, archive))});
        `);
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.deepEqual(tracker.getReviewStorageStatus(), { backend: 'sqlite', cleanup: 'preview' });
        return fixture;
    }

    test('ISSUE-130 open storage views regain cleanup after Undo settles', async () => {
        const { target } = await restartWithLegacyCopies();
        assert.ok(succeeded(await tracker.revertFile(target)));
        const published = [];
        const subscription = tracker.onDidChangeLifecycleState(() => published.push(tracker.getReviewStorageStatus().cleanup));
        try {
            assert.equal((await tracker.undoLastRevert()).succeeded, 1);
            assert.equal(published.at(-1), 'preview', 'the final published state must not leave both views busy');
            assert.equal(tracker.getOriginalContent(target), 'original\n');
        } finally { subscription.dispose(); }
    });

    test('ISSUE-130 a lost storage worker disables cleanup until the workspace is reopened', async () => {
        await restartWithLegacyCopies();
        const published = [];
        const subscription = tracker.onDidChangeLifecycleState(() => published.push(tracker.getReviewStorageStatus()));
        try {
            // Lose the real worker at the process boundary while a view is open.
            await tracker.sessionStore.worker.worker.terminate();
            assert.deepEqual(tracker.getReviewStorageStatus(), { backend: 'offline', cleanup: 'none' });
            assert.deepEqual(published.at(-1), { backend: 'offline', cleanup: 'none' });
            assert.equal(await tracker.previewLegacyCleanup(), undefined);
        } finally { subscription.dispose(); }
    });

    test('ISSUE-130 cleanup after a host restart reports the verified copies and respects late scope changes', async () => {
        const { target } = await restartWithLegacyCopies();
        const { sessionEpoch } = tracker.getMonitoringLifecycleStatus();
        const preview = await tracker.previewLegacyCleanup();
        assert.equal(preview.files.length, 3);
        const updates = [];
        await assert.rejects(tracker.cleanupLegacyCopies(preview.token, sessionEpoch, () => false));
        assert.deepEqual(await tracker.previewLegacyCleanup(), preview);
        const result = await tracker.cleanupLegacyCopies(preview.token, sessionEpoch, () => true, update => {
            updates.push(update);
            if (update.completed === 1) { throw new Error('closed panel'); }
        });
        assert.deepEqual(result.removed.sort(), preview.files.map(item => item.name).sort());
        assert.deepEqual(updates.filter(event => event.phase === 'cleanup').map(event => [event.completed, event.total]),
            [[1, 3], [2, 3], [3, 3]]);
        assert.deepEqual(tracker.getReviewStorageStatus(), { backend: 'sqlite', cleanup: 'none' });
        assert.equal(tracker.getOriginalContent(target), 'original\n');
    });

    test('SESSION-SQLITE cleanup waits for restart, rejects stale consent, reports partial failure and preserves live recovery', async () => {
        const { storage, target, primary, backup } = await legacyFixture();
        const comments = path.join(storage.fsPath, 'review-comments');
        fs.mkdirSync(comments);
        fs.writeFileSync(path.join(comments, 'keep.json'), 'unchanged');
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(await tracker.offerLegacyCleanup(), false);
        const other = file('undo-kept.txt');
        seed(other, 'original\n', 'edited\n');
        await scan(other);
        assert.ok(succeeded(await tracker.revertFile(other)));
        await tracker.dispose();
        const directory = sessionDirectory(storage);
        const legacy = path.join(directory, 'legacy');
        inStorageProcess(storage, `
            assert.equal(store.open(), 'active');
            assert.equal(store.offer(), true);
            assert.equal(store.offer(), false);
            const preview = store.preview();
            assert.equal(preview.files.length, 3);
            assert.throws(() => store.cleanup(preview.token, () => false));
            assert.deepEqual(store.preview(), preview);
            const dir = ${JSON.stringify(legacy)};
            const file = path.join(dir, 'session-state.json');
            fs.renameSync(file, file + '.original');
            fs.copyFileSync(file + '.original', file);
            assert.throws(() => store.cleanup(preview.token, () => true));
            assert.equal(store.preview().files.length, 2, 'identical bytes in a different file must not be deleted');
            fs.renameSync(file, file + '.substitute');
            fs.renameSync(file + '.original', file);
            const unlink = fs.unlinkSync;
            fs.unlinkSync = name => {
                if (name === file) { throw Object.assign(new Error('in use'), {code:'EBUSY'}); }
                unlink(name);
            };
            const partial = store.cleanup(store.preview().token, () => true);
            fs.unlinkSync = unlink;
            assert.equal(partial.removed.length, 2);
            assert.deepEqual(partial.retained, ['session-state.json']);
            assert.throws(() => store.cleanup(preview.token, () => true));
            assert.ok(fs.existsSync(file));
        `);
        assert.ok(fs.existsSync(path.join(legacy, path.basename(primary))));
        assert.ok(!fs.existsSync(path.join(legacy, path.basename(backup))));
        inStorageProcess(storage, `
            assert.equal(store.open(), 'active');
            assert.equal(store.offer(), false);
            const next = store.preview();
            assert.equal(next.files.length, 1);
            assert.deepEqual(store.cleanup(next.token, () => true), {removed:['session-state.json'], retained:[]});
            assert.equal(store.preview().files.length, 0);
        `);
        assert.deepEqual(fs.readdirSync(legacy), ['session-state.json.substitute']);
        assert.equal(disk(path.join(comments, 'keep.json')), 'unchanged');
        fs.writeFileSync(path.join(directory, 'main.sqlite'), 'damaged database');
        tracker = new DiffTracker(storage, 'sqlite');
        assert.equal(await tracker.restorePersistedState(), 'recovered', tracker.getPersistenceIssue());
        assert.equal(pending(target)?.currentContent, 'pending\n');
        assert.equal((await tracker.sessionStore.readArchive()).kind, 'valid');
        assert.equal((await tracker.undoLastRevert()).succeeded, 1);
        assert.equal(disk(other), 'edited\n');
    });

    test('SESSION-SQLITE no deletion through hard links or a substituted legacy directory', async () => {
        const { storage, primary, target } = await legacyFixture();
        assert.equal(await tracker.restorePersistedState(), 'restored');
        await tracker.dispose();
        const legacy = path.join(sessionDirectory(storage), 'legacy');
        const old = path.join(legacy, path.basename(primary));
        fs.renameSync(old, old + '.original');
        fs.linkSync(target, old);
        inStorageProcess(storage, `
            assert.equal(store.open(), 'active');
            const preview = store.preview();
            assert.deepEqual(preview.retained, ['session-state.json']);
            const dir = ${JSON.stringify(legacy)};
            fs.renameSync(dir, dir + '.moved');
            fs.mkdirSync(dir);
            assert.throws(() => store.cleanup(preview.token, () => true));
            assert.equal(fs.readdirSync(dir + '.moved').length, 4);
        `);
        assert.equal(disk(target), 'pending\n');
        tracker = new DiffTracker(storage, 'sqlite');
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(tracker.getOriginalContent(target), 'original\n');
    });

    test('SESSION-SQLITE quota and SQLite disk-full failures leave the last confirmed baseline usable', async () => {
        const { storage, target } = await legacyFixture();
        assert.equal(await tracker.restorePersistedState(), 'restored');
        const previous = tracker.maxPersistedBytes;
        tracker.maxPersistedBytes = 1;
        assert.equal(succeeded(await tracker.keepAllChangesInFile(target)), false);
        assert.equal(tracker.getOriginalContent(target), 'original\n');
        tracker.maxPersistedBytes = previous;
        assert.ok(await tracker.flushPendingPersistence());
        await tracker.dispose();
        const folder = sessionDirectory(storage);
        const { SqliteSession, materialize } = require('../out/sqliteSession.js');
        const raw = disk(path.join(path.dirname(folder), 'current.json'));
        const identity = createHash('sha256').update(raw).digest('hex');
        const pair = new SqliteSession(folder, identity, false);
        try {
            const current = pair.read();
            const limit = pair.main.first('PRAGMA page_count');
            assert.equal(pair.main.first('PRAGMA max_page_count=' + limit), limit);
            const changed = current.edits.find(row => row.table === 'fileSnapshots' && row.key === target);
            const json = JSON.stringify([target, 'x'.repeat(1_000_000)]);
            let authorized = false;
            await assert.rejects(pair.publish({
                header: current.header, snapshotCount: 1,
                bytes: current.bytes + Buffer.byteLength(json) - Buffer.byteLength(changed.json),
                edits: [{ ...changed, json }]
            }, () => { authorized = true; return true; }), /full/i);
            assert.equal(authorized, false);
        } finally { await pair.rejoin(false); pair.close(); }
        const reopened = new SqliteSession(folder, identity, false);
        try { assert.equal(new Map(materialize(reopened.read()).fileSnapshots).get(target), 'original\n'); }
        finally { reopened.close(); }
        tracker = new DiffTracker(storage, 'sqlite');
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(pending(target)?.currentContent, 'pending\n');
    });

    for (const side of ['main', 'recovery']) {
        test(`SESSION-SQLITE one approved ${side} commit can repair only its exact parent`, async () => {
            const { SessionCopy, SqliteSession, materialize } = require('../out/sqliteSession.js');
            const { importSession } = require('../out/sessionProjection.js');
            const { storage, target } = await legacyFixture();
            assert.equal(await tracker.restorePersistedState(), 'restored');
            const limits = { maxPersistedSnapshots: tracker.maxPersistedSnapshots, maxPersistedBytes: tracker.maxPersistedBytes };
            const source = tracker.buildPersistedState();
            const initial = importSession(source, limits, value => tracker.parsePersistedState(value));
            const folder = file('split-commit');
            fs.mkdirSync(folder);
            const pair = new SqliteSession(folder, 'owner', true);
            try { assert.ok(pair.save(initial, () => true)); } finally { pair.close(); }
            const copy = new SessionCopy(path.join(folder, side + '.sqlite'), 'owner', side, false);
            try {
                const changed = importSession({ ...source, fileSnapshots: [[target, 'approved\n']] }, limits,
                    value => tracker.parsePersistedState(value));
                copy.stageApproved('approved:interrupted', {
                    ...changed, edits: changed.edits.map(row => ({ ...row, revision: 2 }))
                });
                copy.exec('COMMIT');
            } finally { copy.close(); }
            const reopened = new SqliteSession(folder, 'owner', false);
            try {
                assert.equal(new Map(materialize(reopened.read()).fileSnapshots).get(target), 'approved\n');
                assert.equal(reopened.head, 'approved:interrupted');
            } finally { reopened.close(); }
            const wrong = file('other-storage');
            fs.mkdirSync(wrong);
            const divergent = new SqliteSession(wrong, 'owner', true);
            try { assert.ok(divergent.save(initial, () => true)); } finally { divergent.close(); }
            fs.copyFileSync(path.join(wrong, 'main.sqlite'), path.join(folder, 'main.sqlite'));
            assert.throws(() => new SqliteSession(folder, 'owner', false), /verification failed/);
            assert.ok(fs.existsSync(sessionDirectory(storage)));
        });
    }

    const bundledFile = path.join(path.dirname(require.resolve('../out/sqliteDatabase.js')),
        `sqlite-${process.platform}-${process.arch}.node`);
    const bundled = fs.existsSync(bundledFile) ? require(bundledFile) : undefined;
    const [sqliteMajor, sqliteMinor, sqlitePatch] = (process.versions.sqlite ?? '').split('.').map(Number);
    const concurrentWal = !!bundled || (sqliteMajor === 3 && (sqliteMinor > 51 || (sqliteMinor === 51 && sqlitePatch >= 3)));

    // Use independent connections but only one SQLite library per live file:
    // separate copies in one POSIX process can silently drop each other's locks.
    function walPeer(file, readOnly = false) {
        if (bundled) {
            const handle = bundled.open(file, readOnly ? 1 : 2);
            return {
                exec: sql => bundled.query(handle, sql),
                first: sql => bundled.query(handle, sql, [])[0][0],
                close: () => bundled.close(handle)
            };
        }
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(file, { readOnly });
        return {
            exec: sql => db.exec(sql),
            first: sql => Object.values(db.prepare(sql).get())[0],
            close: () => db.close()
        };
    }

    async function openWalStore(storage) {
        const { SessionMigration } = require('../out/sessionMigration.js');
        const store = new SessionMigration(storage.fsPath, { maxPersistedBytes: 50 * 1024 * 1024, maxPersistedSnapshots: 10000 });
        assert.equal(await store.open(true), 'active');
        return store;
    }

    const snapshotDecision = approved => gate => {
        Atomics.store(gate, 0, approved ? 1 : -1);
        Atomics.notify(gate, 0);
        return approved;
    };

    async function publishSnapshot(pair, body, decide = snapshotDecision(true)) {
        const before = await pair.readActive();
        const edit = before.edits.find(row => row.table === 'fileSnapshots');
        const json = JSON.stringify([edit.key, body]);
        return pair.publish({ ...before, edits: [{ ...edit, json }],
            bytes: before.bytes + Buffer.byteLength(json) - Buffer.byteLength(edit.json) }, decide);
    }

    function bodyFixture() {
        const { SqliteSession } = require('../out/sqliteSession.js');
        const { SqliteRecovery } = require('../out/sqliteRecovery.js');
        const { changes, prepare, publish } = changeFixture();
        const folder = file('body-store');
        fs.mkdirSync(folder);
        const pair = new SqliteSession(folder, 'owner', true);
        const put = (name, text) => {
            const key = path.join(folder, name);
            tracker.fileSnapshots.set(key, text);
            changes.put('fileSnapshots', key, [key, text]);
            return key;
        };
        const save = (operation, approve = () => true) => {
            changes.setHistory(tracker.revertHistory);
            const write = prepare();
            const saved = pair.save({ header: write.capture.header, edits: write.edits,
                bytes: write.logicalBytes, snapshotCount: write.snapshotCount }, approve, operation);
            return saved ? publish(write) : undefined;
        };
        const fold = () => SqliteRecovery.foldPair(pair.main, pair.recovery, pair.main.chain, Date.now() + 600001);
        return { folder, pair, changes, put, save, fold };
    }

    test('SESSION-BODY rejecting a shared candidate preserves both slots of a retained Undo item', () => {
        const { pair, put, save } = bodyFixture();
        const { materialize } = require('../out/sqliteSession.js');
        try {
            const filePath = put('owner.txt', 'baseline');
            tracker.revertHistory = [{ id: 'undo', createdAt: '2026-01-01', items: [{
                filePath, baselineRevision: 'one', saveMode: 'disk',
                before: { exists: true, content: 'before' }, after: { exists: true, content: 'after' }
            }] }];
            const state = save();
            const copy = pair.recovery;
            const retained = copy.one("SELECT body1,body2 FROM edit WHERE tab='revertItems'");
            const keys = [put('a.txt', 'before'), put('b.txt', 'after')];
            put('unshared.txt', 'discard me');
            assert.equal(save('save', () => {
                // Model a valid unsealed receipt that aliases already owned
                // bytes. Its logical proof does not depend on physical IDs.
                for (const [i, key] of keys.entries()) {
                    const id = copy.first('SELECT body1 FROM edit WHERE seq=2 AND k=?', JSON.stringify(key));
                    copy.all('UPDATE edit SET body1=? WHERE seq=2 AND k=?', retained[i], JSON.stringify(key));
                    if (id !== retained[i]) { copy.all('DELETE FROM body WHERE id=?', id); }
                }
                assert.equal(copy.verify().length, 1);
                assert.equal(copy.pending.seq, 2);
                return false;
            }), undefined);
            assert.equal(copy.first('SELECT count(*) FROM body'), 3);
            assert.deepEqual(materialize(pair.read()), state);
        } finally { pair.close(); }
    });

    test('SESSION-BODY exact text shares storage, not existence, path, version or review decisions', async () => {
        const { pair, changes, put, save } = bodyFixture();
        const { materialize } = require('../out/sqliteSession.js');
        try {
            const texts = ['same', 'same', '', '', 'same\n', 'same\r\n', '\ufeffsame', '\ud800', '\ud800', '\ufffd', 'Same'];
            const keys = texts.map((text, i) => put(`file-${i}.txt`, text));
            tracker.baselineExistingFiles.add(keys[2]);
            changes.put('baselineExistingFiles', keys[2], keys[2]);
            const before = save('archive5');
            for (const copy of [pair.main, pair.recovery]) {
                assert.equal(copy.first('SELECT count(*) FROM body'), new Set(texts).size);
                assert.equal(copy.first('SELECT count(*) FROM body WHERE len=0'), 1);
                assert.equal(copy.first("SELECT count(*) FROM body WHERE codec='utf16le'"), 1);
            }
            assert.equal(await publishSnapshot(pair, 'same\n', snapshotDecision(false)), false);
            assert.deepEqual(materialize(await pair.readActive()), before);
            assert.ok(await publishSnapshot(pair, 'same\n'));
            const current = materialize(await pair.readActive());
            assert.equal(new Map(current.fileSnapshots).get(keys[0]), 'same\n');
            assert.equal(new Map(current.fileSnapshots).get(keys[1]), 'same');
            assert.deepEqual(current.baselineExistingFiles, [keys[2]]);
            assert.deepEqual(materialize(await pair.readActiveArchive()), before);
            await pair.rejoin();
            for (const copy of [pair.main, pair.recovery]) {
                assert.equal(copy.first('SELECT count(*) FROM body'), new Set(texts).size);
                assert.deepEqual(copy.all('SELECT revision FROM edit WHERE k=? ORDER BY seq', JSON.stringify(keys[0])), [[1], [2]]);
                assert.deepEqual(copy.all('SELECT revision FROM edit WHERE k=?', JSON.stringify(keys[1])), [[1]]);
            }
        } finally { await pair.rejoin(false); pair.close(); }
    });

    test('SESSION-BODY an equal lookup key with different bytes never supplies the before-image', () => {
        const { pair, put, save } = bodyFixture();
        const { materialize } = require('../out/sqliteSession.js');
        try {
            const data = Buffer.from('salt');
            const key = createHash('sha256').update('utf8:4:').update('mint').digest('hex');
            put('unrelated.txt', 'first generation');
            save();
            for (const copy of [pair.main, pair.recovery]) {
                // A synthetic index candidate, not a second valid receipt.
                copy.all("INSERT INTO body VALUES(2,'utf8',4,?,?)", key, data);
            }
            put('a.txt', 'mint');
            put('b.txt', 'mint');
            const current = save();
            for (const copy of [pair.main, pair.recovery]) {
                assert.equal(copy.first('SELECT count(*) FROM body WHERE checksum=?', key), 2);
                assert.equal(copy.first('SELECT count(*) FROM edit WHERE body1=2 OR body2=2'), 0);
                copy.all('DELETE FROM body WHERE id=2');
            }
            assert.deepEqual(materialize(pair.read()), current);
        } finally { pair.close(); }
    });

    test('SESSION-BODY an empty baseline and a confirmed creation retain different permissions after restart', async () => {
        const storage = Uri.file(file('empty-and-new'));
        await tracker.dispose();
        tracker = new DiffTracker(storage, 'sqlite');
        assert.equal(await tracker.restorePersistedState(), 'absent');
        tracker.isRecording = tracker.externalWatcherEnabled = tracker.snapshotInitialized = true;
        const empty = file('existing.txt'), created = file('created.txt');
        seed(empty, '', 'changed');
        await scan(empty);
        fs.writeFileSync(created, 'created');
        await tracker.onExternalFileCreated(Uri.file(created));
        assert.ok(await tracker.flushPendingPersistence());
        assert.equal(tracker.getOriginalContent(created), '');
        assert.equal(tracker.baselineExistingFiles.has(created), false);
        await tracker.dispose();
        const { DatabaseSync } = require('node:sqlite');
        for (const role of ['main', 'recovery']) {
            const db = new DatabaseSync(path.join(sessionDirectory(storage), role + '.sqlite'), { readOnly: true });
            try {
                const rows = db.prepare(`SELECT e.body1 FROM edit e JOIN body b ON b.id=e.body1
                    WHERE e.tab='fileSnapshots' AND e.k IN (?,?) AND b.len=0`).all(JSON.stringify(empty), JSON.stringify(created));
                assert.equal(rows.length, 2);
                assert.equal(rows[0].body1, rows[1].body1);
            } finally { db.close(); }
        }
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'restored', tracker.getPersistenceIssue());
        assert.equal(tracker.baselineExistingFiles.has(empty), true);
        assert.equal(tracker.baselineExistingFiles.has(created), false);
        assert.equal((await tracker.revertFile(created)).status, 'conflict');
        assert.ok(succeeded(await tracker.revertFile(empty)));
        assert.equal(disk(empty), '');
        assert.equal(disk(created), 'created');
        assert.ok(pending(created));
    });

    test('SESSION-BODY a shared body survives archive rotation, previous Undo and an interrupted final release', async () => {
        const { SqliteSession, materialize } = require('../out/sqliteSession.js');
        const { SqliteRecovery } = require('../out/sqliteRecovery.js');
        const { planRecoveryFold } = require('../out/sessionRecovery.js');
        const { folder, pair, put, save, fold } = bodyFixture();
        const count = copy => copy.first('SELECT count(*) FROM body WHERE data=?', Buffer.from('shared'));
        let previous, current;
        try {
            const filePath = put('one.txt', 'shared');
            put('two.txt', 'shared');
            const archived = save('archive5');
            put('one.txt', 'next');
            put('two.txt', 'next');
            tracker.revertHistory = [{ id: 'undo', createdAt: '2026-01-01', items: [{
                filePath, baselineRevision: 'old', saveMode: 'disk',
                before: { exists: true, content: 'next' }, after: { exists: true, content: 'shared' }
            }] }];
            const undo = save();
            assert.ok(await fold());
            assert.deepEqual(materialize(pair.readArchive()), archived);
            tracker.revertHistory = [];
            previous = save('archive5');
            assert.ok(await fold());
            for (const copy of [pair.main, pair.recovery]) {
                assert.equal(count(copy), 1);
                assert.equal(copy.first("SELECT count(*) FROM edit WHERE body1 IN (SELECT id FROM body WHERE data=?)",
                    Buffer.from('shared')), 0);
                assert.deepEqual(materialize(planRecoveryFold(copy.verify()).previous), undo);
            }
            put('one.txt', 'last');
            current = save();
            pair.main.exec(`CREATE TEMP TRIGGER stop_release BEFORE DELETE ON body
                WHEN OLD.data=CAST('shared' AS BLOB) BEGIN SELECT RAISE(ABORT, 'interrupted release'); END`);
            await assert.rejects(fold(), /interrupted release/);
            assert.equal(count(pair.main), 1);
            assert.equal(count(pair.recovery), 0);
        } finally { pair.close(); }
        const reopened = new SqliteSession(folder, 'owner', false, false);
        try {
            assert.deepEqual(materialize(reopened.read()), current);
            assert.deepEqual(materialize(reopened.readArchive()), previous);
            assert.ok(await SqliteRecovery.foldPair(reopened.main, reopened.recovery, reopened.main.chain, Date.now() + 600001));
            for (const copy of [reopened.main, reopened.recovery]) {
                assert.equal(count(copy), 0);
                assert.deepEqual(materialize(planRecoveryFold(copy.verify()).previous), previous);
            }
        } finally { reopened.close(); }
    });

    test('SESSION-BODY old duplicate references upgrade only in a verified, retryable transaction', async () => {
        const { pair, put, save, fold } = bodyFixture();
        const { materialize } = require('../out/sqliteSession.js');
        const indexed = copy => copy.first("SELECT count(*) FROM sqlite_schema WHERE type='index' AND name='body_checksum'");
        const copies = () => [pair.main, pair.recovery];
        const count = copy => copy.first('SELECT count(*) FROM body WHERE data=?', Buffer.from('old'));
        try {
            put('a.txt', 'old');
            const second = put('b.txt', 'old');
            const archived = save('archive5');
            put('c.txt', 'other');
            const current = save();
            for (const copy of copies()) {
                // Recreate the prior physical layout. The logical receipts
                // and archive manifest must still validate before the upgrade.
                copy.exec(`DROP INDEX body_checksum;
                    INSERT INTO body(codec,len,checksum,data) SELECT codec,len,checksum,data FROM body WHERE id=1`);
                copy.all('UPDATE edit SET body1=last_insert_rowid() WHERE k=?', JSON.stringify(second));
                assert.equal(count(copy), 2);
            }
            assert.deepEqual(materialize(pair.read()), current);
            assert.equal(await publishSnapshot(pair, 'other', snapshotDecision(false)), false);
            await pair.rejoin();
            for (const copy of copies()) { assert.equal(indexed(copy), 0); }
            pair.main.exec(`CREATE TEMP TRIGGER fail_merge BEFORE UPDATE OF body1 ON edit
                BEGIN SELECT RAISE(ABORT, 'merge interrupted'); END`);
            await assert.rejects(fold(), /merge interrupted/);
            assert.equal(indexed(pair.main), 0);
            assert.equal(count(pair.main), 2);
            assert.equal(count(pair.recovery), 1);
            pair.main.exec('DROP TRIGGER fail_merge');
            assert.ok(await fold());
            for (const copy of copies()) {
                assert.equal(indexed(copy), 1);
                assert.equal(count(copy), 1);
                assert.deepEqual(materialize(copy.readPinnedArchive()), archived);
            }
            assert.deepEqual(materialize(pair.read()), current);
        } finally { await pair.rejoin(false); pair.close(); }
    });

    test('SESSION-BODY interrupted multi-batch collection restores earlier batches and respects an independent pin', async () => {
        const { pair, put, save, fold } = bodyFixture();
        const { materialize } = require('../out/sqliteSession.js');
        try {
            put('reader.txt', 'held');
            const held = save();
            for (const copy of [pair.main, pair.recovery]) { copy.index.pin('reader', copy.verify()); }
            for (let i = 0; i < 145; i++) { put(`${i}.txt`, `replace-${i}`); }
            put('extra.txt', 'held');
            save();
            put('reader.txt', 'current');
            put('extra.txt', 'current');
            for (let i = 0; i < 145; i++) { put(`${i}.txt`, 'current'); }
            save();
            put('last.txt', 'current');
            const current = save();
            pair.main.exec(`CREATE TEMP TRIGGER interrupt_late BEFORE DELETE ON body
                WHEN OLD.data=CAST('replace-130' AS BLOB) BEGIN SELECT RAISE(ABORT, 'late interruption'); END`);
            await assert.rejects(fold(), /late interruption/);
            assert.equal(pair.main.first('SELECT count(*) FROM body'), 147);
            assert.equal(pair.recovery.first('SELECT count(*) FROM body'), 2);
            pair.main.exec('DROP TRIGGER interrupt_late');
            assert.ok(await fold());
            for (const copy of [pair.main, pair.recovery]) {
                assert.deepEqual(materialize(copy.index.read('reader')), held);
                assert.equal(copy.first('SELECT count(*) FROM body'), 2);
                copy.index.release('reader');
            }
            assert.deepEqual(materialize(pair.read()), current);
            put('next.txt', 'current');
            save();
            assert.ok(await fold());
            for (const copy of [pair.main, pair.recovery]) {
                assert.equal(copy.first('SELECT count(*) FROM body'), 1);
            }
        } finally { pair.close(); }
    });

    test('SESSION-BODY stopped non-text observations cannot donate a text before-image or gain review authority', async () => {
        const { storage, target, primary, backup } = await legacyFixture();
        const source = JSON.parse(disk(primary));
        const opaque = file('binary.dat'), unknown = file('unread.txt'), large = file('large.txt');
        const size = 6 * 1024 * 1024;
        source.isRecording = false;
        source.opaqueBaselineFiles = [[opaque, { reason: 'Binary content is unsupported', size: 20, mtime: 1 }]];
        source.unresolvedBaselineFiles = [[unknown, 'unreadable']];
        source.largeFileReminders = [[large, {
            observed: { exists: true, size }, acknowledged: { exists: false }, retainedReview: true
        }]];
        source.stoppedReviews = [
            { filePath: target, reviewKind: 'text', currentContent: 'pending\n' },
            { filePath: opaque, reviewKind: 'opaque', currentContent: 'original\n' },
            { filePath: unknown, reviewKind: 'unknown', currentContent: 'original\n', unavailableReason: 'unreadable' },
            { filePath: large, reviewKind: 'opaque', currentContent: '', largeFileReminder: {
                pending: true, retainedReview: true, currentExists: true, currentSize: size
            } }
        ].map(item => ({ ...item, isDeleted: false, timestamp: 1 }));
        for (const path of [primary, backup]) { fs.writeFileSync(path, JSON.stringify(source)); }
        assert.equal(await tracker.restorePersistedState(), 'restored', tracker.getPersistenceIssue());
        assert.equal(pending(unknown).reviewKind, 'unknown');
        assert.equal(pending(opaque).reviewKind, 'opaque');
        assert.equal(pending(large).largeFileReminder.currentSize, size);
        for (const key of [unknown, opaque, large]) {
            assert.equal(tracker.fileSnapshots.has(key), false);
            assert.equal(succeeded(await tracker.revertFile(key)), false);
            assert.equal(fs.existsSync(key), false);
        }
        await tracker.dispose();
        const { SqliteSession } = require('../out/sqliteSession.js');
        const { SqliteRecovery } = require('../out/sqliteRecovery.js');
        const folder = sessionDirectory(storage);
        const identity = createHash('sha256').update(disk(path.join(path.dirname(folder), 'current.json'))).digest('hex');
        const pair = new SqliteSession(folder, identity, false, false);
        try {
            assert.ok(await SqliteRecovery.foldPair(pair.main, pair.recovery, pair.main.chain, Date.now() + 600001));
            for (const copy of [pair.main, pair.recovery]) {
                const ids = [target, opaque, unknown].map(key => copy.first('SELECT body1 FROM edit WHERE tab=? AND k=? ORDER BY seq DESC LIMIT 1',
                    key === target ? 'fileSnapshots' : 'stoppedReviews', JSON.stringify(key)));
                assert.equal(new Set(ids).size, 3);
            }
        } finally { pair.close(); }
    });

    test('SESSION-BODY missing and corrupt shared Undo bytes block recovery without guessing from disk', async () => {
        const storage = Uri.file(file('damaged-storage'));
        await tracker.dispose();
        tracker = new DiffTracker(storage, 'sqlite');
        assert.equal(await tracker.restorePersistedState(), 'absent');
        tracker.isRecording = tracker.externalWatcherEnabled = tracker.snapshotInitialized = true;
        const target = file('undo.txt'), sibling = file('sibling.txt');
        seed(target, 'base', 'shared');
        seed(sibling, 'shared', 'unrelated');
        await scan(target);
        await scan(sibling);
        assert.ok(await tracker.flushPendingPersistence());
        assert.ok(succeeded(await tracker.revertFile(target)));
        assert.equal(disk(target), 'base');
        await tracker.dispose();
        const { DatabaseSync } = require('node:sqlite');
        for (const role of ['main', 'recovery']) {
            const db = new DatabaseSync(path.join(sessionDirectory(storage), role + '.sqlite'));
            try {
                const { id } = db.prepare("SELECT body1 AS id FROM edit WHERE tab='revertItems'").get();
                assert.equal(db.prepare("SELECT body1 FROM edit WHERE tab='fileSnapshots' AND k=?").get(JSON.stringify(sibling)).body1, id);
                if (role === 'main') {
                    db.exec('PRAGMA foreign_keys=OFF');
                    db.prepare('DELETE FROM body WHERE id=?').run(id);
                } else { db.prepare('UPDATE body SET data=zeroblob(len) WHERE id=?').run(id); }
            } finally { db.close(); }
        }
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'blocked');
        assert.ok(tracker.getPersistenceIssue());
        assert.equal(tracker.revertHistory.length, 0);
        assert.equal((await tracker.undoLastRevert()).succeeded, 0);
        assert.equal(disk(target), 'base');
        assert.equal(disk(sibling), 'unrelated');
    });

    for (const [fault, expected] of [
        ['stopped body', /body checksum/], ['Undo before', /body checksum/],
        ['Undo after', /receipt proof/], ['both Undo references', /receipt proof/],
        ['noncanonical Undo encoding', /noncanonical body encoding/],
        ['Undo order', /receipt proof/], ['Undo header', /receipt proof/],
        ['folded Undo reference', /recovery manifest/], ['missing slot', /second body slot/],
        ['activation checksum', /activation checksum/], ['activation identity', /activation store identity/]
    ]) {
        test(`SESSION-READER independent installed check rejects a damaged ${fault}`, async () => {
            const { readInstalledReview } = require('./installed/driver/extension.cjs');
            const { DatabaseSync } = require('node:sqlite');
            const storage = Uri.file(file('installed-evidence'));
            await tracker.dispose();
            tracker = new DiffTracker(storage, 'sqlite');
            assert.equal(await tracker.restorePersistedState(), 'absent');
            tracker.isRecording = tracker.externalWatcherEnabled = tracker.snapshotInitialized = true;
            const target = file('reverted.txt'), pendingFile = file('pending.txt');
            const pendingBaseline = 'before\ud800'; // Requires a lossless UTF-16LE body.
            seed(target, 'base', 'user edit');
            seed(pendingFile, pendingBaseline, 'frozen edit');
            await scan(target);
            await scan(pendingFile);
            assert.ok(succeeded(await tracker.revertFile(target)));
            assert.ok(await tracker.flushPendingPersistence());
            tracker.stopRecording();
            assert.ok(await tracker.flushPendingPersistence());
            await tracker.dispose();

            const folder = sessionDirectory(storage);
            const home = path.dirname(folder);
            const current = path.join(home, 'current.json');
            const activation = path.join(home, 'activation.json');
            if (fault === 'folded Undo reference') {
                // A different fold position is valid. The older Undo body is
                // now covered by the main manifest, not its deleted receipt.
                const { SessionCopy } = require('../out/sqliteSession.js');
                const identity = createHash('sha256').update(disk(current)).digest('hex');
                const copy = new SessionCopy(path.join(folder, 'main.sqlite'), identity, 'main', false);
                try {
                    const proof = await copy.index.prepareFold(copy, copy.chain);
                    await copy.index.finishFold(copy, proof);
                } finally { copy.close(); }
            }
            // The product has closed. Keep the independent test mutations in
            // an open WAL so the checker must also read uncheckpointed bytes.
            const main = new DatabaseSync(path.join(folder, 'main.sqlite'));
            const recovery = new DatabaseSync(path.join(folder, 'recovery.sqlite'));
            try {
                for (const db of [main, recovery]) { db.exec('BEGIN IMMEDIATE; COMMIT'); }
                const saved = readInstalledReview(current);
                assert.equal(saved.isRecording, false);
                assert.equal(new Map(saved.fileSnapshots).get(pendingFile), pendingBaseline);
                assert.deepEqual(saved.revertHistory.map(record => record.items.map(item =>
                    [item.filePath, item.before.content, item.after.content])), [[[target, 'user edit', 'base']]]);
                assert.equal(saved.stoppedReviews.find(item => item.filePath === pendingFile).currentContent, 'frozen edit');
                if (fault.startsWith('activation')) {
                    const witness = JSON.parse(disk(activation));
                    if (fault === 'activation checksum') { witness.checksum = '0'.repeat(64); }
                    else {
                        witness.storeId = 'unrelated directory';
                        witness.checksum = createHash('sha256').update(JSON.stringify([
                            witness.raw, witness.storeId, witness.switchedBy
                        ])).digest('hex');
                    }
                    fs.writeFileSync(activation, JSON.stringify(witness));
                } else if (fault === 'missing slot') {
                    for (const db of [main, recovery]) {
                        assert.equal(db.prepare("UPDATE edit SET body2=NULL WHERE tab='revertItems'").run().changes, 1);
                    }
                } else if (fault === 'noncanonical Undo encoding') {
                    // The logical text, both receipt chains and both checksums still agree.
                    const data = Buffer.from('user edit', 'utf16le');
                    const checksum = createHash('sha256').update(`utf16le:${data.length}:`).update(data).digest('hex');
                    for (const db of [main, recovery]) {
                        const { body1 } = db.prepare("SELECT body1 FROM edit WHERE tab='revertItems'").get();
                        assert.equal(db.prepare("UPDATE body SET codec='utf16le',len=?,checksum=?,data=? WHERE id=?")
                            .run(data.length, checksum, data, body1).changes, 1);
                    }
                } else if (fault === 'Undo order') {
                    assert.equal(main.prepare("UPDATE edit SET ord=ord+1 WHERE tab='revertItems'").run().changes, 1);
                } else if (fault === 'Undo header') {
                    assert.equal(main.prepare(`UPDATE edit SET detail=json_set(detail,'$.id','other')
                        WHERE tab='revertHistory'`).run().changes, 1);
                } else if (fault === 'Undo after' || fault === 'both Undo references' || fault === 'folded Undo reference') {
                    // Both bodies have valid checksums. Even the same wrong
                    // reference in *both* copies must invalidate the receipt.
                    for (const db of fault === 'both Undo references' ? [main, recovery] : [main]) {
                        assert.equal(db.prepare("UPDATE edit SET body2=body1 WHERE tab='revertItems' AND body2<>body1").run().changes, 1);
                    }
                } else {
                    const tab = fault === 'stopped body' ? 'stoppedReviews' : 'revertItems';
                    for (const db of [main, recovery]) {
                        const { body1 } = db.prepare('SELECT body1 FROM edit WHERE tab=? AND body1 IS NOT NULL').get(tab);
                        assert.equal(db.prepare('UPDATE body SET data=zeroblob(len) WHERE id=?').run(body1).changes, 1);
                    }
                }
                assert.throws(() => readInstalledReview(current), expected);
            } finally { main.close(); recovery.close(); }
        });
    }

    test('SESSION-WAL neither writer publishes without an explicit shared grant', async () => {
        const { storage, target } = await activatedFixture();
        const store = await openWalStore(storage);
        try {
            const pair = store.session;
            const before = pair.head;
            for (const response of [undefined, true]) {
                let cell;
                assert.equal(await publishSnapshot(pair, 'not authorized', gate => {
                    cell = gate;
                    return response;
                }), false);
                assert.equal(Atomics.compareExchange(cell, 0, 0, 1), -1, 'late grants must be refused');
                assert.equal((await pair.readActive()).op, before);
            }
        } finally { await store.close(); }
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(tracker.getOriginalContent(target), 'original\n');
    });

    test('SESSION-WAL both resident copies exclude another writer between decisions', async () => {
        const { storage, main, backup } = await activatedFixture();
        const store = await openWalStore(storage);
        try {
            const pair = store.session;
            if (bundled) {
                assert.equal(pair.main.first('SELECT sqlite_version()'), '3.55.0');
                assert.equal(pair.main.first('SELECT sqlite_source_id()'), bundled.sourceId);
                assert.equal(pair.main.first("SELECT sqlite_compileoption_used('THREADSAFE=1')"), 1);
                assert.equal(pair.main.first("SELECT sqlite_compileoption_used('OMIT_LOAD_EXTENSION')"), 1);
            }
            const before = pair.head;
            for (const approved of [false, true]) {
                assert.equal(await publishSnapshot(pair, 'after', snapshotDecision(approved)), approved);
                assert.equal(pair.head !== before, approved);
                for (const file of [main, backup]) {
                    const other = walPeer(file);
                    try {
                        assert.throws(() => other.exec('BEGIN IMMEDIATE'), /locked/);
                        other.exec('PRAGMA query_only=ON');
                        const read = () => other.first('SELECT head FROM store');
                        if (concurrentWal) {
                            assert.equal(read(), pair.head);
                            assert.equal(other.first('PRAGMA main.wal_checkpoint(PASSIVE)'), 0);
                        } else {
                            assert.throws(read, /locked/, 'old engines must retain the private WAL index');
                        }
                    } finally { other.close(); }
                }
            }
        } finally { await store.close(); }
        for (const file of [main, backup]) {
            for (const suffix of ['-wal', '-shm']) { assert.ok(!fs.existsSync(file + suffix)); }
        }
    });

    test('SESSION-WAL separate idle turns backfill both large journals only on safe engines', async () => {
        const { storage, main, backup, target } = await activatedFixture();
        const { DatabaseSync } = require('node:sqlite');
        const files = [main, backup];
        for (const file of files) {
            const db = new DatabaseSync(file);
            try { db.exec('UPDATE receipt SET confirmed_at=1 WHERE sealed=1'); }
            finally { db.close(); }
        }
        const store = await openWalStore(storage);
        const body = 'x'.repeat(2 * 1024 * 1024);
        const backfilled = () => files.every(file => fs.statSync(file).size >= body.length);
        try {
            const pair = store.session;
            assert.equal(await publishSnapshot(pair, body), true);
            assert.ok(files.every(file => fs.statSync(file).size < body.length && fs.statSync(file + '-wal').size > body.length));
            for (const role of ['recovery', 'main']) {
                const work = pair.startCheckpoint(role);
                assert.equal(!!work, concurrentWal);
                await work;
                const file = role === 'main' ? main : backup;
                assert.equal(fs.statSync(file).size >= body.length, concurrentWal);
                if (role === 'recovery') { assert.ok(fs.statSync(main).size < body.length); }
            }
            await pair.maintain();
            assert.equal(pair.window().increments, 0);
            assert.equal(backfilled(), concurrentWal);
            assert.equal((await pair.readActive()).op, pair.head);
        } finally { await store.close(); }
        assert.ok(backfilled());
        for (const file of files) {
            for (const suffix of ['-wal', '-shm']) { assert.ok(!fs.existsSync(file + suffix)); }
        }
        tracker = new DiffTracker(storage, 'existing');
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(tracker.getOriginalContent(target), body);
    });

    if (concurrentWal) {
        test('SESSION-WAL a foreign commit in the writer handoff prevents confirmation and reuse', async () => {
            const { storage, main, target } = await activatedFixture();
            const store = await openWalStore(storage);
            try {
                const pair = store.session;
                const exec = pair.main.exec.bind(pair.main);
                let injected = false;
                pair.main.exec = sql => {
                    exec(sql);
                    if (sql !== 'COMMIT' || injected) { return; }
                    const other = walPeer(main);
                    try { other.exec('UPDATE receipt SET confirmed_at=confirmed_at+1 WHERE sealed=1'); }
                    finally { other.close(); }
                    injected = true;
                };
                await assert.rejects(publishSnapshot(pair, 'authorized'), /outside its writer/);
                assert.ok(injected);
                await assert.rejects(pair.readActive());
                let authorized = false;
                await assert.rejects(pair.publish({ edits: [], bytes: 0, snapshotCount: 0 }, () => { authorized = true; return true; }));
                assert.equal(authorized, false);
                const other = walPeer(main);
                try { assert.throws(() => other.exec('BEGIN IMMEDIATE'), /locked/); }
                finally { other.close(); }
            } finally { await store.close(); }
            tracker = new DiffTracker(storage, 'existing');
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.equal(tracker.getOriginalContent(target), 'authorized');
        });

        test('SESSION-WAL a pinned reader cannot produce a false clean shutdown', async () => {
            const { storage, backup } = await activatedFixture();
            const store = await openWalStore(storage);
            const reader = walPeer(backup, true);
            let head;
            try {
                reader.exec('BEGIN; SELECT head FROM store');
                assert.ok(await publishSnapshot(store.session, 'retained'));
                head = store.session.head;
                await assert.rejects(store.close(), /journal.*still open/i);
                assert.ok(fs.statSync(backup + '-wal').size > 0);
            } finally { reader.close(); }
            const next = await openWalStore(storage);
            try { assert.equal((await next.session.readActive()).op, head); }
            finally { await next.close(); }
            for (const suffix of ['-wal', '-shm']) { assert.ok(!fs.existsSync(backup + suffix)); }
        });
    }

    test('SESSION-FOLD removing an early reference keeps unrelated slots and the archived generation', async () => {
        const { SqliteSession, materialize } = require('../out/sqliteSession.js');
        const { SqliteRecovery } = require('../out/sqliteRecovery.js');
        const { planRecoveryFold } = require('../out/sessionRecovery.js');
        const { changes, prepare, publish } = changeFixture();
        const folder = file('fold-slots');
        fs.mkdirSync(folder);
        const pair = new SqliteSession(folder, 'owner', true);
        const put = (i, text) => {
            const key = `${folder}-${String(i).padStart(3, '0')}.txt`;
            tracker.fileSnapshots.set(key, text);
            changes.put('fileSnapshots', key, [key, text], i + 1);
            return key;
        };
        const save = operation => {
            const write = prepare();
            assert.ok(pair.save({ header: write.capture.header, edits: write.edits,
                bytes: write.logicalBytes, snapshotCount: write.snapshotCount }, () => true, operation));
            return publish(write);
        };
        const fold = () => SqliteRecovery.foldPair(pair.main, pair.recovery, pair.main.chain, Date.now() + 600001);
        const slots = copy => copy.all("SELECT slot,seq,pos FROM recovery_ref WHERE name='session' ORDER BY slot");
        let archived, previous, current;
        try {
            const removed = put(0, 'archived only');
            for (let i = 1; i < 300; ++i) { put(i, `original ${i}`); }
            archived = save('archive5');
            put(299, 'second');
            save();
            assert.ok(await fold());
            const prior = slots(pair.main);
            assert.equal(prior.length, 300);
            for (const copy of [pair.main, pair.recovery]) {
                // A delete and reinsert of identical values would evade a
                // comparison of final slots. Reject churn on the live prefix.
                copy.exec(`CREATE TEMP TRIGGER keep_live_references BEFORE DELETE ON recovery_ref
                    WHEN OLD.name='session' AND OLD.slot BETWEEN 1 AND 298
                    BEGIN SELECT RAISE(ABORT, 'unrelated recovery reference was rewritten'); END`);
            }
            tracker.fileSnapshots.delete(removed);
            changes.remove('fileSnapshots', removed);
            previous = save();
            put(299, 'third');
            current = save();
            // The local adapter commits the recovery side first. Fail the
            // main side after changing its slots, then reconcile on retry.
            pair.main.exec(`CREATE TEMP TRIGGER interrupt_prune BEFORE DELETE ON receipt
                BEGIN SELECT RAISE(ABORT, 'interrupted reference prune'); END`);
            await assert.rejects(fold(), /interrupted reference prune/);
            assert.deepEqual(slots(pair.main), prior);
            assert.equal(slots(pair.recovery).length, 299);
            pair.main.exec('DROP TRIGGER interrupt_prune');
            assert.ok(await fold());
            for (const copy of [pair.main, pair.recovery]) {
                const after = slots(copy);
                assert.equal(after.length, 299);
                const kept = after.filter(([slot, seq, pos]) => prior[slot][1] === seq && prior[slot][2] === pos);
                assert.equal(kept.length, 298, 'only the vacated slot needs a different live reference');
            }
        } finally { pair.close(); }
        const reopened = new SqliteSession(folder, 'owner', false, false);
        try {
            for (const copy of [reopened.main, reopened.recovery]) {
                const restored = planRecoveryFold(copy.verify());
                assert.deepEqual(materialize(restored.previous), previous);
                assert.deepEqual(materialize(restored.current), current);
                assert.deepEqual(materialize(copy.readPinnedArchive()), archived);
            }
        } finally { reopened.close(); }
    });

    test('SESSION-FOLD tied legacy mode order survives a deletion and a failed reference batch', async () => {
        const { SqliteSession, materialize } = require('../out/sqliteSession.js');
        const { SqliteRecovery } = require('../out/sqliteRecovery.js');
        const { changes, prepare, publish } = changeFixture();
        const folder = file('fold-ties');
        fs.mkdirSync(folder);
        const pair = new SqliteSession(folder, 'owner', true);
        const keys = Array.from({ length: 90 }, (_, i) => `${folder}-${String(i).padStart(2, '0')}.txt`);
        const save = () => {
            const write = prepare();
            assert.ok(pair.save({ header: write.capture.header, edits: write.edits,
                bytes: write.logicalBytes, snapshotCount: write.snapshotCount }, () => true));
            return publish(write);
        };
        const fold = () => SqliteRecovery.foldPair(pair.main, pair.recovery, pair.main.chain, Date.now() + 600001);
        try {
            for (const key of keys) {
                tracker.fileSnapshots.set(key, 'text');
                changes.put('fileSnapshots', key, [key, 'text']);
                tracker.fileModes.set(key, 420);
                changes.put('fileModes', key, [key, 420]);
            }
            const original = save();
            const last = keys.at(-1);
            tracker.fileSnapshots.set(last, 'changed');
            changes.put('fileSnapshots', last, [last, 'changed']);
            save();
            for (const copy of [pair.main, pair.recovery]) {
                copy.exec(`CREATE TEMP TRIGGER interrupt_references BEFORE INSERT ON recovery_ref
                    WHEN NEW.name='session' AND NEW.slot=100
                    BEGIN SELECT RAISE(ABORT, 'interrupted reference update'); END`);
            }
            await assert.rejects(fold(), /interrupted reference update/);
            for (const copy of [pair.main, pair.recovery]) {
                assert.equal(copy.first('SELECT count(*) FROM recovery_ref'), 0);
                assert.deepEqual(materialize(copy.verify()[0]), original);
                copy.exec('DROP TRIGGER interrupt_references');
            }
            assert.ok(await fold());
            tracker.fileSnapshots.delete(keys[0]);
            tracker.fileModes.delete(keys[0]);
            changes.remove('fileSnapshots', keys[0]);
            changes.remove('fileModes', keys[0]);
            const previous = save();
            tracker.fileSnapshots.set(last, 'final');
            changes.put('fileSnapshots', last, [last, 'final']);
            const current = save();
            assert.ok(await fold());
            for (const copy of [pair.main, pair.recovery]) {
                assert.deepEqual(materialize(copy.index.read()), previous);
            }
            assert.deepEqual(materialize(pair.read()), current);
        } finally { pair.close(); }
    });

    test('SESSION-FOLD interrupted preparation backs off without renewing the deadline', () => {
        const { RecoveryTurn } = require('../out/sessionRecovery.js');
        const turn = new RecoveryTurn(1000);
        assert.equal(turn.readyAt(1000), 1100);
        // One interrupted verification can be an isolated request.
        assert.equal(turn.yieldToRequest(1100, 1240), true);
        assert.equal(turn.readyAt(1250), 1350);
        // Repeated interruptions cost 140 + 200 ms in this window.
        assert.equal(turn.yieldToRequest(1350, 1550), true);
        assert.equal(turn.readyAt(1560), 2000);
        assert.equal(turn.readyAt(1680), 2120);
        // More traffic must not buy another 1.5 seconds.
        assert.equal(turn.readyAt(2490), 2500);
        assert.equal(turn.yieldToRequest(2120, 2500), false);
        assert.equal(new RecoveryTurn(2600).readyAt(2600), 2700);
    });

    test('SESSION-FOLD damage to a pinned body during rewrite rolls back before authorization', async () => {
        const { storage, store, pair, archive, before, content } = await dueFoldFixture();
        const original = pair.window();
        try {
            const main = pair.main;
            main.exec(`CREATE TEMP TRIGGER damage_pinned_body AFTER DELETE ON receipt BEGIN
                UPDATE body SET checksum='damaged' WHERE id IN (
                    SELECT e.body1 FROM recovery_ref r JOIN edit e ON r.seq=e.seq AND r.pos=e.pos
                    WHERE r.name='archive' AND e.tab='fileSnapshots'
                ); END`);
            await assert.rejects(pair.maintain(() => false, () => assert.fail('invalid fold offered a save')),
                /Review storage verification failed/);
            assert.deepEqual(main.index.window(), original);
        } finally { await store.close(); }
        const reopened = await openWalStore(storage);
        try {
            assert.equal((await reopened.session.readActive()).op, before.op);
            assert.equal(content(await reopened.session.readActiveArchive()), content(archive));
        } finally { await reopened.close(); }
    });

    async function dueFoldFixture(both = true) {
        const { storage, main, backup, target } = await activatedFixture();
        for (const file of both ? [main, backup] : [main]) {
            const db = walPeer(file);
            try { db.exec('UPDATE receipt SET confirmed_at=1 WHERE sealed=1'); }
            finally { db.close(); }
        }
        const store = await openWalStore(storage);
        const pair = store.session;
        const before = await pair.readActive();
        const archive = await pair.readActiveArchive();
        const edit = before.edits.find(row => row.table === 'fileSnapshots' && row.key === target);
        const json = JSON.stringify([target, 'waiting save']);
        const delta = { ...before, edits: [{ ...edit, json }],
            bytes: before.bytes + Buffer.byteLength(json) - Buffer.byteLength(edit.json) };
        const { materialize } = require('../out/sqliteSession.js');
        const content = saved => new Map(materialize(saved).fileSnapshots).get(target);
        return { storage, store, pair, before, archive, delta, content };
    }

    test('SESSION-ORDER a save arriving during fold readback does not pay for a standalone commit', async () => {
        const { store, pair, before, delta, content } = await dueFoldFixture();
        try {
            const verify = pair.main.verify.bind(pair.main);
            const commit = pair.main.commit.bind(pair.main);
            let reads = 0, commits = 0;
            pair.main.verify = () => { ++reads; return verify(); };
            pair.main.commit = () => { ++commits; commit(); };
            const saved = await pair.maintain(() => false, () => reads < 2 ? undefined : {
                parent: before.op, delta, authorize: snapshotDecision(true)
            });
            assert.equal(saved, true, 'the save became available after preparation');
            assert.equal(commits, 1);
            assert.equal(pair.window().increments, 1);
            assert.equal(content(await pair.readActive()), 'waiting save');
        } finally { await store.close(); }
    });

    test('SESSION-ORDER a failed final owner check abandons both private folds before shutdown', async () => {
        const { storage, store, pair, before } = await dueFoldFixture();
        const original = pair.window();
        try {
            let peer;
            const request = pair.replica.request.bind(pair.replica);
            pair.replica.request = async message => {
                peer = await request(message);
                return peer;
            };
            await assert.rejects(pair.maintain(() => false, () => {
                assert.equal(pair.main.index.window().increments, 0);
                assert.equal(peer.window.increments, 0);
                throw new Error('lost owner after readback');
            }), /lost owner after readback/);
            assert.deepEqual(pair.main.index.window(), original);
            assert.deepEqual(peer.window, original);
            await assert.rejects(pair.readActive());
        } finally { await store.close(); }
        const next = await openWalStore(storage);
        try {
            assert.equal((await next.session.readActive()).op, before.op);
            assert.deepEqual(next.session.window(), original);
        } finally { await next.close(); }
    });

    for (const decision of ['grant', 'reject', 'unanswered']) {
        test(`SESSION-FOLD a waiting save shares only the verified fold: ${decision}`, async () => {
            const { storage, store, pair, before, archive, delta, content } = await dueFoldFixture();
            const { planRecoveryFold } = require('../out/sessionRecovery.js');
            const approve = decision === 'grant';
            try {
                const commit = pair.main.commit.bind(pair.main);
                let decisions = 0, commits = 0, cell;
                pair.main.commit = () => {
                    assert.equal(decisions, 1, 'do not commit the fold separately before the save decision');
                    ++commits;
                    commit();
                };
                const saved = await pair.maintain(() => false, () => ({
                    parent: before.op, delta,
                    authorize(gate) {
                        cell = gate;
                        ++decisions;
                        assert.equal(pair.main.index.window().increments, 1, 'only the new delta follows the fold');
                        assert.equal(pair.main.head, before.op);
                        assert.equal(commits, 0);
                        return decision === 'unanswered' ? true : snapshotDecision(approve)(gate);
                    }
                }));
                assert.equal(saved, approve);
                if (!approve) { assert.equal(Atomics.compareExchange(cell, 0, 0, 1), -1, 'refuse a late grant'); }
                assert.equal(decisions, 1);
                assert.equal(commits, 1);
                assert.equal(pair.window().increments, approve ? 1 : 0);
                assert.equal((await pair.readActiveArchive()).op, archive.op);
                await pair.rejoin();
                for (const copy of [pair.main, pair.recovery]) {
                    assert.equal(copy.first('PRAGMA synchronous'), 2);
                    const history = copy.verify();
                    assert.equal(history.length, approve ? 3 : 2);
                    const { current, previous } = planRecoveryFold(history);
                    assert.equal(current.seq, before.seq + Number(approve));
                    assert.equal(content(current), approve ? 'waiting save' : content(before));
                    if (approve) { assert.equal(content(previous), content(before)); }
                    assert.equal(copy.readPinnedArchive().op, archive.op);
                }
            } finally { await store.close(); }
            const next = await openWalStore(storage);
            try { assert.equal(content(await next.session.readActive()), approve ? 'waiting save' : 'original\n'); }
            finally { await next.close(); }
        });
    }

    for (const reason of ['one-sided', 'stale', 'empty', 'clear']) {
        test(`SESSION-FOLD yielding or ineligible folds do not take a queued save: ${reason}`, async () => {
            const { store, pair, before, delta } = await dueFoldFixture(reason !== 'one-sided');
            try {
                const pending = pair.window();
                await pair.maintain(() => true, () => assert.fail('must yield before claiming a save'));
                assert.deepEqual(pair.window(), pending);
                const saved = await pair.maintain(() => false, () => {
                    assert.notEqual(reason, 'one-sided');
                    return {
                        parent: reason === 'stale' ? 'stale' : before.op,
                        delta: reason === 'empty' ? { ...delta, edits: [] } :
                            reason === 'clear' ? { ...delta, header: undefined } : delta,
                        authorize: () => assert.fail('ineligible save')
                    };
                });
                assert.equal(saved, undefined);
                assert.equal(pair.main.index.window().increments, 0);
                assert.equal(pair.head, before.op);
                assert.equal(await pair.publish(delta, snapshotDecision(true)), true);
                assert.equal((await pair.readActive()).seq, before.seq + 1);
            } finally { await store.close(); }
        });
    }

    for (const failure of ['before-grant', 'one-commit', 'lost-reply']) {
        test(`SESSION-FOLD no success on ${failure}; reopen reconciles only a granted save`, async () => {
            const { storage, store, pair, before, archive, delta, content } = await dueFoldFixture();
            let granted = false;
            try {
                if (failure === 'before-grant') {
                    const exec = pair.main.exec.bind(pair.main);
                    pair.main.exec = sql => {
                        if (sql.startsWith('SAVEPOINT')) { throw new Error('injected before-grant'); }
                        exec(sql);
                    };
                } else if (failure === 'one-commit') {
                    pair.main.commit = () => { throw new Error('injected one-commit'); };
                } else {
                    const request = pair.replica.request.bind(pair.replica);
                    pair.replica.request = async message => {
                        const status = await request(message);
                        if (message.type === 'decide') { throw new Error('injected lost-reply'); }
                        return status;
                    };
                }
                await assert.rejects(pair.maintain(() => false, () => ({
                    parent: before.op, delta,
                    authorize(gate) {
                        granted = true;
                        return snapshotDecision(true)(gate);
                    }
                })), new RegExp(`injected ${failure}`));
                assert.equal(granted, failure !== 'before-grant');
                await assert.rejects(pair.readActive());
            } finally { await store.close(); }
            const next = await openWalStore(storage);
            try {
                const saved = await next.session.readActive();
                assert.equal(saved.seq, before.seq + Number(granted));
                assert.equal(content(saved), granted ? 'waiting save' : content(before));
                assert.equal((await next.session.readActiveArchive()).op, archive.op);
                assert.equal(await publishSnapshot(next.session, 'retry'), true);
                assert.equal((await next.session.readActive()).seq, saved.seq + 1);
            } finally { await next.close(); }
        });
    }

    test('SESSION-RECOVERY the live pair yields, folds only the due side and resumes after process death', async () => {
        const { DatabaseSync } = require('node:sqlite');
        const { storage, target } = await legacyFixture();
        assert.equal(await tracker.restorePersistedState(), 'restored');
        await tracker.dispose();
        const folder = sessionDirectory(storage);
        const age = role => {
            const db = new DatabaseSync(path.join(folder, role + '.sqlite'));
            try { db.exec('UPDATE receipt SET confirmed_at=1 WHERE sealed=1'); }
            finally { db.close(); }
        };
        age('main');
        inStorageProcess(storage, `
            assert.equal(await store.open(true), 'active');
            const pair = store.session;
            const peer = pair.replica;
            assert.ok(peer);
            const before = await pair.readActive();
            const archive = await pair.readActiveArchive();
            assert.equal(archive.seq, 1);
            const pending = pair.window();
            assert.ok(pending.increments >= 2);
            assert.equal(pending.firstIncrementAt, 1);
            let yielded = 0;
            await pair.maintain(() => { ++yielded; return true; });
            assert.equal(yielded, 1);
            assert.deepEqual(pair.window(), pending);
            assert.equal(pair.main.index.read(), undefined);
            const edit = before.edits.find(row => row.table === 'fileSnapshots');
            const json = JSON.stringify([edit.key, 'later']);
            const delta = { ...before, edits: [{ ...edit, json }],
                bytes: before.bytes + Buffer.byteLength(json) - Buffer.byteLength(edit.json) };
            const decide = value => gate => {
                assert.equal(Atomics.compareExchange(gate, 0, 0, value), 0);
                Atomics.notify(gate, 0);
                return value === 1;
            };
            assert.equal(await pair.publish(delta, decide(-1)), false);
            assert.deepEqual(pair.window(), pending);
            assert.equal(await pair.publish(delta, decide(1)), true);
            await pair.maintain();
            assert.equal(pair.main.index.read().op, before.op);
            assert.equal(pair.main.index.window().increments, 0);
            assert.equal(pair.replicaStatus.window.increments, pending.increments + 1);
            assert.equal((await pair.readActiveArchive()).op, archive.op);
            assert.equal(pair.replica, peer, 'no restart to read archive or compact');
            process.exit(86);
        `, 86);
        age('recovery');
        const { SessionMigration } = require('../out/sessionMigration.js');
        const { materialize } = require('../out/sqliteSession.js');
        const { planRecoveryFold } = require('../out/sessionRecovery.js');
        const store = new SessionMigration(storage.fsPath, { maxPersistedBytes: 50 * 1024 * 1024, maxPersistedSnapshots: 10000 });
        const content = state => new Map(materialize(state).fileSnapshots).get(target);
        try {
            assert.equal(await store.open(true), 'active');
            const pair = store.session;
            assert.equal(pair.recovered, false);
            assert.equal(content(await pair.readActive()), 'later');
            assert.equal(pair.main.index.window().increments, 0);
            assert.ok(pair.replicaStatus.window.increments >= 3);
            await pair.maintain();
            assert.deepEqual(pair.window(), { increments: 0 });
            await pair.rejoin();
            for (const copy of [pair.main, pair.recovery]) {
                const history = copy.verify();
                assert.equal(history.length, 2);
                const { current, previous } = planRecoveryFold(history);
                assert.equal(content(current), 'later');
                assert.equal(content(previous), 'original\n');
                assert.equal(content(copy.readPinnedArchive()), 'archived\n');
            }
        } finally { await store.close(); }
    });

    for (const [offline, stopped] of [['main', false], ['main', true], ['recovery', false], ['recovery', true]]) {
        test(`SESSION-SQLITE per-file Keep, archive, Revert and independent restart, stopped=${stopped}, offline=${offline}`, async () => {
            const storage = Uri.file(file('review-storage'));
            await tracker.dispose();
            tracker = new DiffTracker(storage, 'sqlite');
            assert.equal(await tracker.restorePersistedState(), 'absent', tracker.getPersistenceIssue());
            assert.equal(tracker.sessionStore.incremental, true);
            tracker.isRecording = tracker.externalWatcherEnabled = tracker.snapshotInitialized = true;
            const undo = file('undo.txt'), untouched = file('pending.txt'), hot = file('hot.txt');
            const sibling = file('same-before.txt');
            seed(undo, 'old\n', 'user edit\n');
            seed(untouched, 'original\n', 'review this\n');
            seed(hot, 'v0\n');
            seed(sibling, 'user edit\n', 'old\n');
            await scan(undo);
            await scan(untouched);
            await scan(hot);
            await scan(sibling);
            const gap = file('unscanned');
            fs.mkdirSync(gap);
            tracker.setSubtreeCoverageGap(gap, 'directory-runtime-coverage-gap', 'Unverified directory');
            assert.equal(await tracker.flushPendingPersistence(), true);
            assert.ok(succeeded(await tracker.revertFile(undo)));
            assert.equal(disk(undo), 'old\n');
            assert.ok(await tracker.archiveCurrentSession());
            const originalBuilder = tracker.buildPersistedState;
            tracker.buildPersistedState = () => assert.fail('ordinary Keep rebuilt the whole session');
            try {
                for (let version = 1; version <= 51; ++version) {
                    fs.writeFileSync(hot, `v${version}\n`);
                    await scan(hot);
                    const result = await tracker.keepAllChangesInFile(hot);
                    assert.ok(succeeded(result), JSON.stringify(result));
                }
            } finally { tracker.buildPersistedState = originalBuilder; }
            if (stopped) { tracker.stopRecording(); }
            assert.equal(await tracker.flushPendingPersistence(), true);
            // Maintenance deliberately yields to this burst. Exercise a quiet
            // interval before shutdown; close is not a request to compact.
            const { recoveryQuietMs } = require('../out/sessionRecovery.js');
            await new Promise(resolve => setTimeout(resolve, recoveryQuietMs * 2));
            await tracker.dispose();
            const home = path.join(storage.fsPath, 'review-sessions-v1');
            const folder = path.join(home, JSON.parse(disk(path.join(home, 'current.json'))).directory);
            const primary = path.join(folder, 'main.sqlite');
            assert.equal(fs.existsSync(path.join(storage.fsPath, 'session-state.json')), false);
            const { DatabaseSync } = require('node:sqlite');
            const { SessionCopy, materialize } = require('../out/sqliteSession.js');
            const { planRecoveryFold } = require('../out/sessionRecovery.js');
            const identity = createHash('sha256').update(disk(path.join(home, 'current.json'))).digest('hex');
            for (const role of ['main', 'recovery']) {
                const name = path.join(folder, role + '.sqlite');
                const db = new DatabaseSync(name, { readOnly: true });
                try {
                    assert.ok(db.prepare('SELECT count(*) AS n FROM receipt').get().n < 10);
                    assert.equal(db.prepare('SELECT count(*) AS n FROM edit WHERE tab=? AND k=?')
                        .get('fileSnapshots', JSON.stringify(untouched)).n, 1);
                    const undoBodies = db.prepare("SELECT body1,body2 FROM edit WHERE tab='revertItems'").get();
                    const bodyId = tab => db.prepare('SELECT body1 FROM edit WHERE tab=? AND k=?')
                        .get(tab, JSON.stringify(sibling)).body1;
                    assert.equal(bodyId('fileSnapshots'), undoBodies.body1);
                    if (stopped) { assert.equal(bodyId('stoppedReviews'), undoBodies.body2); }
                } finally { db.close(); }
                const copy = new SessionCopy(name, identity, role, false);
                try {
                    const { previous, current } = planRecoveryFold(copy.verify());
                    assert.equal(previous.seq + 1, current.seq);
                    for (const generation of [previous, current]) {
                        const state = materialize(generation);
                        assert.equal(new Map(state.fileSnapshots).get(untouched), 'original\n');
                        assert.equal(new Map(state.coverageGaps).get(gap).subtree.reasonCode, 'directory-runtime-coverage-gap');
                        assert.equal(state.revertHistory.length, 1);
                    }
                    assert.equal(new Map(materialize(current).fileSnapshots).get(hot), 'v51\n');
                    assert.equal(new Map(materialize(copy.readPinnedArchive()).fileSnapshots).get(hot), 'v0\n');
                } finally { copy.close(); }
            }
            const missing = offline === 'main' ? primary : path.join(folder, 'recovery.sqlite');
            fs.renameSync(missing, missing + '.offline');
            if (stopped) { fs.writeFileSync(untouched, 'changed offline\n'); }
            tracker = new DiffTracker(storage, 'sqlite');
            assert.equal(await tracker.restorePersistedState(), 'recovered', tracker.getPersistenceIssue());
            // Only a separate process can tell whether the recovery copy lost
            // an OS lock that SQLite still believes it holds in this process.
            const probe = spawnSync(process.execPath, ['-e', `
                const assert = require('node:assert/strict');
                const { DatabaseSync } = require('node:sqlite');
                for (const file of process.argv.slice(1)) {
                    assert.ok(require('node:fs').statSync(file).isFile());
                    const db = new DatabaseSync(file);
                    try { assert.throws(() => db.exec('BEGIN IMMEDIATE'), /locked/); }
                    finally { db.close(); }
                }
            `, primary, path.join(folder, 'recovery.sqlite')], {
                encoding: 'utf8', windowsHide: true, timeout: 30_000
            });
            assert.equal(probe.status, 0, probe.error?.message ?? probe.stderr);
            assert.equal(tracker.getOriginalContent(hot), 'v51\n');
            assert.equal(tracker.getOriginalContent(untouched), 'original\n');
            assert.equal(tracker.getOriginalContent(sibling), 'user edit\n');
            assert.equal(pending(sibling)?.currentContent, 'old\n');
            assert.equal(pending(untouched)?.currentContent, 'review this\n');
            assert.equal(tracker.isRecording, !stopped);
            assert.equal(tracker.revertHistory.length, 1);
            const archive = await tracker.sessionStore.readArchive();
            assert.equal(archive.kind, 'valid');
            assert.equal(new Map(archive.state.fileSnapshots).get(hot), 'v0\n');
            if (stopped) {
                assert.equal(disk(untouched), 'changed offline\n');
            } else {
                const result = await tracker.undoLastRevert();
                assert.equal(result.succeeded, 1, JSON.stringify(result));
                assert.equal(disk(undo), 'user edit\n');
                assert.equal(tracker.revertHistory.length, 0);
                assert.equal(disk(sibling), 'old\n');
                assert.equal(tracker.getOriginalContent(sibling), 'user edit\n');
            }
        });
    }

    test('SESSION-RECOVERY SQLite keeps pinned bodies and rolls back an interrupted fold', async () => {
        const { DatabaseSync } = require('node:sqlite');
        const { recoverySchema, SqliteRecovery } = require('../out/sqliteRecovery.js');
        const { assembleSession } = require('../out/sessionChanges.js');
        const { changes, prepare, publish } = changeFixture();
        const key = file('snapshot.txt');
        const open = (filename, create = true) => {
            const db = new DatabaseSync(filename);
            if (create) { db.exec(`PRAGMA foreign_keys=ON; ${recoverySchema}`); }
            const connection = {
                exec: sql => db.exec(sql),
                all: (sql, ...params) => db.prepare(sql).all(...params).map(Object.values),
                beginWrite: () => db.exec('BEGIN IMMEDIATE'),
                commit: async () => db.exec('COMMIT'),
                rollback: () => db.exec('ROLLBACK')
            };
            const decode = (sourceSeq, sourcePos, [table, filePath, revision, order, , body]) => {
                const { data } = db.prepare('SELECT data FROM body WHERE id=?').get(body);
                const json = JSON.stringify([filePath, Buffer.from(data).toString('utf8')]);
                return { table, key: filePath, revision, order, json, sourceSeq, sourcePos };
            };
            const index = new SqliteRecovery(connection, decode);
            const verify = () => {
                const base = index.read();
                const frames = base ? [base] : [];
                for (const row of db.prepare('SELECT * FROM receipt WHERE sealed=1 ORDER BY seq').all()) {
                    const [fields] = connection.all('SELECT tab,k,revision,ord,detail,body1 FROM edit WHERE seq=?', row.seq);
                    frames.push({ ...row, edits: [decode(row.seq, 0, fields)], snapshotCount: row.snapshots,
                        sealed: true, digest: row.proof, chain: `chain-${row.seq}` });
                }
                return frames;
            };
            const bodies = () => connection.all('SELECT id FROM body ORDER BY id').flat();
            return { db, connection, index, verify, bodies };
        };
        const database = file('recovery.sqlite');
        const primary = open(file('main.sqlite'));
        let recovery = open(database);
        const save = seq => {
            const value = `text ${seq}`;
            tracker.fileSnapshots.set(key, value);
            changes.put('fileSnapshots', key, [key, value]);
            const write = prepare();
            const edit = write.edits[0];
            const data = Buffer.from(value);
            for (const { connection } of [primary, recovery]) {
                connection.all('INSERT INTO body VALUES(?,?,?,?,?)', seq, 'utf8', data.length, 'test', data);
                connection.all('INSERT INTO edit VALUES(?,0,?,?,?,?,?,?,NULL)', seq, edit.table, key,
                    edit.revision, edit.order, '[]', seq);
                connection.all('INSERT INTO receipt VALUES(?,?,?,?,?,?,1,1,?)', seq, `op-${seq}`, `op-${seq-1}`,
                    `proof-${seq}`, write.capture.header, write.logicalBytes, 1000 + seq);
            }
            return publish(write);
        };
        const fold = (chain = 'chain-4') => SqliteRecovery.foldPair(primary, recovery, chain, 700000);
        try {
            const archived = save(1);
            primary.index.pin('archive', primary.verify());
            save(2);
            const previous = save(3);
            const latest = save(4);
            assert.deepEqual(recovery.index.window(), { increments: 3, firstIncrementAt: 1002, incrementBytes: 18 });
            await assert.rejects(fold(), /copies disagree/);
            assert.deepEqual(recovery.bodies(), [1, 2, 3, 4]);
            recovery.index.pin('archive', recovery.verify().slice(0, 1));
            assert.equal(await SqliteRecovery.foldPair(primary, recovery, 'chain-4', 601001), false);
            await assert.rejects(fold('stale'), /history changed/);
            recovery.db.exec('UPDATE receipt SET sealed=0,confirmed_at=NULL WHERE seq=4');
            await assert.rejects(fold(), /history changed/);
            recovery.db.exec('UPDATE receipt SET sealed=1,confirmed_at=1004 WHERE seq=4');
            // Keep the chain and byte count intact, but return the wrong physical
            // reference or the wrong latest text on the post-write verification.
            const verify = recovery.verify;
            for (const corrupt of [
                ([base]) => { base.edits[0].sourcePos++; },
                ([, tail]) => { tail.edits[0].json = JSON.stringify([key, 'text X']); }
            ]) {
                recovery.verify = () => {
                    const frames = verify();
                    if (frames.length === 2) { corrupt(frames); }
                    return frames;
                };
                try {
                    await assert.rejects(fold(), /verification failed after folding/);
                } finally { recovery.verify = verify; }
                assert.deepEqual(recovery.bodies(), [1, 2, 3, 4]);
                assert.equal(recovery.index.read(), undefined);
                assert.equal(recovery.verify().length, 4);
            }
            primary.db.exec("CREATE TRIGGER stop_fold BEFORE DELETE ON body BEGIN SELECT RAISE(ABORT,'interrupted'); END");
            await assert.rejects(fold(), /interrupted/);
            assert.deepEqual(primary.bodies(), [1, 2, 3, 4]);
            assert.deepEqual(recovery.bodies(), [1, 3, 4]);
            assert.equal(primary.verify().length, 4);
            primary.db.exec('DROP TRIGGER stop_fold');
            const folding = fold();
            assert.throws(() => recovery.index.release('archive'), /during a fold/);
            await assert.rejects(fold(), /already in progress/);
            assert.equal(await folding, true);
            assert.deepEqual(primary.bodies(), [1, 3, 4]);
            recovery.db.close();
            recovery = open(database, false);
            assert.deepEqual(recovery.bodies(), [1, 3, 4]);
            assert.deepEqual(recovery.index.window(), { increments: 0 });
            const [base, tail] = recovery.verify();
            const pin = recovery.index.read('archive');
            assert.deepEqual(assembleSession(pin.header, pin.edits), archived);
            assert.deepEqual(assembleSession(base.header, base.edits), previous);
            assert.deepEqual(assembleSession(tail.header, [...base.edits, ...tail.edits]), latest);
            for (const copy of [primary, recovery]) { copy.index.release('archive'); }
            save(5);
            await fold('chain-5');
            assert.deepEqual(recovery.bodies(), [4, 5]);
            recovery.db.exec("UPDATE recovery_root SET manifest='damaged'");
            assert.throws(recovery.verify, /manifest/);
        } finally {
            primary.db.close();
            recovery.db.close();
        }
    });
}

test('SESSION-DELTA later edits survive a pending save, deletion, recreation and stale receipts', async () => {
    const { changes, limits, capture, prepare, check } = changeFixture();
    const a = file('edit.txt'), b = file('untouched.txt');
    const insert = (key, text) => {
        tracker.fileSnapshots.set(key, text);
        changes.put('fileSnapshots', key, [key, text]);
    };
    insert(a, '');
    insert(b, 'unrelated'.repeat(4096));
    tracker.baselineExistingFiles.add(b);
    changes.put('baselineExistingFiles', b, b);
    const initial = prepare();
    check(initial);
    const gate = pause(path.join(tracker.storageUri.fsPath, 'session-state.tmp.json'), 'rename');
    const save = tracker.flushPendingPersistence();
    await gate.entered;
    let removed, recreated;
    try {
        tracker.fileSnapshots.delete(a);
        changes.remove('fileSnapshots', a);
        removed = capture();
        insert(a, 'new\n');
        recreated = capture();
    } finally {
        gate.release();
    }
    assert.equal(await save, true);
    const onDisk = JSON.parse(disk(path.join(tracker.storageUri.fsPath, 'session-state.json')));
    assert.equal(new Map(onDisk.fileSnapshots).get(a), '');
    assert.equal(onDisk.baselineExistingFiles.includes(a), false);
    assert.equal(changes.publish(initial), true);
    const deletion = prepare(removed);
    assert.deepEqual(deletion.edits.map(e => [e.key, e.json]), [[a, undefined]]);
    const stale = prepare(recreated);
    assert.equal(changes.publish(deletion), true);
    assert.equal(changes.publish(stale), false);
    const current = prepare(recreated);
    check(current);
    assert.deepEqual(current.edits.map(e => JSON.parse(e.json)), [[a, 'new\n']]);
    assert.equal(changes.publish(current), true);
    assert.equal(changes.publish(initial), false);
    assert.throws(() => changes.prepare(removed, limits), /stale/);
    assert.equal(prepare().edits.length, 0);
    assert.equal(await tracker.flushPendingPersistence(), true);
    const saved = JSON.parse(disk(path.join(tracker.storageUri.fsPath, 'session-state.json')));
    assert.deepEqual(saved.fileSnapshots, tracker.buildPersistedState().fileSnapshots);
});

test('SESSION-DELTA a later queued write is priced against the actual parent, including failed attempts', () => {
    const { changes, capture, prepare, publish, check, verify } = changeFixture();
    const p = file('queued.txt');
    tracker.fileSnapshots.set(p, 'one');
    changes.put('fileSnapshots', p, [p, 'one']);
    const first = prepare();
    const second = capture();
    changes.cancel(first.capture);
    assert.equal(changes.publish(first), false);
    const retry = prepare(second);
    check(retry);
    assert.equal(retry.edits.length, 1);
    const waiting = capture();
    publish(retry);
    assert.equal(prepare(waiting).edits.length, 0, 'an acknowledged body must not be resent');
    tracker.fileSnapshots.set(p, 'two');
    const mismatch = prepare();
    check(mismatch); // Identical byte length cannot detect the missed mutation.
    assert.throws(() => verify(mismatch), assert.AssertionError);
    assert.equal(changes.publish(mismatch), false);
    assert.throws(() => prepare(waiting), /stale/);
});

test('SESSION-DELTA net-zero snapshots do not hide order, deletion or another file of equal size', () => {
    const { changes, prepare, publish } = changeFixture();
    const first = file('restored.txt'), other = file('changed.txt');
    const put = (key, value, order) => {
        tracker.fileSnapshots.set(key, value);
        changes.put('fileSnapshots', key, [key, value], order);
    };
    put(first, 'A\r\n', 1);
    put(other, '', 2);
    publish(prepare());
    put(first, 'B\r\n', 1);
    changes.cancel(prepare().capture);
    put(first, 'A\r\n', 1);
    put(other, 'C\r\n', 2);
    const mixed = prepare();
    assert.deepEqual(mixed.edits.map(row => row.key), [other]);
    publish(mixed);
    put(first, 'A\r\n', 3);
    put(other, 'D\r\n', 2);
    const changed = prepare();
    assert.deepEqual(changed.edits.map(row => [row.key, row.order]), [[first, 3], [other, 2]]);
    publish(changed);
    tracker.fileSnapshots.delete(other);
    changes.remove('fileSnapshots', other);
    publish(prepare());
    put(other, 'D\r\n', 2);
    const recreated = prepare();
    assert.deepEqual(recreated.edits.map(row => row.key), [other]);
    publish(recreated);
});

test('SESSION-DELTA exact escaped byte and snapshot limits retain rejected data for retry', () => {
    const { changes, capture, limits, check, publish } = changeFixture();
    const text = '\ufeff中文\r\n"\\\u0000😀\ud800';
    const a = file('字符.txt'), b = file('empty.txt');
    for (const [key, value] of [[a, text], [b, '']]) {
        tracker.fileSnapshots.set(key, value);
        changes.put('fileSnapshots', key, [key, value]);
    }
    const bytes = Buffer.byteLength(JSON.stringify(tracker.buildPersistedState()));
    const pending = capture();
    for (const [maxPersistedBytes, maxPersistedSnapshots] of [[bytes - 1, 2], [bytes, 1]]) {
        const failed = changes.prepare(pending, { maxPersistedBytes, maxPersistedSnapshots });
        assert.equal(failed.exceedsLimit, true);
        assert.equal(changes.publish(failed), false);
    }
    const exact = changes.prepare(capture(), { maxPersistedBytes: bytes, maxPersistedSnapshots: 2 });
    assert.equal(exact.exceedsLimit, false);
    check(exact);
    assert.deepEqual(exact.edits.map(e => JSON.parse(e.json)), [[a, text], [b, '']]);
    const other = changeFixture().changes;
    assert.equal(other.publish(exact), false);
    assert.throws(() => other.prepare(pending, limits), /another journal/);
    publish(exact);
});

test('SESSION-DELTA mutable evidence is frozen on enqueue and rechecked at acknowledgement', () => {
    const { changes, prepare, check } = changeFixture();
    const p = file('evidence.bin');
    const evidence = { reason: 'Binary content is unsupported', size: 2, mtime: 100 };
    tracker.opaqueBaselineFiles.set(p, evidence);
    changes.watch('opaqueBaselineFiles', p, () => [p, tracker.opaqueBaselineFiles.get(p)]);
    const first = prepare();
    evidence.mtime = 200;
    const second = changes.capture(tracker.captureSessionHeader());
    evidence.mtime = 300;
    assert.equal(changes.publish(first), true);
    const next = prepare(second);
    assert.equal(changes.publish(next), true);
    const last = prepare();
    check(last);
    assert.deepEqual([first, next, last].map(write => JSON.parse(write.edits[0].json)[1].mtime), [100, 200, 300]);
    assert.equal(changes.publish(last), true);
    assert.equal(prepare().edits.length, 0);
});

test('SESSION-DELTA partial Undo removes one item without rewriting other before-images', () => {
    const { changes, prepare, publish } = changeFixture();
    const a = file('first.txt'), b = file('second.txt');
    const item = (filePath, text) => ({
        filePath, baselineRevision: 'rev', saveMode: 'disk',
        before: { exists: true, content: text }, after: { exists: true, content: 'base' }
    });
    for (const key of [a,b]) {
        tracker.fileSnapshots.set(key, 'base');
        changes.put('fileSnapshots', key, [key, 'base']);
    }
    const record = { id: 'shared', createdAt: '2026-01-01', items: [item(a, 'first'), item(b, 'second')] };
    tracker.revertHistory = [record, { ...record, items: [item(a, 'later')] }];
    const sync = () => {
        changes.setHistory(tracker.revertHistory);
        const next = prepare();
        publish(next);
        return next.edits;
    };
    assert.equal(sync().filter(e => e.table === 'revertItems').length, 3);
    record.items.shift();
    assert.deepEqual(sync().map(e => [e.table, e.json]), [['revertItems', undefined]]);
    record.items[0].before.content = 'changed in place';
    assert.deepEqual(sync().map(e => JSON.parse(e.json).before.content), ['changed in place']);
    tracker.revertHistory = [];
    assert.equal(sync().length, 4);
    assert.deepEqual(sync(), []);
});

test('SESSION-DELTA a stopped review and coverage evidence follow their path across contraction and reload', async () => {
    const { changes, prepare, publish } = changeFixture();
    const p = file('retained.txt'), other = file('retired.txt');
    seed(p, 'base\n', 'pending at Stop\n');
    seed(other, 'remove\n');
    await scan(p);
    for (const key of [p, other]) {
        changes.put('fileSnapshots', key, [key, tracker.fileSnapshots.get(key)]);
        changes.put('baselineExistingFiles', key, key);
    }
    const initial = publish(prepare());
    assert.equal(initial.stoppedReviews, undefined);
    tracker.isRecording = false;
    tracker.fileSnapshots.delete(other);
    tracker.baselineExistingFiles.delete(other);
    tracker.retainedReviewPaths.add(p);
    changes.remove('fileSnapshots', other);
    changes.remove('baselineExistingFiles', other);
    changes.put('retainedReviewPaths', p, p);
    const gap = { file: { targetKind:'file', reasonCode:'coverage-recheck-incomplete', reason:'missing evidence' } };
    tracker.coverageGaps.set(p, gap);
    changes.put('coverageGaps', p, [p, gap]);
    const review = tracker.captureStoppedReviews([pending(p)])[0];
    changes.put('stoppedReviews', p, review);
    const stopped = prepare();
    assert.equal(stopped.edits.some(e => e.table === 'fileSnapshots' && e.json !== undefined), false);
    const saved = publish(stopped);
    assert.equal(saved.stoppedReviews[0].currentContent, 'pending at Stop\n');
    assert.equal(saved.fileSnapshots.length, 1);
    assert.equal(tracker.parsePersistedState(saved)?.stoppedReviews?.length, 1);
    tracker.coverageGaps.delete(p);
    tracker.retainedReviewPaths.delete(p);
    tracker.isRecording = true;
    changes.remove('coverageGaps', p);
    changes.remove('retainedReviewPaths', p);
    changes.remove('stoppedReviews', p);
    const resumed = publish(prepare());
    assert.equal(resumed.stoppedReviews, undefined);
    assert.deepEqual(resumed.coverageGaps, []);
    assert.equal(saved.stoppedReviews[0].currentContent, 'pending at Stop\n');
    assert.equal(saved.coverageGaps.length, 1);
});

test('SESSION-DELTA a clear retires prior rows and the next generation must supply fresh evidence', () => {
    const { changes, prepare, publish } = changeFixture();
    const p = file('reset.txt');
    tracker.fileSnapshots.set(p, 'first');
    changes.put('fileSnapshots', p, [p, 'first']);
    publish(prepare());
    tracker.isRecording = false;
    tracker.snapshotInitialized = false;
    tracker.fileSnapshots.clear();
    const clear = prepare();
    assert.equal(clear.capture.header, undefined);
    assert.equal(publish(clear), undefined);
    tracker.isRecording = true;
    tracker.snapshotInitialized = true;
    tracker.fileSnapshots.set(p, 'second');
    changes.put('fileSnapshots', p, [p, 'second']);
    assert.deepEqual(publish(prepare()).fileSnapshots, [[p, 'second']]);
    assert.equal(changes.publish(clear), false);
});

test('SESSION-DELTA rejected row identity, stale deletion, provenance and incomplete Undo never create a usable session', () => {
    const { assembleSession } = require('../out/sessionChanges.js');
    const { changes, prepare } = changeFixture();
    const p = file('identity.txt');
    changes.put('fileSnapshots', p, [p, 'x']);
    const { capture: { header }, edits: [row] } = prepare();
    assert.throws(() => assembleSession(header, [{...row, key:'wrong'}]), /identity/);
    assert.throws(() => assembleSession(header, [row, {...row, json:undefined}]), /stale/);
    assert.throws(() => assembleSession(JSON.stringify({...JSON.parse(header), migratedFromV1:true}), []), /header/);
    assert.throws(() => changes.capture({...tracker.captureSessionHeader(), migratedFromV1:true}), /headers/);
    const history = {id:'r',createdAt:'today',items:[]};
    assert.throws(() => changes.setHistory([history]), /at least one/);
    const orphan = {...row, table:'revertItems', key:JSON.stringify(['missing','item',p,0]), json:JSON.stringify({filePath:p})};
    assert.throws(() => assembleSession(header, [orphan]), /Orphan/);
    const owner = {...row, table:'revertHistory', key:JSON.stringify(['record','r','today',0]), json:JSON.stringify(history)};
    assert.throws(() => assembleSession(header, [owner]), /Missing Undo/);
});

test('DT-06 queued saves freeze nested review evidence before waiting for the previous writer', async () => {
    const target = file('queued.bin');
    fs.writeFileSync(target, Buffer.from([0, 1]));
    const storage = file('queued-storage');
    tracker.storageUri = Uri.file(storage);
    tracker.effectiveMonitoringScope = tracker.createLegacyEffectiveScopeForRoots(tracker.getWorkspaceRoots());
    const evidence = { reason: 'Binary content is unsupported', size: 2, mtime: 100 };
    tracker.opaqueBaselineFiles.set(target, evidence);
    const gate = pause(path.join(storage, 'session-state.tmp.json'), 'rename');
    const first = tracker.flushPendingPersistence();
    await gate.entered;
    evidence.mtime = 200;
    const second = tracker.flushPendingPersistence();
    evidence.mtime = 300;
    gate.release();
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    for (const name of ['session-state.json', 'session-state.last-good.json']) {
        const saved = JSON.parse(disk(path.join(storage, name)));
        assert.equal(new Map(saved.opaqueBaselineFiles).get(target).mtime, 200);
    }
    assert.equal(tracker.opaqueBaselineFiles.get(target).mtime, 300);
    assert.equal(fs.existsSync(path.join(storage, 'session-state.unsaved')), false);
});
// VS Code's shutdown invalidates workbench RPC proxies before deactivation.
for (const mode of ['clean','pending','rename-failure','copy-failure']) test(`SHUTDOWN-PERSIST ${mode} local session remains conservative with disconnected RPC`,async()=>{
    const p=file('shutdown-source.txt'); seed(p,'baseline','pending'); await scan(p);
    tracker.effectiveMonitoringScope=tracker.createLegacyEffectiveScopeForRoots(tracker.getWorkspaceRoots());
    const storage=Uri.file(file('shutdown-storage')); tracker.storageUri=storage;
    const primary=path.join(storage.fsPath,'session-state.json');
    const backup=path.join(storage.fsPath,'session-state.last-good.json');
    const marker=path.join(storage.fsPath,'session-state.unsaved');
    assert.equal(await tracker.flushPendingPersistence(),true);
    const before=fs.readFileSync(primary);
    const failing=mode.endsWith('-failure');
    if(mode!=='clean') {
        // A newly accepted before-image is not yet written to storage.
        tracker.fileSnapshots.set(p,'updated baseline');
        tracker.schedulePersistState();
    }
    const oldRename=vscode.workspace.fs.rename,oldCopy=vscode.workspace.fs.copy;
    const localRename=fs.promises.rename,localCopy=fs.promises.copyFile;
    let injectedFailure=false;
    vscode.workspace.fs.rename=async()=>{throw new Error('Shutdown: workbench RPC disconnected');};
    vscode.workspace.fs.copy=async()=>{throw new Error('Shutdown: workbench RPC disconnected');};
    if(mode==='rename-failure') fs.promises.rename=async(...args)=>{
        if(String(args[1])===primary){injectedFailure=true;throw error('EACCES');}
        return localRename(...args);
    };
    if(mode==='copy-failure') fs.promises.copyFile=async(...args)=>{
        if(String(args[1])===backup){injectedFailure=true;throw error('EACCES');}
        return localCopy(...args);
    };
    try { await tracker.dispose(true); }
    finally {
        vscode.workspace.fs.rename=oldRename;vscode.workspace.fs.copy=oldCopy;
        fs.promises.rename=localRename;fs.promises.copyFile=localCopy;
    }
    assert.equal(fs.existsSync(marker),failing,'shutdown may remove the marker only after a complete write');
    if(failing) {
        assert.equal(injectedFailure,true,'actual local transactional operation failed');
        assert.deepEqual(fs.readFileSync(backup),before,'last-good remains intact');
        if(mode==='rename-failure') assert.deepEqual(fs.readFileSync(primary),before);
    } else {
        assert.deepEqual(fs.readFileSync(primary),fs.readFileSync(backup));
        const saved=JSON.parse(fs.readFileSync(primary,'utf8'));
        assert.equal(saved.version,5);
        assert.equal(new Map(saved.fileSnapshots).get(p),mode==='clean'?'baseline':'updated baseline');
    }
    tracker=new DiffTracker(storage);
    const outcome=await tracker.restorePersistedState();
    if(failing) {
        assert.equal(outcome,'blocked');
        assert.equal(tracker.isRecoveryBlocked(),true);
    } else {
        assert.equal(outcome,'restored',tracker.getPersistenceIssue());
        assert.equal(tracker.getOriginalContent(p),mode==='clean'?'baseline':'updated baseline');
    }
});
test('SHUTDOWN-PERSIST final local receipt waits for an interrupted older writer',async()=>{
    const p=file('shutdown-queue.txt'); seed(p,'before','pending'); await scan(p);
    tracker.effectiveMonitoringScope=tracker.createLegacyEffectiveScopeForRoots(tracker.getWorkspaceRoots());
    const storage=Uri.file(file('shutdown-queue-storage')); tracker.storageUri=storage;
    assert.equal(await tracker.flushPendingPersistence(),true);
    const renameGate=pause(path.join(storage.fsPath,'session-state.tmp.json'),'rename');
    tracker.fileSnapshots.set(p,'intermediate');
    const olderWrite=tracker.flushPendingPersistence();
    await renameGate.entered;
    tracker.fileSnapshots.set(p,'final');
    faults.set(path.join(storage.fsPath,'session-state.tmp.json'),{rename:error('RPC disconnected')});
    const disposing=tracker.dispose(true);
    renameGate.release();
    try { assert.equal(await olderWrite,false); }
    finally { await disposing; }
    const primary=fs.readFileSync(path.join(storage.fsPath,'session-state.json'));
    assert.deepEqual(primary,fs.readFileSync(path.join(storage.fsPath,'session-state.last-good.json')));
    assert.equal(new Map(JSON.parse(primary).fileSnapshots).get(p),'final');
    assert.equal(fs.existsSync(path.join(storage.fsPath,'session-state.unsaved')),false);
});
for(const mode of ['ordinary','non-file']) test(`SHUTDOWN-PERSIST ${mode} retains provider-based transaction`,async()=>{
    const p=file('shutdown-provider.txt'); seed(p,'before','pending'); await scan(p);
    tracker.effectiveMonitoringScope=tracker.createLegacyEffectiveScopeForRoots(tracker.getWorkspaceRoots());
    const storage=Uri.file(file('shutdown-provider-storage'));
    if(mode==='non-file') storage.scheme='fixture-provider';
    tracker.storageUri=storage;
    assert.equal(await tracker.flushPendingPersistence(),true);
    const rename=vscode.workspace.fs.rename;
    let providerRenames=0;
    vscode.workspace.fs.rename=async(...args)=>{providerRenames++;return rename(...args);};
    try { await tracker.dispose(mode==='non-file'); }
    finally { vscode.workspace.fs.rename=rename; }
    assert.equal(providerRenames,1);
    assert.equal(fs.existsSync(path.join(storage.fsPath,'session-state.unsaved')),false);
});
test('DT-06 corrupt primary and backup block automatic replacement',async()=>{
    const storage=path.join(root,`storage-${index++}`); fs.mkdirSync(storage);
    const primary=path.join(storage,'session-state.json');
    const backup=path.join(storage,'session-state.last-good.json');
    fs.writeFileSync(primary,'corrupt primary'); fs.writeFileSync(backup,'corrupt backup');
    tracker.storageUri=Uri.file(storage);
    assert.equal(await tracker.restorePersistedState(),'blocked');
    assert.equal(tracker.isRecoveryBlocked(),true);
    tracker.startRecording();
    assert.equal(tracker.getIsRecording(),false);
    assert.equal(fs.readFileSync(primary,'utf8'),'corrupt primary');
});
test('DT-06 invalid V1 entries reject the whole state instead of opening a partial review',async()=>{
    const p=file(), outside=path.join(os.tmpdir(),`outside-${index++}.m`);
    const storage=path.join(root,`storage-${index++}`); fs.mkdirSync(storage);
    fs.writeFileSync(path.join(storage,'session-state.json'),JSON.stringify({
        version:1,isRecording:false,fileSnapshots:[[p,'valid'],[outside,42]],baselineExistingFiles:[p,outside]
    }));
    tracker.storageUri=Uri.file(storage);
    assert.equal(await tracker.restorePersistedState(),'blocked');
    assert.equal(tracker.getOriginalContent(p),undefined);
});
test('DT-06 partial-scan V2 restores paused and cannot perform review writes',async()=>{
    const p=file(); fs.writeFileSync(p,'current');
    const storage=path.join(root,`storage-${index++}`); fs.mkdirSync(storage);
    fs.writeFileSync(path.join(storage,'session-state.json'),JSON.stringify({
        version:2,isRecording:true,baselineState:'building',workspaceRoots:[root],
        fileSnapshots:[[p,'baseline']],baselineExistingFiles:[p],revertHistory:[]
    }));
    tracker.storageUri=Uri.file(storage);
    assert.equal(await tracker.restorePersistedState(),'incomplete');
    assert.equal(tracker.getIsRecording(),false); assert.equal(tracker.getBaselineState(),'building');
    assert.equal(succeeded(await tracker.revertFile(p)),false); assert.equal(disk(p),'current');
});
test('DT-06 failed atomic state write reports failure and preserves the previous valid primary',async()=>{
    const p=file(); seed(p,'first');
    const storage=path.join(root,`storage-${index++}`); tracker.storageUri=Uri.file(storage);
    assert.equal(await tracker.flushPersistState(),true);
    const primary=path.join(storage,'session-state.json'); const before=fs.readFileSync(primary,'utf8');
    tracker.fileSnapshots.set(p,'second');
    faults.set(path.join(storage,'session-state.tmp.json'),{write:error('NoPermissions')});
    assert.equal(await tracker.flushPersistState(),false);
    assert.equal(fs.readFileSync(primary,'utf8'),before); assert.match(tracker.getPersistenceIssue()??'',/persist/i);
    faults.delete(path.join(storage,'session-state.tmp.json'));
});
test('DT-06 awaited dispose flushes a queued state mutation',async()=>{
    const p=file(); seed(p,'baseline');
    const storage=path.join(root,`storage-${index++}`); tracker.storageUri=Uri.file(storage);
    tracker.schedulePersistState(); await tracker.dispose();
    const saved=JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'));
    assert.ok(saved.fileSnapshots.some(([savedPath,text])=>savedPath===p&&text==='baseline'));
});
test('DT-09 Undo Last Revert restores reviewed file without changing its baseline',async()=>{
    const p=file(); seed(p,'baseline','changed'); await scan(p);
    assert.ok(succeeded(await tracker.revertFile(p))); assert.equal(disk(p),'baseline');
    const undo=await tracker.undoLastRevert(); assert.equal(undo.succeeded,1);
    assert.equal(disk(p),'changed'); assert.equal(tracker.getOriginalContent(p),'baseline');
    assert.equal(pending(p)?.currentContent,'changed');
});
test('DT-09 Undo Last Revert restores all successful members of a partial batch',async()=>{
    const p=file(),q=file(); for(const f of [p,q]){seed(f,'base','changed');await scan(f);}
    faults.set(q,{save:false}); const reverted=await tracker.revertAllChanges(); assert.equal(reverted.succeeded,1);
    const undo=await tracker.undoLastRevert(); assert.equal(undo.succeeded,1);
    assert.equal(disk(p),'changed'); assert.equal(disk(q),'changed'); assert.ok(pending(p)); assert.ok(pending(q));
});
for (const interrupted of [false, true]) {
    test(`SESSION-UNDO a failed history flush cannot relabel a successful edit, session changed=${interrupted}`, async () => {
        const target = file('interrupted-undo.txt');
        seed(target, 'before', 'edited');
        await scan(target);
        assert.ok(succeeded(await tracker.revertFile(target)));
        const apply = tracker.applyUndoItem.bind(tracker);
        const flush = tracker.flushPendingPersistence.bind(tracker);
        let attempts = 0;
        tracker.applyUndoItem = async (...args) => {
            const result = await apply(...args);
            if (interrupted) { tracker.stopRecording(); }
            return result;
        };
        tracker.flushPendingPersistence = async () => { attempts++; throw new Error('history unavailable'); };
        try {
            const result = await tracker.undoLastRevert();
            assert.equal(result.succeeded, 1);
            assert.equal(result.failed, 0);
            assert.equal(disk(target), 'edited');
            assert.match(result.persistenceIssue, /Undo history.*[Rr]eload/);
            assert.equal(attempts, interrupted ? 0 : 1, 'do not flush a different session');
            if (!interrupted) { assert.equal(tracker.getPersistenceIssue(), result.persistenceIssue); }
        } finally { tracker.flushPendingPersistence = flush; }
    });
}
test('SESSION-UNDO JSON write failure does not erase a restored file or claim confirmed history', async () => {
    const target = file('undo-json.txt'), storage = file('undo-storage');
    tracker.storageUri = Uri.file(storage);
    seed(target, 'before', 'edited');
    await scan(target);
    assert.ok(succeeded(await tracker.revertFile(target)));
    assert.ok(await tracker.flushPendingPersistence());
    faults.set(path.join(storage, 'session-state.tmp.json'), { write: error('NoPermissions') });
    const result = await tracker.undoLastRevert();
    assert.equal(result.succeeded, 1);
    assert.equal(result.failed, 0);
    assert.equal(disk(target), 'edited');
    assert.match(result.persistenceIssue, /Undo history.*[Rr]eload/);
    assert.ok(fs.existsSync(path.join(storage, 'session-state.unsaved')));
    faults.clear();
    assert.ok(await tracker.flushPendingPersistence());
    assert.equal(JSON.parse(disk(path.join(storage, 'session-state.json'))).revertHistory.length, 0);
});
test('DT-09 Revert All larger than the history limit remains one fully recoverable action',async()=>{
    const files=Array.from({length:12},()=>file('batch.m'));
    for(const p of files){seed(p,'base','changed');await scan(p);}
    const reverted=await tracker.revertAllChanges(); assert.equal(reverted.succeeded,files.length);
    assert.equal(tracker.revertHistory.length,1); assert.equal(tracker.revertHistory[0].items.length,files.length);
    const undo=await tracker.undoLastRevert(); assert.equal(undo.succeeded,files.length);
    for(const p of files){assert.equal(disk(p),'changed');assert.equal(pending(p)?.currentContent,'changed');}
});
test('DT-09 large Revert All is durably one complete action before its final mutation',async()=>{
    const files=Array.from({length:12},()=>file('durable-batch.m'));
    for(const p of files){seed(p,'base','changed');await scan(p);}
    const storage=path.join(root,`storage-${index++}`); tracker.storageUri=Uri.file(storage);
    const hold=pause(files.at(-1),'open'); const batchPromise=tracker.revertAllChanges();
    await hold.entered;
    try {
        const saved=JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'));
        assert.equal(saved.revertHistory.length,1);
        assert.equal(saved.revertHistory[0].items.length,files.length);
        assert.equal(tracker.parsePersistedState(saved)?.revertHistory[0].items.length,files.length);
    } finally { hold.release(); }
    assert.equal((await batchPromise).succeeded,files.length);
});
test('DT-09 native Undo invalidates the recovery record without applying a second inverse edit',async()=>{
    const p=file(); seed(p,'baseline','changed'); await scan(p); assert.ok(succeeded(await tracker.revertFile(p)));
    const doc=document(p); doc.text='changed'; doc.isDirty=true; doc.version++; tracker.processDocumentChange(doc);
    const before={...counters}; const undo=await tracker.undoLastRevert();
    assert.equal(undo.succeeded,1); assert.deepEqual(counters,before); assert.equal(doc.getText(),'changed');
});
test('DT-09 concurrent Undo Last Revert consumes one recovery record only once',async()=>{
    const p=file();seed(p,'baseline','changed');await scan(p);assert.ok(succeeded(await tracker.revertFile(p)));
    const hold=pause(p,'apply');const first=tracker.undoLastRevert();await hold.entered;
    const second=tracker.undoLastRevert();await new Promise(resolve=>setImmediate(resolve));hold.release();
    const results=await Promise.all([first,second]);
    assert.equal(results.reduce((total,result)=>total+result.succeeded,0),1);
    assert.equal(disk(p),'changed');assert.equal(tracker.revertHistory.length,0);
});
test('DT-08 queued Undo calls cannot mutate after the recording session stops',async()=>{
    const p=file();seed(p,'baseline','changed');await scan(p);assert.ok(succeeded(await tracker.revertFile(p)));
    const hold=pause(p,'read');const first=tracker.undoLastRevert();await hold.entered;
    const second=tracker.undoLastRevert();tracker.stopRecording();hold.release();
    const results=await Promise.all([first,second]);
    assert.equal(results.reduce((total,result)=>total+result.succeeded,0),0);
    assert.equal(disk(p),'baseline');assert.equal(tracker.revertHistory.length,1);
});
test('DT-06 stopped V1 state preserves incomplete review and the next durable write is strict V5',async()=>{
    const p=file(); fs.writeFileSync(p,'changed');
    const storage=path.join(root,`storage-${index++}`); fs.mkdirSync(storage);
    fs.writeFileSync(path.join(storage,'session-state.json'),JSON.stringify({
        version:1,isRecording:false,fileSnapshots:[[p,'baseline']],baselineExistingFiles:[p]
    }));
    tracker.storageUri=Uri.file(storage); assert.equal(await tracker.restorePersistedState(),'incomplete');
    assert.equal(tracker.getOriginalContent(p),'baseline'); assert.equal(pending(p),undefined);
    assert.equal(tracker.getIsRecording(),false);
    assert.equal(await tracker.flushPendingPersistence(),true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8')).version,5);
});
test('DT-06 explicit discard is required before a blocked session can start',async()=>{
    const storage=path.join(root,`storage-${index++}`); fs.mkdirSync(storage);
    const primary=path.join(storage,'session-state.json'); fs.writeFileSync(primary,'corrupt');
    tracker.storageUri=Uri.file(storage); assert.equal(await tracker.restorePersistedState(),'blocked');
    tracker.startRecording(); assert.equal(tracker.getIsRecording(),false); assert.equal(fs.existsSync(primary),true);
    assert.equal(await tracker.discardRecoveryState(),true); tracker.startRecording();
    assert.equal(tracker.getIsRecording(),true); assert.equal(tracker.isRecoveryBlocked(),false);
});
test('DT-09 recovery record persistence failure blocks file Revert before mutation',async()=>{
    const p=file(); seed(p,'baseline','changed'); await scan(p);
    const storage=path.join(root,`storage-${index++}`); tracker.storageUri=Uri.file(storage);
    assert.equal(await tracker.flushPendingPersistence(),true);
    const temp=path.join(storage,'session-state.tmp.json'); faults.set(temp,{write:error('NoPermissions')});
    const before={...counters}; const result=await tracker.revertFile(p);
    assert.equal(succeeded(result),false); assert.match(result.reason,/recovery record/i);
    assert.equal(disk(p),'changed'); assert.equal(document(p).getText(),'changed');
    assert.equal(counters.apply,before.apply); assert.equal(counters.save,before.save);
    assert.ok(fs.existsSync(path.join(storage,'session-state.unsaved')));
    faults.delete(temp);
});
test('DT-09 legacy recovery record still recreates an unaccepted new file',async()=>{
    const p=file(); fs.writeFileSync(p,'new content'); await tracker.onExternalFileCreated(Uri.file(p));
    await tracker.prepareRevertRecord([tracker.createFileRevertItem(p)]);fs.unlinkSync(p);
    const undo=await tracker.undoLastRevert(); assert.equal(undo.succeeded,1); assert.equal(disk(p),'new content'); assert.ok(pending(p));
});
test('DT-09 failed exclusive recovery publication retains the record without creating the resource',async()=>{
    const p=file(); fs.writeFileSync(p,'new content'); await tracker.onExternalFileCreated(Uri.file(p));
    await tracker.prepareRevertRecord([tracker.createFileRevertItem(p)]);fs.unlinkSync(p);
    faults.set(p,{publish:error('NoPermissions')});
    const undo=await tracker.undoLastRevert();
    assert.equal(undo.succeeded,0); assert.equal(undo.results[0].status,'conflict'); assert.equal(undo.results[0].bufferChanged,false);
    assert.equal(fs.existsSync(p),false);
    assert.equal(tracker.revertHistory.length,1,'partial recovery remains retryable');
});
test('DT-09 destructive recovery requires manual deletion and retains its record until verified',async()=>{
    const p=file(); seed(p,'baseline'); fs.unlinkSync(p); await tracker.onExternalFileDeleted(Uri.file(p));
    assert.ok(succeeded(await tracker.revertFile(p))); assert.equal(disk(p),'baseline');
    const before={...counters};const undo=await tracker.undoLastRevert();assert.equal(undo.succeeded,0);
    assert.equal(disk(p),'baseline');assert.deepEqual(counters,before);assert.equal(tracker.revertHistory.length,1);
    fs.writeFileSync(p,'new external work');assert.equal((await tracker.undoLastRevert()).succeeded,0);assert.equal(disk(p),'new external work');
    fs.unlinkSync(p);assert.equal((await tracker.undoLastRevert()).succeeded,1);assert.equal(tracker.revertHistory.length,0);
});
test('DT-09 legacy buffer recovery restores only the dirty buffer and never saves it',async()=>{
    const p=file(); seed(p,'base\n','changed\n'); await scan(p); const block=tracker.getChangeBlocks(p)[0];
    assert.ok(block);
    const item=tracker.createRevertItem(p,{exists:true,content:'changed\n'},{exists:true,content:'base\n'},'buffer');
    assert.ok(await tracker.prepareRevertRecord([item]));
    const doc=document(p);doc.text='base\n';doc.version++;doc.isDirty=true;
    assert.equal(doc.getText(),'base\n'); assert.equal(doc.isDirty,true); assert.equal(disk(p),'changed\n');
    const beforeSave=counters.save; const undo=await tracker.undoLastRevert();
    assert.equal(undo.succeeded,1); assert.equal(doc.getText(),'changed\n'); assert.equal(doc.isDirty,true);
    assert.equal(disk(p),'changed\n'); assert.equal(counters.save,beforeSave);
});
test('ISSUE-100 partial Revert saves just its selected change and disk recovery restores it', async () => {
    const target = file(), sibling = file();
    seed(target, 'first\nmiddle\nlast\n', 'FIRST\nmiddle\nLAST\n');
    seed(sibling, 'old', 'disk');
    await scan(target);
    const other = document(sibling);
    other.text = 'unrelated dirty editor'; other.isDirty = true;
    const saves = counters.save;
    const result = await tracker.revertBlock(target, tracker.getChangeBlocks(target)[0].blockId);
    assert.equal(result.status, 'success', result.reason);
    assert.equal(counters.save, saves + 1);
    assert.equal(document(target).isDirty, false);
    assert.equal(disk(target), 'first\nmiddle\nLAST\n');
    assert.equal(pending(target).currentContent, disk(target));
    assert.equal(tracker.getChangeBlocks(target).length, 1);
    assert.equal(tracker.revertHistory.at(-1).items[0].saveMode, 'disk');
    assert.equal((await tracker.undoLastRevert()).succeeded, 1);
    assert.equal(disk(target), 'FIRST\nmiddle\nLAST\n');
    assert.equal(other.isDirty, true);
    assert.equal(other.getText(), 'unrelated dirty editor');
    assert.equal(disk(sibling), 'disk');
});
for (const [key, value, suffix, shouldSave] of [
    ['trimTrailingWhitespace', true, '  \n', false],
    ['insertFinalNewline', true, '', false],
    ['trimFinalNewlines', true, '\n\n', false],
    ['formatOnSave', true, '\n', false],
    ['codeActionsOnSave', { 'source.fixAll': 'explicit' }, '\n', false],
    ['codeActionsOnSave', ['source.organizeImports'], '\n', false],
    ['codeActionsOnSave', { 'source.fixAll': 'never' }, '\n', true],
    ['trimTrailingWhitespace', true, '\n', true],
    ['insertFinalNewline', true, '\n', true],
    ['trimFinalNewlines', true, '\n', true]
]) {
    test(`ISSUE-100 block Revert preflights ${key} ${JSON.stringify(value)} with suffix ${JSON.stringify(suffix)}`, async () => {
        const p = file();
        const original = 'before\nmiddle\nlast\n';
        const current = 'AFTER\nmiddle\nLAST' + suffix;
        seed(p, original, current); await scan(p);
        const doc = document(p), token = tracker.getReviewToken(p);
        const [block, other] = tracker.getChangeBlocks(p);
        assert.ok(block && other);
        vscodeExcludes = { [key]: value };
        const before = { ...counters };
        const result = await tracker.revertBlock(p, block.blockId, token);
        assert.equal(result.status, shouldSave ? 'success' : 'conflict', result.reason);
        const expected = shouldSave ? current.replace('AFTER', 'before') : current;
        assert.equal(doc.getText(), expected);
        assert.equal(disk(p), expected);
        assert.equal(doc.isDirty, false);
        assert.equal(counters.apply, before.apply + Number(shouldSave));
        assert.equal(counters.save, before.save + Number(shouldSave));
        assert.equal(tracker.revertHistory.length, Number(shouldSave));
        if (!shouldSave) { assert.deepEqual(tracker.getReviewToken(p), token); }
    });
}
for (const scenario of ['save false', 'save throws', 'disk changed', 'new input', 'save participant', 'replace during readback']) {
    test(`ISSUE-100 block Revert retains review and recovery on ${scenario}`, async () => {
        const target = file(), storage = file('storage');
        tracker.storageUri = Uri.file(storage);
        seed(target, 'base\n', 'changed\n'); await scan(target);
        const doc = document(target), save = doc.save.bind(doc);
        const apply = vscode.workspace.applyEdit;
        const before = counters.save;
        if (scenario === 'save false') { faults.set(target, {save:false}); }
        if (scenario === 'save throws') { faults.set(target, {save:error('EACCES')}); }
        if (scenario === 'disk changed' || scenario === 'new input') {
            vscode.workspace.applyEdit = async edit => {
                const applied = await apply(edit);
                if (scenario === 'disk changed') { fs.writeFileSync(target, 'concurrent external text'); }
                else { doc.text = 'later typing'; doc.version++; }
                return applied;
            };
        }
        if (scenario === 'save participant' || scenario === 'replace during readback') {
            doc.save = async () => {
                if (scenario === 'save participant') { doc.text = 'participant output'; doc.version++; }
                const saved = await save();
                if (scenario === 'replace during readback') { fs.writeFileSync(target, 'new external work'); }
                return saved;
            };
        }
        try {
            const result = await tracker.revertBlock(target, tracker.getChangeBlocks(target)[0].blockId);
            assert.notEqual(result.status, 'success', scenario);
            assert.equal(result.bufferChanged, true);
            assert.equal(tracker.getOriginalContent(target), 'base\n');
            assert.ok(pending(target));
            assert.equal(tracker.revertHistory.length, 1);
            assert.equal(JSON.parse(disk(path.join(storage, 'session-state.json'))).revertHistory[0].items[0].saveMode, 'disk');
            if (scenario === 'new input' || scenario === 'disk changed') { assert.equal(counters.save, before); }
            const expected = {'disk changed':'concurrent external text', 'save participant':'participant output',
                'replace during readback':'new external work'}[scenario] ?? 'changed\n';
            assert.equal(disk(target), expected);
            if (scenario === 'new input') { assert.equal(doc.getText(), 'later typing'); }
        } finally { vscode.workspace.applyEdit = apply; }
    });
}
for (const kind of ['file','block','new','deleted','stopped']) {
    test(`ISSUE-100 Undo Last Keep restores a ${kind} review without source edits`, async () => {
        const target = file(), storage = file('storage');
        tracker.storageUri = Uri.file(storage);
        const original = 'first\nmiddle\nlast\n', edited = 'FIRST\nmiddle\nLAST\n';
        if (kind === 'new') {
            fs.writeFileSync(target, edited);
            await tracker.onExternalFileCreated(Uri.file(target));
        } else {
            seed(target, original, edited);
            if (kind === 'deleted') { fs.unlinkSync(target); }
            await scan(target);
        }
        if (kind === 'stopped') { tracker.stopRecording(); }
        const before = tracker.getReviewToken(target);
        if (kind !== 'deleted') { fs.utimesSync(target, 1, 1); }
        const calls = [counters.apply, counters.save];
        const kept = kind === 'block' ? await tracker.keepBlock(target, tracker.getChangeBlocks(target)[0].blockId)
            : await tracker.keepAllChangesInFile(target);
        assert.equal(kept.status, 'success', kept.reason);
        assert.equal(tracker.getUndoKeepTarget(), target);
        const undone = await tracker.undoLastKeep();
        assert.equal(undone.status, 'success', undone.reason);
        assert.deepEqual(tracker.getReviewToken(target), before);
        assert.equal(tracker.getUndoKeepTarget(), undefined);
        assert.equal(await tracker.undoLastKeep(), undefined);
        assert.deepEqual([counters.apply, counters.save], calls);
        assert.equal(fs.existsSync(target), kind !== 'deleted');
        if (kind !== 'deleted') {
            assert.equal(disk(target), edited);
            assert.equal(fs.statSync(target).mtimeMs, 1000, 'Keep and its undo never rewrote the source file');
        }
        assert.equal(tracker.baselineExistingFiles.has(target), kind !== 'new');
        assert.equal(await tracker.flushPendingPersistence(), true);
        await tracker.dispose();
        tracker = new DiffTracker(Uri.file(storage));
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(tracker.getOriginalContent(target), kind === 'new' ? '' : original);
        assert.ok(pending(target));
    });
}
for (const event of ['write', 'delete', 'unavailable']) {
    test(`ISSUE-100 Undo Last Keep preserves a late ${event} at baseline publication`, async () => {
        const target = file();
        tracker.storageUri = Uri.file(file('storage'));
        seed(target, 'old', 'accepted');
        await scan(target);
        assert.equal((await tracker.keepAllChangesInFile(target)).status, 'success');
        const listener = tracker.onDidChangeBaselineState(state => {
            if (state !== 'ready') { return; }
            listener.dispose();
            if (event === 'write') { fs.writeFileSync(target, 'newer'); }
            if (event === 'delete') { fs.unlinkSync(target); }
            if (event === 'unavailable') { tracker.markFileUnavailable(target, 'New evidence after commit'); }
        });
        const result = await tracker.undoLastKeep();
        assert.equal(result.status, 'success', result.reason);
        assert.equal(tracker.getOriginalContent(target), 'old');
        assert.equal(tracker.getUndoKeepTarget(), undefined);
        if (event === 'unavailable') {
            assert.equal(pending(target)?.unavailableReason, 'New evidence after commit');
        } else if (event === 'delete') {
            assert.equal(pending(target)?.isDeleted, true);
        } else {
            assert.equal(pending(target)?.currentContent, 'newer');
        }
    });
}
for (const scenario of ['dirty','new bytes','epoch','persistence','batch']) {
    test(`ISSUE-100 Undo Last Keep refuses ${scenario} without overwriting source or accepted baseline`, async () => {
        const target=file(), storage=file('storage'); tracker.storageUri=Uri.file(storage);
        seed(target,'old','accepted'); await scan(target);
        if (scenario === 'batch') { assert.equal((await tracker.keepAllChanges()).succeeded,1); }
        else { assert.equal((await tracker.keepAllChangesInFile(target)).status,'success'); }
        if (scenario === 'dirty') { document(target).text='my later typing'; document(target).isDirty=true; }
        if (scenario === 'new bytes') { fs.writeFileSync(target,'new bytes'); }
        if (scenario === 'epoch') { tracker.advanceEpoch(); }
        if (scenario === 'persistence') { faults.set(path.join(storage,'session-state.tmp.json'),{write:error('EACCES')}); }
        fs.utimesSync(target, 1, 1);
        const before=[counters.apply, counters.save];
        const result=await tracker.undoLastKeep();
        assert.notEqual(result?.status,'success');
        assert.equal(tracker.getOriginalContent(target),'accepted');
        assert.equal(disk(target),scenario==='new bytes'?'new bytes':'accepted');
        if (scenario==='dirty') { assert.equal(document(target).getText(),'my later typing'); }
        assert.deepEqual([counters.apply, counters.save],before);
        assert.equal(fs.statSync(target).mtimeMs, 1000);
        if (scenario==='epoch'||scenario==='batch') { assert.equal(tracker.getUndoKeepTarget(),undefined); }
        faults.clear();
    });
}
for (const save of [false, true]) {
    test(`ISSUE-101 current-side edit uses the real text model with save=${save}`, async () => {
        const p = file(), sibling = file();
        seed(p, 'base\r\n', 'changed\r\n'); await scan(p);
        seed(sibling, 'before', 'other');
        const dirty = document(sibling);
        dirty.text = 'unrelated input'; dirty.isDirty = true;
        const token = tracker.getReviewToken(p);
        const draft = await tracker.prepareCurrentTextEdit(token);
        assert.equal(draft.document, document(p));
        assert.equal(draft.content, 'changed\r\n');
        const before = { ...counters };
        const result = await tracker.applyCurrentTextEdit(draft, '雪\nsecond\n', save);
        assert.equal(result.status, 'success', result.reason);
        assert.equal(result.bufferChanged, true);
        assert.equal(counters.apply, before.apply + 1);
        assert.equal(counters.save, before.save + Number(save));
        assert.equal(counters.write, before.write);
        assert.equal(document(p).getText(), '雪\r\nsecond\r\n');
        assert.equal(document(p).isDirty, !save);
        assert.equal(disk(p), save ? document(p).getText() : 'changed\r\n');
        assert.equal(tracker.getOriginalContent(p), 'base\r\n');
        assert.equal(pending(p).currentContent, document(p).getText());
        assert.equal(disk(sibling), 'other');
        assert.equal(dirty.getText(), 'unrelated input');
        assert.equal((await tracker.applyCurrentTextEdit(draft, 'stale retry', true)).status, 'conflict');
        assert.equal(counters.apply, before.apply + 1);
    });
}
for (const save of [false, true]) {
    test(`ISSUE-101 session-readonly editor refuses a draft without changing the buffer or disk (save=${save})`, async () => {
        const p = file();
        seed(p, 'base\n', 'changed\n'); await scan(p);
        const token = tracker.getReviewToken(p), doc = document(p), version = doc.version;
        const draft = await tracker.prepareCurrentTextEdit(token);
        faults.set(p, { sessionReadonly: true });
        const before = { ...counters };
        const result = await tracker.applyCurrentTextEdit(draft, 'must not be written', save);
        assert.equal(result.status, 'conflict');
        assert.equal(doc.getText(), 'changed\n');
        assert.equal(doc.version, version);
        assert.equal(doc.isDirty, false);
        assert.equal(disk(p), 'changed\n');
        assert.equal(counters.save, before.save);
        assert.deepEqual(tracker.getReviewToken(p), token);
    });
}
test('ISSUE-101 a new edit during background writability checks must not be replaced or saved', async () => {
    const p = file();
    seed(p, 'base\n', 'changed\n'); await scan(p);
    const doc = document(p), token = tracker.getReviewToken(p);
    const draft = await tracker.prepareCurrentTextEdit(token);
    const gate = pause(p, 'cleanSave');
    const before = { ...counters };
    const operation = tracker.applyCurrentTextEdit(draft, 'obsolete', true);
    try {
        await Promise.race([gate.entered, operation.then(() => { throw new Error('Background check was bypassed'); })]);
        doc.text = 'typing during check'; doc.version++; doc.isDirty = true;
    } finally { gate.release(); }
    assert.equal((await operation).status, 'conflict');
    assert.equal(doc.getText(), 'typing during check');
    assert.equal(disk(p), 'changed\n');
    assert.equal(counters.apply, before.apply);
    assert.equal(counters.save, before.save);
});
test('ISSUE-101 visible source uses its own editor and honors a session lock without a save probe', async () => {
    const p = file();
    seed(p, 'base\n', 'changed\n'); await scan(p);
    const doc = document(p), token = tracker.getReviewToken(p);
    const draft = await tracker.prepareCurrentTextEdit(token);
    const save = doc.save;
    doc.save = async () => { throw new Error('do not probe a visible model'); };
    vscode.window.visibleTextEditors.push(await vscode.window.showTextDocument(doc));
    faults.set(p, { sessionReadonly: true });
    try {
        const result = await tracker.applyCurrentTextEdit(draft, 'must not be written', true);
        assert.equal(result.status, 'conflict');
        assert.equal(doc.getText(), 'changed\n');
        assert.equal(doc.isDirty, false);
        assert.equal(disk(p), 'changed\n');
    } finally {
        vscode.window.visibleTextEditors.pop();
        doc.save = save;
    }
});
for (const event of ['stop', 'dirty', 'version', 'closed', 'baseline', 'disk', 'missing', 'read-only',
    'unreported disk write during edit', 'permission revoked during edit',
    'untrusted', 'navigation', 'binary', 'BOM', 'oversize', 'save failure', 'save participant', 'late typing']) {
    test(`ISSUE-101 current-side edit refuses ${event} and preserves newer work`, async () => {
        const p = file();
        seed(p, 'base\n', 'changed\n'); await scan(p);
        const token = tracker.getReviewToken(p), doc = document(p);
        const draft = await tracker.prepareCurrentTextEdit(token);
        assert.ok(draft);
        const apply = vscode.workspace.applyEdit;
        let input = 'proposed';
        if (event === 'stop') { tracker.stopRecording(); }
        if (event === 'dirty') { doc.text = 'my unsaved edit'; doc.isDirty = true; }
        if (event === 'version') { doc.version += 2; }
        if (event === 'closed') { doc.isClosed = true; }
        if (event === 'baseline') { tracker.fileSnapshots.set(p, 'another baseline'); }
        if (event === 'disk') { fs.writeFileSync(p, 'newer disk'); }
        if (event === 'missing') { fs.unlinkSync(p); }
        if (event === 'read-only') { faults.set(p, { permissions: vscode.FilePermission.Readonly }); }
        if (event === 'untrusted') { vscode.workspace.isTrusted = false; }
        if (event === 'binary') { input = '\0not text'; }
        if (event === 'BOM') { input = '\ufeffunsupported'; }
        if (event === 'oversize') { input = '汉'.repeat(2 * 1024 * 1024); }
        if (event === 'save failure') { faults.set(p, { save: false }); }
        if (event === 'save participant') {
            const save = doc.save.bind(doc);
            doc.save = () => {
                if (doc.isDirty) { doc.text = 'formatted'; doc.version++; }
                return save();
            };
        }
        if (event === 'unreported disk write during edit' || event === 'permission revoked during edit') {
            vscode.workspace.applyEdit = async edit => {
                const applied = await apply(edit);
                if (event === 'permission revoked during edit') {
                    faults.set(p, { permissions: vscode.FilePermission.Readonly });
                } else {
                    fs.writeFileSync(p, 'outside\n'); // Same length as "changed\n".
                }
                return applied;
            };
        }
        if (event === 'late typing') {
            vscode.workspace.applyEdit = async edit => {
                const applied = await apply(edit);
                doc.text = 'typed during edit'; doc.version++;
                return applied;
            };
        }
        const before = { ...counters };
        try {
            const result = await tracker.applyCurrentTextEdit(draft, input, true, () => event !== 'navigation');
            assert.notEqual(result.status, 'success');
            const edited = ['save failure', 'save participant', 'late typing',
                'unreported disk write during edit', 'permission revoked during edit'].includes(event);
            assert.equal(counters.apply, before.apply + Number(edited));
            assert.equal(counters.save, before.save + Number(['save failure', 'save participant'].includes(event)));
            if (edited) { assert.equal(result.bufferChanged, true); }
            if (event === 'missing') { assert.equal(fs.existsSync(p), false); }
            else if (event === 'unreported disk write during edit') { assert.equal(disk(p), 'outside\n'); }
            else { assert.equal(disk(p), event === 'disk' ? 'newer disk' : event === 'save participant' ? 'formatted' : 'changed\n'); }
            if (event === 'dirty') { assert.equal(doc.getText(), 'my unsaved edit'); }
            if (event === 'late typing') { assert.equal(doc.getText(), 'typed during edit'); }
            assert.equal(tracker.getOriginalContent(p), event === 'baseline' ? 'another baseline' : 'base\n');
            if (['missing', 'disk', 'read-only', 'untrusted', 'stop', 'dirty', 'closed', 'baseline'].includes(event)) {
                assert.equal(await tracker.prepareCurrentTextEdit(token), undefined);
            }
        } finally { vscode.workspace.applyEdit = apply; vscode.workspace.isTrusted = true; }
    });
}
for (const source of ['block', 'webview']) {
    for (const observation of ['unchanged', 'own save', 'external bytes', 'later editor']) {
        test(`ISSUE-100 ISSUE-101 ${source} verifies a dirty watcher notification with ${observation}`, async () => {
            const p = file();
            seed(p, 'base\n', 'changed\n'); await scan(p);
            const token = tracker.getReviewToken(p), doc = document(p);
            const draft = source === 'webview' ? await tracker.prepareCurrentTextEdit(token) : undefined;
            const apply = vscode.workspace.applyEdit;
            const save = doc.save.bind(doc);
            const calls = counters.save;
            try {
                if (observation === 'own save') {
                    doc.save = async () => {
                        if (!doc.isDirty) { return save(); }
                        fs.writeFileSync(p, doc.getText());
                        await tracker.onExternalFileChanged(doc.uri);
                        return save();
                    };
                } else {
                    vscode.workspace.applyEdit = async edit => {
                        const result = await apply(edit);
                        if (observation === 'external bytes') { fs.writeFileSync(p, 'external version\n'); }
                        if (observation === 'later editor') { doc.version += 2; }
                        await tracker.onExternalFileChanged(doc.uri);
                        // A second writer returning to the original bytes must
                        // not cancel a conflict that was actually observed.
                        if (observation === 'external bytes') { fs.writeFileSync(p, 'changed\n'); }
                        return result;
                    };
                }
                const result = draft ? await tracker.applyCurrentTextEdit(draft, 'draft\n', true)
                    : await tracker.revertBlock(p, tracker.getChangeBlocks(p)[0].blockId, token);
                const expected = ['own save', 'unchanged'].includes(observation);
                assert.equal(result.status === 'success', expected, result.reason);
                assert.equal(counters.save, calls + Number(expected));
                assert.equal(disk(p), expected ? (draft ? 'draft\n' : 'base\n') : 'changed\n');
                assert.equal(doc.isDirty, !expected);
            } finally { vscode.workspace.applyEdit = apply; }
        });
    }
}
test('DT-09 persisted recovery history survives reload and restores the reviewed file',async()=>{
    const p=file(); seed(p,'baseline','changed'); await scan(p);
    const storage=path.join(root,`storage-${index++}`); tracker.storageUri=Uri.file(storage);
    assert.ok(succeeded(await tracker.revertFile(p))); await tracker.flushPendingPersistence();
    tracker=new DiffTracker(Uri.file(storage)); assert.equal(await tracker.restorePersistedState(),'restored');
    const undo=await tracker.undoLastRevert(); assert.equal(undo.succeeded,1); assert.equal(disk(p),'changed'); assert.ok(pending(p));
});
test('DT-09 a later file change conflicts instead of being overwritten by recovery',async()=>{
    const p=file(); seed(p,'baseline','changed'); await scan(p); assert.ok(succeeded(await tracker.revertFile(p)));
    fs.writeFileSync(p,'newer work'); await scan(p); const before={...counters};
    const undo=await tracker.undoLastRevert(); assert.equal(undo.succeeded,0); assert.equal(undo.failed,1);
    assert.equal(disk(p),'newer work'); assert.deepEqual(counters,before);
});
test('DT-07 ordinary commit on the same branch does not pause review actions',async()=>{
    const repo=path.join(root,'repo-same'); fs.mkdirSync(repo); const p=path.join(repo,'sample.m'); seed(p,'base','changed'); await scan(p);
    tracker.setBaselineGitContexts([{repoRoot:repo,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false}]);
    tracker.observeGitContext({repoRoot:repo,kind:'repository',headName:'main',headCommit:'bbb',detached:false,inProgress:false});
    assert.equal(tracker.getGitPauseReason(p),undefined); assert.ok(succeeded(await tracker.keepAllChangesInFile(p)));
});
test('DT-07 same commit on another branch pauses only that repository',async()=>{
    const repoA=path.join(root,'repo-a'),repoB=path.join(root,'repo-b'); fs.mkdirSync(repoA);fs.mkdirSync(repoB);
    const p=path.join(repoA,'a.m'),q=path.join(repoB,'b.m'); for(const f of [p,q]){seed(f,'base','changed');await scan(f);}
    tracker.setBaselineGitContexts([
        {repoRoot:repoA,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false},
        {repoRoot:repoB,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false}
    ]);
    tracker.observeGitContext({repoRoot:repoA,kind:'repository',headName:'feature',headCommit:'aaa',detached:false,inProgress:false});
    assert.match(tracker.getGitPauseReason(p)??'',/branch/i); assert.equal(tracker.getGitPauseReason(q),undefined);
    assert.equal(succeeded(await tracker.revertFile(p)),false); assert.ok(succeeded(await tracker.keepAllChangesInFile(q)));
});
test('DT-07 detached HEAD movement and merge conflicts pause the affected repository',async()=>{
    const repo=path.join(root,'repo-detached'); fs.mkdirSync(repo); const p=path.join(repo,'sample.m'); seed(p,'base','changed'); await scan(p);
    tracker.setBaselineGitContexts([{repoRoot:repo,kind:'worktree',headName:undefined,headCommit:'aaa',detached:true,inProgress:false}]);
    tracker.observeGitContext({repoRoot:repo,kind:'worktree',headName:undefined,headCommit:'bbb',detached:true,inProgress:false});
    assert.match(tracker.getGitPauseReason(p)??'',/detached|commit/i);
    tracker.setBaselineGitContexts([{repoRoot:repo,kind:'worktree',headName:'main',headCommit:'bbb',detached:false,inProgress:false}]);
    tracker.observeGitContext({repoRoot:repo,kind:'worktree',headName:'main',headCommit:'bbb',detached:false,inProgress:true});
    assert.match(tracker.getGitPauseReason(p)??'',/merge|rebase|progress/i);
});
test('DT-07 missing Git repository observation pauses persisted repository review',async()=>{
    const repo=path.join(root,'repo-removed'); fs.mkdirSync(repo); const p=path.join(repo,'sample.m'); seed(p,'base','changed'); await scan(p);
    tracker.setBaselineGitContexts([{repoRoot:repo,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false}]);
    tracker.observeGitRepositoryRemoved(repo); assert.match(tracker.getGitPauseReason(p)??'',/unavailable|closed/i);
    assert.equal(succeeded(await tracker.revertFile(p)),false);
});
test('DT-07 persisted Git identity detects a branch change after reload',async()=>{
    const repo=path.join(root,'repo-reload');fs.mkdirSync(repo);const p=path.join(repo,'sample.m');seed(p,'base','changed');await scan(p);
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);
    tracker.setBaselineGitContexts([{repoRoot:repo,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false}]);
    assert.equal(await tracker.flushPendingPersistence(),true);
    const saved=JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'));
    assert.equal(saved.gitContexts[0].headName,'main');
    tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    tracker.reconcileRestoredGitContexts([{repoRoot:repo,kind:'repository',headName:'feature',headCommit:'aaa',detached:false,inProgress:false}]);
    assert.match(tracker.getGitPauseReason(p)??'',/branch/i);assert.equal(succeeded(await tracker.revertFile(p)),false);
});
test('DT-07 explicit archive-and-rebuild resets only the changed repository',async()=>{
    const repoA=path.join(root,'repo-rebuild-a'),repoB=path.join(root,'repo-rebuild-b');fs.mkdirSync(repoA);fs.mkdirSync(repoB);
    const p=path.join(repoA,'a.m'),q=path.join(repoB,'b.m');for(const f of [p,q]){seed(f,'base','changed');await scan(f);}
    const originalA={repoRoot:repoA,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
    const currentA={...originalA,headName:'feature',headCommit:'bbb'};
    tracker.setBaselineGitContexts([originalA,{repoRoot:repoB,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false}]);
    tracker.observeGitContext(currentA);
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);listedFiles=[Uri.file(p)];
    assert.equal(await tracker.rebuildRepositoryBaseline(repoA,currentA),true);
    assert.equal(tracker.getOriginalContent(p),'changed');assert.equal(pending(p),undefined);assert.equal(tracker.getGitPauseReason(p),undefined);
    assert.equal(tracker.getOriginalContent(q),'base');assert.ok(pending(q));
    assert.equal(fs.existsSync(path.join(storage,'session-state.archive.json')),true);
    const archive=JSON.parse(fs.readFileSync(path.join(storage,'session-state.archive.json'),'utf8'));
    assert.ok(archive.fileSnapshots.some(([savedPath,text])=>savedPath===p&&text==='base'));
});
test('S4-A repository rebuild enforces persisted-byte budget before durable publication',async()=>{
    const repoDir=path.join(root,'repo-rebuild-byte-budget');
    fs.mkdirSync(repoDir,{recursive:true});
    const existing=path.join(repoDir,'existing.m');
    const candidates=Array.from({length:20},(_,candidateIndex)=>{
        const target=path.join(repoDir,`candidate-${candidateIndex}.m`);
        fs.writeFileSync(target,String(candidateIndex%10).repeat(900));
        return target;
    });
    seed(existing,'old baseline','branch content');
    const base={repoRoot:repoDir,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
    const current={...base,headName:'feature',headCommit:'bbb'};
    tracker.setBaselineGitContexts([base]);tracker.observeGitContext(current);
    const storage=path.join(root,`storage-${index++}`);
    tracker.storageUri=Uri.file(storage);
    assert.equal(await tracker.flushPendingPersistence(),true);
    const beforeBytes=Buffer.byteLength(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'),'utf8');
    tracker.maxPersistedBytes=beforeBytes+1700;
    const originalFind=tracker.findScopeFilesUnderDirectory.bind(tracker);
    const originalReadFile=DiffTracker.prototype.readLocalFileBytesBounded;
    let candidateReads=0;
    tracker.findScopeFilesUnderDirectory=async()=>candidates.map(Uri.file);
    DiffTracker.prototype.readLocalFileBytesBounded=async function(uri,maxBytes){
        if(candidates.includes(uri.fsPath)) candidateReads++;
        return originalReadFile.call(this,uri,maxBytes);
    };
    try{
        assert.equal(await tracker.rebuildRepositoryBaseline(repoDir,current),false);
        await new Promise(resolve=>setTimeout(resolve,25));
        assert.ok(candidateReads<candidates.length,
            'failed rebuild budget must stop before reading the entire candidate set');
        assert.equal(tracker.getOriginalContent(existing),'old baseline',
            'failed rebuild must restore the archived baseline');
        const state=tracker.buildPersistedState();
        assert.ok(state);
        assert.ok(Buffer.byteLength(JSON.stringify(state),'utf8')<=tracker.maxPersistedBytes,
            'rebuild candidate must not retain content beyond the persistence byte budget');
    } finally {
        DiffTracker.prototype.readLocalFileBytesBounded=originalReadFile;
        tracker.findScopeFilesUnderDirectory=originalFind;
    }
});

test('S4-A parent repository rebuild prunes nested repositories before charging traversal budget',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const repoRoot=file('parent-repo-prune');
    const nestedRepo=path.join(repoRoot,'nested-repo');
    fs.mkdirSync(nestedRepo,{recursive:true});
    const parentProbe=path.join(repoRoot,'ProbeName');
    const parentFile=path.join(repoRoot,'parent.txt');
    const nestedFile=path.join(nestedRepo,'nested.txt');
    fs.writeFileSync(parentProbe,'probe');
    fs.writeFileSync(parentFile,'parent branch baseline');
    fs.writeFileSync(nestedFile,'nested current');
    for(let i=0;i<8;i++) fs.writeFileSync(path.join(nestedRepo,`bulk-${i}.txt`),'nested');
    const folder={uri:Uri.file(repoRoot),name:'parent-repo'};
    const getFolder=uri=>{
        const relative=path.relative(repoRoot,uri.fsPath);
        return relative===''||(
            relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
        ) ? folder : undefined;
    };
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker(Uri.file(file('parent-repo-prune-storage')));
        tracker.isRecording=false;tracker.externalWatcherEnabled=false;tracker.snapshotInitialized=true;tracker.baselineBuilding=false;
        tracker.maxScopePreflightEntries=3;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        tracker.effectiveMonitoringScope=scope;
        tracker.fileSnapshots.set(parentFile,'parent old baseline');
        tracker.fileSnapshots.set(nestedFile,'nested old baseline');
        tracker.baselineExistingFiles.add(parentFile);
        tracker.baselineExistingFiles.add(nestedFile);

        const parentBase={repoRoot,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
        const nestedBase={repoRoot:nestedRepo,kind:'repository',headName:'main',headCommit:'nnn',detached:false,inProgress:false};
        const parentCurrent={...parentBase,headName:'feature',headCommit:'bbb'};
        tracker.setBaselineGitContexts([parentBase,nestedBase]);
        tracker.observeGitContext(parentCurrent);
        assert.equal(await tracker.flushPendingPersistence(),true);

        assert.equal(await tracker.rebuildRepositoryBaseline(repoRoot,parentCurrent),true);
        assert.equal(tracker.getOriginalContent(parentFile),'parent branch baseline');
        assert.equal(tracker.getOriginalContent(nestedFile),'nested old baseline',
            'parent rebuild must preserve baselines owned by the nested repository');
    } finally {
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

for(const layout of ['ancestor-repo','repo-workspace-with-nested-root']) test(`S4-A repository rebuild scans all overlapping workspace slices: ${layout}`,async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const repoDir=file(`rebuild-overlap-${layout}`);
    const outerWorkspace=layout==='ancestor-repo'?path.join(repoDir,'pkg'):repoDir;
    const nestedWorkspace=path.join(outerWorkspace,'nested');
    fs.mkdirSync(nestedWorkspace,{recursive:true});
    const outerFile=path.join(outerWorkspace,'outer.txt');
    const nestedFile=path.join(nestedWorkspace,'nested.txt');
    fs.writeFileSync(outerFile,'outer branch baseline');
    fs.writeFileSync(nestedFile,'nested branch baseline');
    fs.writeFileSync(path.join(outerWorkspace,'ProbeName'),'outer probe');
    fs.writeFileSync(path.join(nestedWorkspace,'ProbeName'),'nested probe');
    const outerFolder={uri:Uri.file(outerWorkspace),name:'outer'};
    const nestedFolder={uri:Uri.file(nestedWorkspace),name:'nested'};
    const getFolder=uri=>[nestedFolder,outerFolder].find(folder=>{
        const relative=path.relative(folder.uri.fsPath,uri.fsPath);
        return relative===''||(
            relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
        );
    });
    try{
        vscode.workspace.workspaceFolders=[outerFolder,nestedFolder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker(Uri.file(file(`rebuild-overlap-storage-${layout}`)));
        tracker.isRecording=false;tracker.externalWatcherEnabled=false;tracker.snapshotInitialized=true;tracker.baselineBuilding=false;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        tracker.effectiveMonitoringScope=scope;
        tracker.fileSnapshots.set(outerFile,'outer old baseline');
        tracker.fileSnapshots.set(nestedFile,'nested old baseline');
        tracker.baselineExistingFiles.add(outerFile);
        tracker.baselineExistingFiles.add(nestedFile);
        const base={repoRoot:repoDir,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
        const current={...base,headName:'feature',headCommit:'bbb'};
        tracker.setBaselineGitContexts([base]);
        tracker.observeGitContext(current);
        assert.equal(await tracker.flushPendingPersistence(),true);

        assert.equal(await tracker.rebuildRepositoryBaseline(repoDir,current),true);
        assert.equal(tracker.getOriginalContent(outerFile),'outer branch baseline');
        assert.equal(tracker.getOriginalContent(nestedFile),'nested branch baseline',
            'nested workspace roots inside the repository must receive replacement baselines too');
    } finally {
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('DT-07 repository rebuild watches files already captured while later files are scanning',async()=>{
    const repo=path.join(root,'repo-rebuild-watcher-gap');fs.mkdirSync(repo);
    const p=path.join(repo,'first.m'),q=path.join(repo,'blocked.m');seed(p,'old','branch baseline');seed(q,'old','branch baseline');
    const base={repoRoot:repo,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
    const current={...base,headName:'feature',headCommit:'bbb'};tracker.setBaselineGitContexts([base]);tracker.observeGitContext(current);
    tracker.storageUri=Uri.file(path.join(root,`storage-${index++}`));listedFiles=[Uri.file(p),Uri.file(q)];
    await tracker.startExternalWatchers();const gate=pause(q,'read');const rebuild=tracker.rebuildRepositoryBaseline(repo,current);
    await gate.entered;await waitUntil(()=>tracker.getOriginalContent(p)==='branch baseline');
    fs.writeFileSync(p,'late external');emitWatcher('change',Uri.file(p));gate.release();
    assert.equal(await rebuild,true);await new Promise(resolve=>setTimeout(resolve,180));
    assert.equal(tracker.getOriginalContent(p),'branch baseline');assert.equal(pending(p)?.currentContent,'late external');
});
test('DT-07 repository rebuild preserves scan uncertainty for opaque files',async()=>{
    const repo=path.join(root,'repo-rebuild-opaque-uncertainty');fs.mkdirSync(repo);
    const p=path.join(repo,'opaque.dat');fs.writeFileSync(p,Buffer.from([0xef,0xbb,0xbf,0x61]));
    const base={repoRoot:repo,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
    const current={...base,headName:'feature',headCommit:'bbb'};tracker.setBaselineGitContexts([base]);tracker.observeGitContext(current);
    tracker.storageUri=Uri.file(path.join(root,`storage-${index++}`));listedFiles=[Uri.file(p)];
    await tracker.startExternalWatchers();
    const gate=pause(p,'stat');const rebuild=tracker.rebuildRepositoryBaseline(repo,current);await gate.entered;
    fs.writeFileSync(p,Buffer.from([0xef,0xbb,0xbf,0x62]));emitWatcher('change',Uri.file(p));
    await waitUntil(()=>tracker.unresolvedBaselineFiles.has(p));gate.release();
    assert.equal(await rebuild,true);await new Promise(resolve=>setTimeout(resolve,180));
    assert.equal(tracker.opaqueBaselineFiles.has(p),false,'scan uncertainty must not be replaced by an opaque baseline');
    assert.ok(tracker.unresolvedBaselineFiles.has(p));assert.ok(pending(p)?.unavailableReason);
});
test('DT-07 repository rebuild keeps scan-uncertain binary review visible after pending reread',async()=>{
    const repo=path.join(root,'repo-rebuild-binary-uncertainty');fs.mkdirSync(repo);
    const p=path.join(repo,'scan-binary.dat');tracker.fileSnapshots.set(p,'old text baseline');tracker.baselineExistingFiles.add(p);
    fs.writeFileSync(p,Buffer.from([0x00,0x01,0x02,0x03]));
    const base={repoRoot:repo,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
    const current={...base,headName:'feature',headCommit:'bbb'};tracker.setBaselineGitContexts([base]);tracker.observeGitContext(current);
    tracker.storageUri=Uri.file(path.join(root,`storage-${index++}`));listedFiles=[Uri.file(p)];
    await tracker.startExternalWatchers();const gate=pause(p,'read');const rebuild=tracker.rebuildRepositoryBaseline(repo,current);await gate.entered;
    fs.writeFileSync(p,Buffer.from([0x00,0x09,0x08,0x07]));emitWatcher('change',Uri.file(p));
    await waitUntil(()=>tracker.unresolvedBaselineFiles.has(p));gate.release();
    assert.equal(await rebuild,true);await new Promise(resolve=>setTimeout(resolve,180));
    assert.equal(tracker.opaqueBaselineFiles.has(p),false,'scan-uncertain binary content must not become an accepted opaque baseline');
    assert.ok(tracker.unresolvedBaselineFiles.has(p));
    assert.match(pending(p)?.unavailableReason??'',/before-image|baseline rebuild|scan/i,'binary reread must not hide rebuild uncertainty');
});
test('DT-07 branch change during rebuild keeps the repository paused',async()=>{
    const repo=file('repo');fs.mkdirSync(repo);const p=path.join(repo,'a.m');seed(p,'old','branch');
    const binary=path.join(repo,'image.png');fs.writeFileSync(binary,Buffer.from([0,1,2]));
    const base={repoRoot:repo,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
    const current={...base,headName:'feature'};tracker.setBaselineGitContexts([base]);tracker.observeGitContext(current);
    tracker.storageUri=Uri.file(path.join(root,`storage-${index++}`));listedFiles=[Uri.file(p),Uri.file(binary)];
    const gate=pause(p,'read');const rebuild=tracker.rebuildRepositoryBaseline(repo,current);await gate.entered;
    tracker.observeGitContext({...base,headName:'third'});gate.release();
    assert.equal(await rebuild,false);assert.ok(tracker.getGitPauseReason(p));assert.equal(tracker.getOriginalContent(p),'old');
    assert.equal(tracker.unresolvedBaselineFiles.has(binary),false);
});
test('DT-07 stale dialog context cannot rebuild after a second branch change',async()=>{
    const repo=file('repo');fs.mkdirSync(repo);const p=path.join(repo,'a.m');seed(p,'old','branch');
    const base={repoRoot:repo,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
    const first={...base,headName:'first'};tracker.setBaselineGitContexts([base]);tracker.observeGitContext(first);
    tracker.observeGitContext({...base,headName:'second'});
    tracker.storageUri=Uri.file(path.join(root,`storage-${index++}`));listedFiles=[Uri.file(p)];
    assert.equal(await tracker.rebuildRepositoryBaseline(repo,first),false);
    assert.equal(tracker.getOriginalContent(p),'old');assert.ok(tracker.getGitPauseReason(p));
});
test('DT-07 repository rebuild removes unresolved baseline paths that disappeared',async()=>{
    const repo=path.join(root,'repo-rebuild-unresolved');fs.mkdirSync(repo);
    const unresolved=path.join(repo,'unreadable.m'),stable=path.join(repo,'stable.m');
    fs.writeFileSync(unresolved,'unknown');fs.writeFileSync(stable,'stable');
    listedFiles=[Uri.file(unresolved),Uri.file(stable)];tracker.baselineBuilding=true;tracker.snapshotInitialized=false;
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);
    faults.set(unresolved,{read:error('NoPermissions')});await tracker.initializeWorkspaceSnapshots();
    assert.ok(pending(unresolved)?.unavailableReason);faults.delete(unresolved);fs.unlinkSync(unresolved);
    const base={repoRoot:repo,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
    const current={...base,headName:'feature',headCommit:'bbb'};tracker.setBaselineGitContexts([base]);tracker.observeGitContext(current);
    assert.equal(await tracker.flushPendingPersistence(),true);listedFiles=[Uri.file(stable)];
    assert.equal(await tracker.rebuildRepositoryBaseline(repo,current),true);
    assert.equal(pending(unresolved),undefined);
    const saved=JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'));
    assert.equal(saved.unresolvedBaselineFiles.some(([savedPath])=>savedPath===unresolved),false);
});
test('DT-07 dirty buffer or unstable Git state cannot rebuild a paused repository',async()=>{
    const repo=path.join(root,'repo-rebuild-blocked');fs.mkdirSync(repo);const p=path.join(repo,'a.m');seed(p,'base','changed');await scan(p);
    const base={repoRoot:repo,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
    tracker.setBaselineGitContexts([base]);tracker.observeGitContext({...base,headName:'feature'});
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);document(p).isDirty=true;
    assert.equal(await tracker.rebuildRepositoryBaseline(repo,{...base,headName:'feature'}),false);
    assert.equal(tracker.getOriginalContent(p),'base');assert.ok(pending(p));assert.ok(tracker.getGitPauseReason(p));
    document(p).isDirty=false;
    assert.equal(await tracker.rebuildRepositoryBaseline(repo,{...base,headName:'feature',inProgress:true}),false);
    assert.equal(tracker.getOriginalContent(p),'base');assert.ok(tracker.getGitPauseReason(p));
});
test('existing automation session interface balances overlapping resource sessions',async()=>{
    const p=file(); const first=tracker.beginAutomationSession({filePaths:[p]}); const second=tracker.beginAutomationSession({filePaths:[p]});
    assert.equal(tracker.isAutomationChangeAllowed(p),true); tracker.endAutomationSession(first);
    assert.equal(tracker.isAutomationChangeAllowed(p),true); tracker.endAutomationSession(second);
    assert.equal(tracker.isAutomationChangeAllowed(p),false);
});
test('SOURCE-PREFERENCE defaults off independently of Vibe Coding and keeps session protection',async()=>{
    assert.equal(JSON.parse(fs.readFileSync('package.json','utf8')).contributes.configuration.properties['diffTracker.enableSourceTracking'].default,false);
    automationOnly=true;const p=file();seed(p,'baseline','changed');
    let attributionReads=0;const allowed=tracker.isAutomationChangeAllowed;
    tracker.isAutomationChangeAllowed=function(...args){attributionReads++;return allowed.apply(this,args);};
    const session=tracker.beginAutomationSession({filePaths:[p]});
    assert.equal(tracker.automationSessions.size,1);tracker.endAutomationSession(session);
    await scan(p);
    assert.equal(pending(p)?.sourceNote,undefined);
    assert.equal(attributionReads,0);
    assert.equal(tracker.getOriginalContent(p),'baseline');
    assert.ok(tracker.getReviewToken(p));
});

test('SOURCE-PREFERENCE on off on refreshes presentation without changing review or history',async()=>{
    automationOnly=true;vscodeExcludes.enableSourceTracking=true;
    const p=file();seed(p,'baseline','changed');await scan(p);
    assert.match(pending(p)?.sourceNote??'',/source is uncertain/);
    const before={token:tracker.getReviewToken(p),snapshots:[...tracker.fileSnapshots],history:structuredClone(tracker.revertHistory),epoch:tracker.sessionEpoch};
    const events=[];const disposable=tracker.onDidTrackChanges(event=>events.push(event));
    vscodeExcludes.enableSourceTracking=false;configurationChanged({affectsConfiguration:key=>key==='diffTracker.enableSourceTracking'});
    assert.equal(events.at(-1)?.fullRefresh,true);
    assert.equal(events.at(-1)?.baselineChanged,false);
    assert.deepEqual(tracker.getReviewToken(p),before.token);
    assert.deepEqual([...tracker.fileSnapshots],before.snapshots);
    assert.deepEqual(tracker.revertHistory,before.history);assert.equal(tracker.sessionEpoch,before.epoch);
    fs.writeFileSync(p,'edited while off');await scan(p);
    assert.equal(pending(p)?.sourceNote,undefined);
    vscodeExcludes.enableSourceTracking=true;configurationChanged({affectsConfiguration:key=>key==='diffTracker.enableSourceTracking'});
    assert.equal(pending(p)?.sourceNote,undefined,'enabling never retroactively classifies off-period edits');
    assert.equal(tracker.getOriginalContent(p),'baseline');
    assert.ok(succeeded(await tracker.revertFile(p)));
    assert.equal((await tracker.undoLastRevert()).succeeded,1);
    assert.equal(disk(p),'edited while off');disposable.dispose();
});

test('SOURCE-PREFERENCE legacy automation alias still requires explicit source opt in',async()=>{
    vscodeExcludes.onlyTrackVSCodeChanges=true;
    const p=file();seed(p,'baseline','changed');await scan(p);
    assert.equal(pending(p)?.sourceNote,undefined);
    vscodeExcludes.enableSourceTracking=true;fs.writeFileSync(p,'later');await scan(p);
    assert.match(pending(p)?.sourceNote??'',/source is uncertain/);
});

test('SOURCE-PREFERENCE stopped historical source metadata remains recoverable while default off',async()=>{
    automationOnly=true;vscodeExcludes.enableSourceTracking=true;
    const p=file();seed(p,'baseline','changed');await scan(p);
    const note=pending(p)?.sourceNote;assert.ok(note);
    const storage=Uri.file(file('source-preference-storage'));tracker.storageUri=storage;
    tracker.stopRecording();assert.equal(await tracker.flushPendingPersistence(),true);await tracker.dispose();
    vscodeExcludes.enableSourceTracking=false;tracker=new DiffTracker(storage);
    assert.equal(await tracker.restorePersistedState(),'restored');
    assert.equal(tracker.getIsRecording(),false);
    assert.equal(pending(p)?.sourceNote,note,'legacy persisted metadata remains intact for opt-in display');
    assert.equal(tracker.getOriginalContent(p),'baseline');
    assert.equal(pending(p)?.currentContent,'changed');
});

test('DT-02 Keep hunk after new file vanishes cannot accept existence',async()=>{
    const p=file(); fs.writeFileSync(p,'new\n'); await tracker.onExternalFileCreated(Uri.file(p));
    const block=tracker.getChangeBlocks(p)[0]; fs.unlinkSync(p);
    assert.equal(succeeded(await tracker.keepBlock(p,block.blockId)),false);
    assert.equal(tracker.baselineExistingFiles.has(p),false); assert.equal(tracker.getOriginalContent(p),'');
});
test('DT-03 UTF-8 BOM is explicitly unsupported without stripping bytes',async()=>{
    const p=file(); seed(p,'baseline','pending'); await scan(p);
    const bytes=Buffer.from([0xef,0xbb,0xbf,0x61]); fs.writeFileSync(p,bytes); await scan(p);
    assert.equal((await tracker.readCurrentFileState(p)).kind,'unavailable'); assert.equal(pending(p)?.reviewKind,'opaque'); assert.ok(pending(p)?.reviewReason);
    assert.equal(succeeded(await tracker.revertFile(p)),false); assert.deepEqual(fs.readFileSync(p),bytes);
    assert.equal(tracker.getOriginalContent(p),'baseline');
});
for(const symlink of [false,true]) test(`DT-03 ${symlink?'symlink escape':'outside restored resource'} blocks read/write actions`,async()=>{
    const outside=fs.mkdtempSync(path.join(os.tmpdir(),'difftracker-outside-'));
    try {
        const target=path.join(outside,'victim.m'); fs.writeFileSync(target,'outside user content');
        const p=symlink?file('link.m'):target;
        if (symlink) {
            requireWindowsSymlink(target, p);
            fs.symlinkSync(target, p);
        }
        tracker.fileSnapshots.set(p,'review baseline'); tracker.baselineExistingFiles.add(p);
        tracker.updateTrackedDiff(p,'outside user content'); const before={...counters};
        assert.equal(succeeded(await tracker.revertFile(p)),false); assert.equal(succeeded(await tracker.keepAllChangesInFile(p)),false);
        assert.equal((await tracker.readCurrentFileState(p)).kind,'unavailable');
        assert.equal(fs.readFileSync(target,'utf8'),'outside user content'); assert.deepEqual(counters,before);
        assert.equal(tracker.getOriginalContent(p),'review baseline');
    } finally { removeFixtureDirectorySync(outside); }
});
test('DT-03 applyEdit throws after text mutation retains failed buffer and pending',async()=>{
    const p=file(); seed(p,'baseline','changed'); await scan(p);
    faults.set(p,{afterApply:error('injected post-mutation failure')});
    const result=await tracker.revertFile(p); assert.equal(succeeded(result),false); assert.equal(result.bufferChanged,true);
    assert.equal(document(p).getText(),'baseline'); assert.equal(disk(p),'changed');
    tracker.processDocumentChange(document(p)); await scan(p); assert.ok(pending(p));
    assert.equal(tracker.getOriginalContent(p),'baseline');
});
for(const afterApply of [false,error('injected hunk post-mutation failure')]) test(`DT-03 hunk applyEdit ${afterApply===false?'false':'throws'} after mutation retains pending`,async()=>{
    const p=file(); seed(p,'base\n','changed\n'); await scan(p);
    const storage=path.join(root,`storage-${index++}`); tracker.storageUri=Uri.file(storage);
    const block=tracker.getChangeBlocks(p)[0]; faults.set(p,{afterApply});
    const beforeSave=counters.save; const result=await tracker.revertBlock(p,block.blockId);
    assert.equal(succeeded(result),false); assert.equal(result.bufferChanged,true);
    assert.equal(document(p).getText(),'base\n'); assert.equal(disk(p),'changed\n'); assert.equal(counters.save,beforeSave);
    assert.equal(tracker.revertHistory.length,1,'a partially applied hunk must retain its durable recovery record');
    assert.equal(JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8')).revertHistory.length,1);
    tracker.processDocumentChange(document(p)); await scan(p); assert.ok(pending(p)); assert.equal(tracker.getOriginalContent(p),'base\n');
});
const stage1Count=tests.length;
{
    test('DT-04 pure insertion Keep Y uses its baseline coordinate',async()=>{
        const p=file(); seed(p,'a\nb\nc\nd\ne\n','X\na\nb\nc\nY\nd\ne\n'); await scan(p);
        const working=disk(p); const block=tracker.getChangeBlocks(p).find(b=>b.changes.some(c=>c.newText==='Y'));
        assert.ok(block); await tracker.keepBlock(p,block.blockId);
        assert.equal(disk(p),working); assert.equal(tracker.getOriginalContent(p),'a\nb\nc\nY\nd\ne\n');
    });
    test('DT-04 old block ID is rejected after same-line external replacement',async()=>{
        const p=file(); seed(p,'a\nb\nc\n','a\nB\nc\n'); await scan(p); const old=tracker.getChangeBlocks(p)[0].blockId;
        fs.writeFileSync(p,'a\nZ\nc\n'); await scan(p); const current=tracker.getChangeBlocks(p)[0].blockId;
        const result=await tracker.keepBlock(p,old);
        assert.equal(succeeded(result),false);
        assert.notEqual(old,current); assert.equal(tracker.getOriginalContent(p),'a\nb\nc\n');
    });
    for(const delay of [200,2000]) test(`DT-05 unknown-source save then external write after ${delay}ms`,async()=>{
        automationOnly=true; const p=file(); seed(p,'A=old\nseparator\nB=old\n'); const doc=document(p);
        doc.text='A=manual\nseparator\nB=old\n'; doc.isDirty=true;
        tracker.onDocumentChanged({document:doc,contentChanges:[{text:'A=manual'}]});
        tracker.onWillSaveDocument({document:doc}); await doc.save(); tracker.onDidSaveDocument(doc);
        await new Promise(resolve=>setTimeout(resolve,delay));
        fs.writeFileSync(p,'A=manual\nseparator\nB=external\n');
        await tracker.onExternalFileChanged(Uri.file(p)); await new Promise(resolve=>setTimeout(resolve,180));
        const change=pending(p);
        assert.ok(change,'external change must be visible');
        assert.ok(change.currentContent.includes('B=external'),'external write must be represented');
        if(process.env.DT_LEGACY_MANUAL==='1') {
            assert.ok(change.originalContent.includes('A=manual'),'LEGACY desired attribution: previously untracked manual-only save must not reappear as pending');
        } else {
            assert.ok(change.originalContent.includes('A=old'),'unknown document-event authorship must remain conservative, not silently accept text');
        }
    });
}
for(const order of [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]) {
    for(const kept of [[],[0],[1],[0,2],[0,1,2]]) test(`DT-04 insertion permutation ${order} Keep ${kept}`,async()=>{
        const p=file(), base='a\nb\nc\nd\ne\nf\ng\nh\ni\n';
        const render=ids=>`${ids.includes(0)?'X\n':''}a\nb\nc\n${ids.includes(1)?'Y\n':''}d\ne\nf\n${ids.includes(2)?'Z\n':''}g\nh\ni\n`;
        seed(p,base,render([0,1,2])); await scan(p);
        const accepted=[], remaining=[0,1,2];
        for(const id of order) {
            const block=tracker.getChangeBlocks(p).find(b=>b.changes.some(c=>c.newText===['X','Y','Z'][id])); assert.ok(block);
            const before=disk(p);
            if(kept.includes(id)){assert.ok(succeeded(await tracker.keepBlock(p,block.blockId)));accepted.push(id);assert.equal(disk(p),before);}
            else {
                assert.ok(succeeded(await tracker.revertBlock(p,block.blockId)));remaining.splice(remaining.indexOf(id),1);
                assert.equal(document(p).getText(),render(remaining),'Revert edits the buffer');
                assert.equal(disk(p),render(remaining),'hunk Revert saves only the selected change');
                assert.equal(document(p).isDirty,false);await scan(p);
            }
            assert.equal(tracker.getOriginalContent(p),render(accepted),'only selected Keep enters baseline');
            assert.equal(disk(p),render(remaining),'only selected Revert changes working file');
        }
        assert.equal(disk(p),render(kept)); assert.equal(pending(p),undefined);
    });
}
for(const action of ['keepAllChangesInFile','revertFile']) {
    test(`DT-04 ${action} rejects stale explicit file token`,async()=>{
        const p=file();seed(p,'base','first');await scan(p);const token=tracker.getReviewToken(p);
        fs.writeFileSync(p,'second');await scan(p);
        assert.equal(succeeded(await tracker[action](p,token)),false);assert.equal(disk(p),'second');assert.equal(tracker.getOriginalContent(p),'base');
    });
    test(`DT-04 ${action} detects external replacement across read await`,async()=>{
        const p=file();seed(p,'base','first');await scan(p);const token=tracker.getReviewToken(p);
        const gate=pause(p,'read');const operation=tracker[action](p,token);await gate.entered;
        fs.writeFileSync(p,'second');gate.release();const result=await operation;
        assert.equal(succeeded(result),false);assert.equal(disk(p),'second');assert.equal(tracker.getOriginalContent(p),'base');
    });
}
test('DT-04 duplicate queued Keep uses original token and only succeeds once',async()=>{
    const p=file();seed(p,'base','first');await scan(p);const token=tracker.getReviewToken(p);
    const gate=pause(p,'read');const first=tracker.keepAllChangesInFile(p,token);await gate.entered;
    const second=tracker.keepAllChangesInFile(p,token);gate.release();
    assert.ok(succeeded(await first));assert.equal(succeeded(await second),false);assert.equal(tracker.getOriginalContent(p),'first');
});
for(const action of ['keepAllChanges','revertAllChanges']) test(`DT-04 ${action} snapshot excludes new files and changed targets`,async()=>{
    const p=file(),q=file();seed(p,'base','first');await scan(p);const tokens=tracker.getReviewTokens();
    fs.writeFileSync(p,'later');await scan(p);seed(q,'qbase','qpending');await scan(q);
    const result=await tracker[action](tokens);assert.equal(result.succeeded,0);
    assert.equal(disk(p),'later');assert.equal(disk(q),'qpending');assert.ok(pending(p));assert.ok(pending(q));
});
test('DT-05 mixed AI pending plus unknown save never accepts full file',async()=>{
    automationOnly=true;const p=file();seed(p,'a\nseparator\nb\n','AI\nseparator\nb\n');await scan(p);
    const doc=document(p);doc.text='AI\nseparator\nmanual\n';doc.isDirty=true;doc.version++;
    tracker.onDocumentChanged({document:doc,contentChanges:[{text:'manual'}]});
    tracker.onWillSaveDocument({document:doc});await doc.save();tracker.onDidSaveDocument(doc);await scan(p);
    assert.equal(tracker.getOriginalContent(p),'a\nseparator\nb\n');assert.ok(pending(p));assert.equal(disk(p),doc.text);
});
for(const reason of [1,2,undefined]) test(`DT-05 undo/redo/formatter event ${reason} refreshes automation-only review`,async()=>{
    automationOnly=true;const p=file();seed(p,'base','changed');await scan(p);const doc=document(p);
    doc.text='base';doc.isDirty=true;doc.version++;
    tracker.onDocumentChanged({document:doc,contentChanges:[{text:'base'}],reason});
    await new Promise(r=>setTimeout(r,180));assert.equal(pending(p),undefined);
    doc.text='changed';doc.version++;tracker.onDocumentChanged({document:doc,contentChanges:[{text:'changed'}],reason});
    await new Promise(r=>setTimeout(r,180));assert.ok(pending(p));assert.equal(tracker.getOriginalContent(p),'base');
});
for(const stop of ['stopRecording','dispose']) test(`DT-08 old read cannot publish after ${stop}`,async()=>{
    const p=file();seed(p,'base','changed');const gate=pause(p,'read');const operation=scan(p);await gate.entered;
    tracker[stop]();gate.release();await operation;assert.equal(pending(p),undefined);assert.equal(tracker.getOriginalContent(p),'base');
});
for(const kind of ['text','opaque']) test(`DT-08 older clean read cannot erase a newer unopened-file review (${kind})`,async()=>{
    const p=file(`out-of-order-read.${kind==='text'?'txt':'bin'}`);
    const before=kind==='text'?'baseline\n':Buffer.from([0,1,2]);
    const after=kind==='text'?'newer disk change\n':Buffer.from([0,3,4]);
    if(kind==='text'){seed(p,before);}
    else{
        fs.writeFileSync(p,before);
        tracker.recordOpaqueBaseline(p,await tracker.readFileSnapshot(Uri.file(p)));
    }
    const opaqueBaseline=structuredClone(tracker.opaqueBaselineFiles.get(p));
    const expectedIdentity=kind==='text'?after:createHash('sha256').update(after).digest('hex');
    const currentIdentity=()=>kind==='text'?pending(p)?.currentContent:pending(p)?.currentFingerprint;
    const reviewToken=()=>kind==='text'?tracker.getReviewToken(p):tracker.getOpaqueReviewToken(p);
    const originalStat=vscode.workspace.fs.stat;
    const entered=deferred(),release=deferred();
    let statCalls=0;
    vscode.workspace.fs.stat=async uri=>{
        const result=await originalStat(uri);
        if(uri.fsPath===p&&++statCalls===2){
            // Capture the old read's final metadata before the mutation, but
            // deliver it after the later read has published its current state.
            // Both reads remain internally stable; only completion order differs.
            entered.resolve();await release.promise;
        }
        return result;
    };
    const olderRead=scan(p);
    try{
        await entered.promise;
        fs.writeFileSync(p,after);
        await scan(p);
        assert.equal(pending(p)?.reviewKind,kind);
        assert.equal(currentIdentity(),expectedIdentity);
        const newerToken=reviewToken();
        assert.ok(newerToken);
        release.resolve();await olderRead;
        assert.deepEqual(fs.readFileSync(p),Buffer.from(after));
        assert.equal(tracker.getOriginalContent(p),kind==='text'?before:undefined);
        assert.deepEqual(tracker.opaqueBaselineFiles.get(p),opaqueBaseline);
        assert.equal(currentIdentity(),expectedIdentity,
            'an older clean snapshot must not remove the newer unopened-file review');
        assert.deepEqual(reviewToken(),newerToken);
    }finally{
        release.resolve();await olderRead;
        vscode.workspace.fs.stat=originalStat;
    }
});
test('DT-08 overlapping reads for different paths preserve both reviews',async()=>{
    const p=file('overlap-first.txt'),q=file('overlap-second.txt');
    seed(p,'first baseline\n','first change\n');
    seed(q,'second baseline\n','second change\n');
    const originalStat=vscode.workspace.fs.stat;
    const entered=deferred(),release=deferred();
    let statCalls=0;
    vscode.workspace.fs.stat=async uri=>{
        const result=await originalStat(uri);
        if(uri.fsPath===p&&++statCalls===2){entered.resolve();await release.promise;}
        return result;
    };
    const firstRead=scan(p);
    try{
        await entered.promise;
        await scan(q);
        assert.equal(pending(q)?.currentContent,'second change\n');
        const secondToken=tracker.getReviewToken(q);
        assert.ok(secondToken);
        release.resolve();await firstRead;
        assert.equal(pending(p)?.currentContent,'first change\n');
        assert.ok(tracker.getReviewToken(p));
        assert.equal(pending(q)?.currentContent,'second change\n');
        assert.deepEqual(tracker.getReviewToken(q),secondToken);
    }finally{
        release.resolve();await firstRead;
        vscode.workspace.fs.stat=originalStat;
    }
});
test('DT-08 atomic replacement delete event reads actual replacement',async()=>{
    const p=file();seed(p,'base','replacement');await tracker.onExternalFileDeleted(Uri.file(p));
    assert.equal(pending(p)?.isDeleted,false);assert.equal(pending(p)?.currentContent,'replacement');
});
test('DT-08 change-before-create watcher order still recognizes a post-baseline new file',async()=>{
    const p=file('watcher-race-new.m');fs.writeFileSync(p,'new content');
    await tracker.onExternalFileChanged(Uri.file(p));await new Promise(resolve=>setTimeout(resolve,180));
    assert.ok(pending(p)?.unavailableReason,'the early change event has no before-image yet');
    await tracker.onExternalFileCreated(Uri.file(p));
    assert.equal(pending(p)?.unavailableReason,undefined);
    assert.equal(tracker.getOriginalContent(p),'');
    assert.equal(tracker.baselineExistingFiles.has(p),false);
    assert.equal((await tracker.revertFile(p)).status,'conflict');assert.equal(disk(p),'new content');
});
test('DT-08 parent-only deletion event discovers baseline child deletion',async()=>{
    const dir=file('directory');fs.mkdirSync(dir);const p=path.join(dir,'child.m');seed(p,'base');fs.rmSync(dir,{recursive:true});
    await tracker.onExternalFileDeleted(Uri.file(dir));assert.equal(pending(p)?.isDeleted,true);
});
test('DT-06 removed workspace roots preserve a reloadable paused session',async()=>{
    const p=file();seed(p,'preserved');tracker.storageUri=Uri.file(path.join(root,`storage-${index++}`));
    await tracker.flushPendingPersistence();const storage=tracker.storageUri;const folders=vscode.workspace.workspaceFolders;
    try {
        vscode.workspace.workspaceFolders=[];workspaceChanged({added:[],removed:folders});
        assert.equal(await tracker.flushPendingPersistence(),true);await tracker.dispose();
        tracker=new DiffTracker(storage);assert.equal(await tracker.restorePersistedState(),'incomplete');
        assert.equal(tracker.getOriginalContent(p),'preserved');
    } finally { vscode.workspace.workspaceFolders=folders; }
});
test('S2 recording Clear Diffs persistence failure rolls back the previous review and recovery history',async()=>{
    const p=file('clear-recording.txt'),q=file('clear-history.txt'),storage=file('storage');
    seed(p,'before','current');seed(q,'q before','q current');await scan(p);await scan(q);
    assert.equal((await tracker.revertFile(q)).status,'success');
    tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    const beforeHistory=JSON.stringify(tracker.revertHistory),beforeOriginal=tracker.getOriginalContent(p);
    listedFiles=[Uri.file(p),Uri.file(q)];
    faults.set(path.join(storage,'session-state.tmp.json'),{write:error('NoPermissions')});
    const result=await tracker.resetBaselineToCurrentState();
    assert.equal(result,false);assert.equal(tracker.getIsRecording(),true);
    assert.equal(tracker.getOriginalContent(p),beforeOriginal);assert.ok(pending(p));
    assert.equal(JSON.stringify(tracker.revertHistory),beforeHistory);
    faults.clear();
});
test('S2 failed Clear Diffs cancels an in-flight replacement create before replay',async()=>{
    const stable=file('clear-active-create-stable.txt'),created=file('clear-active-create.txt'),storage=file('storage');
    seed(stable,'stable','stable');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    listedFiles=[Uri.file(stable)];
    const originalFindFiles=vscode.workspace.findFiles,scanEntered=deferred(),scanRelease=deferred();
    let heldWorkspaceScan=false;
    vscode.workspace.findFiles=async pattern=>{
        if(!heldWorkspaceScan&&pattern.pattern==='**/*'){heldWorkspaceScan=true;scanEntered.resolve();await scanRelease.promise;}
        return originalFindFiles(pattern);
    };
    const temp=path.join(storage,'session-state.tmp.json'),originalWriteFile=vscode.workspace.fs.writeFile;
    let failed=false;
    vscode.workspace.fs.writeFile=async(uri,bytes)=>{
        if(!failed&&uri.fsPath===temp){failed=true;throw error('NoPermissions');}
        return originalWriteFile(uri,bytes);
    };
    let creating;
    try {
        const reset=tracker.resetBaselineToCurrentState();await scanEntered.promise;
        fs.writeFileSync(created,'created while replacement scan is active');
        const createGate=pause(created,'stat');creating=tracker.onExternalFileCreated(Uri.file(created));await createGate.entered;
        scanRelease.resolve();
        assert.equal(await reset,false);
        assert.equal(pending(created)?.reviewKind,'text');
        assert.equal(pending(created)?.unavailableReason,undefined);
        assert.equal(tracker.getOriginalContent(created),'');
        createGate.release();await creating;
        assert.equal(pending(created)?.reviewKind,'text','cancelled replacement create must not overwrite replay');
        assert.equal(pending(created)?.unavailableReason,undefined);
    } finally {
        scanRelease.resolve();vscode.workspace.findFiles=originalFindFiles;vscode.workspace.fs.writeFile=originalWriteFile;
    }
});
test('S2 failed Clear Diffs cancels an in-flight populated-directory create before replay',async()=>{
    const stable=file('clear-active-dir-stable.txt'),dir=file('clear-active-dir'),child=path.join(dir,'child.txt'),storage=file('storage');
    seed(stable,'stable','stable');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    listedFiles=[Uri.file(stable)];
    const originalFindFiles=vscode.workspace.findFiles,scanEntered=deferred(),scanRelease=deferred();
    let heldWorkspaceScan=false;
    vscode.workspace.findFiles=async pattern=>{
        if(!heldWorkspaceScan&&pattern.pattern==='**/*'){heldWorkspaceScan=true;scanEntered.resolve();await scanRelease.promise;}
        return originalFindFiles(pattern);
    };
    const temp=path.join(storage,'session-state.tmp.json'),originalWriteFile=vscode.workspace.fs.writeFile;
    let failed=false;
    vscode.workspace.fs.writeFile=async(uri,bytes)=>{
        if(!failed&&uri.fsPath===temp){failed=true;throw error('NoPermissions');}
        return originalWriteFile(uri,bytes);
    };
    let creating;
    try {
        const reset=tracker.resetBaselineToCurrentState();await scanEntered.promise;
        fs.mkdirSync(dir);fs.writeFileSync(child,'child created while replacement scan is active');listedFiles=[Uri.file(stable),Uri.file(child)];
        const createGate=pause(dir,'stat');creating=tracker.onExternalFileCreated(Uri.file(dir));await createGate.entered;
        scanRelease.resolve();
        assert.equal(await reset,false);
        assert.equal(pending(child)?.reviewKind,'text');
        assert.equal(pending(child)?.unavailableReason,undefined);
        assert.equal(tracker.getOriginalContent(child),'');
        createGate.release();await creating;
        assert.equal(pending(child)?.reviewKind,'text','cancelled directory handler must not reclassify replayed child');
        assert.equal(pending(child)?.unavailableReason,undefined);
    } finally {
        scanRelease.resolve();vscode.workspace.findFiles=originalFindFiles;vscode.workspace.fs.writeFile=originalWriteFile;
    }
});
test('S2 failed Clear Diffs replays an external change whose debounce read is already in flight',async()=>{
    const p=file('clear-active-external-read.txt'),storage=file('storage');
    seed(p,'baseline','baseline');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    fs.writeFileSync(p,'changed before clear');
    const readGate=pause(p,'read');await tracker.onExternalFileChanged(Uri.file(p));await readGate.entered;
    assert.ok([...tracker.activeExternalOperations.values()].some(operation=>operation.uri.fsPath===p&&operation.kind==='change'));
    listedFiles=[Uri.file(p)];
    const temp=path.join(storage,'session-state.tmp.json'),originalWriteFile=vscode.workspace.fs.writeFile;
    let failed=false;
    vscode.workspace.fs.writeFile=async(uri,bytes)=>{
        if(!failed&&uri.fsPath===temp){failed=true;throw error('NoPermissions');}
        return originalWriteFile(uri,bytes);
    };
    try {
        assert.equal(await tracker.resetBaselineToCurrentState(),false);
        assert.equal(tracker.getOriginalContent(p),'baseline');
        assert.equal(pending(p)?.reviewKind,'text');
        assert.equal(pending(p)?.currentContent,'changed before clear');
        readGate.release();
        await waitUntil(()=>tracker.activeExternalOperations.size===0,2000);
        assert.equal(pending(p)?.currentContent,'changed before clear');
    } finally {
        readGate.release();vscode.workspace.fs.writeFile=originalWriteFile;
    }
});
test('S2 failed Clear Diffs replays an in-flight external deletion',async()=>{
    const p=file('clear-active-delete.txt'),storage=file('storage');
    seed(p,'baseline','baseline');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    fs.unlinkSync(p);
    const statGate=pause(p,'stat'),deleting=tracker.onExternalFileDeleted(Uri.file(p));await statGate.entered;
    assert.ok([...tracker.activeExternalOperations.values()].some(operation=>operation.uri.fsPath===p&&operation.kind==='delete'));
    listedFiles=[];
    const temp=path.join(storage,'session-state.tmp.json'),originalWriteFile=vscode.workspace.fs.writeFile;
    let failed=false;
    vscode.workspace.fs.writeFile=async(uri,bytes)=>{
        if(!failed&&uri.fsPath===temp){failed=true;throw error('NoPermissions');}
        return originalWriteFile(uri,bytes);
    };
    try {
        assert.equal(await tracker.resetBaselineToCurrentState(),false);
        assert.equal(tracker.getOriginalContent(p),'baseline');
        assert.equal(pending(p)?.isDeleted,true);
        statGate.release();await deleting;
        assert.equal(pending(p)?.isDeleted,true);
    } finally {
        statGate.release();vscode.workspace.fs.writeFile=originalWriteFile;
    }
});
test('S2 failed Clear Diffs preserves file create provenance observed after replacement startup',async()=>{
    const stable=file('clear-replacement-stable.txt'),created=file('clear-replacement-created.txt'),storage=file('storage');
    seed(stable,'stable','stable');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    listedFiles=[Uri.file(stable)];
    const originalFindFiles=vscode.workspace.findFiles,scanEntered=deferred(),scanRelease=deferred();
    let heldWorkspaceScan=false;
    vscode.workspace.findFiles=async pattern=>{
        if(!heldWorkspaceScan&&pattern.pattern==='**/*'){heldWorkspaceScan=true;scanEntered.resolve();await scanRelease.promise;}
        return originalFindFiles(pattern);
    };
    const temp=path.join(storage,'session-state.tmp.json'),originalWriteFile=vscode.workspace.fs.writeFile;
    let failed=false;
    vscode.workspace.fs.writeFile=async(uri,bytes)=>{
        if(!failed&&uri.fsPath===temp){failed=true;throw error('NoPermissions');}
        return originalWriteFile(uri,bytes);
    };
    try {
        const reset=tracker.resetBaselineToCurrentState();
        await scanEntered.promise;
        assert.equal(tracker.initialIgnoreEpoch,undefined,'create must occur after replacement startup deferral ends');
        fs.writeFileSync(created,'created during replacement scan');
        await tracker.onExternalFileCreated(Uri.file(created));
        assert.ok(tracker.baselineTransaction?.observedEvents?.get(created)?.kind==='create');
        scanRelease.resolve();
        assert.equal(await reset,false);
        assert.equal(pending(created)?.reviewKind,'text');
        assert.equal(pending(created)?.unavailableReason,undefined);
        assert.equal(tracker.getOriginalContent(created),'');
        assert.equal(tracker.baselineExistingFiles.has(created),false);
    } finally {
        scanRelease.resolve();vscode.workspace.findFiles=originalFindFiles;vscode.workspace.fs.writeFile=originalWriteFile;
    }
});
test('S2 failed Clear Diffs preserves populated directory create provenance observed after replacement startup',async()=>{
    const stable=file('clear-replacement-dir-stable.txt'),dir=file('clear-replacement-dir'),child=path.join(dir,'child.txt'),storage=file('storage');
    seed(stable,'stable','stable');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    listedFiles=[Uri.file(stable)];
    const originalFindFiles=vscode.workspace.findFiles,scanEntered=deferred(),scanRelease=deferred();
    let heldWorkspaceScan=false;
    vscode.workspace.findFiles=async pattern=>{
        if(!heldWorkspaceScan&&pattern.pattern==='**/*'){heldWorkspaceScan=true;scanEntered.resolve();await scanRelease.promise;}
        return originalFindFiles(pattern);
    };
    const temp=path.join(storage,'session-state.tmp.json'),originalWriteFile=vscode.workspace.fs.writeFile;
    let failed=false;
    vscode.workspace.fs.writeFile=async(uri,bytes)=>{
        if(!failed&&uri.fsPath===temp){failed=true;throw error('NoPermissions');}
        return originalWriteFile(uri,bytes);
    };
    try {
        const reset=tracker.resetBaselineToCurrentState();
        await scanEntered.promise;
        assert.equal(tracker.initialIgnoreEpoch,undefined);
        fs.mkdirSync(dir);fs.writeFileSync(child,'new child');listedFiles=[Uri.file(stable),Uri.file(child)];
        await tracker.onExternalFileCreated(Uri.file(dir));
        assert.ok(tracker.baselineTransaction?.observedEvents?.get(dir)?.kind==='create');
        assert.ok(tracker.baselineTransaction?.observedEvents?.get(child)?.kind==='create');
        scanRelease.resolve();
        assert.equal(await reset,false);
        assert.equal(pending(child)?.reviewKind,'text');
        assert.equal(pending(child)?.unavailableReason,undefined);
        assert.equal(tracker.getOriginalContent(child),'');
        assert.equal(tracker.baselineExistingFiles.has(child),false);
    } finally {
        scanRelease.resolve();vscode.workspace.findFiles=originalFindFiles;vscode.workspace.fs.writeFile=originalWriteFile;
    }
});
test('S2 failed Clear Diffs resumes an interrupted prior baseline scan to Ready',async()=>{
    const p=file('clear-resume-building.txt'),storage=file('storage');
    fs.writeFileSync(p,'baseline under construction');tracker.storageUri=Uri.file(storage);
    tracker.baselineBuilding=true;tracker.snapshotInitialized=false;tracker.initialIgnoreEpoch=tracker.sessionEpoch;
    listedFiles=[Uri.file(p)];
    const oldRead=pause(p,'read'),oldScan=tracker.initializeWorkspaceSnapshots();
    await oldRead.entered;

    const temp=path.join(storage,'session-state.tmp.json');
    const originalWriteFile=vscode.workspace.fs.writeFile;
    let injectedFailure=false;
    vscode.workspace.fs.writeFile=async(uri,bytes)=>{
        if(!injectedFailure&&uri.fsPath===temp){injectedFailure=true;throw error('NoPermissions');}
        return originalWriteFile(uri,bytes);
    };
    try {
        assert.equal(await tracker.resetBaselineToCurrentState(),false);
        assert.equal(injectedFailure,true,'replacement baseline persistence must fail once');
        assert.equal(tracker.getBaselineState(),'ready','rollback must restart the cancelled prior baseline scan');
        assert.equal(tracker.snapshotInitialized,true);
        assert.equal(tracker.baselineBuilding,false);
        assert.equal(tracker.initialIgnoreEpoch,undefined);
        assert.equal(tracker.getPersistenceIssue(),undefined,'resumed baseline persistence should clear the transient failure');
        assert.equal(tracker.getOriginalContent(p),'baseline under construction');

        fs.writeFileSync(p,'later change');await scan(p);
        assert.equal(pending(p)?.reviewKind,'text');
        assert.equal(pending(p)?.originalContent,'baseline under construction');
        assert.equal(pending(p)?.currentContent,'later change');
    } finally {
        vscode.workspace.fs.writeFile=originalWriteFile;
        oldRead.release();await oldScan;
    }
});
test('S2 failed recording Clear Diffs replays startup events queued during replacement ignore refresh',async()=>{
    const p=file('clear-startup-event.txt'),storage=file('storage');
    seed(p,'before','before');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    const originalRefresh=tracker.refreshIgnoreMatchers.bind(tracker);
    const entered=deferred(),release=deferred();let refreshCalls=0;
    tracker.refreshIgnoreMatchers=async()=>{
        refreshCalls++;
        if(refreshCalls===2){entered.resolve();await release.promise;throw error('NoPermissions');}
        return originalRefresh();
    };
    listedFiles=[Uri.file(p)];
    const reset=tracker.resetBaselineToCurrentState();
    await entered.promise;
    fs.writeFileSync(p,'changed during failed clear');
    emitWatcher('change',Uri.file(p));
    assert.equal(tracker.initialIgnoreEvents.get(p)?.kind,'change','replacement watcher event must be queued in startup phase');
    release.resolve();
    assert.equal(await reset,false);
    assert.equal(tracker.initialIgnoreEpoch,undefined,'failed Clear Diffs must end replacement startup phase');
    assert.equal(tracker.initialIgnoreEvents.size,0,'queued startup events must be consumed by rollback');
    assert.equal(tracker.getOriginalContent(p),'before');
    assert.equal(pending(p)?.reviewKind,'text');
    assert.equal(pending(p)?.currentContent,'changed during failed clear');
    fs.writeFileSync(p,'changed after rollback');
    emitWatcher('change',Uri.file(p));
    await waitUntil(()=>pending(p)?.currentContent==='changed after rollback',2000);
});
test('S2 failed recording Clear Diffs restores prior scan uncertainty',async()=>{
    const dir=file('clear-scan-uncertain'),child=path.join(dir,'child.txt'),storage=file('storage');
    tracker.storageUri=Uri.file(storage);listedFiles=[];
    assert.equal(await tracker.resetBaselineToCurrentState(),true);
    fs.mkdirSync(dir);fs.writeFileSync(child,'current child');
    tracker.scanUncertainFiles.add(dir);
    const oldCoverage=tracker.scanCoverage;
    listedFiles=[Uri.file(child)];
    faults.set(path.join(storage,'session-state.tmp.json'),{write:error('NoPermissions')});
    assert.equal(await tracker.resetBaselineToCurrentState(),false);
    faults.delete(path.join(storage,'session-state.tmp.json'));
    assert.equal(tracker.scanCoverage,oldCoverage);
    assert.ok(tracker.scanUncertainFiles.has(dir),'failed Clear Diffs must restore ancestor scan uncertainty');
    tracker.onDocumentOpened(document(child));
    assert.equal(tracker.getOriginalContent(child),undefined,'uncertain descendant must not be silently accepted as baseline');
    assert.equal(pending(child)?.reviewKind,'unknown');
});
test('S2 failed recording Clear Diffs replays an in-flight file creation with create provenance',async()=>{
    const p=file('clear-inflight-create.txt'),storage=file('storage');
    tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    fs.writeFileSync(p,'new during old session');
    const createGate=pause(p,'stat'),creating=tracker.onExternalFileCreated(Uri.file(p));
    await createGate.entered;
    listedFiles=[];
    const persistGate=pause(path.join(storage,'session-state.tmp.json'),'write');
    const reset=tracker.resetBaselineToCurrentState();
    await persistGate.entered;
    createGate.release();await creating;
    tracker.setGitContextPending(true);
    persistGate.release();
    assert.equal(await reset,false);
    tracker.setGitContextPending(false);
    assert.equal(pending(p)?.reviewKind,'text');
    assert.equal(pending(p)?.unavailableReason,undefined);
    assert.equal(tracker.getOriginalContent(p),'');
    assert.equal(tracker.baselineExistingFiles.has(p),false);
});
test('S2 failed recording Clear Diffs replays in-flight directory creation and discovers children',async()=>{
    const dir=file('clear-inflight-directory'),child=path.join(dir,'child.txt'),storage=file('storage');
    tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    fs.mkdirSync(dir);fs.writeFileSync(child,'new child');
    const createGate=pause(dir,'stat'),creating=tracker.onExternalFileCreated(Uri.file(dir));
    await createGate.entered;
    listedFiles=[];
    const persistGate=pause(path.join(storage,'session-state.tmp.json'),'write');
    const reset=tracker.resetBaselineToCurrentState();
    await persistGate.entered;
    listedFiles=[Uri.file(child)];
    createGate.release();await creating;
    tracker.setGitContextPending(true);
    persistGate.release();
    assert.equal(await reset,false);
    tracker.setGitContextPending(false);
    assert.equal(pending(child)?.reviewKind,'text');
    assert.equal(pending(child)?.unavailableReason,undefined);
    assert.equal(tracker.getOriginalContent(child),'');
    assert.equal(tracker.baselineExistingFiles.has(child),false);
});
test('S2 failed recording Clear Diffs preserves same-session create provenance for unknown additions',async()=>{
    const p=file('clear-unknown-provenance.txt'),storage=file('storage');
    tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    fs.writeFileSync(p,'new text');
    faults.set(p,{read:error('NoPermissions')});
    await tracker.onExternalFileChanged(Uri.file(p));
    await waitUntil(()=>pending(p)?.reviewKind==='unknown',2000);
    assert.ok(tracker.postBaselineUnknownFiles.has(p),'precondition: change-first path has same-session create provenance');
    faults.delete(p);
    listedFiles=[Uri.file(p)];
    faults.set(path.join(storage,'session-state.tmp.json'),{write:error('NoPermissions')});
    assert.equal(await tracker.resetBaselineToCurrentState(),false);
    faults.delete(path.join(storage,'session-state.tmp.json'));
    assert.equal(pending(p)?.reviewKind,'unknown');
    assert.ok(tracker.postBaselineUnknownFiles.has(p),'failed Clear Diffs must restore create provenance');
    await tracker.onExternalFileCreated(Uri.file(p));
    await waitUntil(()=>pending(p)?.reviewKind==='text'&&pending(p)?.unavailableReason===undefined,2000);
    assert.equal(tracker.getOriginalContent(p),'');
    assert.equal(tracker.baselineExistingFiles.has(p),false);
});
test('S2 failed recording Clear Diffs replays a pre-reset debounced external change against the old baseline',async()=>{
    const p=file('clear-debounce-race.txt'),storage=file('storage');
    seed(p,'baseline','baseline');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    fs.writeFileSync(p,'external just before clear');
    await tracker.onExternalFileChanged(Uri.file(p));
    assert.ok(tracker.externalChangeTimers.has(p),'precondition: watcher update is still debounced');
    listedFiles=[Uri.file(p)];
    faults.set(path.join(storage,'session-state.tmp.json'),{write:error('NoPermissions')});
    const result=await tracker.resetBaselineToCurrentState();
    assert.equal(result,false);faults.clear();
    assert.equal(tracker.getOriginalContent(p),'baseline');
    assert.equal(pending(p)?.reviewKind,'text');
    assert.equal(pending(p)?.currentContent,'external just before clear');
});
test('S2 successful recording Clear Diffs rebuilds current text and opaque baselines without workspace writes',async()=>{
    const textFile=file('clear-current.txt'),opaqueFile=file('clear-current.bin'),storage=file('storage');
    seed(textFile,'old','current');await scan(textFile);
    fs.writeFileSync(opaqueFile,Buffer.from([0,1,2,3]));await tracker.onExternalFileCreated(Uri.file(opaqueFile));
    tracker.storageUri=Uri.file(storage);listedFiles=[Uri.file(textFile),Uri.file(opaqueFile)];
    const textBefore=disk(textFile),opaqueBefore=fs.readFileSync(opaqueFile),before={...counters};
    assert.equal(await tracker.resetBaselineToCurrentState(),true);
    assert.equal(disk(textFile),textBefore);assert.deepEqual(fs.readFileSync(opaqueFile),opaqueBefore);
    assert.equal(counters.apply,before.apply);assert.equal(counters.save,before.save);
    assert.ok(counters.write>before.write,'Clear Diffs must durably persist the replacement baseline');
    assert.equal(tracker.getOriginalContent(textFile),'current');assert.ok(tracker.opaqueBaselineFiles.has(opaqueFile));
    assert.equal(tracker.getTrackedChanges().length,0);assert.equal(tracker.revertHistory.length,0);
});
test('S2 successful Clear Diffs retires an ignored unresolved race after the replacement baseline commits',async()=>{
    const dir=file('ignored-race-dir'),ignored=path.join(dir,'changed.txt'),policy=file('.gitignore'),storage=file('storage');
    fs.mkdirSync(dir);fs.writeFileSync(ignored,'current');fs.writeFileSync(policy,path.basename(dir)+'/'+'\n');
    listedFiles=[Uri.file(ignored)];listedIgnores=[Uri.file(policy)];tracker.storageUri=Uri.file(storage);
    const originalInitialize=tracker.initializeWorkspaceSnapshots;
    tracker.initializeWorkspaceSnapshots=async(transaction)=>{
        transaction.readyPrepared=true;
        // Simulate a watcher event that was classified before the new policy
        // matcher became authoritative during Clear Diffs.
        tracker.snapshotInitialized=true;tracker.baselineBuilding=false;tracker.scanCoverage=tracker.ignoreFingerprint;
        tracker.recordUnresolvedBaseline(ignored,'File changed during ignore discovery; before-image is unknown');
        // A restored ignored path may retain durable unknown evidence without a
        // rebuilt in-memory review row. The reset must persist its removal too.
        tracker.trackedChanges.delete(ignored);
    };
    try {
        assert.equal(await tracker.resetBaselineToCurrentState(),true);
        assert.equal(tracker.unresolvedBaselineFiles.has(ignored),false);
        assert.equal(pending(ignored),undefined);
        await tracker.flushPendingPersistence();
        const saved=JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'));
        assert.equal(saved.unresolvedBaselineFiles.some(([name])=>name===ignored),false);
    } finally { tracker.initializeWorkspaceSnapshots=originalInitialize; }
});
test('S2 Clear Diffs preserves ignored unresolved evidence when policy changes during cleanup persistence',async()=>{
    const dir=file('ignored-race-policy-during-persist'),ignored=path.join(dir,'changed.txt'),policy=path.join(root,'.gitignore'),storage=file('storage');
    fs.mkdirSync(dir);fs.writeFileSync(ignored,'current');fs.writeFileSync(policy,path.basename(dir)+'/'+'\n');
    listedFiles=[Uri.file(ignored)];listedIgnores=[Uri.file(policy)];tracker.storageUri=Uri.file(storage);
    tracker.snapshotInitialized=true;tracker.baselineBuilding=false;
    tracker.recordUnresolvedBaseline(ignored,'prior unknown before-image');
    const originalInitialize=tracker.initializeWorkspaceSnapshots;
    tracker.initializeWorkspaceSnapshots=async(transaction)=>{
        transaction.readyPrepared=true;
        tracker.snapshotInitialized=true;tracker.baselineBuilding=false;tracker.scanCoverage=tracker.ignoreFingerprint;
        tracker.recordUnresolvedBaseline(ignored,'during-reset unknown before-image');
    };
    const persistGate=pause(path.join(storage,'session-state.tmp.json'),'write');
    const reset=tracker.resetBaselineToCurrentState();
    try {
        await persistGate.entered;
        // The policy event arrives while cleanup persistence is awaiting its write.
        fs.writeFileSync(policy,'');
        emitWatcher('change',Uri.file(policy));
        persistGate.release();
        assert.equal(await reset,false);
        await new Promise(resolve=>setTimeout(resolve,40));
        assert.equal(tracker.unresolvedBaselineFiles.get(ignored),'prior unknown before-image');
    } finally {
        persistGate.release();tracker.initializeWorkspaceSnapshots=originalInitialize;
    }
});
test('S2 Clear Diffs preserves ignored unresolved evidence when policy changes during supplemental persistence',async()=>{
    const includeDir=file('ignored-race-supplemental'),ignored=file('ignored-race-second-flush.txt'),policy=path.join(root,'.gitignore'),storage=file('storage');
    fs.mkdirSync(includeDir,{recursive:true});fs.writeFileSync(path.join(includeDir,'candidate.txt'),'candidate');
    fs.writeFileSync(ignored,'current');fs.writeFileSync(policy,path.basename(ignored)+'\n');
    const roots=tracker.currentWorkspaceRootIdentities();
    const relativeInclude=path.relative(root,includeDir).split(path.sep).join('/');
    vscodeExcludes['files.watcherExclude']={[relativeInclude]:true};
    const scope={kind:'configured',mode:'rules',roots:roots.map(identity=>({...identity})),
        includes:[{scope:'all',path:relativeInclude}],excludes:[],scopeRevision:''};
    scope.scopeRevision=createHash('sha256').update(JSON.stringify({
        model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
    })).digest('hex');
    assert.equal((await tracker.applyConfiguredMonitoringScope(scope,false,()=>true)).status,'applied');
    listedFiles=[Uri.file(ignored)];listedIgnores=[Uri.file(policy)];tracker.storageUri=Uri.file(storage);
    tracker.recordUnresolvedBaseline(ignored,'prior unknown before-image');
    const originalInitialize=tracker.initializeWorkspaceSnapshots;
    tracker.initializeWorkspaceSnapshots=async(transaction)=>{
        transaction.readyPrepared=true;
        tracker.snapshotInitialized=true;tracker.baselineBuilding=false;tracker.scanCoverage=tracker.ignoreFingerprint;
        tracker.recordUnresolvedBaseline(ignored,'during-reset unknown before-image');
    };
    const temp=path.join(storage,'session-state.tmp.json');
    const firstPersist=pause(temp,'write');
    const reset=tracker.resetBaselineToCurrentState();
    let secondPersist;
    try {
        await firstPersist.entered;
        firstPersist.release();
        secondPersist=pause(temp,'write');
        await secondPersist.entered;
        // The policy event arrives while supplemental reconciliation persistence awaits its write.
        fs.writeFileSync(policy,'');
        emitWatcher('change',Uri.file(policy));
        secondPersist.release();
        assert.equal(await reset,false);
        await new Promise(resolve=>setTimeout(resolve,40));
        assert.equal(tracker.unresolvedBaselineFiles.get(ignored),'prior unknown before-image');
    } finally {
        firstPersist.release();secondPersist?.release();tracker.initializeWorkspaceSnapshots=originalInitialize;
    }
});
test('S2 failed Clear Diffs preserves an ignored unresolved race for retry',async()=>{
    const dir=file('ignored-race-failed-dir'),ignored=path.join(dir,'changed.txt'),policy=file('.gitignore'),storage=file('storage');
    fs.mkdirSync(dir);fs.writeFileSync(ignored,'current');fs.writeFileSync(policy,path.basename(dir)+'/'+'\n');
    listedFiles=[Uri.file(ignored)];listedIgnores=[Uri.file(policy)];tracker.storageUri=Uri.file(storage);
    tracker.recordUnresolvedBaseline(ignored,'prior unknown before-image');
    const originalInitialize=tracker.initializeWorkspaceSnapshots;
    tracker.initializeWorkspaceSnapshots=async(transaction)=>{
        transaction.readyPrepared=true;
        tracker.snapshotInitialized=true;tracker.baselineBuilding=false;tracker.scanCoverage=tracker.ignoreFingerprint;
        tracker.recordUnresolvedBaseline(ignored,'File changed during ignore discovery; before-image is unknown');
    };
    const temp=path.join(storage,'session-state.tmp.json');faults.set(temp,{write:error('NoPermissions')});
    try {
        assert.equal(await tracker.resetBaselineToCurrentState(),false);
        assert.equal(tracker.unresolvedBaselineFiles.get(ignored),'prior unknown before-image');
        assert.equal(tracker.getOriginalContent(ignored),undefined);
    } finally { tracker.initializeWorkspaceSnapshots=originalInitialize;faults.clear(); }
});
test('AUDIT-21 stopped clear persists empty baseline and history without resuming recording',async()=>{
    const p=file(),q=file();seed(p,'before','current');seed(q,'q before','q current');await scan(p);await scan(q);assert.ok(succeeded(await tracker.revertFile(q)));
    const storage=file('storage');tracker.storageUri=Uri.file(storage);tracker.stopRecording();await tracker.flushPendingPersistence();
    await tracker.resetBaselineToCurrentState();await tracker.flushPendingPersistence();
    assert.equal(tracker.getIsRecording(),false);assert.equal(disk(p),'current');assert.equal(disk(q),'q before');assert.equal(tracker.getOriginalContent(p),undefined);
    const saved=JSON.parse(disk(path.join(storage,'session-state.json')));
    assert.equal(saved.fileSnapshots.length,0);assert.equal(saved.baselineExistingFiles.length,0);assert.equal(saved.revertHistory.length,0);
    await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    assert.equal(tracker.getIsRecording(),false);assert.equal(tracker.getTrackedChanges().length,0);assert.equal((await tracker.undoLastRevert()).succeeded,0);
});
for(const phase of ['write','rename','copy'])test(`AUDIT-21 failed stopped clear at ${phase} retains review and reloadable history`,async()=>{
    const p=file(),q=file();seed(p,'before','current');seed(q,'q before','q current');await scan(p);await scan(q);assert.ok(succeeded(await tracker.revertFile(q)));
    const storage=file('storage');tracker.storageUri=Uri.file(storage);tracker.stopRecording();await tracker.flushPendingPersistence();
    const oldHistory=JSON.stringify(tracker.revertHistory),target=path.join(storage,phase==='copy'?'session-state.json':'session-state.tmp.json');faults.set(target,{[phase]:error('NoPermissions')});
    assert.equal(await tracker.resetBaselineToCurrentState(),false);assert.equal(tracker.getOriginalContent(p),'before');assert.ok(pending(p));assert.equal(JSON.stringify(tracker.revertHistory),oldHistory);
    faults.clear();assert.equal(await tracker.flushPendingPersistence(),true);await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),'restored');assert.ok(pending(p));assert.equal((await tracker.undoLastRevert()).succeeded,1);assert.equal(disk(q),'q current');
});
for(const transition of ['stop','restart','dispose'])test(`AUDIT-21 ${transition} cancels pending stopped clear without stale rollback`,async()=>{
    const p=file();seed(p,'before','current');await scan(p);const storage=file('storage');tracker.storageUri=Uri.file(storage);tracker.stopRecording();await tracker.flushPendingPersistence();
    const gate=pause(path.join(storage,'session-state.tmp.json'),'write'),op=tracker.resetBaselineToCurrentState();await gate.entered;
    let ending;
    if(transition==='dispose')ending=tracker.dispose();else {tracker.stopRecording();if(transition==='restart'){listedFiles=[Uri.file(p)];tracker.startRecording();}}
    gate.release();assert.equal(await op,false);await ending;
    if(transition==='restart'){await waitUntil(()=>tracker.getBaselineState()==='ready');assert.equal(tracker.getOriginalContent(p),'current');}
    else {assert.equal(tracker.getOriginalContent(p),'before');assert.ok(pending(p));}
    await tracker.flushPendingPersistence();const saved=JSON.parse(disk(path.join(storage,'session-state.json')));
    assert.equal(new Map(saved.fileSnapshots).get(p),transition==='restart'?'current':'before');
});
test('AUDIT-21 stopped clear handles empty, missing, unknown and dirty resources without disk mutation',async()=>{
    const empty=file(),deleted=file(),dirty=file(),unknown=file();seed(empty,'');seed(deleted,'gone');seed(dirty,'before','saved');
    fs.unlinkSync(deleted);await tracker.onExternalFileDeleted(Uri.file(deleted));const doc=document(dirty);doc.text='unsaved';doc.isDirty=true;tracker.processDocumentChange(doc);
    fs.writeFileSync(unknown,Buffer.from([0,1]));await tracker.onExternalFileCreated(Uri.file(unknown));assert.equal(pending(unknown)?.reviewKind,'opaque');
    const storage=file('storage');tracker.storageUri=Uri.file(storage);tracker.stopRecording();assert.equal(await tracker.resetBaselineToCurrentState(),true);
    assert.equal(disk(empty),'');assert.equal(fs.existsSync(deleted),false);assert.equal(disk(dirty),'saved');assert.equal(doc.getText(),'unsaved');assert.equal(doc.isDirty,true);
    const saved=JSON.parse(disk(path.join(storage,'session-state.json')));assert.equal(saved.unresolvedBaselineFiles.length,0);assert.equal(saved.fileSnapshots.length,0);
    await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(tracker.getTrackedChanges().length,0);
});
test('AUDIT-21 blocked recovery cannot be cleared by the ordinary reset command',async()=>{
    const p=file();seed(p,'before','current');await scan(p);tracker.stopRecording();tracker.recoveryBlocked=true;
    assert.equal(await tracker.resetBaselineToCurrentState(),false);assert.equal(tracker.getOriginalContent(p),'before');assert.ok(pending(p));
});
test('DT-06 reset after reverting a new file remains reloadable',async()=>{
    const p=file();fs.writeFileSync(p,'new');await tracker.onExternalFileCreated(Uri.file(p));
    tracker.storageUri=Uri.file(path.join(root,`storage-${index++}`));const storage=tracker.storageUri;
    assert.equal((await tracker.revertFile(p)).status,'conflict');fs.unlinkSync(p);await tracker.onExternalFileDeleted(Uri.file(p));
    const stable=file();seed(stable,'stable');listedFiles=[Uri.file(stable)];
    await tracker.resetBaselineToCurrentState();await tracker.flushPendingPersistence();await tracker.dispose();
    tracker=new DiffTracker(storage);
    assert.notEqual(await tracker.restorePersistedState(),'blocked');
});
test('DT-08 reset cannot scan ahead of replacement watcher registration',async()=>{
    const p=file();seed(p,'old','current');listedFiles=[Uri.file(p)];
    const gate=pause(root,'ignoreScan');const reset=tracker.resetBaselineToCurrentState();await gate.entered;
    await new Promise(resolve=>setTimeout(resolve,30));
    const scanned=tracker.getOriginalContent(p)==='current';
    fs.writeFileSync(p,'external');emitWatcher('change',Uri.file(p));gate.release();await reset;
    await new Promise(resolve=>setTimeout(resolve,180));
    assert.ok(!scanned || pending(p)?.currentContent==='external','a scanned file must have live watcher coverage');
});
for(const kind of ['oversized','bom','invalid-utf8']) test(`DT-08 clear/reset accepts stable unsupported ${kind} without recreating an unavailable review`,async()=>{
    const p=file(`${kind}-clear.txt`),storage=file('storage');
    seed(p,'baseline','pending');await scan(p);
    if(kind==='oversized') faults.set(p,{size:6*1024*1024});
    else if(kind==='bom') fs.writeFileSync(p,Buffer.from([0xef,0xbb,0xbf,0x61]));
    else fs.writeFileSync(p,Buffer.from([0xc3,0x28]));
    await scan(p);assert.equal(pending(p)?.reviewKind,'opaque');assert.ok(pending(p)?.reviewReason);
    tracker.storageUri=Uri.file(storage);listedFiles=[Uri.file(p)];
    assert.equal(await tracker.resetBaselineToCurrentState(),true);
    assert.equal(tracker.getBaselineState(),'ready');assert.equal(pending(p),undefined);
    assert.ok(tracker.opaqueBaselineFiles.has(p));assert.equal(tracker.unresolvedBaselineFiles.has(p),false);assert.equal(await tracker.flushPendingPersistence(),true);
    await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(pending(p),undefined);
    tracker.onDocumentOpened(document(p));assert.equal(pending(p),undefined,'opening an unchanged opaque baseline must stay quiet');
    if(kind==='oversized') fs.writeFileSync(p,'changed-after-clear');
    else if(kind==='bom') fs.writeFileSync(p,Buffer.from([0xef,0xbb,0xbf,0x61,0x62]));
    else fs.writeFileSync(p,Buffer.from([0xc3,0x28,0x41]));
    await scan(p);assert.equal(pending(p)?.reviewKind,'opaque','a changed opaque baseline must surface as read-only review');
    faults.delete(p);
});
for(const kind of ['oversized','bom']) test(`AUDIT-21 stopped Clear removes unavailable ${kind} review and unresolved baseline`,async()=>{
    const p=file(`${kind}-stopped-clear.txt`),storage=file('storage');
    seed(p,'baseline','pending');await scan(p);
    if(kind==='oversized') faults.set(p,{size:6*1024*1024});
    else fs.writeFileSync(p,Buffer.from([0xef,0xbb,0xbf,0x61]));
    await scan(p);assert.equal(pending(p)?.reviewKind,'opaque');assert.ok(pending(p)?.reviewReason);
    tracker.storageUri=Uri.file(storage);tracker.stopRecording();
    assert.equal(await tracker.resetBaselineToCurrentState(),true);
    assert.equal(pending(p),undefined);assert.equal(tracker.unresolvedBaselineFiles.has(p),false);assert.equal(tracker.opaqueBaselineFiles.has(p),false);
    const saved=JSON.parse(disk(path.join(storage,'session-state.json')));
    assert.equal(saved.unresolvedBaselineFiles.length,0);assert.equal(saved.opaqueBaselineFiles.length,0);assert.equal(saved.fileSnapshots.length,0);
    await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(pending(p),undefined);
    faults.delete(p);
});
for(const eventKind of ['Changed','Created']) test(`DT-08 opaque file replaced by directory is reported (${eventKind})`,async()=>{
    const p=file(`opaque-to-directory-${eventKind}.dat`);fs.writeFileSync(p,Buffer.from([0xef,0xbb,0xbf,0x61]));listedFiles=[Uri.file(p)];
    assert.equal(await tracker.resetBaselineToCurrentState(),true);assert.ok(tracker.opaqueBaselineFiles.has(p));assert.equal(pending(p),undefined);
    fs.unlinkSync(p);fs.mkdirSync(p);
    await tracker[`onExternalFile${eventKind}`](Uri.file(p));
    await waitUntil(()=>!!pending(p)?.unavailableReason);
    assert.match(pending(p)?.unavailableReason??'',/directory/i);
    removeFixtureDirectorySync(p);
});
test('DT-08 oversized opaque baseline detects same-size same-mtime rewrite',async()=>{
    const p=file('opaque-large-same-mtime.bin');
    const size=5*1024*1024+4096,stamp=new Date(1700000000000);
    fs.writeFileSync(p,Buffer.alloc(size,0x41));fs.utimesSync(p,stamp,stamp);listedFiles=[Uri.file(p)];
    assert.equal(await tracker.resetBaselineToCurrentState(),true);const baseline=tracker.opaqueBaselineFiles.get(p);assert.ok(baseline?.fingerprint);
    fs.writeFileSync(p,Buffer.alloc(size,0x42));fs.utimesSync(p,stamp,stamp);
    const currentStat=fs.statSync(p);assert.equal(currentStat.size,size);assert.equal(currentStat.mtimeMs,stamp.getTime());
    await scan(p);assert.equal(pending(p)?.reviewKind,'opaque');assert.match(pending(p)?.reviewReason??'',/Unsupported file changed since the baseline/i);
});
test('DT-08 restored oversized opaque baseline detects timestamp-preserving offline rewrite',async()=>{
    const p=file('opaque-large-offline-rewrite.bin'),storage=file('storage');
    const size=5*1024*1024+4096,stamp=new Date(1700000000000);
    fs.writeFileSync(p,Buffer.alloc(size,0x31));fs.utimesSync(p,stamp,stamp);listedFiles=[Uri.file(p)];tracker.storageUri=Uri.file(storage);
    assert.equal(await tracker.resetBaselineToCurrentState(),true);assert.ok(tracker.opaqueBaselineFiles.get(p)?.fingerprint);
    assert.equal(await tracker.flushPendingPersistence(),true);await tracker.dispose();
    fs.writeFileSync(p,Buffer.alloc(size,0x32));fs.utimesSync(p,stamp,stamp);tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(pending(p)?.reviewKind,'opaque');assert.match(pending(p)?.reviewReason??'',/Unsupported file changed since the baseline/i);
});
test('DT-08 identical opaque create event stays quiet after delete-create replacement',async()=>{
    const p=file('opaque-identical-create-bom.txt'),bytes=Buffer.from([0xef,0xbb,0xbf,0x61]);
    fs.writeFileSync(p,bytes);listedFiles=[Uri.file(p)];
    assert.equal(await tracker.resetBaselineToCurrentState(),true);assert.ok(tracker.opaqueBaselineFiles.has(p));assert.equal(pending(p),undefined);
    fs.unlinkSync(p);fs.writeFileSync(p,bytes);
    await tracker.onExternalFileCreated(Uri.file(p));
    assert.equal(pending(p),undefined,'identical opaque replacement must not become a false pending review');
    assert.ok(tracker.opaqueBaselineFiles.has(p));
});
test('DT-08 identical opaque create cannot clear a dirty editor review',async()=>{
    const p=file('opaque-dirty-create-bom.txt'),bytes=Buffer.from([0xef,0xbb,0xbf,0x61]);
    fs.writeFileSync(p,bytes);listedFiles=[Uri.file(p)];
    assert.equal(await tracker.resetBaselineToCurrentState(),true);assert.ok(tracker.opaqueBaselineFiles.has(p));
    const doc=document(p);tracker.onDocumentOpened(doc);doc.text='dirty editor content';doc.isDirty=true;doc.version++;
    tracker.onDocumentChanged({document:doc});assert.ok(pending(p)?.unavailableReason);
    fs.unlinkSync(p);fs.writeFileSync(p,bytes);await tracker.onExternalFileCreated(Uri.file(p));
    assert.equal(doc.isDirty,true);assert.ok(tracker.opaqueBaselineFiles.has(p));
    assert.match(pending(p)?.unavailableReason??'',/unsaved|unsupported baseline|Document changed/i,'create reconciliation must not erase a dirty buffer review');
});
test('DT-08 editing an open opaque-baseline document surfaces an unavailable review',async()=>{
    const p=file('opaque-document-edit-bom.txt');fs.writeFileSync(p,Buffer.from([0xef,0xbb,0xbf,0x61]));listedFiles=[Uri.file(p)];
    assert.equal(await tracker.resetBaselineToCurrentState(),true);assert.ok(tracker.opaqueBaselineFiles.has(p));assert.equal(pending(p),undefined);
    const doc=document(p);tracker.onDocumentOpened(doc);assert.equal(pending(p),undefined,'opening alone must stay quiet');
    doc.text='edited in memory';doc.isDirty=true;doc.version++;tracker.onDocumentChanged({document:doc});
    assert.match(pending(p)?.unavailableReason??'',/Document changed from an unsupported baseline/i);
    assert.ok(tracker.opaqueBaselineFiles.has(p),'document edits must not erase the opaque before-image identity');
});
test('DT-08 deleting an accepted opaque baseline surfaces an unavailable review',async()=>{
    const p=file('opaque-delete-bom.txt');fs.writeFileSync(p,Buffer.from([0xef,0xbb,0xbf,0x61]));listedFiles=[Uri.file(p)];
    assert.equal(await tracker.resetBaselineToCurrentState(),true);assert.ok(tracker.opaqueBaselineFiles.has(p));assert.equal(pending(p),undefined);
    fs.unlinkSync(p);await tracker.onExternalFileDeleted(Uri.file(p));
    assert.equal(pending(p)?.reviewKind,'opaque');assert.match(pending(p)?.reviewReason??'',/deleted.*unsupported baseline/i);
});
test('DT-08 restored opaque baseline detects offline replacement with ordinary text',async()=>{
    const p=file('opaque-offline-replace.txt'),storage=file('storage');fs.writeFileSync(p,Buffer.from([0xef,0xbb,0xbf,0x61]));
    tracker.storageUri=Uri.file(storage);listedFiles=[Uri.file(p)];assert.equal(await tracker.resetBaselineToCurrentState(),true);
    assert.ok(tracker.opaqueBaselineFiles.has(p));assert.equal(await tracker.flushPendingPersistence(),true);await tracker.dispose();
    fs.writeFileSync(p,'ordinary text after restart');tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(pending(p)?.reviewKind,'opaque');assert.match(pending(p)?.reviewReason??'',/unsupported baseline/i);
});
test('DT-08 restored opaque baseline detects offline deletion',async()=>{
    const p=file('opaque-offline-delete.txt'),storage=file('storage');fs.writeFileSync(p,Buffer.from([0xef,0xbb,0xbf,0x61]));
    tracker.storageUri=Uri.file(storage);listedFiles=[Uri.file(p)];assert.equal(await tracker.resetBaselineToCurrentState(),true);
    assert.equal(await tracker.flushPendingPersistence(),true);await tracker.dispose();fs.unlinkSync(p);tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(pending(p)?.reviewKind,'opaque');assert.match(pending(p)?.reviewReason??'',/deleted.*unsupported baseline/i);
});
test('DT-08 explicit baseline reset accepts the current dirty editor content',async()=>{
    const p=file('dirty-reset.m');seed(p,'old baseline','saved disk');const doc=document(p);
    doc.text='dirty current';doc.isDirty=true;doc.version++;
    listedFiles=[Uri.file(p)];await tracker.resetBaselineToCurrentState();
    assert.equal(tracker.getOriginalContent(p),'dirty current');assert.equal(pending(p),undefined);
    doc.text='later edit';doc.version++;tracker.processDocumentChange(doc);
    assert.equal(pending(p)?.originalContent,'dirty current');assert.equal(pending(p)?.currentContent,'later edit');
});
for(const transition of ['startRecording','resetBaselineToCurrentState']) test(`DT-08 old scan cannot publish across ${transition}`,async()=>{
    const p=file();fs.writeFileSync(p,'old scan');listedFiles=[Uri.file(p)];tracker.baselineBuilding=true;tracker.snapshotInitialized=false;
    const gate=pause(p,'read');const old=tracker.initializeWorkspaceSnapshots();await gate.entered;
    listedFiles=[];await tracker[transition]();tracker.fileSnapshots.set(p,'new baseline');tracker.baselineExistingFiles.add(p);
    gate.release();await old;assert.equal(tracker.getOriginalContent(p),'new baseline');
});
test('DT-08 create during scan has unknown before-image, not silently accepted',async()=>{
    const p=file();fs.writeFileSync(p,'scanned');listedFiles=[Uri.file(p)];tracker.baselineBuilding=true;tracker.snapshotInitialized=false;
    const gate=pause(p,'read');const old=tracker.initializeWorkspaceSnapshots();await gate.entered;
    fs.writeFileSync(p,'replacement');await tracker.onExternalFileCreated(Uri.file(p));gate.release();await old;
    assert.ok(pending(p)?.unavailableReason);assert.notEqual(tracker.getOriginalContent(p),'replacement');
});
test('DT-08 unreadable baseline entry remains unavailable after Ready persistence and restart',async()=>{
    const unavailable=file('unreadable.m'),stable=file('stable.m');
    fs.writeFileSync(unavailable,'unknown before');fs.writeFileSync(stable,'stable baseline');
    listedFiles=[Uri.file(unavailable),Uri.file(stable)];tracker.baselineBuilding=true;tracker.snapshotInitialized=false;
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);
    faults.set(unavailable,{read:error('NoPermissions')});await tracker.initializeWorkspaceSnapshots();
    assert.equal(tracker.getBaselineState(),'ready');assert.ok(pending(unavailable)?.unavailableReason);
    assert.equal(await tracker.flushPendingPersistence(),true);
    const saved=JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'));
    assert.ok(saved.unresolvedBaselineFiles.some(([savedPath])=>savedPath===unavailable));
    faults.delete(unavailable);tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),'restored');
    assert.ok(pending(unavailable)?.unavailableReason);assert.equal(tracker.getReviewToken(unavailable),undefined);
    assert.equal(tracker.getOriginalContent(stable),'stable baseline');
});
test('DT-08 an all-unresolved baseline restores its review instead of being treated as empty corruption',async()=>{
    const unavailable=file('only-unreadable.m');fs.writeFileSync(unavailable,'unknown before');
    listedFiles=[Uri.file(unavailable)];tracker.baselineBuilding=true;tracker.snapshotInitialized=false;
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);
    faults.set(unavailable,{read:error('NoPermissions')});await tracker.initializeWorkspaceSnapshots();
    assert.equal(await tracker.flushPendingPersistence(),true);faults.delete(unavailable);
    tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    assert.ok(pending(unavailable)?.unavailableReason);assert.equal(tracker.isRecoveryBlocked(),false);
});
test('DT-08 late change outside scan enumeration persists an unknown baseline across restart',async()=>{
    const changed=file('late-change.m'),stable=file('late-stable.m');
    fs.writeFileSync(changed,'appeared during scan');seed(stable,'stable baseline');
    listedFiles=[];tracker.baselineBuilding=true;tracker.snapshotInitialized=false;
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);
    await tracker.onExternalFileChanged(Uri.file(changed));await tracker.initializeWorkspaceSnapshots();
    assert.ok(pending(changed)?.unavailableReason);assert.equal(await tracker.flushPendingPersistence(),true);
    const saved=JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'));
    assert.ok(saved.unresolvedBaselineFiles.some(([savedPath])=>savedPath===changed));
    tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    assert.ok(pending(changed)?.unavailableReason);assert.equal(tracker.getReviewToken(changed),undefined);
});
test('DT-08 save completion after stop/start cannot clear new session review',async()=>{
    const p=file();seed(p,'base','changed');await scan(p);const gate=pause(p,'save');const operation=tracker.revertFile(p);await gate.entered;
    tracker.stopRecording();tracker.startRecording();tracker.fileSnapshots.set(p,'new baseline');tracker.baselineExistingFiles.add(p);
    tracker.updateTrackedDiff(p,'new pending');gate.release();const result=await operation;
    assert.equal(succeeded(result),false);assert.equal(tracker.getOriginalContent(p),'new baseline');assert.ok(pending(p));
});
test('DT-08 workspace membership event pauses and invalidates captured action',async()=>{
    const p=file();seed(p,'base','changed');await scan(p);const token=tracker.getReviewToken(p);
    workspaceChanged({added:[],removed:[vscode.workspace.workspaceFolders[0]]});
    assert.equal(tracker.getIsRecording(),false);assert.equal(succeeded(await tracker.revertFile(p,token)),false);assert.equal(disk(p),'changed');
});
for(const action of ['keepBlock','revertBlock']) test(`DT-04 ${action} rejects stale clean editor content`,async()=>{
    const p=file();seed(p,'base','old edit');document(p);fs.writeFileSync(p,'new edit');await scan(p);
    const block=tracker.getChangeBlocks(p)[0],token=tracker.getReviewToken(p),before={...counters};
    assert.equal(succeeded(await tracker[action](p,block.blockId,token)),false);
    assert.equal(disk(p),'new edit');assert.equal(document(p).getText(),'old edit');assert.equal(tracker.getOriginalContent(p),'base');assert.deepEqual(counters,before);
});
test('DT-08 failed old save cannot mark new session pending-write or replace its review',async()=>{
    const p=file();seed(p,'base','changed');await scan(p);const gate=pause(p,'save');faults.set(p,{save:error('old save error')});
    const operation=tracker.revertFile(p);await gate.entered;tracker.stopRecording();tracker.startRecording();
    tracker.fileSnapshots.set(p,'new baseline');tracker.baselineExistingFiles.add(p);tracker.updateTrackedDiff(p,'new pending');
    gate.release();assert.equal(succeeded(await operation),false);
    assert.equal(tracker.getOriginalContent(p),'new baseline');assert.equal(pending(p)?.currentContent,'new pending');assert.equal(tracker.pendingWriteFiles.has(p),false);
});
for(const action of ['keepAllChanges','revertAllChanges']) test(`DT-04 ${action} rechecks later target after earlier await`,async()=>{
    const p=file(),q=file();for(const f of [p,q]){seed(f,'base','pending');await scan(f);}
    const tokens=tracker.getReviewTokens(),gate=pause(p,'read');const operation=tracker[action](tokens);await gate.entered;
    fs.writeFileSync(q,'later external');await scan(q);gate.release();const result=await operation;
    assert.equal(result.succeeded,1);assert.equal(disk(q),'later external');assert.equal(tracker.getOriginalContent(q),'base');assert.ok(pending(q));
});
for(const kind of ['file','block']) test(`DT-07 ${kind} Keep rechecks Git pause after its reads`,async()=>{
    const p=file();seed(p,'base\n','changed\n');await scan(p);
    const context={repoRoot:root,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
    tracker.setBaselineGitContexts([context]);const token=tracker.getReviewToken(p);const block=tracker.getChangeBlocks(p)[0];
    // The initial queue verification reads once; pause the following action read.
    const first=pause(p,'read');const action=kind==='file'?tracker.keepAllChangesInFile(p,token):tracker.keepBlock(p,block.blockId,token);
    await first.entered;const second=pause(p,'read');first.release();await second.entered;
    tracker.observeGitContext({...context,headName:'other'});second.release();
    assert.equal(succeeded(await action),false);assert.equal(tracker.getOriginalContent(p),'base\n');
});
test('DT-09 Undo waits for the complete in-flight Revert All',async()=>{
    const p=file(),q=file();for(const f of [p,q]){seed(f,'base','changed');await scan(f);}
    tracker.storageUri=Uri.file(path.join(root,`storage-${index++}`));
    const gate=pause(p,'apply');const revert=tracker.revertAllChanges();await gate.entered;
    let undoCompleted=false;const undo=tracker.undoLastRevert().then(result=>{undoCompleted=true;return result;});
    await new Promise(resolve=>setTimeout(resolve,30));const premature=undoCompleted;gate.release();
    assert.equal((await revert).succeeded,2);assert.equal((await undo).succeeded,2);
    assert.equal(premature,false);assert.equal(disk(p),'changed');assert.equal(disk(q),'changed');
});
for(const phase of ['open','apply']) test(`DT-09 Undo preserves disk changed during ${phase}`,async()=>{
    const p=file();seed(p,'base','changed');await scan(p);
    tracker.storageUri=Uri.file(path.join(root,`storage-${index++}`));
    assert.equal(succeeded(await tracker.revertFile(p)),true);
    const gate=pause(p,phase),operation=tracker.undoLastRevert();await gate.entered;
    fs.writeFileSync(p,'new external work');gate.release();const result=await operation;
    assert.equal(result.succeeded,0);assert.equal(disk(p),'new external work');assert.equal(tracker.revertHistory.length,1);
});
for(const limit of ['maxPersistedSnapshots','maxPersistedBytes']) test(`DT-08 baseline stays blocked when ${limit} is exceeded`,async()=>{
    const p=file();seed(p,'base','changed');await scan(p);
    tracker.storageUri=Uri.file(path.join(root,`storage-${index++}`));tracker[limit]=0;
    tracker.snapshotInitialized=false;tracker.baselineBuilding=true;
    await tracker.initializeWorkspaceSnapshots();assert.equal(tracker.getBaselineState(),'building');
    assert.equal(succeeded(await tracker.keepAllChangesInFile(p)),false);assert.equal(tracker.getOriginalContent(p),'base');
});
for(const building of [false,true]) test(`DT-08 directory watcher events do not create reviews (building=${building})`,async()=>{
    const dir=file('folder');fs.mkdirSync(dir);tracker.snapshotInitialized=!building;tracker.baselineBuilding=building;
    await tracker.onExternalFileCreated(Uri.file(dir));await tracker.onExternalFileChanged(Uri.file(dir));
    await new Promise(resolve=>setTimeout(resolve,150));
    assert.equal(pending(dir),undefined);assert.equal(tracker.unresolvedBaselineFiles.has(dir),false);
    fs.rmdirSync(dir);await tracker.onExternalFileDeleted(Uri.file(dir));assert.equal(pending(dir),undefined);
});
test('DT-08 baseline persistence failure blocks review and a successful retry stores ready',async()=>{
    const p=file();seed(p,'base','changed');await scan(p);
    const storage=path.join(root,`storage-${index++}`),temp=path.join(storage,'session-state.tmp.json');
    tracker.storageUri=Uri.file(storage);tracker.snapshotInitialized=false;tracker.baselineBuilding=true;
    faults.set(temp,{write:error('NoPermissions')});await tracker.initializeWorkspaceSnapshots();
    assert.equal(tracker.getBaselineState(),'building');assert.equal(succeeded(await tracker.keepAllChangesInFile(p)),false);
    faults.delete(temp);await tracker.initializeWorkspaceSnapshots();assert.equal(tracker.getBaselineState(),'ready');
    assert.equal(JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8')).baselineState,'ready');
});
test('DT-08 ignoring a directory create still tracks deletion of its baseline children',async()=>{
    const dir=file('folder');fs.mkdirSync(dir);const p=path.join(dir,'child.m');seed(p,'base');
    await tracker.onExternalFileCreated(Uri.file(dir));assert.equal(pending(dir),undefined);
    fs.rmSync(dir,{recursive:true});await tracker.onExternalFileDeleted(Uri.file(dir));
    assert.equal(pending(p)?.isDeleted,true);assert.equal(pending(dir),undefined);
});
test('DT-09 Undo rejects a document refreshed to newer content while opening',async()=>{
    const p=file();seed(p,'base','changed');await scan(p);
    tracker.storageUri=Uri.file(path.join(root,`storage-${index++}`));await tracker.revertFile(p);
    const gate=pause(p,'open'),operation=tracker.undoLastRevert();await gate.entered;
    document(p).text='new editor content';gate.release();assert.equal((await operation).succeeded,0);
    assert.equal(document(p).getText(),'new editor content');assert.equal(disk(p),'base');assert.equal(tracker.revertHistory.length,1);
});
test('DT-08 delayed watcher read cannot erase a newer dirty editor review',async()=>{
    const p=file();seed(p,'base');const doc=document(p),gate=pause(p,'read');
    const operation=scan(p);await gate.entered;doc.text='native Undo content';doc.isDirty=true;doc.version++;
    tracker.processDocumentChange(doc);assert.ok(pending(p));gate.release();await operation;
    assert.ok(pending(p));assert.equal(doc.getText(),'native Undo content');assert.equal(disk(p),'base');
});
for(const baselineState of ['ready','building']) test(`DT-06 zero-file ${baselineState} baseline is valid`,async()=>{
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);
    tracker.baselineBuilding=baselineState==='building';tracker.snapshotInitialized=!tracker.baselineBuilding;
    assert.equal(await tracker.flushPendingPersistence(),true);
    const restored=new DiffTracker(Uri.file(storage));
    try {assert.equal(await restored.restorePersistedState(),baselineState==='ready'?'restored':'incomplete');assert.equal(restored.isRecoveryBlocked(),false);}
    finally {await restored.dispose();}
    const again=new DiffTracker(Uri.file(storage));
    try {assert.equal(await again.restorePersistedState(),baselineState==='ready'?'restored':'incomplete');}
    finally {await again.dispose();}
});
for(const via of ['create','document']) test(`DT-06 Ready baseline growth via ${via} exceeding limits blocks actions and restart`,async()=>{
    const p=file();seed(p,'base');const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);
    await tracker.initializeWorkspaceSnapshots();tracker.maxPersistedSnapshots=1;assert.equal(await tracker.flushPendingPersistence(),true);
    const q=file();fs.writeFileSync(q,'new');
    if(via==='create') await tracker.onExternalFileCreated(Uri.file(q));else tracker.ensureSnapshotForDocument(document(q));
    await tracker.flushPendingPersistence();assert.equal(tracker.getBaselineState(),'building');
    assert.equal(succeeded(await tracker.keepAllChangesInFile(q)),false);assert.equal(disk(q),'new');
    const restored=new DiffTracker(Uri.file(storage));
    try {assert.equal(await restored.restorePersistedState(),'blocked');assert.equal(restored.isRecoveryBlocked(),true);}
    finally {await restored.dispose();}
    assert.ok(fs.existsSync(path.join(storage,'session-state.unsaved')));
});
for(const action of ['file','block']) test(`DT-06 ${action} Keep exceeding byte limit keeps baseline and review`,async()=>{
    const p=file();seed(p,'base','x'.repeat(5000));await scan(p);
    tracker.storageUri=Uri.file(path.join(root,`storage-${index++}`));tracker.maxPersistedBytes=2000;
    assert.equal(await tracker.flushPendingPersistence(),true);
    const result=action==='file'?await tracker.keepAllChangesInFile(p):await tracker.keepBlock(p,tracker.getChangeBlocks(p)[0].blockId);
    assert.equal(succeeded(result),false);assert.equal(tracker.getOriginalContent(p),'base');assert.ok(pending(p));
});
test('DT-06 new-file review stays blocked until its durable snapshot is written',async()=>{
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);
    const p=file();fs.writeFileSync(p,'new');const gate=pause(path.join(storage,'session-state.tmp.json'),'write');
    const operation=tracker.onExternalFileCreated(Uri.file(p));await gate.entered;
    assert.equal(tracker.getBaselineState(),'building');assert.equal(succeeded(await tracker.keepAllChangesInFile(p)),false);
    gate.release();await operation;assert.equal(tracker.getBaselineState(),'ready');assert.ok(pending(p));
    assert.equal(fs.existsSync(path.join(storage,'session-state.unsaved')),false);
});
for(const action of ['file','block']) test(`DT-06 ${action} Keep preserves edits arriving while persistence waits`,async()=>{
    const p=file();seed(p,'base','reviewed');await scan(p);
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);
    const gate=pause(path.join(storage,'session-state.tmp.json'),'write');
    const operation=action==='file'?tracker.keepAllChangesInFile(p):tracker.keepBlock(p,tracker.getChangeBlocks(p)[0].blockId);
    await gate.entered;fs.writeFileSync(p,'newer external');gate.release();assert.equal(succeeded(await operation),true);
    assert.equal(tracker.getOriginalContent(p),'reviewed');assert.equal(pending(p)?.currentContent,'newer external');
});
test('DT-08 fresh Start retains startup change evidence while deferring document capture',async()=>{
    const p=file();fs.writeFileSync(p,'before');document(p);listedFiles=[Uri.file(p)];
    const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    assert.ok(watcherInstances.some(w=>w.active));
    fs.writeFileSync(p,'external during startup');emitWatcher('change',Uri.file(p));gate.release();
    await waitUntil(()=>tracker.getBaselineState()==='ready');
    assert.equal(tracker.getOriginalContent(p),undefined);assert.ok(pending(p)?.unavailableReason);
    assert.equal(succeeded(await tracker.keepAllChangesInFile(p)),false);assert.equal(disk(p),'external during startup');
});
test('AUDIT-18 fresh Start excludes open documents and startup events after ignore discovery',async()=>{
    watchExclude=['custom-excluded/**'];
    const ignored=['.git','node_modules','out','custom-excluded'].map(dir=>path.join(root,dir,`${index++}.txt`));
    for(const p of ignored){fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,'ignored');document(p);}
    const allowed=file();fs.writeFileSync(allowed,'included');document(allowed);listedFiles=[...ignored,allowed].map(Uri.file);
    const storage=file('storage');tracker.storageUri=Uri.file(storage);
    const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    assert.ok(watcherInstances.some(w=>w.active));
    for(const p of ignored){emitWatcher('change',Uri.file(p));tracker.onDocumentChanged({document:document(p)});tracker.onDidSaveDocument(document(p));}
    // A path not present in the open-document list must not become unresolved.
    const created=path.join(root,'node_modules',`${index++}.txt`);fs.writeFileSync(created,'dependency');emitWatcher('create',Uri.file(created));
    gate.release();await waitUntil(()=>tracker.getBaselineState()==='ready');await tracker.flushPendingPersistence();
    assert.equal(tracker.getOriginalContent(allowed),'included');
    const state=JSON.parse(disk(path.join(storage,'session-state.json')));
    for(const p of [...ignored,created]){
        assert.equal(tracker.getOriginalContent(p),undefined);assert.equal(pending(p),undefined);
        assert.equal(state.fileSnapshots.some(([name])=>name===p),false);
        assert.equal(state.unresolvedBaselineFiles.some(([name])=>name===p),false);
    }
});
test('DT-08 fresh Start watcher failure keeps baseline incomplete',async()=>{
    const p=file();fs.writeFileSync(p,'before');document(p);listedFiles=[Uri.file(p)];faults.set(root,{watcher:error('ENOSPC')});
    tracker.startRecording();await new Promise(resolve=>setTimeout(resolve,150));
    assert.equal(tracker.getBaselineState(),'building');assert.equal(tracker.getOriginalContent(p),undefined);
    assert.equal(watcherInstances.some(w=>w.active),false);
});
for(const kind of ['create','change','delete','document','save']) test(`AUDIT-18 included ${kind} during ignore discovery stays unknown after reload`,async()=>{
    const p=file();fs.writeFileSync(p,'before');const doc=document(p);listedFiles=[Uri.file(p)];
    const storage=file('storage');tracker.storageUri=Uri.file(storage);
    const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    if(kind==='delete')fs.unlinkSync(p);else fs.writeFileSync(p,'later');
    if(kind==='document'||kind==='save'){
        doc.text='later';doc.version++;doc.isDirty=kind==='document';
        if(kind==='document')tracker.onDocumentChanged({document:doc});else tracker.onDidSaveDocument(doc);
    }else emitWatcher(kind,Uri.file(p));
    gate.release();await waitUntil(()=>tracker.getBaselineState()==='ready');
    assert.equal(tracker.getOriginalContent(p),undefined);assert.ok(pending(p)?.unavailableReason);
    await tracker.flushPendingPersistence();await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(tracker.getOriginalContent(p),undefined);assert.ok(pending(p)?.unavailableReason);
});
test('AUDIT-18 ignored startup churn cannot exhaust persistent baseline capacity',async()=>{
    const ignored=path.join(root,'node_modules',`${index++}.txt`);fs.mkdirSync(path.dirname(ignored),{recursive:true});fs.writeFileSync(ignored,'x'.repeat(20000));document(ignored);
    const p=file();fs.writeFileSync(p,'included');listedFiles=[Uri.file(p)];
    const storage=file('storage');tracker.storageUri=Uri.file(storage);tracker.maxPersistedBytes=10000;
    const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    for(let i=0;i<200;i++)emitWatcher('change',Uri.file(path.join(root,'node_modules',`${index++}.txt`)));
    gate.release();await waitUntil(()=>tracker.getBaselineState()==='ready');assert.equal(await tracker.flushPendingPersistence(),true);
    await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(tracker.getOriginalContent(p),'included');
});
test('AUDIT-18 cancelled ignore discovery cannot replay paths into a fresh session',async()=>{
    const p=file();fs.writeFileSync(p,'old');document(p);listedFiles=[Uri.file(p)];
    const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    emitWatcher('change',Uri.file(p));tracker.stopRecording();fs.writeFileSync(p,'new');document(p).text='new';
    tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');gate.release();await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(tracker.getOriginalContent(p),'new');assert.equal(pending(p),undefined);
});
test('AUDIT-18 deleting an open document parent during ignore discovery cannot accept absence',async()=>{
    const dir=file('parent'),p=path.join(dir,'child');fs.mkdirSync(dir);fs.writeFileSync(p,'before');document(p);listedFiles=[];
    const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    fs.rmSync(dir,{recursive:true});emitWatcher('delete',Uri.file(dir));gate.release();
    await waitUntil(()=>tracker.getBaselineState()==='ready');assert.equal(tracker.getOriginalContent(p),undefined);assert.ok(pending(p)?.unavailableReason);
});
test('AUDIT-18 refreshing ignore rules retains exclusions until replacement is ready',async()=>{
    const p=path.join(root,'node_modules',`${index++}.txt`);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,'ignored');
    tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');
    const gate=pause(root,'ignoreScan'),refresh=tracker.refreshIgnoreMatchers();await gate.entered;
    tracker.onDocumentOpened(document(p));emitWatcher('create',Uri.file(p));gate.release();await refresh;
    assert.equal(tracker.getOriginalContent(p),undefined);assert.equal(pending(p),undefined);
});
test('AUDIT-18 directory creation during ignore discovery cannot accept its children',async()=>{
    const dir=file('new-parent'),p=path.join(dir,'child');listedFiles=[Uri.file(p)];
    const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    fs.mkdirSync(dir);fs.writeFileSync(p,'new child');emitWatcher('create',Uri.file(dir));gate.release();
    await waitUntil(()=>tracker.getBaselineState()==='ready');assert.equal(tracker.getOriginalContent(p),undefined);assert.ok(pending(p)?.unavailableReason);
});
test('S4-A startup ignores a lone stale create proven to predate watcher activation',async()=>{
    const p=file('startup-preexisting-create.txt');
    fs.writeFileSync(p,'before start');
    await new Promise(resolve=>setTimeout(resolve,2100));
    listedFiles=[Uri.file(p)];
    const gate=pause(root,'ignoreScan');
    tracker.startRecording();
    await gate.entered;
    emitWatcher('create',Uri.file(p));
    gate.release();
    await waitUntil(()=>tracker.getBaselineState()==='ready');
    assert.equal(tracker.getOriginalContent(p),'before start');
    assert.equal(pending(p),undefined);
});

test('S4-A startup keeps a genuine post-Start create unresolved',async()=>{
    const p=file('startup-post-create.txt');
    const gate=pause(root,'ignoreScan');
    tracker.startRecording();
    await gate.entered;
    await new Promise(resolve=>setTimeout(resolve,5));
    fs.writeFileSync(p,'created after start');
    listedFiles=[Uri.file(p)];
    emitWatcher('create',Uri.file(p));
    gate.release();
    await waitUntil(()=>tracker.getBaselineState()==='ready');
    assert.equal(tracker.getOriginalContent(p),undefined);
    assert.ok(pending(p)?.unavailableReason);
});

test('S4-A startup rounded-back timestamps remain ambiguous inside the safety margin',async()=>{
    const p=file('startup-rounded-create.txt');
    fs.writeFileSync(p,'rounded');
    const boundaryMs=Date.now();
    const boundaryMono=process.hrtime.bigint();
    const event={uri:Uri.file(p),firstKind:'create',kind:'create'};
    const originalStatSync=fs.statSync;
    try{
        fs.statSync=(target,...args)=>{
            const stat=originalStatSync(target,...args);
            if(path.resolve(String(target))!==path.resolve(p)) return stat;
            const rounded=Object.create(stat);
            const value=boundaryMs-1000;
            Object.defineProperties(rounded,{
                birthtimeMs:{value,configurable:true},
                mtimeMs:{value,configurable:true},
                ctimeMs:{value,configurable:true}
            });
            return rounded;
        };
        assert.equal(
            tracker.startupCreatePredatesWatchBoundary(event,boundaryMs,boundaryMono),
            false,
            'timestamps only one second before activation are ambiguous under the 2s safety margin'
        );
    } finally {
        fs.statSync=originalStatSync;
    }
});

for(const resource of ['directory','file']) test(`AUDIT-19 startup transient ${resource} leaves no persistent review entry`,async()=>{
    const p=file('transient'),storage=file('storage');tracker.storageUri=Uri.file(storage);
    const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    if(resource==='directory')fs.mkdirSync(p);else fs.writeFileSync(p,'temporary');
    emitWatcher('create',Uri.file(p));emitWatcher('change',Uri.file(p));
    fs.rmSync(p,{recursive:true});emitWatcher('delete',Uri.file(p));gate.release();
    await waitUntil(()=>tracker.getBaselineState()==='ready');assert.equal(pending(p),undefined);
    assert.equal(await tracker.flushPendingPersistence(),true);
    const saved=JSON.parse(disk(path.join(storage,'session-state.json')));
    assert.equal(saved.unresolvedBaselineFiles.some(([name])=>name===p),false);
    await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(pending(p),undefined);
});
for(const kinds of [
    ['create','delete','create'], ['delete','create','delete'], ['change','create','delete'], ['delete']
]) test(`AUDIT-19 startup ${kinds.join('-')} preserves unresolved evidence`,async()=>{
    const p=file();fs.writeFileSync(p,'before');
    const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    for(const kind of kinds){if(kind==='delete')fs.rmSync(p,{force:true});else fs.writeFileSync(p,'current');emitWatcher(kind,Uri.file(p));}
    gate.release();await waitUntil(()=>tracker.getBaselineState()==='ready');
    assert.equal(tracker.getOriginalContent(p),undefined);assert.ok(pending(p)?.unavailableReason);
});
test('AUDIT-19 multiple completed startup incarnations leave no review entry',async()=>{
    const p=file();const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    for(let i=0;i<2;i++){fs.writeFileSync(p,'temporary');emitWatcher('create',Uri.file(p));fs.unlinkSync(p);emitWatcher('delete',Uri.file(p));}
    gate.release();await waitUntil(()=>tracker.getBaselineState()==='ready');assert.equal(pending(p),undefined);
});
for(const mode of ['preexisting','dirty','clean']) test(`AUDIT-19 transient path respects ${mode} document evidence`,async()=>{
    const p=file();if(mode==='preexisting'){fs.writeFileSync(p,'before');document(p);}
    const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    fs.writeFileSync(p,'temporary');emitWatcher('create',Uri.file(p));const doc=document(p);doc.isDirty=mode==='dirty';
    fs.unlinkSync(p);emitWatcher('delete',Uri.file(p));gate.release();
    await waitUntil(()=>tracker.getBaselineState()==='ready');
    if(mode==='clean'){assert.equal(pending(p),undefined);assert.equal(tracker.getOriginalContent(p),undefined);}
    else {assert.ok(pending(p)?.unavailableReason);assert.equal(tracker.getOriginalContent(p),undefined);}
});
test('AUDIT-19 inability to stat a create-delete path never proves absence',async()=>{
    const p=file();const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    fs.writeFileSync(p,'temporary');emitWatcher('create',Uri.file(p));fs.unlinkSync(p);emitWatcher('delete',Uri.file(p));faults.set(p,{stat:error('NoPermissions')});
    gate.release();await waitUntil(()=>tracker.getBaselineState()==='ready');assert.ok(pending(p)?.unavailableReason);
});
test('AUDIT-19 deletion during another path classification retains the earlier create event',async()=>{
    const p=file(),q=file();fs.writeFileSync(q,'before');
    const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    fs.writeFileSync(p,'temporary');emitWatcher('create',Uri.file(p));emitWatcher('change',Uri.file(q));
    const statGate=pause(q,'stat');gate.release();await statGate.entered;
    fs.unlinkSync(p);emitWatcher('delete',Uri.file(p));statGate.release();
    await waitUntil(()=>tracker.getBaselineState()==='ready');assert.equal(pending(p),undefined);assert.ok(pending(q)?.unavailableReason);
});
test('AUDIT-19 recreation during classification invalidates transient cancellation',async()=>{
    const p=file();const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    fs.writeFileSync(p,'temporary');emitWatcher('create',Uri.file(p));fs.unlinkSync(p);emitWatcher('delete',Uri.file(p));
    const statGate=pause(p,'stat');gate.release();await statGate.entered;
    fs.writeFileSync(p,'survivor');emitWatcher('create',Uri.file(p));statGate.release();
    await waitUntil(()=>tracker.getBaselineState()==='ready');assert.ok(pending(p)?.unavailableReason);assert.equal(disk(p),'survivor');assert.equal(tracker.getOriginalContent(p),undefined);
});
test('AUDIT-19 stopped classifier cannot publish into restarted session',async()=>{
    const p=file();const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    fs.writeFileSync(p,'temporary');emitWatcher('create',Uri.file(p));const statGate=pause(p,'stat');gate.release();await statGate.entered;
    tracker.stopRecording();listedFiles=[Uri.file(p)];fs.writeFileSync(p,'new baseline');tracker.startRecording();
    await waitUntil(()=>tracker.getBaselineState()==='ready');statGate.release();await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(tracker.getOriginalContent(p),'new baseline');assert.equal(pending(p),undefined);
});
test('AUDIT-19 parent and child transient events leave no stale entries from enumeration',async()=>{
    const dir=file('parent'),p=path.join(dir,'child');listedFiles=[Uri.file(p)];
    const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    fs.mkdirSync(dir);emitWatcher('create',Uri.file(dir));fs.writeFileSync(p,'temporary');emitWatcher('create',Uri.file(p));
    fs.rmSync(dir,{recursive:true});emitWatcher('delete',Uri.file(p));emitWatcher('delete',Uri.file(dir));gate.release();
    await waitUntil(()=>tracker.getBaselineState()==='ready');assert.equal(pending(p),undefined);assert.equal(pending(dir),undefined);
});
test('AUDIT-19 transient parent evidence never hides a pre-existing open child',async()=>{
    const dir=file('parent'),p=path.join(dir,'child');fs.mkdirSync(dir);fs.writeFileSync(p,'before');document(p);
    const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;
    emitWatcher('create',Uri.file(dir));fs.rmSync(dir,{recursive:true});emitWatcher('delete',Uri.file(dir));gate.release();
    await waitUntil(()=>tracker.getBaselineState()==='ready');assert.equal(pending(dir),undefined);assert.ok(pending(p)?.unavailableReason);assert.equal(tracker.getOriginalContent(p),undefined);
});
test('DT-08 Stop during initial ignore discovery prevents late watcher or Ready publication',async()=>{
    const gate=pause(root,'ignoreScan');tracker.startRecording();await gate.entered;tracker.stopRecording();gate.release();
    await new Promise(resolve=>setTimeout(resolve,150));assert.equal(tracker.getIsRecording(),false);
    assert.equal(watcherInstances.some(w=>w.active),false);assert.notEqual(tracker.getBaselineState(),'ready');
});
test('DT-04 batch Revert preserves new files while reverting existing files',async()=>{
    const p=file(),q=file();seed(p,'base','changed');await scan(p);fs.writeFileSync(q,'new');await tracker.onExternalFileCreated(Uri.file(q));
    const result=await tracker.revertAllChanges();assert.equal(result.succeeded,1);assert.equal(result.failed,1);
    assert.equal(disk(p),'base');assert.equal(disk(q),'new');assert.ok(pending(q));
});
for(const action of ['revert','undo']) for(const transition of ['branch','operation']) test(`DT-07 block ${action} retains recovery when ${transition} pauses during apply`,async()=>{
    const p=file();seed(p,'base\n','changed\n');await scan(p);
    const context={repoRoot:root,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
    tracker.setBaselineGitContexts([context]);const block=tracker.getChangeBlocks(p)[0];
    if(action==='undo') assert.ok(succeeded(await tracker.revertBlock(p,block.blockId)));
    const gate=pause(p,'apply'),operation=action==='undo'?tracker.undoLastRevert():tracker.revertBlock(p,block.blockId);
    await gate.entered;tracker.observeGitContext({...context,...(transition==='branch'?{headName:'other'}:{inProgress:true})});gate.release();
    const outcome=await operation,result=action==='undo'?outcome.results[0]:outcome;
    assert.equal(result.status,'conflict');assert.equal(result.bufferChanged,true);assert.equal(tracker.revertHistory.length,1);
    assert.equal(disk(p),action==='undo'?'base\n':'changed\n');assert.equal(document(p).isDirty,true);
});
for(const action of ['revert','undo']) test(`DT-08 late block ${action} completion cannot mutate new-session review or flags`,async()=>{
    const p=file();seed(p,'base\n','changed\n');await scan(p);const block=tracker.getChangeBlocks(p)[0];
    if(action==='undo') await tracker.revertBlock(p,block.blockId);
    const gate=pause(p,'apply'),operation=action==='undo'?tracker.undoLastRevert():tracker.revertBlock(p,block.blockId);
    await gate.entered;tracker.advanceEpoch();tracker.fileSnapshots.set(p,'new baseline');tracker.updateTrackedDiff(p,'new pending');
    tracker.pendingWriteFiles.add(p);tracker.activeWriteFiles.add(p);const current=pending(p);
    gate.release();const outcome=await operation,result=action==='undo'?outcome.results[0]:outcome;
    assert.notEqual(result.status,'success');assert.equal(result.bufferChanged,true);
    assert.equal(pending(p),current);assert.equal(tracker.pendingWriteFiles.has(p),true);assert.equal(tracker.activeWriteFiles.has(p),true);
});
test('DT-04 block Revert revalidates after recovery persistence before touching newer editor content',async()=>{
    const p=file();seed(p,'base\n','changed\n');await scan(p);const block=tracker.getChangeBlocks(p)[0];
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);
    const gate=pause(path.join(storage,'session-state.tmp.json'),'write'),before=counters.apply;
    const operation=tracker.revertBlock(p,block.blockId);await gate.entered;
    const doc=document(p);doc.text='new editor work';doc.isDirty=true;doc.version++;gate.release();
    assert.equal((await operation).status,'conflict');assert.equal(counters.apply,before);assert.equal(doc.getText(),'new editor work');
});
test('DT-09 saved block Undo retains recovery if baseline changes during apply',async()=>{
    const p=file();seed(p,'base\n','changed\n');await scan(p);await tracker.revertBlock(p,tracker.getChangeBlocks(p)[0].blockId);
    const gate=pause(p,'apply'),operation=tracker.undoLastRevert();await gate.entered;
    tracker.fileSnapshots.set(p,'replacement baseline');gate.release();const result=(await operation).results[0];
    assert.equal(result.status,'conflict');assert.equal(result.bufferChanged,true);assert.equal(tracker.revertHistory.length,1);
    assert.equal(tracker.getOriginalContent(p),'replacement baseline');assert.equal(disk(p),'base\n');
});
test('DT-09 saved block Undo reports changed buffer when applyEdit throws after mutation',async()=>{
    const p=file();seed(p,'base\n','changed\n');await scan(p);await tracker.revertBlock(p,tracker.getChangeBlocks(p)[0].blockId);
    faults.set(p,{afterApply:error('after edit')});const result=(await tracker.undoLastRevert()).results[0];
    assert.equal(result.status,'failed');assert.equal(result.bufferChanged,true);assert.equal(tracker.revertHistory.length,1);
    assert.equal(disk(p),'base\n');assert.equal(document(p).isDirty,true);
});
test('DT-09 old recovery cleanup cannot remove a new-session record with the same ID',async()=>{
    const p=file();seed(p,'base','changed');await scan(p);await tracker.revertBlock(p,tracker.getChangeBlocks(p)[0].blockId);
    const old=tracker.revertHistory[0],replacement={...old,items:[...old.items]};tracker.advanceEpoch();tracker.revertHistory=[replacement];
    await tracker.removeRevertRecord(old);assert.equal(tracker.revertHistory[0],replacement);
});
for(const phase of ['save','publish','afterPublish']) for(const change of ['branch','operation']) test(`DT-07 file Revert retains review on ${change} during ${phase}`,async()=>{
    const p=file();seed(p,'base','changed');if(phase!=='save')fs.unlinkSync(p);await scan(p);
    const context={repoRoot:root,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};tracker.setBaselineGitContexts([context]);
    const gate=pause(p,phase),operation=tracker.revertFile(p);await gate.entered;
    tracker.observeGitContext({...context,...(change==='branch'?{headName:'other'}:{inProgress:true})});gate.release();const result=await operation;
    assert.equal(result.status,'conflict');assert.equal(result.bufferChanged,true);assert.equal(tracker.revertHistory.length,1);assert.ok(pending(p));
    if(phase!=='save')assert.equal(disk(p),'base');
});
for(const version of [1,2]) test(`DT-07 only actual V1 restoration adopts initial Git context (V${version})`,async()=>{
    const p=file();seed(p,'base','changed');const storage=path.join(root,`storage-${index++}`);fs.mkdirSync(storage);
    fs.writeFileSync(path.join(storage,'session-state.json'),JSON.stringify({version,isRecording:true,baselineState:'ready',workspaceRoots:[root],fileSnapshots:[[p,'base']],baselineExistingFiles:[p],unresolvedBaselineFiles:[],revertHistory:[],gitContexts:[]}));
    tracker.storageUri=Uri.file(storage);assert.equal(await tracker.restorePersistedState(),'restored');
    tracker.reconcileRestoredGitContexts([{repoRoot:root,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false}]);
    assert.equal(!!tracker.getGitPauseReason(p),version===2);assert.equal(succeeded(await tracker.keepAllChangesInFile(p)),version===1);
});
for(const phase of ['publish','afterPublish']) test(`DT-07 Undo recreation retains recovery on Git pause during ${phase}`,async()=>{
    const p=file();fs.writeFileSync(p,'reviewed');await tracker.onExternalFileCreated(Uri.file(p));
    await tracker.prepareRevertRecord([tracker.createFileRevertItem(p)]);fs.unlinkSync(p);
    const context={repoRoot:root,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};tracker.setBaselineGitContexts([context]);
    const gate=pause(p,phase),operation=tracker.undoLastRevert();await gate.entered;tracker.observeGitContext({...context,headName:'other'});gate.release();
    const result=(await operation).results[0];assert.equal(result.status,'conflict');assert.equal(result.bufferChanged,true);assert.equal(tracker.revertHistory.length,1);
    assert.equal(disk(p),'reviewed');
});
test('DT-07 V1 migration adoption cannot be reused for a later appearing repository',async()=>{
    const p=file(),storage=path.join(root,`storage-${index++}`);seed(p,'base');fs.mkdirSync(storage);
    fs.writeFileSync(path.join(storage,'session-state.json'),JSON.stringify({version:1,isRecording:true,fileSnapshots:[[p,'base']],baselineExistingFiles:[p]}));
    tracker.storageUri=Uri.file(storage);await tracker.restorePersistedState();tracker.reconcileRestoredGitContexts([]);
    tracker.reconcileRestoredGitContexts([{repoRoot:root,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false}]);
    assert.ok(tracker.getGitPauseReason(p));
});
for(const mixed of [false,true]) test(`DT-06 unsupported workspace scan round-trips safely (mixed=${mixed})`,async()=>{
    const folders=vscode.workspace.workspaceFolders, findFiles=vscode.workspace.findFiles;
    const remote=Uri.file(path.join(root,'virtual','remote.txt'));remote.scheme='vscode-remote';
    const virtualFolder={uri:Uri.file(path.join(root,'virtual')),name:'virtual'};virtualFolder.uri.scheme='vscode-remote';
    const local=file();fs.writeFileSync(local,'local baseline');
    const scanned=[];
    try {
        vscode.workspace.workspaceFolders=mixed?[...folders,virtualFolder]:[virtualFolder];
        vscode.workspace.findFiles=async pattern=>{
            scanned.push(pattern.base.uri.scheme);
            return pattern.pattern==='**/*'?(pattern.base.uri.scheme==='file'?[Uri.file(local),remote]:[remote]):[];
        };
        await tracker.dispose();const storage=path.join(root,`storage-${index++}`);tracker=new DiffTracker(Uri.file(storage));
        tracker.isRecording=true;tracker.baselineBuilding=true;tracker.snapshotInitialized=false;
        tracker.activateExternalWatchers(tracker.createExternalWatchers(tracker.sessionEpoch));
        await tracker.initializeWorkspaceSnapshots();await tracker.flushPendingPersistence();
        const saved=JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'));
        assert.ok(tracker.parsePersistedState(saved),'writer must produce restorable state');
        assert.deepEqual(saved.unresolvedBaselineFiles,[]);
        assert.deepEqual(saved.fileSnapshots,mixed?[[local,'local baseline']]:[]);
        assert.ok(scanned.every(scheme=>scheme==='file'),'do not query unsupported folders');
        assert.equal(tracker.fileWatchers.length,mixed?1:0);
        await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));
        assert.equal(await tracker.restorePersistedState(),'restored');
        assert.equal(tracker.isRecoveryBlocked(),false);
        if(mixed){fs.writeFileSync(local,'changed');await scan(local);assert.equal(pending(local)?.currentContent,'changed');}
    } finally {await tracker.dispose();vscode.workspace.workspaceFolders=folders;vscode.workspace.findFiles=findFiles;}
});
test('DT-06 non-file events cannot mutate a same-path local review',async()=>{
    const p=file();seed(p,'base','changed');await scan(p);const before=pending(p);
    const uri=Uri.file(p);uri.scheme='virtual';
    await tracker.onExternalFileCreated(uri);await tracker.onExternalFileChanged(uri);await tracker.onExternalFileDeleted(uri);
    tracker.onDocumentOpened({uri,getText:()=> 'virtual contents'});
    assert.equal(pending(p),before);assert.equal(tracker.getOriginalContent(p),'base');
});
for(const kind of ['binary','bom','oversized','unreadable','missing','all-unsupported']) test(`DT-07 rebuild persists unresolved ${kind} files without blocking supported files`,async()=>{
    const repo=file('repo');fs.mkdirSync(repo);const p=path.join(repo,'unsupported.dat'),q=path.join(repo,'text.m');
    seed(q,'old','new baseline');fs.writeFileSync(p,kind==='bom'?Buffer.from([0xef,0xbb,0xbf,65]):kind==='binary'||kind==='all-unsupported'?Buffer.from([0,1,2]):'data');
    if(kind==='oversized')faults.set(p,{size:6*1024*1024});
    if(kind==='unreadable')faults.set(p,{read:error('NoPermissions')});
    if(kind==='missing')fs.unlinkSync(p);
    const base={repoRoot:repo,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
    const current={...base,headName:'feature',headCommit:'bbb'};tracker.setBaselineGitContexts([base]);tracker.observeGitContext(current);
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);
    listedFiles=kind==='all-unsupported'?[Uri.file(p)]:[Uri.file(p),Uri.file(q)];
    assert.equal(await tracker.rebuildRepositoryBaseline(repo,current),true);
    const quiet=kind==='binary'||kind==='all-unsupported'||kind==='bom'||kind==='oversized';
    assert.equal(tracker.getGitPauseReason(p),undefined);
    if(quiet)assert.equal(pending(p),undefined);else assert.ok(pending(p)?.unavailableReason);
    assert.equal(tracker.getReviewToken(p),undefined);assert.equal(tracker.getOriginalContent(p),undefined);
    const saved=JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'));
    if(quiet)assert.ok(saved.opaqueBaselineFiles.some(([f])=>f===p));else assert.ok(saved.unresolvedBaselineFiles.some(([f])=>f===p));
    assert.ok(tracker.parsePersistedState(saved));
    await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    tracker.reconcileRestoredGitContexts([current]);
    if(quiet)assert.equal(pending(p),undefined);else assert.ok(pending(p)?.unavailableReason);
    assert.equal(tracker.getReviewToken(p),undefined);
    assert.equal(succeeded(await tracker.revertFile(p)),false);
    if(kind!=='all-unsupported'){assert.equal(tracker.getOriginalContent(q),'new baseline');fs.writeFileSync(q,'later change');await scan(q);assert.equal(succeeded(await tracker.keepAllChangesInFile(q)),true);}
});
for(const firstBlock of [false,true]) for(const secondBlock of [false,true]) test(`DT-06 Keep transactions serialize across files (${firstBlock}/${secondBlock})`,async()=>{
    const p=file(),q=file();for(const f of [p,q]){seed(f,'old\n','new\n');await scan(f);}
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    const firstToken=tracker.getReviewToken(p),secondToken=tracker.getReviewToken(q);
    const firstId=tracker.getChangeBlocks(p)[0].blockId,secondId=tracker.getChangeBlocks(q)[0].blockId;
    const gate=pause(p,'read'),secondGate=pause(q,'read');
    const one=firstBlock?tracker.keepBlock(p,firstId,firstToken):tracker.keepAllChangesInFile(p,firstToken);
    await gate.entered;
    const two=secondBlock?tracker.keepBlock(q,secondId,secondToken):tracker.keepAllChangesInFile(q,secondToken);
    await new Promise(r=>setTimeout(r,20));
    const serialized=barriers.has(`${q}:read`);secondGate.release();
    faults.set(path.join(storage,'session-state.tmp.json'),{write:error('NoPermissions')});gate.release();
    const results=await Promise.all([one,two]);assert.equal(serialized,true,'second transaction must not enter while first is active');
    assert.equal(results[0].status,'failed');assert.equal(succeeded(results[1]),false);
    faults.clear();assert.equal(await tracker.completeBaseline(tracker.sessionEpoch),true);
    assert.equal(succeeded(secondBlock?await tracker.keepBlock(q,secondId):await tracker.keepAllChangesInFile(q)),true);
    await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    assert.equal(tracker.getOriginalContent(p),'old\n');assert.ok(pending(p));assert.equal(tracker.getOriginalContent(q),'new\n');
});
for(const undo of [false,true]) for(const replacement of ['file','symlink']) test(`DT-09 exclusive creation preserves concurrent ${replacement} (undo=${undo})`,async()=>{
    const target=file();fs.writeFileSync(target,'external bytes');
    const p=file();
    if (replacement === 'symlink') { requireWindowsSymlink(target, p); }
    seed(p,'baseline','reviewed');await scan(p);
    if(undo)await tracker.prepareRevertRecord([tracker.createFileRevertItem(p)]);
    fs.unlinkSync(p);await scan(p);
    if(undo){tracker.revertHistory[0].items[0].after={exists:false,content:''};}
    const gate=pause(p,'publish');const operation=undo?tracker.undoLastRevert():tracker.revertFile(p);await gate.entered;
    let raw;
    try {
        if (replacement === 'symlink') { fs.symlinkSync(target, p); }
        else { fs.writeFileSync(p, 'external bytes'); }
    } finally {
        gate.release();
        raw = await operation;
    }
    const result=undo?raw.results[0]:raw;
    assert.equal(result.status,'conflict');assert.equal(disk(p),'external bytes');assert.equal(disk(target),'external bytes');
    if(undo)assert.equal(tracker.revertHistory.length,1);else assert.ok(pending(p));
});
for(const block of [false,true]) for(const transition of ['stop','dispose','restart']) test(`DT-06 Keep rollback survives ${transition} (block=${block})`,async()=>{
    const p=file();seed(p,'base\n','pending\n');await scan(p);
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    const gate=pause(path.join(storage,'session-state.tmp.json'),'write');
    const action=block?tracker.keepBlock(p,tracker.getChangeBlocks(p)[0].blockId):tracker.keepAllChangesInFile(p);
    await gate.entered;let ending;
    if(transition==='dispose')ending=tracker.dispose();else {tracker.stopRecording();if(transition==='restart')tracker.startRecording();}
    if(transition!=='restart')assert.equal(tracker.getOriginalContent(p),'base\n','rollback precedes transition persistence');
    gate.release();assert.equal(succeeded(await action),false);if(ending)await ending;
    if(transition!=='dispose')await tracker.flushPendingPersistence();
    if(transition==='restart'){assert.notEqual(tracker.getOriginalContent(p),'base\n','old action must not overwrite fresh baseline');return;}
    await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    assert.equal(tracker.getOriginalContent(p),'base\n');assert.ok(pending(p));
});
for(const fail of [false,true]) for(const block of [false,true]) test(`DT-09 Keep prunes history transactionally (block=${block}, fail=${fail})`,async()=>{
    const p=file(),q=file();for(const f of [p,q]){seed(f,'base\n','edit\n');await scan(f);}
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);
    await tracker.revertFile(q);await tracker.revertFile(p);
    fs.writeFileSync(p,'accepted\n');document(p).text='accepted\n';await scan(p);
    const oldHistory=JSON.stringify(tracker.revertHistory);
    if(fail)faults.set(path.join(storage,'session-state.tmp.json'),{write:error('NoPermissions')});
    const result=block?await tracker.keepBlock(p,tracker.getChangeBlocks(p)[0].blockId):await tracker.keepAllChangesInFile(p);
    if(fail){assert.equal(result.status,'failed');assert.equal(JSON.stringify(tracker.revertHistory),oldHistory);faults.clear();return;}
    assert.equal(result.status,'success');assert.equal(tracker.revertHistory.some(r=>r.items.some(i=>i.filePath===p)),false);
    await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    assert.equal((await tracker.undoLastRevert()).succeeded,1);assert.equal(disk(q),'edit\n');
});
for(const stop of [false,true]) test(`DT-07 failed long rebuild never persists a partial candidate (stop=${stop})`,async()=>{
    const repo=file('repo');fs.mkdirSync(repo);const p=path.join(repo,'text'),binary=path.join(repo,'image');seed(p,'old','new');fs.writeFileSync(binary,Buffer.from([0,1]));await scan(p);
    const base={repoRoot:repo,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false},next={...base,headName:'next'};
    tracker.setBaselineGitContexts([base]);tracker.observeGitContext(next);
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    listedFiles=[Uri.file(binary),Uri.file(p)];const gate=pause(p,'read');const rebuild=tracker.rebuildRepositoryBaseline(repo,next);await gate.entered;
    await waitUntil(()=>tracker.opaqueBaselineFiles.has(binary));await new Promise(r=>setTimeout(r,350));
    const saved=JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'));
    assert.ok(saved.fileSnapshots.some(([f,c])=>f===p&&c==='old'));assert.equal(saved.baselineState,'ready');
    if(stop)tracker.stopRecording();else tracker.observeGitContext({...base,headName:'third'});
    gate.release();assert.equal(await rebuild,false);await tracker.flushPendingPersistence();await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(tracker.getOriginalContent(p),'old');assert.ok(pending(p));
});
for(const mode of [0o644,0o755]) for(const undo of [false,true]) test(`DT-09 POSIX mode round-trip ${mode.toString(8)} (undo=${undo})`,async()=>{
    if(process.platform==='win32')return;
    const p=file();fs.writeFileSync(p,'baseline');fs.chmodSync(p,mode);listedFiles=[Uri.file(p)];
    const storage=path.join(root,`storage-${index++}`);tracker.storageUri=Uri.file(storage);await tracker.initializeWorkspaceSnapshots();
    if(undo){fs.writeFileSync(p,'before revert');await scan(p);const item=tracker.createFileRevertItem(p);item.after={exists:false,content:''};await tracker.prepareRevertRecord([item]);}
    fs.unlinkSync(p);await scan(p);await tracker.flushPendingPersistence();await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    const result=undo?(await tracker.undoLastRevert()).results[0]:await tracker.revertFile(p);
    assert.equal(result.status,'success',result.reason);assert.equal(fs.statSync(p).mode&0o777,mode);
});
test('DT-09 Keep preserves other members of a batch recovery record',async()=>{
    const p=file(),q=file();for(const f of [p,q]){seed(f,'base\n','edit\n');await scan(f);}
    assert.equal((await tracker.revertAllChanges()).succeeded,2);assert.equal(tracker.revertHistory.length,1);
    fs.writeFileSync(p,'accepted\n');document(p).text='accepted\n';await scan(p);assert.equal(succeeded(await tracker.keepAllChangesInFile(p)),true);
    assert.deepEqual(tracker.revertHistory[0].items.map(i=>i.filePath),[q]);assert.equal((await tracker.undoLastRevert()).succeeded,1);
    assert.equal(disk(p),'accepted\n');assert.equal(disk(q),'edit\n');
});
test('DT-06 mode metadata rejects malformed values and accepts legacy omission',async()=>{
    const p=file();seed(p,'base');tracker.storageUri=Uri.file(path.join(root,`storage-${index++}`));
    const saved=tracker.buildPersistedState();delete saved.fileModes;assert.ok(tracker.parsePersistedState(saved));
    for(const mode of [-1,0o1000,1.5,'755'])assert.equal(tracker.parsePersistedState({...saved,fileModes:[[p,mode]]}),undefined);
    assert.equal(tracker.parsePersistedState({...saved,fileModes:[[p,0o755],[p,0o644]]}),undefined);
});
test('AUDIT-1 writer rejects unresolved entries beyond its reader limit',async()=>{
    const p=file();seed(p,'base');const storage=file('storage');tracker.storageUri=Uri.file(storage);
    assert.equal(await tracker.flushPendingPersistence(),true);
    const previous=disk(path.join(storage,'session-state.json'));
    for(let i=0;i<10001;i++)tracker.unresolvedBaselineFiles.set(path.join(root,`unsupported-${i}`),'unavailable');
    assert.equal(await tracker.flushPendingPersistence(),false);
    assert.equal(disk(path.join(storage,'session-state.json')),previous);
    assert.ok(tracker.parsePersistedState(JSON.parse(previous)));
});
test('AUDIT-2 parent rebuild preserves child repository baseline and history',async()=>{
    const repo=file('repo'),child=path.join(repo,'child');fs.mkdirSync(child,{recursive:true});
    const p=path.join(repo,'parent.txt'),q=path.join(child,'child.txt');seed(p,'parent base','parent edit');seed(q,'child base','child edit');await scan(p);await scan(q);
    const base={repoRoot:repo,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
    const nested={...base,repoRoot:child},next={...base,headName:'next',headCommit:'bbb'};
    tracker.setBaselineGitContexts([base,nested]);tracker.observeGitContext(next);
    tracker.storageUri=Uri.file(file('storage'));listedFiles=[Uri.file(p),Uri.file(q)];
    assert.equal(await tracker.rebuildRepositoryBaseline(repo,next),true);
    assert.equal(tracker.getOriginalContent(q),'child base');assert.ok(pending(q));
    tracker.observeGitContext({...next,headName:'third'});assert.equal(tracker.getGitPauseReason(q),undefined);
});
for(const block of [false,true]) test(`AUDIT-3 Git pause during Keep rejects acceptance (block=${block})`,async()=>{
    const p=file();seed(p,'base\n','edit\n');await scan(p);
    const base={repoRoot:root,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};tracker.setBaselineGitContexts([base]);
    const storage=file('storage');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    const gate=pause(path.join(storage,'session-state.tmp.json'),'write');
    const op=block?tracker.keepBlock(p,tracker.getChangeBlocks(p)[0].blockId):tracker.keepAllChangesInFile(p);
    await gate.entered;tracker.observeGitContext({...base,headName:'other',headCommit:'bbb'});gate.release();
    assert.equal(succeeded(await op),false);assert.equal(tracker.getOriginalContent(p),'base\n');assert.ok(pending(p));
    await tracker.flushPendingPersistence();assert.equal(new Map(JSON.parse(disk(path.join(storage,'session-state.json'))).fileSnapshots).get(p),'base\n');
});
test('AUDIT-4 restored watcher covers writes during reconciliation',async()=>{
    const p=file(),q=file();seed(p,'base');seed(q,'base');const storage=file('storage');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));const gate=pause(q,'read');const restore=tracker.restorePersistedState();await gate.entered;
    fs.writeFileSync(p,'external');emitWatcher('change',Uri.file(p));gate.release();assert.equal(await restore,'restored');
    await new Promise(r=>setTimeout(r,180));assert.equal(pending(p)?.currentContent,'external');
});
test('S1 binary new file remains read-only opaque after restart without text token',async()=>{
    const p=file(),q=file();seed(p,'base');fs.writeFileSync(q,Buffer.from([0,1,2]));await tracker.onExternalFileCreated(Uri.file(q));
    assert.equal(pending(q)?.reviewKind,'opaque');assert.equal(tracker.getReviewToken(q),undefined);
    const storage=file('storage');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    assert.equal(pending(q)?.reviewKind,'opaque');assert.equal(tracker.getReviewToken(q),undefined);
});
test('AUDIT-6 failed old recovery preparation cannot resurrect old history',async()=>{
    const p=file(),q=file();for(const f of [p,q]){seed(f,'base','edit');await scan(f);}await tracker.revertFile(q);
    const storage=file('storage');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    const temp=path.join(storage,'session-state.tmp.json'),gate=pause(temp,'write');const op=tracker.revertFile(p);await gate.entered;
    tracker.stopRecording();tracker.startRecording();faults.set(temp,{rename:error('NoPermissions')});gate.release();await op;faults.clear();
    assert.equal(tracker.revertHistory.length,0);
});
for(const [entry,transition,phase] of [
    ['file','stop','write'],['block','stop','write'],['batch','stop','write'],
    ['file','dispose','rename'],['block','dispose','copy'],['batch','stop','afterDelete']
]) test(`AUDIT-18 ${transition} during ${entry} recovery ${phase} preserves all ten valid Undo records`,async()=>{
    const oldFiles=[];
    for(let i=0;i<10;i++){const p=file();oldFiles.push(p);seed(p,'base\n','edit\n');await scan(p);assert.ok(succeeded(await tracker.revertFile(p)));}
    const p=file();seed(p,'base\n','edit\n');await scan(p);
    const storage=file('storage');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    const before=JSON.parse(disk(path.join(storage,'session-state.json'))).revertHistory;
    const target=phase==='copy'?'session-state.json':phase==='afterDelete'?'session-state.unsaved':'session-state.tmp.json';
    const gate=pause(path.join(storage,target),phase);
    const operation=entry==='file'?tracker.revertFile(p):entry==='block'?tracker.revertBlock(p,tracker.getChangeBlocks(p)[0].blockId):tracker.revertAllChanges();
    await gate.entered;const ending=transition==='dispose'?tracker.dispose():tracker.stopRecording();
    // Capture the stopped state while the cancelled writer is still blocked.
    const persisted=tracker.flushPendingPersistence();gate.release();await operation;await ending;assert.equal(await persisted,true);
    assert.equal(disk(p),'edit\n');
    assert.deepEqual(JSON.parse(disk(path.join(storage,'session-state.json'))).revertHistory,before);
    assert.deepEqual(JSON.parse(disk(path.join(storage,'session-state.last-good.json'))).revertHistory,before);
    await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    for(const old of [...oldFiles].reverse()){assert.equal((await tracker.undoLastRevert()).succeeded,1);assert.equal(disk(old),'edit\n');}
});
test('AUDIT-7 Undo verifies saved contents and retains recovery on save participant edits',async()=>{
    const p=file();seed(p,'base','edit');await scan(p);assert.ok(succeeded(await tracker.revertFile(p)));
    const gate=pause(p,'save'),op=tracker.undoLastRevert();await gate.entered;document(p).text='save participant output';document(p).version++;gate.release();
    const result=await op;assert.equal(result.succeeded,0);assert.equal(tracker.revertHistory.length,1);assert.equal(disk(p),'save participant output');
});
test('AUDIT-8 replacement symlink within workspace cannot redirect Revert',async()=>{
    const p=file(),q=file();seed(p,'base','edit');fs.writeFileSync(q,'edit');
    requireWindowsSymlink(q, p);
    await scan(p);fs.unlinkSync(p);fs.symlinkSync(q,p);await scan(p);
    assert.equal(succeeded(await tracker.revertFile(p)),false);assert.equal(disk(q),'edit');
});
for(const entry of ['file','block','batch']) for(const phase of ['rename','copy','afterDelete']) test(`AUDIT-3 Keep ${entry} revalidates Git at ${phase}`,async()=>{
    const p=file();seed(p,'base\n','edit\n');await scan(p);
    const base={repoRoot:root,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};tracker.setBaselineGitContexts([base]);
    const storage=file('storage');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    const target=path.join(storage,phase==='rename'?'session-state.tmp.json':phase==='copy'?'session-state.json':'session-state.unsaved');
    const gate=pause(target,phase);const op=entry==='block'?tracker.keepBlock(p,tracker.getChangeBlocks(p)[0].blockId):entry==='batch'?tracker.keepAllChanges():tracker.keepAllChangesInFile(p);
    await gate.entered;tracker.observeGitContext({...base,headName:'other'});gate.release();const result=await op;
    assert.equal(entry==='batch'?result.succeeded>0:succeeded(result),false);assert.equal(tracker.getOriginalContent(p),'base\n');
    assert.equal(new Map(JSON.parse(disk(path.join(storage,'session-state.json'))).fileSnapshots).get(p),'base\n');assert.ok(pending(p));
});
for(const entry of ['block','batch']) test(`AUDIT-6 stale ${entry} recovery preparation leaves new session untouched`,async()=>{
    const p=file(),q=file();for(const f of [p,q]){seed(f,'base\n','edit\n');await scan(f);}await tracker.revertFile(q);
    const storage=file('storage');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    const temp=path.join(storage,'session-state.tmp.json'),gate=pause(temp,'write');
    const op=entry==='block'?tracker.revertBlock(p,tracker.getChangeBlocks(p)[0].blockId):tracker.revertAllChanges();await gate.entered;
    tracker.stopRecording();tracker.startRecording();faults.set(temp,{rename:error('NoPermissions')});gate.release();await op;faults.clear();
    assert.equal(tracker.revertHistory.length,0);assert.equal(disk(p),'edit\n');
});
test('AUDIT-6 old batch finalizer cannot prune a reused record ID',async()=>{
    const p=file();seed(p,'base','edit');await scan(p);const old=await tracker.prepareRevertRecord([tracker.createFileRevertItem(p)]);
    const fresh={...old,items:[...old.items]};tracker.revertHistory=[fresh];await tracker.finalizeBatchRevertRecord({record:old,retainPaths:new Set()});
    assert.equal(tracker.revertHistory[0],fresh);assert.equal(fresh.items.length,1);
});
for(const kind of ['submodule','worktree']) test(`AUDIT-2 parent rebuild leaves dirty ${kind} and recovery history untouched`,async()=>{
    const repo=file('repo'),child=path.join(repo,'child');fs.mkdirSync(child,{recursive:true});const p=path.join(repo,'p'),q=path.join(child,'q');
    seed(p,'parent base','parent edit');seed(q,'child base','child edit');await scan(p);await scan(q);
    const base={repoRoot:repo,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false},nested={...base,repoRoot:child,kind},next={...base,headName:'next'};
    tracker.setBaselineGitContexts([base,nested]);assert.ok(succeeded(await tracker.revertFile(q)));const history=JSON.stringify(tracker.revertHistory);
    document(q).text='unsaved child';document(q).isDirty=true;tracker.observeGitContext(next);tracker.storageUri=Uri.file(file('storage'));listedFiles=[Uri.file(p),Uri.file(q)];
    assert.equal(await tracker.rebuildRepositoryBaseline(repo,next),true);assert.equal(tracker.getOriginalContent(q),'child base');assert.equal(document(q).text,'unsaved child');
    assert.equal(JSON.stringify(tracker.revertHistory),history);assert.equal(tracker.getGitPauseReason(q),undefined);
});
for(const entry of ['block','batch','undo']) for(const directoryLink of [false,true]) test(`AUDIT-8 ${entry} rejects internal ${directoryLink?'directory':'file'} symlink`,async()=>{
    const dir=file('dir');fs.mkdirSync(dir);const p=path.join(dir,'p'),q=file();seed(p,'base\n','edit\n');fs.writeFileSync(q,'edit\n');
    if (!directoryLink) { requireWindowsSymlink(q, p); }
    await scan(p);
    if(entry==='undo')assert.ok(succeeded(await tracker.revertFile(p)));
    const token=tracker.getReviewToken(p),id=tracker.getChangeBlocks(p)[0]?.blockId;
    if(directoryLink){fs.unlinkSync(p);fs.rmdirSync(dir);const target=file('target-dir');fs.mkdirSync(target);fs.writeFileSync(path.join(target,'p'),entry==='undo'?'base\n':'edit\n');fs.symlinkSync(target,dir,process.platform==='win32'?'junction':'dir');}
    else {fs.unlinkSync(p);if(entry==='undo')fs.writeFileSync(q,'base\n');fs.symlinkSync(q,p);}
    const before=disk(p);const result=entry==='block'?await tracker.revertBlock(p,id,token):entry==='batch'?await tracker.revertAllChanges([token]):await tracker.undoLastRevert();
    assert.equal(entry==='block'?succeeded(result):result.succeeded>0,false);assert.equal(disk(p),before);
});
test('AUDIT-5 unknown change is durable and cannot be promoted by create after restart',async()=>{
    const p=file();fs.writeFileSync(p,'unknown');await scan(p);const storage=file('storage');tracker.storageUri=Uri.file(storage);assert.equal(await tracker.flushPendingPersistence(),true);await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');await tracker.onExternalFileCreated(Uri.file(p));assert.ok(pending(p)?.unavailableReason);assert.equal(tracker.getOriginalContent(p),undefined);
});
test('AUDIT-4 restoration blocks Undo while ignore rules are loading',async()=>{
    const p=file();seed(p,'base','edit');await scan(p);assert.ok(succeeded(await tracker.revertFile(p)));
    const storage=file('storage');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));const gate=pause(root,'ignoreScan');const restore=tracker.restorePersistedState();await gate.entered;
    const undo=await tracker.undoLastRevert();gate.release();await restore;
    assert.equal(undo.succeeded,0);assert.equal(disk(p),'base');assert.equal(tracker.revertHistory.length,1);
});
for(const ending of ['change','delete','recreate']) test(`AUDIT-4 restore retains create provenance before ${ending}`,async()=>{
    const p=file(),q=file();seed(q,'base');const storage=file('storage');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));const gate=pause(q,'read'),restore=tracker.restorePersistedState();await gate.entered;
    fs.writeFileSync(p,'new content');emitWatcher('create',Uri.file(p));emitWatcher('change',Uri.file(p));
    if(ending!=='change'){fs.unlinkSync(p);emitWatcher('delete',Uri.file(p));}
    if(ending==='recreate'){fs.writeFileSync(p,'replacement');emitWatcher('create',Uri.file(p));emitWatcher('change',Uri.file(p));}
    gate.release();assert.equal(await restore,'restored');
    if(ending==='delete'){assert.equal(pending(p),undefined);return;}
    assert.equal(pending(p)?.unavailableReason,undefined);assert.equal(tracker.getOriginalContent(p),'');assert.equal(tracker.baselineExistingFiles.has(p),false);
    assert.equal(pending(p)?.currentContent,ending==='change'?'new content':'replacement');
});
for(const entry of ['file','batch','undo']) test(`PARENT recovery recreates nested parents (${entry})`,async()=>{
    const dir=file('deleted-parent'),p=path.join(dir,'nested','p'),q=path.join(dir,'nested','q');fs.mkdirSync(path.dirname(p),{recursive:true});seed(p,'base','edit');seed(q,'other');await scan(p);
    if(entry==='undo')await tracker.prepareRevertRecord([tracker.createRevertItem(p,{exists:true,content:'edit'},{exists:false,content:''},'disk')]);
    fs.rmSync(dir,{recursive:true});await tracker.onExternalFileDeleted(Uri.file(dir));assert.ok(pending(p)?.isDeleted);
    const result=entry==='file'?await tracker.revertFile(p):entry==='batch'?await tracker.revertAllChanges():await tracker.undoLastRevert();
    assert.equal(entry==='file'?succeeded(result):result.succeeded===(entry==='batch'?2:1),true,JSON.stringify(result));
    assert.equal(disk(p),entry==='undo'?'edit':'base');if(entry==='batch')assert.equal(disk(q),'other');
});
for(const entry of ['file','batch','undo']) test(`AUDIT-20 ${entry} recovery creates private parents without changing file mode`,async()=>{
    if(process.platform==='win32')return;
    const previous=process.umask(0o022);
    try{
        const dir=file('private'),p=path.join(dir,'nested','p');fs.mkdirSync(path.dirname(p),{recursive:true,mode:0o700});seed(p,'base');tracker.fileModes.set(p,0o644);
        if(entry==='undo')await tracker.prepareRevertRecord([tracker.createRevertItem(p,{exists:true,content:'base',mode:0o644},{exists:false,content:''},'disk')]);
        fs.rmSync(dir,{recursive:true});await tracker.onExternalFileDeleted(Uri.file(dir));
        const r=entry==='file'?await tracker.revertFile(p):entry==='batch'?await tracker.revertAllChanges():await tracker.undoLastRevert();
        assert.equal(entry==='file'?succeeded(r):r.succeeded===1,true);
        assert.equal(fs.statSync(dir).mode&0o777,0o700);assert.equal(fs.statSync(path.dirname(p)).mode&0o777,0o700);assert.equal(fs.statSync(p).mode&0o777,0o644);
    }finally{process.umask(previous);}
});
for(const restart of [false,true]) test(`AUDIT-20 completed staging ownership expires but reserved path stays hard-excluded${restart?' across restart':''}`,async()=>{
    tracker.creationTempGraceMs=20;
    for(let i=0;i<3;i++){const p=file();seed(p,'base');fs.unlinkSync(p);await tracker.onExternalFileDeleted(Uri.file(p));assert.ok(succeeded(await tracker.revertFile(p)));}
    const roots=[...tracker.creationTempRoots];assert.ok(roots.length>0);
    for(const dir of roots){assert.equal(fs.existsSync(dir),false);assert.equal(tracker.isPathIgnored(Uri.file(path.join(dir,'content'))),true);}
    if(restart){tracker.stopRecording();tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');}
    await waitUntil(()=>tracker.creationTempRoots.size===0,300);
    for(const dir of roots)assert.equal(
        tracker.isPathIgnored(Uri.file(path.join(dir,'content'))),
        true,
        'ADR-0006 keeps .difftracker-restore-* paths permanently unmonitorable after dynamic staging state expires'
    );
});
test('AUDIT-20 existing parent permissions remain unchanged',async()=>{
    if(process.platform==='win32')return;
    const dir=file('existing'),p=path.join(dir,'nested','p');fs.mkdirSync(path.dirname(p),{recursive:true});fs.chmodSync(dir,0o750);seed(p,'base');
    fs.rmSync(path.dirname(p),{recursive:true});await tracker.onExternalFileDeleted(Uri.file(path.dirname(p)));
    assert.ok(succeeded(await tracker.revertFile(p)));assert.equal(fs.statSync(dir).mode&0o777,0o750);assert.equal(fs.statSync(path.dirname(p)).mode&0o777,0o700);
});
for(const ending of ['success','failure','restart','dispose','unexpected-child']) test(`AUDIT-20 active staging ownership survives grace interval then cleans up on ${ending}`,async()=>{
    tracker.creationTempGraceMs=20;
    const p=file();seed(p,'base');fs.unlinkSync(p);await tracker.onExternalFileDeleted(Uri.file(p));
    const gate=pause(p,'publish'),op=tracker.revertFile(p);await gate.entered;
    const [staging]=tracker.creationTempRoots;assert.ok(staging);const payload=path.join(staging,'content');
    await new Promise(resolve=>setTimeout(resolve,40));assert.equal(tracker.isPathIgnored(Uri.file(payload)),true);
    emitWatcher('create',Uri.file(payload));emitWatcher('change',Uri.file(payload));assert.equal(pending(payload),undefined);
    if(process.platform==='win32')assert.equal(tracker.isPathIgnored(Uri.file(payload.toUpperCase())),true);
    if(ending==='restart'){tracker.stopRecording();listedFiles=[Uri.file(payload)];tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');assert.equal(tracker.isPathIgnored(Uri.file(payload)),true);}
    if(ending==='failure')faults.set(p,{publish:error('NoPermissions')});
    if(ending==='unexpected-child')fs.writeFileSync(path.join(staging,'other'),'preserve me');
    if(ending==='dispose')await tracker.dispose();
    gate.release();const result=await op;
    assert.equal(succeeded(result),ending==='success'||ending==='unexpected-child');
    await waitUntil(()=>tracker.creationTempRoots.size===0,300);assert.equal(tracker.creationTempExpiryTimers.size,0);
    if(ending==='unexpected-child'){
        assert.equal(disk(path.join(staging,'other')),'preserve me');
        assert.equal(
            tracker.isPathIgnored(Uri.file(path.join(staging,'other'))),
            true,
            'unexpected staging children remain preserved on disk but permanently outside monitoring per ADR-0006'
        );
    }
});
test('AUDIT-20 dispose before staging allocation returns cannot resurrect exclusion timers',async()=>{
    const p=file();seed(p,'base');fs.unlinkSync(p);await tracker.onExternalFileDeleted(Uri.file(p));
    const native=fs.promises.mkdtemp,entered=deferred(),release=deferred();
    fs.promises.mkdtemp=async(...args)=>{const dir=await native(...args);entered.resolve();await release.promise;return dir;};
    try{const op=tracker.revertFile(p);await entered.promise;await tracker.dispose();release.resolve();assert.equal(succeeded(await op),false);}
    finally{release.resolve();fs.promises.mkdtemp=native;}
    assert.equal(tracker.creationTempRoots.size,0);assert.equal(tracker.creationTempExpiryTimers.size,0);assert.equal(fs.existsSync(p),false);
});
for(const obstruction of ['file','symlink']) test(`PARENT recovery rejects parent ${obstruction}`,async()=>{
    const dir=file('parent'),p=path.join(dir,'nested','p');fs.mkdirSync(path.dirname(p),{recursive:true});seed(p,'base');fs.rmSync(dir,{recursive:true});await tracker.onExternalFileDeleted(Uri.file(dir));
    const target=file('target');fs.mkdirSync(target);
    if(obstruction==='file')fs.writeFileSync(dir,'do not replace');else fs.symlinkSync(target,dir,process.platform==='win32'?'junction':'dir');
    assert.equal(succeeded(await tracker.revertFile(p)),false);assert.equal(fs.existsSync(path.join(target,'nested')),false);assert.ok(pending(p));
    if(obstruction==='file')assert.equal(disk(dir),'do not replace');
});
for(const interruption of ['stop','symlink','permission']) test(`PARENT recovery stops safely on ${interruption} during directory creation`,async()=>{
    const dir=file('parent'),p=path.join(dir,'nested','p'),target=file('target');fs.mkdirSync(path.dirname(p),{recursive:true});fs.mkdirSync(target);seed(p,'base');fs.rmSync(dir,{recursive:true});await tracker.onExternalFileDeleted(Uri.file(dir));
    const mkdir=fs.mkdirSync;
    fs.mkdirSync=function(name,...args){
        if(name===dir && interruption==='permission')throw error('EACCES');
        const result=mkdir.call(this,name,...args);
        if(name===dir){if(interruption==='stop')tracker.stopRecording();else if(interruption==='symlink'){fs.rmdirSync(dir);fs.symlinkSync(target,dir,process.platform==='win32'?'junction':'dir');}}
        return result;
    };
    try{assert.equal(succeeded(await tracker.revertFile(p)),false);}finally{fs.mkdirSync=mkdir;}
    assert.equal(fs.existsSync(p),false);assert.equal(fs.existsSync(path.join(target,'nested')),false);assert.ok(pending(p));
});

for(const content of ['', 'offline addition\n']) test(`RESTORE-OFFLINE discovers ${content?'text':'empty'} additions and persists absence`,async()=>{
    const p=file(),q=file(),storage=file('storage');seed(p,'old','changed');tracker.storageUri=Uri.file(storage);
    await tracker.initializeWorkspaceSnapshots();await tracker.dispose();fs.writeFileSync(q,content);listedFiles=[Uri.file(p),Uri.file(q)];
    tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    assert.equal(tracker.getOriginalContent(p),'old');assert.equal(pending(p)?.currentContent,'changed');
    assert.equal(tracker.getOriginalContent(q),'');assert.equal(tracker.baselineExistingFiles.has(q),false);assert.ok(pending(q));
    tracker.onDocumentOpened(document(q));assert.equal(tracker.getOriginalContent(q),'');
    await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    assert.ok(pending(q));assert.equal(tracker.baselineExistingFiles.has(q),false);
    assert.equal((await tracker.revertFile(q)).status,'conflict');assert.equal(disk(q),content);
    assert.equal((await tracker.keepAllChangesInFile(q)).status,'success');assert.equal(tracker.baselineExistingFiles.has(q),true);
});
for(const kind of ['dirty','binary','unreadable']) test(`RESTORE-OFFLINE ${kind} addition stays protected`,async()=>{
    const p=file(),q=file(),storage=file('storage');seed(p,'old');tracker.storageUri=Uri.file(storage);await tracker.initializeWorkspaceSnapshots();await tracker.dispose();
    fs.writeFileSync(q,kind==='binary'?Buffer.from([0,1,2]):'disk');listedFiles=[Uri.file(q)];
    if(kind==='dirty'){const doc=document(q);doc.text='unsaved';doc.isDirty=true;}
    if(kind==='unreadable')faults.set(q,{read:error('EACCES')});
    tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    assert.equal(tracker.getOriginalContent(q),'');
    if(kind==='binary'){
        assert.equal(pending(q)?.reviewKind,'opaque');
        assert.equal(pending(q)?.baselineExists,false);
        assert.equal(pending(q)?.currentExists,true);
        assert.equal(tracker.getReviewToken(q),undefined);
    } else assert.ok(pending(q)?.unavailableReason);
    assert.equal(tracker.baselineExistingFiles.has(q),false);
    assert.equal((await tracker.revertFile(q)).status,'conflict');if(kind==='dirty')assert.equal(document(q).text,'unsaved');
});
test('RESTORE-OFFLINE excludes ignored paths and preserves unresolved baselines',async()=>{
    const p=file(),q=file(),storage=file('storage');seed(p,'old');tracker.unresolvedBaselineFiles.set(q,'unknown before close');
    tracker.storageUri=Uri.file(storage);await tracker.dispose();fs.writeFileSync(q,'new bytes');
    const ignored=file('skip.txt');fs.writeFileSync(ignored,'ignored');watchExclude=[path.basename(ignored)];
    listedFiles=[Uri.file(ignored),Uri.file(q)];tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(tracker.fileSnapshots.has(ignored),false);assert.equal(pending(ignored),undefined);
    assert.equal(tracker.fileSnapshots.has(q),false);assert.ok(pending(q)?.unavailableReason);
});
for(const stopped of [true,false]) test(`RESTORE-OFFLINE ${stopped?'stopped':'partial'} sessions do not infer absence`,async()=>{
    const p=file(),q=file(),storage=file('storage');seed(p,'old');tracker.storageUri=Uri.file(storage);
    if(stopped)tracker.stopRecording();else tracker.baselineBuilding=true;
    await tracker.dispose();fs.writeFileSync(q,'new');listedFiles=[Uri.file(q)];tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),stopped?'restored':'incomplete');assert.equal(tracker.fileSnapshots.has(q),false);
});
test('RESTORE-OFFLINE watcher covers ignore discovery and editor open cannot accept addition',async()=>{
    const p=file(),q=file(),storage=file('storage');seed(p,'old');tracker.storageUri=Uri.file(storage);await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));const gate=pause(root,'ignoreScan'),restoring=tracker.restorePersistedState();await gate.entered;
    fs.writeFileSync(q,'new');tracker.onDocumentOpened(document(q));assert.equal(tracker.fileSnapshots.has(q),false);
    emitWatcher('create',Uri.file(q));emitWatcher('change',Uri.file(q));gate.release();
    assert.equal(await restoring,'restored');assert.equal(tracker.getOriginalContent(q),'');assert.ok(pending(q));
});
for(const action of ['stop','scan-error','persist-error']) test(`RESTORE-OFFLINE ${action} preserves previous durable review`,async()=>{
    const p=file(),q=file(),storage=file('storage');seed(p,'old','edit');tracker.storageUri=Uri.file(storage);await tracker.dispose();
    const primary=path.join(storage,'session-state.json'),before=fs.readFileSync(primary,'utf8'),find=vscode.workspace.findFiles;
    fs.writeFileSync(q,'new');tracker=new DiffTracker(Uri.file(storage));
    vscode.workspace.findFiles=async pattern=>{
        if(pattern.pattern!=='**/*')return [];
        if(action==='stop')tracker.stopRecording();
        if(action==='scan-error')throw error('EACCES');
        return [Uri.file(q)];
    };
    if(action==='persist-error')faults.set(path.join(storage,'session-state.tmp.json'),{write:error('EACCES')});
    try {assert.equal(await tracker.restorePersistedState(),'blocked');assert.equal(tracker.getOriginalContent(p),'old');
        if(action!=='stop')assert.equal(fs.readFileSync(primary,'utf8'),before);
        assert.equal(tracker.getIsRecording(),false);
    } finally {vscode.workspace.findFiles=find;}
});

for(const event of ['change','delete','recreate']) test(`RESTORE-OFFLINE replays ${event} during discovery`,async()=>{
    const p=file(),q=file(),storage=file('storage');seed(p,'old');tracker.storageUri=Uri.file(storage);await tracker.initializeWorkspaceSnapshots();await tracker.dispose();
    fs.writeFileSync(q,'first');listedFiles=[Uri.file(q)];tracker=new DiffTracker(Uri.file(storage));
    const gate=pause(q,'stat'),restoring=tracker.restorePersistedState();await gate.entered;
    if(event!=='change'){fs.unlinkSync(q);emitWatcher('delete',Uri.file(q));}
    if(event!=='delete'){fs.writeFileSync(q,'latest');emitWatcher(event==='change'?'change':'create',Uri.file(q));}
    gate.release();assert.equal(await restoring,'restored');assert.equal(tracker.getOriginalContent(q),'');
    if(event==='delete')assert.equal(pending(q),undefined);else assert.equal(pending(q)?.currentContent,'latest');
});
// Hold only the event's stat; the concurrent baseline worker must remain free.
for (const kind of ['Created','Changed']) {
    for (const listed of [true,false]) test(`SCAN-STAT ${kind} ${listed?'enumerated':'unlisted'} event stays unknown after scan completes`,async()=>{
        const p=file(),blocker=file(),storage=file('storage');
        fs.writeFileSync(p,'new content');fs.writeFileSync(blocker,'stable');
        listedFiles=[Uri.file(blocker),...(listed?[Uri.file(p)]:[])];
        tracker.storageUri=Uri.file(storage);tracker.snapshotInitialized=false;tracker.baselineBuilding=true;
        const read=pause(listed?p:blocker,'read'),scanning=tracker.initializeWorkspaceSnapshots();await read.entered;
        const stat=pause(p,'stat'),event=tracker[`onExternalFile${kind}`](Uri.file(p));await stat.entered;
        try { read.release();await scanning; } finally { stat.release();await event; }
        assert.equal(tracker.fileSnapshots.has(p),false);assert.ok(pending(p)?.unavailableReason);
        assert.equal(await tracker.flushPendingPersistence(),true);await tracker.dispose();
        tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
        assert.ok(pending(p)?.unavailableReason);assert.equal(tracker.getReviewToken(p),undefined);
    });
}
for (const kind of ['Created','Changed']) {
    test(`SCAN-STAT ${kind} directory protects descendants without phantom file`,async()=>{
        const parent=file('dir'),p=path.join(parent,'child.m');fs.mkdirSync(parent);fs.writeFileSync(p,'new');
        tracker.snapshotInitialized=false;tracker.baselineBuilding=true;
        const stat=pause(parent,'stat'),event=tracker[`onExternalFile${kind}`](Uri.file(parent));await stat.entered;
        listedFiles=[Uri.file(p)];await tracker.initializeWorkspaceSnapshots();stat.release();await event;
        assert.equal(tracker.fileSnapshots.has(p),false);assert.ok(pending(p)?.unavailableReason);
        assert.equal(pending(parent),undefined);assert.equal(tracker.unresolvedBaselineFiles.has(parent),false);
    });
    test(`SCAN-STAT ${kind} editor open during stat cannot accept content`,async()=>{
        const p=file();fs.writeFileSync(p,'new');tracker.snapshotInitialized=false;
        const stat=pause(p,'stat'),event=tracker[`onExternalFile${kind}`](Uri.file(p));await stat.entered;
        tracker.onDocumentOpened(document(p));stat.release();await event;
        assert.equal(tracker.fileSnapshots.has(p),false);assert.ok(pending(p)?.unavailableReason);
    });
    test(`SCAN-STAT ${kind} late classification cannot change a new session`,async()=>{
        const p=file();fs.writeFileSync(p,'new');tracker.snapshotInitialized=false;
        const stat=pause(p,'stat'),event=tracker[`onExternalFile${kind}`](Uri.file(p));await stat.entered;
        tracker.stopRecording();await tracker.startRecording();seed(p,'next baseline');stat.release();await event;
        assert.equal(tracker.getOriginalContent(p),'next baseline');assert.equal(pending(p),undefined);
        assert.equal(tracker.scanUncertainFiles.has(p),false);
    });
    test(`SCAN-STAT ${kind} preserves known baseline during scan`,async()=>{
        const p=file();seed(p,'before','after');tracker.snapshotInitialized=false;
        await tracker[`onExternalFile${kind}`](Uri.file(p));await scan(p);
        assert.equal(tracker.getOriginalContent(p),'before');assert.equal(pending(p)?.currentContent,'after');
        assert.equal(tracker.scanUncertainFiles.has(p),false);assert.equal(tracker.unresolvedBaselineFiles.has(p),false);
    });
    test(`SCAN-STAT ${kind} ignores excluded paths before marking uncertainty`,async()=>{
        const p=file('ignored.m');fs.writeFileSync(p,'new');watchExclude=['*ignored.m'];
        await tracker.refreshIgnoreMatchers();tracker.snapshotInitialized=false;
        await tracker[`onExternalFile${kind}`](Uri.file(p));
        assert.equal(tracker.scanUncertainFiles.has(p),false);assert.equal(pending(p),undefined);
    });
}
for(const action of ['keepAllChangesInFile','revertFile','keepBlock','revertBlock','keepAllChanges','revertAllChanges','undoLastRevert','resetBaselineToCurrentState']) test(`GIT-INIT blocks ${action} and preserves restored data`,async()=>{
    const p=file(),storage=file('storage');seed(p,'base\n','changed\n');await scan(p);
    if(action==='undoLastRevert')assert.ok(succeeded(await tracker.revertFile(p)));
    // Fill recovery history to expose even a transient rejected batch pruning it.
    if(action==='revertAllChanges'){
        const item=tracker.createFileRevertItem(p);
        tracker.revertHistory=Array.from({length:10},(_,i)=>({id:`prior-${i}`,createdAt:new Date().toISOString(),items:[{...item}]}));
    }
    tracker.storageUri=Uri.file(storage);await tracker.dispose();docs.length=0;
    tracker=new DiffTracker(Uri.file(storage));tracker.setGitContextPending?.(true);
    assert.equal(await tracker.restorePersistedState(),'restored');
    const beforeDisk=disk(p),beforeOriginal=tracker.getOriginalContent(p),beforeHistory=JSON.stringify(tracker.revertHistory);
    const beforeCounters={...counters},block=tracker.getChangeBlocks(p)[0];
    const result=action.endsWith('Block')?await tracker[action](p,block.blockId):
        ['keepAllChangesInFile','revertFile'].includes(action)?await tracker[action](p):await tracker[action]();
    assert.equal(result===true||result?.status==='success'||result?.succeeded>0,false);
    assert.equal(disk(p),beforeDisk);assert.equal(tracker.getOriginalContent(p),beforeOriginal);
    assert.equal(JSON.stringify(tracker.revertHistory),beforeHistory);
    assert.equal(counters.apply,beforeCounters.apply);assert.equal(counters.save,beforeCounters.save);
    if(action!=='undoLastRevert')assert.ok(pending(p));
});
for(const outcome of ['same','branch','worktree','removed','appeared']) test(`GIT-INIT reconciliation ${outcome} releases only compatible reviews`,async()=>{
    const p=file(),storage=file('storage'),base={repoRoot:root,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
    seed(p,'base','changed');await scan(p);tracker.setBaselineGitContexts(outcome==='appeared'?[]:[base]);
    tracker.storageUri=Uri.file(storage);await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));
    tracker.setGitContextPending(true);assert.equal(await tracker.restorePersistedState(),'restored');
    assert.match(tracker.getGitPauseReason(p),/initialization/);
    const current={...base,...(outcome==='branch'?{headName:'feature'}:outcome==='worktree'?{kind:'worktree'}:{})};
    tracker.reconcileRestoredGitContexts(outcome==='removed'?[]:[current]);
    // Per-repository events must not release the global gate ahead of ready.
    assert.match(tracker.getGitPauseReason(p),/initialization/);tracker.setGitContextPending(false);
    assert.equal(succeeded(await tracker.keepAllChangesInFile(p)),outcome==='same');
    assert.equal(disk(p),'changed');if(outcome!=='same')assert.ok(pending(p));
});
test('GIT-INIT stop does not bypass the gate; disposed tracker cannot be released',async()=>{
    const p=file();seed(p,'base','changed');await scan(p);tracker.setGitContextPending(true);tracker.stopRecording();
    assert.equal(succeeded(await tracker.keepAllChangesInFile(p)),false);
    assert.equal(await tracker.resetBaselineToCurrentState(),false);
    await tracker.dispose();tracker.setGitContextPending(false);assert.match(tracker.getGitPauseReason(p),/initialization/);
});
for(const mode of ['file','batch','block']) test(`AUDIT-25 rejected ${mode} Revert preserves all bounded recovery history`,async()=>{
    const p=file();seed(p,'base\n','changed\n');await scan(p);
    const item=tracker.createFileRevertItem(p);
    tracker.revertHistory=Array.from({length:10},(_,i)=>({id:`old-${i}`,createdAt:new Date().toISOString(),items:[{...item}]}));
    const before=JSON.stringify(tracker.revertHistory);
    faults.set(p,{apply:false});
    const result=mode==='batch'?await tracker.revertAllChanges():mode==='block'?await tracker.revertBlock(p,tracker.getChangeBlocks(p)[0].blockId):await tracker.revertFile(p);
    assert.equal(mode==='batch'?result.succeeded:succeeded(result),mode==='batch'?0:false);
    assert.equal(JSON.stringify(tracker.revertHistory),before);assert.equal(disk(p),'changed\n');
});
test('AUDIT-25 scan deletion cannot disappear behind a pending baseline read',async()=>{
    const p=file();fs.writeFileSync(p,'old');listedFiles=[Uri.file(p)];tracker.snapshotInitialized=false;tracker.baselineBuilding=true;
    const gate=pause(p,'read'),scanTask=tracker.initializeWorkspaceSnapshots();await gate.entered;
    fs.unlinkSync(p);await tracker.onExternalFileDeleted(Uri.file(p));gate.release();await scanTask;
    assert.ok(pending(p)?.unavailableReason);assert.equal(tracker.fileSnapshots.has(p),false);
});
for(const mode of ['file','batch']) test(`AUDIT-25 ${mode} final read Git pause cannot report success`,async()=>{
    const p=file();seed(p,'base','changed');await scan(p);
    const base={repoRoot:root,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};tracker.setBaselineGitContexts([base]);
    const read=tracker.readCurrentFileState.bind(tracker);let paused=false;
    tracker.readCurrentFileState=async f=>{const value=await read(f);if(f===p&&disk(p)==='base'&&!tracker.activeWriteFiles.has(p)&&!paused){paused=true;tracker.observeGitContext({...base,headName:'feature'});}return value;};
    const result=mode==='file'?await tracker.revertFile(p):await tracker.revertAllChanges();
    assert.equal(paused,true);assert.equal(mode==='file'?succeeded(result):result.succeeded,mode==='file'?false:0);
    assert.ok(pending(p));assert.equal(tracker.revertHistory.length,1);
});
test('AUDIT-25 offline ignore removal is unknown rather than an absent baseline',async()=>{
    const p=file(),q=file(),storage=file('storage');fs.writeFileSync(p,'base');fs.writeFileSync(q,'pre-existing ignored');
    watchExclude=[path.basename(q)];listedFiles=[Uri.file(p),Uri.file(q)];tracker.storageUri=Uri.file(storage);tracker.snapshotInitialized=false;
    await tracker.initializeWorkspaceSnapshots();await tracker.dispose();watchExclude=[];
    tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    assert.equal(tracker.fileSnapshots.has(q),false);assert.ok(pending(q)?.unavailableReason);
    tracker.onDocumentOpened(document(q));assert.equal(tracker.fileSnapshots.has(q),false);
});
test('AUDIT-25 ignore refresh restores previously hidden pending reviews',async()=>{
    const p=file();seed(p,'base','changed');await scan(p);watchExclude=[path.basename(p)];await tracker.refreshIgnoreMatchers();assert.equal(pending(p),undefined);
    watchExclude=[];await tracker.refreshIgnoreMatchers();assert.equal(pending(p)?.currentContent,'changed');
});
for(const rule of ['files.exclude','files.watcherExclude','search.exclude','gitignore','deleted-gitignore']) test(`AUDIT-25 offline ${rule} removal preserves unknown before-image`,async()=>{
    const p=file(),q=file(),storage=file('storage'),ignorePath=file('.gitignore');
    fs.writeFileSync(p,'base');fs.writeFileSync(q,'pre-existing');listedFiles=[Uri.file(p),Uri.file(q)];
    if(rule.includes('gitignore')){fs.writeFileSync(ignorePath,path.basename(q));listedIgnores=[Uri.file(ignorePath)];}
    else vscodeExcludes[rule]={[path.basename(q)]:true};
    tracker.storageUri=Uri.file(storage);tracker.snapshotInitialized=false;await tracker.initializeWorkspaceSnapshots();
    assert.equal(tracker.fileSnapshots.has(q),false);await tracker.dispose();
    if(rule==='deleted-gitignore'){fs.unlinkSync(ignorePath);listedIgnores=[];}else if(rule==='gitignore')fs.writeFileSync(ignorePath,'');else vscodeExcludes={};
    tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');
    assert.equal(tracker.fileSnapshots.has(q),false);assert.ok(pending(q)?.unavailableReason);
    await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');assert.ok(pending(q)?.unavailableReason);
});
test('AUDIT-25 legacy state without scan provenance cannot prove absence',async()=>{
    const p=file(),q=file(),storage=file('storage');seed(p,'base');tracker.storageUri=Uri.file(storage);await tracker.dispose();
    fs.writeFileSync(q,'may predate scan');listedFiles=[Uri.file(q)];tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(tracker.fileSnapshots.has(q),false);assert.ok(pending(q)?.unavailableReason);
});
test('AUDIT-25 opening a genuinely new file after a complete scan cannot accept its bytes',async()=>{
    const p=file(),q=file();fs.writeFileSync(p,'base');listedFiles=[Uri.file(p)];tracker.snapshotInitialized=false;await tracker.initializeWorkspaceSnapshots();
    fs.writeFileSync(q,'new');tracker.onDocumentOpened(document(q));assert.equal(tracker.getOriginalContent(q),'');assert.ok(pending(q));
});
async function withCommentWorkspace(policy, slice, run) {
    const { initializeProject } = require('../out/agentIntegration.js');
    const { validateAndCanonicalizeScope } = require('../out/monitoringScope.js');
    const previousFolders = vscode.workspace.workspaceFolders;
    const previousOwner = vscode.workspace.getWorkspaceFolder;
    const storage = Uri.file(file('comment-policy-storage'));
    await tracker.dispose();
    // Other fixtures use a simulated .git at the shared root. Project setup
    // verifies every enclosing worktree, so give it a separate real directory.
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'difftracker-comment-policy-'));
    try {
        const folders = [{ name: 'outer', uri: Uri.file(project) }];
        fs.writeFileSync(path.join(project, 'chapter.tex'), 'original text');
        if (slice) {
            await initializeProject(project);
            const nested = path.join(project, slice);
            fs.mkdirSync(nested, { recursive: true });
            fs.writeFileSync(path.join(nested, 'notes.md'), 'notes');
            folders.unshift({ name: 'nested', uri: Uri.file(nested) });
        }
        vscode.workspace.workspaceFolders = folders;
        vscode.workspace.getWorkspaceFolder = uri => folders.find(folder =>
            uri.fsPath === folder.uri.fsPath || uri.fsPath.startsWith(folder.uri.fsPath + path.sep));
        tracker = new DiffTracker(storage);
        if (policy === 'legacy') {
            tracker.effectiveMonitoringScope = tracker.createLegacyEffectiveScopeForRoots(tracker.getWorkspaceRoots());
        } else {
            const checked = validateAndCanonicalizeScope({ mode: policy, includes: [], excludes: [] }, tracker.currentWorkspaceRootIdentities());
            assert.equal(checked.ok, true);
            tracker.effectiveMonitoringScope = { kind: 'configured', ...checked.scope };
        }
        const start = async () => {
            assert.ok(tracker.startRecording());
            await waitUntil(() => tracker.getBaselineState() === 'ready', 5000);
            assert.ok(tracker.scanCoverage && tracker.scanCoverage === tracker.ignoreFingerprint);
        };
        await run({ project, storage, start, initializeProject });
    } finally {
        await tracker.dispose();
        vscode.workspace.workspaceFolders = previousFolders;
        vscode.workspace.getWorkspaceFolder = previousOwner;
        removeFixtureDirectorySync(project);
    }
}

for (const policy of ['rules', 'legacy']) {
    for (const kind of ['managed', 'legacy-lock', 'ordinary']) {
        test(`COMMENT-POLICY ${policy} offline additions after ${kind} ignore event`, () =>
            withCommentWorkspace(policy, undefined, async ({ project, storage, start, initializeProject }) => {
                const added = path.join(project, 'offline.txt'), source = path.join(project, 'chapter.tex');
                listedFiles = [Uri.file(source)];
                await start();
                const coverage = tracker.scanCoverage;
                const ignore = kind === 'legacy-lock'
                    ? path.join(project, '.vscode/.difftracker/comments/.C12345678.1.locks/.gitignore')
                    : path.join(project, '.difftracker', '.gitignore');
                if (kind === 'ordinary') {
                    fs.mkdirSync(path.dirname(ignore));
                    fs.writeFileSync(ignore, 'other.txt\n');
                } else {
                    await initializeProject(project);
                    if (kind === 'legacy-lock') {
                        fs.mkdirSync(path.dirname(ignore), { recursive: true });
                        fs.writeFileSync(ignore, '*\n');
                    }
                }
                listedIgnores = [Uri.file(ignore)];
                const revision = tracker.ignoreRefreshVersion;
                emitWatcher('create', Uri.file(ignore));
                await tracker.ignoreRefreshPromise;
                assert.equal(tracker.ignoreFingerprint === coverage, kind !== 'ordinary');
                if (kind === 'ordinary') { assert.ok(tracker.ignoreRefreshVersion > revision); }
                assert.ok(await tracker.flushPendingPersistence());
                await tracker.dispose();
                fs.writeFileSync(added, 'created offline');
                listedFiles = [Uri.file(source), Uri.file(added)];
                tracker = new DiffTracker(storage);
                assert.equal(await tracker.restorePersistedState(), 'restored');
                if (kind === 'ordinary') { assert.match(pending(added)?.unavailableReason ?? '', /unknown/i); }
                else {
                    assert.equal(tracker.getOriginalContent(added), '');
                    assert.equal(tracker.baselineExistingFiles.has(added), false);
                    assert.equal(pending(added)?.currentContent, 'created offline');
                }
            }));
    }
    for (const change of ['managed only', 'pending refresh', 'ordinary refresh', 'changed and restored']) {
        test(`COMMENT-POLICY ${policy} project activation during initial scan: ${change}`, () =>
            withCommentWorkspace(policy, undefined, async ({ project, storage, initializeProject }) => {
                const source = path.join(project, 'chapter.tex'), added = path.join(project, 'offline.txt');
                listedFiles = [Uri.file(source)];
                const read = pause(source, 'read');
                assert.ok(tracker.startRecording());
                await read.entered;
                const fingerprint = tracker.ignoreFingerprint;
                try {
                    await initializeProject(project);
                    const store = path.join(project, '.difftracker');
                    listedIgnores = [Uri.file(path.join(store, '.gitignore'))];
                    if (change === 'ordinary refresh') { await tracker.refreshIgnoreMatchers(); }
                    if (change === 'changed and restored') {
                        vscodeExcludes['files.exclude'] = { 'unrelated.txt': true };
                        emitWatcher('create', Uri.file(store));
                        await tracker.ignoreRefreshPromise;
                        assert.notEqual(tracker.ignoreFingerprint, fingerprint);
                        vscodeExcludes['files.exclude'] = {};
                    }
                    emitWatcher('create', Uri.file(path.join(store, 'comments')));
                    emitWatcher('create', Uri.file(path.join(store, 'manifest.json')));
                    emitWatcher('create', listedIgnores[0]);
                    if (change !== 'pending refresh') { await tracker.ignoreRefreshPromise; }
                    assert.equal(tracker.ignoreFingerprint, fingerprint);
                } finally { read.release(); }
                await waitUntil(() => tracker.getBaselineState() === 'ready', 5000);
                assert.ok(await tracker.flushPendingPersistence());
                await tracker.dispose();
                fs.writeFileSync(added, 'created offline');
                listedFiles.push(Uri.file(added));
                tracker = new DiffTracker(storage);
                assert.equal(await tracker.restorePersistedState(), 'restored');
                if (change === 'managed only' || change === 'pending refresh') {
                    assert.equal(tracker.getOriginalContent(added), '');
                    assert.equal(pending(added)?.currentContent, 'created offline');
                } else {
                    assert.equal(pending(added)?.reviewKind, 'unknown');
                    assert.equal(tracker.getOriginalContent(added), undefined);
                }
            }));
    }

    test(`COMMENT-POLICY ${policy} reloads ordinary ignores when a nested store loses ownership`, () =>
        withCommentWorkspace(policy, '.difftracker', async ({ project, start }) => {
            const nested = path.join(project, '.difftracker');
            const target = Uri.file(path.join(nested, 'comments/C12345678.json'));
            const manifest = Uri.file(path.join(nested, 'manifest.json'));
            const ignore = Uri.file(path.join(nested, '.gitignore'));
            fs.writeFileSync(target.fsPath, 'comment');
            listedIgnores = [ignore];
            await start();
            assert.equal(tracker.isPathIgnored(target), true);
            assert.equal(tracker.testIgnorePath(target.fsPath).ignored, true, 'diagnostics and capture agree');
            fs.writeFileSync(manifest.fsPath, '{}');
            emitWatcher('change', manifest);
            await tracker.ignoreRefreshPromise;
            assert.equal(tracker.isPathIgnored(target), true, 'the existing * rule must now apply');
            fs.writeFileSync(ignore.fsPath, 'other.txt\n');
            emitWatcher('change', ignore);
            await tracker.ignoreRefreshPromise;
            assert.equal(tracker.isPathIgnored(target), false, 'a coincidental directory is not reserved');
            assert.equal(tracker.testIgnorePath(target.fsPath).ignored, false);
        }));
}

test('COMMENT-POLICY one ordinary review across overlapping roots, Recheck and reload', () =>
    withCommentWorkspace('wholeWorkspace', '.vscode/.difftracker/comments', async ({ project, storage, start }) => {
        const { validateAndCanonicalizeScope } = require('../out/monitoringScope.js');
        const folders = vscode.workspace.workspaceFolders;
        const alternate = path.join(path.dirname(project), path.basename(project).toUpperCase());
        const owner = fs.existsSync(alternate) ? alternate : project;
        const legacy = path.join(owner, '.vscode/.difftracker/comments');
        fs.writeFileSync(path.join(project, '.difftracker/comments/C12345678.json'), 'comment');
        const note = path.join(legacy, 'notes.md');
        const fromOuter = path.join(project, '.vscode/.difftracker/comments/notes.md');
        folders.splice(0, 1, { name: 'nested', uri: Uri.file(legacy) },
            { name: 'threads', uri: Uri.file(path.join(owner, '.difftracker/comments')) },
            { name: 'data', uri: Uri.file(path.join(owner, '.difftracker')) });
        await tracker.dispose();
        tracker = new DiffTracker(storage);
        const scope = validateAndCanonicalizeScope({ mode: 'wholeWorkspace', includes: [], excludes: [] },
            tracker.currentWorkspaceRootIdentities());
        assert.ok(scope.ok, JSON.stringify(scope.errors));
        tracker.effectiveMonitoringScope = { kind: 'configured', ...scope.scope };
        await start();
        fs.writeFileSync(fromOuter, 'edited notes');
        const verify = () => {
            assert.equal(tracker.getOriginalContent(fromOuter), 'notes');
            assert.equal(tracker.getOriginalContent(note), 'notes');
            assert.deepEqual([...tracker.fileSnapshots.keys()].filter(f => path.basename(f) === 'notes.md'), [note]);
            assert.deepEqual(tracker.getTrackedChanges().map(c => c.filePath), [note]);
            assert.equal(pending(note)?.currentContent, 'edited notes');
        };
        assert.equal((await tracker.recheckObservationCoverage()).status, 'rechecked');
        verify();
        assert.ok(await tracker.flushPendingPersistence());
        await tracker.dispose();
        tracker = new DiffTracker(storage);
        assert.equal(await tracker.restorePersistedState(), 'restored');
        verify();
    }));

for (const slice of ['.difftracker/comments', '.vscode/.difftracker/comments']) {
    test(`COMMENT-POLICY offline loss of ownership does not prove an addition: ${slice}`, () =>
        withCommentWorkspace('wholeWorkspace', slice, async ({ project, storage, start }) => {
            const target = path.join(project, slice, 'C12345678.json');
            const neighbor = path.join(project, '.vscode/.difftracker/comments/c12345678.json');
            const ordinary = path.join(project, slice.startsWith('.vscode')
                ? slice + '/new.txt' : 'docs/.difftracker/new.txt');
            fs.mkdirSync(path.dirname(ordinary), { recursive: true });
            fs.writeFileSync(target, 'existing discussion');
            const variant = path.join(project, '.DIFFTRACKER', 'new.txt');
            const distinct = !fs.existsSync(path.dirname(variant));
            if (distinct) { fs.mkdirSync(path.dirname(variant)); }
            const before = path.join(project, slice, 'C11223344.json');
            const renamed = path.join(project, slice, 'C11223344.JSON');
            if (!distinct) { fs.writeFileSync(before, 'older discussion'); }
            await start();
            assert.equal(tracker.getOriginalContent(target), undefined);
            assert.ok(await tracker.flushPendingPersistence());
            await tracker.dispose();
            fs.writeFileSync(path.join(project, '.difftracker/manifest.json'), '{}');
            fs.writeFileSync(ordinary, 'new file');
            if (distinct) {
                fs.writeFileSync(variant, 'new file in a distinct directory');
                fs.mkdirSync(path.dirname(neighbor), { recursive: true });
                fs.writeFileSync(neighbor, 'new file with a distinct spelling');
            } else {
                fs.renameSync(before, renamed);
            }
            tracker = new DiffTracker(storage);
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.equal(tracker.getOriginalContent(ordinary), '');
            assert.equal(pending(ordinary)?.currentContent, 'new file');
            if (distinct) {
                assert.equal(tracker.getOriginalContent(variant), '');
                assert.equal(pending(variant)?.currentContent, 'new file in a distinct directory');
                assert.equal(tracker.getOriginalContent(neighbor), '');
                assert.equal(pending(neighbor)?.currentContent, 'new file with a distinct spelling');
            } else {
                assert.equal(pending(renamed)?.reviewKind, 'unknown');
                assert.equal((await tracker.revertBlock(renamed, 0)).status, 'conflict');
                assert.equal(disk(renamed), 'older discussion');
            }
            assert.equal(tracker.isPathIgnored(Uri.file(target)), false);
            assert.equal(pending(target)?.reviewKind, 'unknown');
            assert.equal(tracker.getOriginalContent(target), undefined);
            assert.equal((await tracker.revertBlock(target, 0)).status, 'conflict');
            assert.equal(disk(target), 'existing discussion');
            const created = path.join(project, slice, 'C87654321.json');
            fs.writeFileSync(created, 'observed new file');
            emitWatcher('create', Uri.file(created));
            await waitUntil(() => pending(created)?.currentContent === 'observed new file', 5000);
            assert.equal(tracker.getOriginalContent(created), '', 'a live creation proves its own absence');
        }));
}

test('AUDIT-25 unreadable ignore rules cannot establish complete scan coverage',async()=>{
    const p=file(),ignorePath=file('.gitignore');fs.writeFileSync(p,'base');fs.writeFileSync(ignorePath,'*.m');
    listedFiles=[Uri.file(p)];listedIgnores=[Uri.file(ignorePath)];tracker.snapshotInitialized=false;tracker.baselineBuilding=true;
    faults.set(ignorePath,{read:error('EACCES')});await assert.rejects(tracker.initializeWorkspaceSnapshots());
    assert.equal(tracker.scanCoverage,undefined);assert.equal(tracker.getBaselineState(),'building');
});
test('AUDIT-25 earlier ignore refresh cannot replace later rules',async()=>{
    const p=file();seed(p,'base','changed');await scan(p);await tracker.refreshIgnoreMatchers();
    watchExclude=[path.basename(p)];const gate=pause(root,'ignoreScan'),first=tracker.refreshIgnoreMatchers();await gate.entered;
    watchExclude=[];await tracker.refreshIgnoreMatchers();gate.release();await first;
    assert.equal(tracker.isPathIgnored(Uri.file(p)),false);assert.equal(pending(p)?.currentContent,'changed');
});
test('AUDIT-25 changing rules during a scan cannot certify offline absence',async()=>{
    const p=file();fs.writeFileSync(p,'base');listedFiles=[Uri.file(p)];tracker.snapshotInitialized=false;tracker.baselineBuilding=true;
    const gate=pause(p,'read'),scanning=tracker.initializeWorkspaceSnapshots();await gate.entered;
    watchExclude=['old-rule'];await tracker.refreshIgnoreMatchers();watchExclude=[];await tracker.refreshIgnoreMatchers();
    gate.release();await scanning;assert.equal(tracker.scanCoverage,undefined);
});
test('AUDIT-25 live gitignore edits rediscover newly included files',async()=>{
    const p=file(),q=file();fs.writeFileSync(p,'base');fs.writeFileSync(q,'previously ignored');
    const original=path.join(root,'.gitignore');fs.writeFileSync(original,path.basename(q));listedIgnores=[Uri.file(original)];listedFiles=[Uri.file(p),Uri.file(q)];
    tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');assert.equal(tracker.fileSnapshots.has(q),false);
    fs.writeFileSync(original,'');emitWatcher('change',Uri.file(original));await waitUntil(()=>!!pending(q)?.unavailableReason);
    assert.equal(tracker.fileSnapshots.has(q),false);fs.unlinkSync(original);
});
test('AUDIT-25 directory-only create notification discovers nested ignore rules',async()=>{
    tracker.snapshotInitialized=false;await tracker.initializeWorkspaceSnapshots();assert.ok(tracker.scanCoverage);
    const dir=file('directory'),p=path.join(dir,'existing.txt'),ignorePath=path.join(dir,'.gitignore');fs.mkdirSync(dir);fs.writeFileSync(p,'existing');fs.writeFileSync(ignorePath,'existing.txt\n');
    listedIgnores=[Uri.file(ignorePath)];listedFiles=[Uri.file(p),Uri.file(ignorePath)];
    await tracker.onExternalFileCreated(Uri.file(dir));
    assert.equal(tracker.isPathIgnored(Uri.file(p)),true);assert.equal(tracker.scanCoverage,undefined);assert.equal(pending(p),undefined);assert.equal(pending(dir),undefined);
});
for(const partial of [false,true]) test(`AUDIT-25 bounded history commits only when Revert mutates (partial=${partial})`,async()=>{
    const p=file(),q=file(),storage=file('storage');seed(p,'base','changed');seed(q,'base','changed');await scan(p);await scan(q);
    const item=tracker.createFileRevertItem(p);tracker.revertHistory=Array.from({length:10},(_,i)=>({id:`old-${i}`,createdAt:new Date().toISOString(),items:[{...item}]}));tracker.storageUri=Uri.file(storage);
    faults.set(p,{apply:false});if(!partial)faults.set(q,{apply:false});const result=await tracker.revertAllChanges();assert.equal(result.succeeded,partial?1:0);
    assert.equal(tracker.revertHistory.length,10);assert.equal(tracker.revertHistory[0].id,partial?'old-1':'old-0');
    if(partial)assert.deepEqual(tracker.revertHistory.at(-1).items.map(i=>i.filePath),[q]);
    const history=JSON.stringify(tracker.revertHistory);await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(JSON.stringify(tracker.revertHistory),history);
});
for(const restoring of [false,true]) for(const transient of ['removed','permission']) test(`IGNORE-RETRY ${transient} during ${restoring?'restore':'initial scan'} rediscovers complete rules`,async()=>{
    const p=file(),q=file(),ignorePath=path.join(root,'.gitignore'),storage=file('storage');fs.writeFileSync(p,'known');fs.writeFileSync(q,'previously ignored');fs.writeFileSync(ignorePath,path.basename(q));
    listedFiles=[Uri.file(p),Uri.file(q)];listedIgnores=[Uri.file(ignorePath)];tracker.storageUri=Uri.file(storage);tracker.snapshotInitialized=false;
    if(restoring){await tracker.initializeWorkspaceSnapshots();await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));}
    const read=vscode.workspace.fs.readFile;let attempts=0;
    vscode.workspace.fs.readFile=async uri=>{if(uri.fsPath===ignorePath&&attempts++===0){if(transient==='removed'){fs.unlinkSync(ignorePath);listedIgnores=[];}throw error(transient==='removed'?'FileNotFound':'NoPermissions');}return read(uri);};
    try {
        if(restoring)assert.equal(await tracker.restorePersistedState(),'restored');else await tracker.initializeWorkspaceSnapshots();
        assert.equal(tracker.getBaselineState(),'ready');
        if(transient==='permission'){assert.equal(attempts,2);assert.equal(tracker.isPathIgnored(Uri.file(q)),true);assert.equal(pending(q),undefined);}
        else if(restoring){assert.equal(tracker.getOriginalContent(q),undefined);assert.ok(pending(q)?.unavailableReason);}
        else assert.equal(tracker.getOriginalContent(q),'previously ignored');
        const fingerprint=tracker.ignoreFingerprint;await tracker.refreshIgnoreMatchers();assert.equal(tracker.ignoreFingerprint,fingerprint,'Failed attempt evidence must not contaminate the fingerprint');
    }finally{vscode.workspace.fs.readFile=read;fs.rmSync(ignorePath,{force:true});}
});
test('IGNORE-RETRY info exclude disappearing after exists check is rediscovered',async()=>{
    const p=file(),exclude=path.join(root,'.git','info','exclude');fs.mkdirSync(path.dirname(exclude),{recursive:true});fs.writeFileSync(exclude,'*.ignored');fs.writeFileSync(p,'known');listedFiles=[Uri.file(p)];tracker.snapshotInitialized=false;
    const read=fs.readFileSync;let failed=false;fs.readFileSync=function(filePath,...args){if(filePath===exclude&&!failed){failed=true;fs.unlinkSync(exclude);throw error('ENOENT');}return read.call(this,filePath,...args);};
    try{await tracker.initializeWorkspaceSnapshots();assert.equal(failed,true);assert.equal(tracker.getBaselineState(),'ready');assert.equal(tracker.getOriginalContent(p),'known');const fingerprint=tracker.ignoreFingerprint;await tracker.refreshIgnoreMatchers();assert.equal(tracker.ignoreFingerprint,fingerprint);}
    finally {
        fs.readFileSync = read;
        removeFixtureDirectorySync(path.join(root,'.git'));
    }
});
for(const setting of ['files.exclude','files.watcherExclude','search.exclude']) test(`ROUND26 folder-scoped ${setting} excludes only its own workspace root`,async()=>{
    const a=file('root-a'),b=file('root-b');fs.mkdirSync(a);fs.mkdirSync(b);const pa=path.join(a,'generated.txt'),pb=path.join(b,'generated.txt');fs.writeFileSync(pa,'generated');fs.writeFileSync(pb,'source');
    const folders=vscode.workspace.workspaceFolders,configuration=vscode.workspace.getConfiguration,folderFor=vscode.workspace.getWorkspaceFolder;
    vscode.workspace.workspaceFolders=[a,b].map(p=>({uri:Uri.file(p),name:path.basename(p)}));
    vscode.workspace.getWorkspaceFolder=uri=>vscode.workspace.workspaceFolders.find(f=>uri.fsPath.startsWith(f.uri.fsPath+path.sep));
    vscode.workspace.getConfiguration=(section,resource)=>({get:(key,fallback)=>!section&&key===setting&&resource?.fsPath===a?{'generated.txt':true}:fallback});
    listedFiles=[Uri.file(pa),Uri.file(pb)];
    try {tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');assert.equal(tracker.getOriginalContent(pa),undefined);assert.equal(tracker.getOriginalContent(pb),'source');fs.writeFileSync(pa,'changed');fs.writeFileSync(pb,'changed');emitWatcher('change',Uri.file(pa));emitWatcher('change',Uri.file(pb));await waitUntil(()=>!!pending(pb));assert.equal(pending(pa),undefined);}
    finally{vscode.workspace.workspaceFolders=folders;vscode.workspace.getConfiguration=configuration;vscode.workspace.getWorkspaceFolder=folderFor;}
});
for(const scopeName of ['sub[1]','#scope','!scope']) test(`ROUND26 nested ignore semantics agree with Git (${scopeName})`,async()=>{
    const dir=file('git-oracle'),sub=path.join(dir,scopeName);fs.mkdirSync(sub,{recursive:true});
    const top=path.join(dir,'.gitignore'),nested=path.join(sub,'.gitignore');
    fs.writeFileSync(top,'*.tmp\n');fs.writeFileSync(nested,'   \n*.log\n!keep.log\n/root.txt\ncache/\nlocal/file.txt\n\\#secret\n\\!secret\n leading.txt\n');
    assert.equal(spawnSync('git',['init','-q',dir]).status,0);
    const names=['a.log','deep/a.log','deep/keep.log','root.txt','deep/root.txt','cache/a.txt','deep/cache/a.txt','local/file.txt','deep/local/file.txt','#secret','deep/!secret',' leading.txt','normal.txt','deep/a.tmp'];
    const files=names.map(name=>path.join(sub,name));for(const p of files){fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,'content');}
    const folders=vscode.workspace.workspaceFolders,folderFor=vscode.workspace.getWorkspaceFolder;vscode.workspace.workspaceFolders=[{uri:Uri.file(dir),name:'oracle'}];vscode.workspace.getWorkspaceFolder=uri=>uri.fsPath.startsWith(dir+path.sep)?vscode.workspace.workspaceFolders[0]:undefined;
    listedIgnores=[Uri.file(top),Uri.file(nested)];listedFiles=files.map(Uri.file);
    try{tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');for(const p of files){const result=spawnSync('git',['check-ignore','--no-index','-q','--',path.relative(dir,p)],{cwd:dir});assert.ok(result.status===0||result.status===1);assert.equal(tracker.testIgnorePath(p).ignored,result.status===0,path.relative(dir,p));assert.equal(tracker.getOriginalContent(p),result.status===0?undefined:'content',path.relative(dir,p));}}
    finally{vscode.workspace.workspaceFolders=folders;vscode.workspace.getWorkspaceFolder=folderFor;}
});
test('S4-A populated Whole Workspace creation stops at remaining text-snapshot capacity',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('s4a-created-capacity-workspace');
    fs.mkdirSync(workspaceRoot,{recursive:true});
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    const folder={uri:Uri.file(workspaceRoot),name:'created-capacity'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative===''||(
            relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
        ) ? folder : undefined;
    };
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;tracker.baselineBuilding=false;
        tracker.maxPersistedSnapshots=1;
        const probe=path.join(workspaceRoot,'ProbeName');
        tracker.fileSnapshots.set(probe,'probe');
        tracker.baselineExistingFiles.add(probe);
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        tracker.effectiveMonitoringScope=scope;
        await tracker.refreshIgnoreMatchers();

        const dir=path.join(workspaceRoot,'copied');
        const child=path.join(dir,'child.txt');
        fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(child,'new');
        await tracker.onExternalFileCreated(Uri.file(dir));
        assert.equal(tracker.fileSnapshots.has(child),false,
            'a populated create must not consume unused opaque/unresolved slots when text capacity is full');
        assert.equal(pending(child),undefined);
        assert.match(subtreeGap(dir)?.reason??'',/could not be scanned|coverage/i);
    } finally {
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('ROUND26 populated directory notification records every included descendant without rule changes',async()=>{
    const storage=file('storage');tracker.storageUri=Uri.file(storage);tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');
    const dir=file('copied'),a=path.join(dir,'a.txt'),b=path.join(dir,'deep','empty.txt');fs.mkdirSync(path.dirname(b),{recursive:true});fs.writeFileSync(a,'copied');fs.writeFileSync(b,'');listedFiles=[Uri.file(a),Uri.file(b)];
    emitWatcher('create',Uri.file(dir));await waitUntil(()=>!!pending(a)&&!!pending(b));
    assert.equal(tracker.getOriginalContent(a),'');assert.equal(tracker.getOriginalContent(b),'');assert.equal(pending(a).unavailableReason,undefined);assert.equal(pending(b).unavailableReason,undefined);assert.equal(pending(dir),undefined);
    await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));assert.equal(await tracker.restorePersistedState(),'restored');assert.ok(pending(a));assert.ok(pending(b));assert.equal(tracker.getOriginalContent(a),'');
});
for(const rulesChanged of [false,true]) test(`ROUND26 copied directory preserves known and unknown baselines and filters descendants (rules=${rulesChanged})`,async()=>{
    const dir=file('copy'),a=path.join(dir,'a.txt'),b=path.join(dir,'deep','b.txt'),ignored=path.join(dir,'deep','skip.log'),old=path.join(dir,'old.txt'),unknown=path.join(dir,'unknown.txt');
    tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');fs.mkdirSync(path.dirname(b),{recursive:true});for(const p of [a,b,ignored,old,unknown])fs.writeFileSync(p,'new');
    tracker.fileSnapshots.set(old,'old');tracker.baselineExistingFiles.add(old);tracker.recordUnresolvedBaseline(unknown,'unknown before copy');
    const rule=path.join(dir,'.gitignore');if(rulesChanged){fs.writeFileSync(rule,'*.log');listedIgnores=[Uri.file(rule)];}else{watchExclude=['**/*.log'];await tracker.refreshIgnoreMatchers();}
    listedFiles=[a,b,ignored,old,unknown].map(Uri.file);await tracker.onExternalFileCreated(Uri.file(dir));
    for(const p of [a,b]){assert.equal(tracker.getOriginalContent(p),'');assert.equal(pending(p)?.currentContent,'new');assert.equal(pending(p)?.unavailableReason,undefined);}
    assert.equal(pending(ignored),undefined);assert.equal(tracker.getOriginalContent(old),'old');assert.ok(pending(unknown)?.unavailableReason);assert.equal(tracker.getOriginalContent(unknown),undefined);assert.equal(pending(dir),undefined);
});
for(const lifecycle of ['stop','restart','dispose']) test(`ROUND26 ${lifecycle} cancels a pending directory enumeration`,async()=>{
    tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');const dir=file('cancel-dir'),p=path.join(dir,'a.txt');fs.mkdirSync(dir);fs.writeFileSync(p,'late');
    const find=vscode.workspace.findFiles,gate=pause(dir,'directoryScan');vscode.workspace.findFiles=async pattern=>{if(pattern.base===dir){await boundary(dir,'directoryScan');return [Uri.file(p)];}return find(pattern);};
    try{const work=tracker.onExternalFileCreated(Uri.file(dir));await gate.entered;if(lifecycle==='dispose')await tracker.dispose();else{tracker.stopRecording();if(lifecycle==='restart'){tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');}}const state=JSON.stringify(tracker.buildPersistedState());gate.release();await work;assert.equal(JSON.stringify(tracker.buildPersistedState()),state);assert.equal(pending(p),undefined);}
    finally{gate.release();vscode.workspace.findFiles=find;}
});
test('ROUND26 directory event observed during scan remains unknown after scan completion',async()=>{
    const p=file(),dir=file('scan-dir'),child=path.join(dir,'child.txt');fs.writeFileSync(p,'base');listedFiles=[Uri.file(p)];const scanning=pause(p,'read');tracker.startRecording();await scanning.entered;
    fs.mkdirSync(dir);fs.writeFileSync(child,'during scan');const stat=pause(dir,'stat');const event=tracker.onExternalFileCreated(Uri.file(dir));await stat.entered;listedFiles=[Uri.file(p),Uri.file(child)];scanning.release();await waitUntil(()=>tracker.getBaselineState()==='ready');stat.release();await event;
    assert.equal(tracker.getOriginalContent(child),undefined);assert.ok(pending(child)?.unavailableReason);assert.equal(tracker.getOriginalContent(p),'base');
});
test('ROUND26 directory scan failure is visible and never accepts its children',async()=>{
    tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');const dir=file('failed-dir');fs.mkdirSync(dir);const find=vscode.workspace.findFiles;vscode.workspace.findFiles=async pattern=>{if(pattern.base===dir)throw error('EACCES');return find(pattern);};
    try{await tracker.onExternalFileCreated(Uri.file(dir));assert.equal(pending(dir),undefined);assert.equal(tracker.getOriginalContent(dir),undefined);assert.match(subtreeGap(dir)?.reason??'',/could not be scanned/i);assert.equal(succeeded(await tracker.keepAllChangesInFile(dir)),false);assert.equal(succeeded(await tracker.revertFile(dir)),false);}finally{vscode.workspace.findFiles=find;}
});
test('ROUND26 overlapping ignore refresh retains directory creation evidence before stat completes',async()=>{
    tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');const dir=file('racing-dir'),p=path.join(dir,'child.txt'),rule=path.join(dir,'.gitignore');fs.mkdirSync(dir);fs.writeFileSync(p,'new');fs.writeFileSync(rule,'*.log');listedFiles=[Uri.file(p)];listedIgnores=[Uri.file(rule)];
    const gate=pause(dir,'stat'),event=tracker.onExternalFileCreated(Uri.file(dir));await gate.entered;await tracker.refreshIgnoreMatchers();gate.release();await event;assert.equal(tracker.getOriginalContent(p),'');assert.equal(pending(p)?.unavailableReason,undefined);assert.equal(pending(p)?.currentContent,'new');
});
test('ROUND26 repository info excludes have lower precedence than nested rules',async()=>{
    const dir=file('precedence'),sub=path.join(dir,'sub');fs.mkdirSync(sub,{recursive:true});assert.equal(spawnSync('git',['init','-q',dir]).status,0);const info=path.join(dir,'.git','info','exclude'),rule=path.join(sub,'.gitignore'),p=path.join(sub,'keep.cfg');fs.writeFileSync(info,'*.cfg\n');fs.writeFileSync(rule,'!keep.cfg\n');fs.writeFileSync(p,'source');
    const folders=vscode.workspace.workspaceFolders;vscode.workspace.workspaceFolders=[{uri:Uri.file(dir),name:'repository'}];const folderFor=vscode.workspace.getWorkspaceFolder;vscode.workspace.getWorkspaceFolder=uri=>uri.fsPath.startsWith(dir+path.sep)?vscode.workspace.workspaceFolders[0]:undefined;
    listedIgnores=[Uri.file(rule)];listedFiles=[Uri.file(p)];try{tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');assert.equal(spawnSync('git',['check-ignore','--no-index','-q','--','sub/keep.cfg'],{cwd:dir}).status,1);assert.equal(tracker.getOriginalContent(p),'source');}finally{vscode.workspace.workspaceFolders=folders;vscode.workspace.getWorkspaceFolder=folderFor;}
});
test('ROUND26 imported descendants remain watched after Keep and Stop/restart',async()=>{
    tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');const dir=file('watched-import'),p=path.join(dir,'deep','child.txt');fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,'new');listedFiles=[Uri.file(p)];await tracker.onExternalFileCreated(Uri.file(dir));assert.equal((await tracker.keepAllChangesInFile(p)).status,'success');
    const notify=()=>{for(const watcher of nativeDirectoryWatchers){if(watcher.active&&watcher.directory===path.dirname(p))watcher.listener('change',path.basename(p));}};
    fs.writeFileSync(p,'after Keep');if(!process.env.DT_REAL_DIRECTORY_WATCH)notify();await waitUntil(()=>pending(p)?.currentContent==='after Keep');assert.equal((await tracker.keepAllChangesInFile(p)).status,'success');
    tracker.stopRecording();assert.equal(nativeDirectoryWatchers.filter(w=>w.active).length,0);tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');fs.writeFileSync(p,'after restart');if(!process.env.DT_REAL_DIRECTORY_WATCH)notify();await waitUntil(()=>pending(p)?.currentContent==='after restart');
    fs.rmSync(dir,{recursive:true});await tracker.onExternalFileDeleted(Uri.file(dir));assert.equal(nativeDirectoryWatchers.filter(w=>w.active).length,0);assert.equal(pending(p)?.isDeleted,true);
});

for(const existed of [false,true]) test(`ROUND27 directory replacement respects baseline existence (${existed})`,async()=>{
    const dir=file('replacement'),p=path.join(dir,'child.txt');seed(dir,'','',existed);await scan(dir);fs.unlinkSync(dir);fs.mkdirSync(dir);fs.writeFileSync(p,'new');listedFiles=[Uri.file(p)];
    await tracker.onExternalFileCreated(Uri.file(dir));
    if(existed){assert.ok(pending(dir)?.unavailableReason);assert.equal(pending(p),undefined);}
    else{assert.equal(pending(dir),undefined);assert.equal(pending(p)?.currentContent,'new');assert.equal(pending(p)?.unavailableReason,undefined);assert.equal(tracker.getOriginalContent(p),'');}
});
for(const ignoredOnly of [false,true]) test(`ROUND27 imported empty or ignored-only subdirectory receives later files (${ignoredOnly})`,async()=>{
    watchExclude=['**/*.log','**/excluded/'];await tracker.refreshIgnoreMatchers();
    const dir=file('empty-import'),sub=path.join(dir,'deep','empty'),excluded=path.join(dir,'excluded');fs.mkdirSync(sub,{recursive:true});fs.mkdirSync(excluded);
    if(ignoredOnly)fs.writeFileSync(path.join(sub,'skip.log'),'ignored');listedFiles=[];
    await tracker.onExternalFileCreated(Uri.file(dir));
    const p=path.join(sub,'later.txt');fs.writeFileSync(p,'later');
    if(!process.env.DT_REAL_DIRECTORY_WATCH)for(const w of nativeDirectoryWatchers)if(w.active&&w.directory===sub)w.listener('rename','later.txt');
    await waitUntil(()=>pending(p)?.currentContent==='later');assert.equal(pending(p)?.unavailableReason,undefined);
    assert.equal(nativeDirectoryWatchers.some(w=>w.active&&w.directory===excluded),false);
});
for(const block of [false,true]) for(const failure of ['write','git']) for(const change of ['external','unnotified','buffer','deleted','equal-candidate']) test(`ROUND27 Keep rollback refreshes ${change} after ${failure} (block=${block})`,async()=>{
    const p=file();seed(p,'base\n','reviewed\n');await scan(p);
    const context={repoRoot:root,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};tracker.setBaselineGitContexts([context]);
    const storage=file('storage');tracker.storageUri=Uri.file(storage);await tracker.flushPendingPersistence();
    const temp=path.join(storage,'session-state.tmp.json'),gate=pause(temp,'write');
    const op=block?tracker.keepBlock(p,tracker.getChangeBlocks(p)[0].blockId):tracker.keepAllChangesInFile(p);await gate.entered;
    if(change==='buffer'){const doc=document(p);doc.text='latest buffer\n';doc.isDirty=true;doc.version++;tracker.updateTrackedDiff(p,doc.text);}
    else{if(change==='deleted')fs.unlinkSync(p);else fs.writeFileSync(p,change==='equal-candidate'?'reviewed\n':'latest disk\n');if(change!=='unnotified')await scan(p);}
    if(failure==='git')tracker.observeGitContext({...context,headName:'other'});
    // The write boundary has already passed its fault check; fail the following rename.
    else faults.set(temp,{rename:error('NoPermissions')});
    gate.release();assert.equal(succeeded(await op),false);faults.clear();assert.equal(tracker.getOriginalContent(p),'base\n');
    assert.equal(pending(p)?.currentContent,change==='buffer'?'latest buffer\n':change==='deleted'?'':change==='equal-candidate'?'reviewed\n':'latest disk\n');
    if(change==='deleted')assert.equal(pending(p)?.isDeleted,true);
    if(failure==='git')assert.ok(tracker.getGitPauseReason(p));
});


for(const failure of ['limit','quota','read']) test(`ROUND27 watcher ${failure} cleans partial coverage and still discovers files`,async()=>{
    const existing=file('watched-existing');fs.mkdirSync(existing);tracker.watchImportedDirectory(existing,tracker.sessionEpoch);
    const dir=file('watch-limit'),child=path.join(dir,'deep'),p=path.join(child,'file.txt');fs.mkdirSync(child,{recursive:true});fs.writeFileSync(p,'imported');listedFiles=[Uri.file(p)];
    const originalWatch=fs.watch,originalOpen=fs.promises.opendir;
    let failWatchRead=true;
    if(failure==='limit')tracker.maxImportedDirectoryWatchers=2;
    if(failure==='quota')fs.watch=(directory,...args)=>{if(directory===child)throw error('ENOSPC');return originalWatch(directory,...args);};
    if(failure==='read')fs.promises.opendir=async(directory,...args)=>{
        if(directory===child&&failWatchRead){failWatchRead=false;throw error('EACCES');}
        return originalOpen(directory,...args);
    };
    try{
        for(let attempt=0;attempt<2;attempt++){
            failWatchRead=true;
            await tracker.onExternalFileCreated(Uri.file(dir));
            assert.equal(pending(p)?.currentContent,'imported');assert.equal(pending(p)?.unavailableReason,undefined);
            assert.equal(pending(dir),undefined);
            assert.match(subtreeGap(dir)?.reason??'',/watch coverage is incomplete/);
            assert.deepEqual(nativeDirectoryWatchers.filter(w=>w.active).map(w=>w.directory),[existing]);
        }
    }finally{fs.watch=originalWatch;fs.promises.opendir=originalOpen;}
});


for(const source of ['setting','gitignore']) test(`ROUND27 ${source} changes reclaim imported watch capacity across restart`,async()=>{
    tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');tracker.maxImportedDirectoryWatchers=2;
    const dir=file('reclaim'),sub=path.join(dir,'deep');fs.mkdirSync(sub,{recursive:true});await tracker.onExternalFileCreated(Uri.file(dir));assert.equal(nativeDirectoryWatchers.filter(w=>w.active).length,2);
    if(source==='setting')watchExclude=[path.basename(dir)+'/'];else{const rule=file('.gitignore');fs.writeFileSync(rule,path.basename(dir)+'/');listedIgnores=[Uri.file(rule)];}
    await tracker.refreshIgnoreMatchers();assert.equal(nativeDirectoryWatchers.filter(w=>w.active).length,0);
    tracker.stopRecording();tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');assert.equal(nativeDirectoryWatchers.filter(w=>w.active).length,0);
    const next=file('next-import'),p=path.join(next,'later.txt');fs.mkdirSync(next);fs.writeFileSync(p,'new');listedFiles=[Uri.file(p)];await tracker.onExternalFileCreated(Uri.file(next));assert.equal(pending(next),undefined);assert.equal(pending(p)?.currentContent,'new');
});
for(const restore of [false,true]) test(`ROUND27 deleting a failed-watch tree clears its persisted marker (restore=${restore})`,async()=>{
    const storage=file('storage');tracker.storageUri=Uri.file(storage);tracker.maxImportedDirectoryWatchers=0;
    const dir=file('failed-watch-delete'),p=path.join(dir,'child.txt');fs.mkdirSync(dir);fs.writeFileSync(p,'new');listedFiles=[Uri.file(p)];await tracker.onExternalFileCreated(Uri.file(dir));assert.equal(pending(dir),undefined);assert.ok(subtreeGap(dir));
    if(restore){
        await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));
        assert.equal(await tracker.restorePersistedState(),'restored');
        assert.equal(subtreeGap(dir),undefined,
            'fresh direct watch plus successful restore scan must retire the persisted coverage gap');
        assert.equal(pending(dir),undefined);
    }
    fs.rmSync(dir,{recursive:true});await tracker.onExternalFileDeleted(Uri.file(dir));assert.equal(subtreeGap(dir),undefined);assert.equal(pending(dir),undefined);assert.equal(pending(p),undefined);assert.equal(tracker.unresolvedBaselineFiles.has(dir),false);
    await tracker.flushPendingPersistence();await tracker.dispose();tracker=new DiffTracker(Uri.file(storage));listedFiles=[];assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(subtreeGap(dir),undefined);assert.equal(pending(dir),undefined);assert.equal(pending(p),undefined);
});


for(const uncertainty of ['scan','older']) test(`ROUND27 failed directory coverage preserves ${uncertainty} uncertainty as a subtree diagnostic`,async()=>{
    const dir=file('unknown-watch');fs.mkdirSync(dir);tracker.maxImportedDirectoryWatchers=0;
    if(uncertainty==='scan')tracker.snapshotInitialized=false;else tracker.recordUnresolvedBaseline(dir,'pre-existing unknown path');
    await tracker.onExternalFileCreated(Uri.file(dir));assert.equal(tracker.getOriginalContent(dir),undefined);assert.equal(pending(dir),undefined);assert.ok(subtreeGap(dir));
    fs.rmSync(dir,{recursive:true});await tracker.onExternalFileDeleted(Uri.file(dir));assert.equal(subtreeGap(dir),undefined);assert.equal(pending(dir),undefined);assert.equal(tracker.getOriginalContent(dir),undefined);
});


for(const source of ['setting','gitignore']) test(`ROUND27 unignoring ${source} reinstalls coverage including newly nested directories`,async()=>{
    tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');const dir=file('unignore'),sub=path.join(dir,'deep'),p=path.join(sub,'known.txt');fs.mkdirSync(sub,{recursive:true});fs.writeFileSync(p,'base');listedFiles=[Uri.file(p)];await tracker.onExternalFileCreated(Uri.file(dir));assert.equal((await tracker.keepAllChangesInFile(p)).status,'success');
    const rule=file('.gitignore');if(source==='setting')watchExclude=[path.basename(dir)+'/'];else{fs.writeFileSync(rule,path.basename(dir)+'/');listedIgnores=[Uri.file(rule)];}
    await tracker.refreshIgnoreMatchers();assert.equal(nativeDirectoryWatchers.filter(w=>w.active).length,0);
    const nested=path.join(sub,'created-while-ignored');fs.mkdirSync(nested);
    if(source==='setting')watchExclude=[];else fs.writeFileSync(rule,'');await tracker.refreshIgnoreMatchers();
    fs.writeFileSync(p,'after unignore');if(!process.env.DT_REAL_DIRECTORY_WATCH)for(const w of nativeDirectoryWatchers)if(w.active&&w.directory===sub)w.listener('change','known.txt');
    await waitUntil(()=>pending(p)?.currentContent==='after unignore');assert.equal(tracker.getOriginalContent(p),'base');
    const q=path.join(nested,'new.txt');fs.writeFileSync(q,'new');if(!process.env.DT_REAL_DIRECTORY_WATCH)for(const w of nativeDirectoryWatchers)if(w.active&&w.directory===nested)w.listener('rename','new.txt');await waitUntil(()=>pending(q)?.currentContent==='new');
});
for(const restore of [false,true]) for(const kind of ['error','unnamed']) test(`ROUND27 asynchronous watcher ${kind} records deletable absence (restore=${restore})`,async()=>{
    tracker.storageUri=Uri.file(file('storage'));const storage=tracker.storageUri;const dir=file('async-watch'),sub=path.join(dir,'deep');fs.mkdirSync(sub,{recursive:true});await tracker.onExternalFileCreated(Uri.file(dir));
    const watcher=nativeDirectoryWatchers.find(w=>w.active&&w.directory===sub);assert.ok(watcher);if(kind==='error')watcher.error(error('ENOSPC'));else watcher.listener('rename',null);
    await waitUntil(()=>!!subtreeGap(sub));assert.equal(tracker.getOriginalContent(sub),undefined);assert.equal(pending(sub),undefined);
    if(restore){
        await tracker.dispose();tracker=new DiffTracker(storage);
        assert.equal(await tracker.restorePersistedState(),'restored');
        assert.equal(subtreeGap(sub),undefined,
            'a recovered direct watch plus successful restore scan must retire the persisted asynchronous watcher gap');
        assert.equal(pending(sub),undefined);
    }
    fs.rmSync(dir,{recursive:true});await tracker.onExternalFileDeleted(Uri.file(dir));assert.equal(subtreeGap(sub),undefined);assert.equal(pending(sub),undefined);assert.equal(tracker.unresolvedBaselineFiles.has(sub),false);
});


test('ROUND27 failed watch resume retains discovery for a later successful retry',async()=>{
    const dir=file('retry-unignore'),sub=path.join(dir,'deep');fs.mkdirSync(sub,{recursive:true});await tracker.onExternalFileCreated(Uri.file(dir));watchExclude=[path.basename(dir)+'/'];await tracker.refreshIgnoreMatchers();
    tracker.maxImportedDirectoryWatchers=1;watchExclude=[];await tracker.refreshIgnoreMatchers();assert.ok(tracker.importedDirectoryWatchers.has(dir));assert.ok(nativeDirectoryWatchers.filter(w=>w.active).length<=1);
    tracker.maxImportedDirectoryWatchers=2;await tracker.refreshIgnoreMatchers();for(const p of [dir,sub])assert.ok(nativeDirectoryWatchers.some(w=>w.active&&w.directory===p));
});
test('ROUND27 asynchronous failure during scan never certifies absence',async()=>{
    tracker.snapshotInitialized=false;const dir=file('scan-async');fs.mkdirSync(dir);await tracker.onExternalFileCreated(Uri.file(dir));const watcher=nativeDirectoryWatchers.find(w=>w.active&&w.directory===dir);watcher.error(error('ENOSPC'));
    await waitUntil(()=>!!subtreeGap(dir));assert.equal(tracker.getOriginalContent(dir),undefined);assert.equal(pending(dir),undefined);
});


for(const failScan of [false,true]) test(`ROUND27 same-fingerprint watch retry reconciles gap and clears durable marker (scanRetry=${failScan})`,async()=>{
    tracker.storageUri=Uri.file(file('storage'));const storage=tracker.storageUri;tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');
    const dir=file('gap'),sub=path.join(dir,'deep'),p=path.join(sub,'known.txt'),deleted=path.join(sub,'deleted.txt');fs.mkdirSync(sub,{recursive:true});for(const f of [p,deleted])fs.writeFileSync(f,'base');listedFiles=[p,deleted].map(Uri.file);await tracker.onExternalFileCreated(Uri.file(dir));for(const f of [p,deleted])assert.equal((await tracker.keepAllChangesInFile(f)).status,'success');
    watchExclude=[path.basename(dir)+'/'];await tracker.refreshIgnoreMatchers();watchExclude=[];tracker.maxImportedDirectoryWatchers=0;await tracker.refreshIgnoreMatchers();assert.ok(subtreeGap(dir));assert.equal(pending(dir),undefined);
    fs.writeFileSync(p,'gap edit');fs.unlinkSync(deleted);const q=path.join(sub,'gap-new.txt');fs.writeFileSync(q,'gap new');listedFiles=[p,q].map(Uri.file);const fingerprint=tracker.ignoreFingerprint;tracker.maxImportedDirectoryWatchers=256;
    const find=vscode.workspace.findFiles;
    if(failScan){vscode.workspace.findFiles=async pattern=>{if(pattern.pattern==='**/*')throw error('scan failed');return find(pattern);};try{await assert.rejects(tracker.refreshIgnoreMatchers());}finally{vscode.workspace.findFiles=find;}assert.ok(subtreeGap(dir));assert.equal(pending(dir),undefined);}
    await tracker.refreshIgnoreMatchers();assert.equal(tracker.ignoreFingerprint,fingerprint);assert.equal(pending(p)?.currentContent,'gap edit');assert.equal(pending(deleted)?.isDeleted,true);assert.ok(pending(q));assert.ok(pending(q)?.unavailableReason,'unobserved gap creation keeps unknown before-image');assert.equal(subtreeGap(dir),undefined);assert.equal(pending(dir),undefined);assert.equal(tracker.fileSnapshots.has(dir),false);
    await tracker.dispose();tracker=new DiffTracker(storage);assert.equal(await tracker.restorePersistedState(),'restored');assert.equal(subtreeGap(dir),undefined);assert.equal(pending(dir),undefined);assert.equal(pending(p)?.currentContent,'gap edit');assert.ok(pending(q)?.unavailableReason);
});


for(const failResume of [false,true]) test(`ROUND27 stale failed ${failResume?'watch resume':'reconciliation'} cannot overwrite a newer success`,async()=>{
    tracker.storageUri=Uri.file(file('storage'));tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');const dir=file('stale-reconcile'),p=path.join(dir,'known.txt');fs.mkdirSync(dir);fs.writeFileSync(p,'base');listedFiles=[Uri.file(p)];await tracker.onExternalFileCreated(Uri.file(dir));await tracker.keepAllChangesInFile(p);
    const watcher=nativeDirectoryWatchers.find(w=>w.active&&w.directory===dir);watcher.error(error('ENOSPC'));await waitUntil(()=>!!subtreeGap(dir));assert.equal(pending(dir),undefined);
    const entered=deferred(),release=deferred(),find=vscode.workspace.findFiles,open=fs.promises.opendir;let first=true;
    if(failResume)fs.promises.opendir=async(directory,...args)=>{if(directory===dir&&first){first=false;entered.resolve();await release.promise;throw error('old resume');}return open(directory,...args);};
    else vscode.workspace.findFiles=async pattern=>{if(pattern.pattern==='**/*'&&first){first=false;entered.resolve();await release.promise;throw error('old scan');}return find(pattern);};
    const old=tracker.refreshIgnoreMatchers();const oldResult=old.then(()=>null,e=>e);
    try{await entered.promise;if(failResume){nativeDirectoryWatchers.find(w=>w.active&&w.directory===dir).error(error('ENOSPC'));}fs.writeFileSync(p,'latest');const latest=tracker.refreshIgnoreMatchers();if(failResume)release.resolve();await latest;assert.equal(pending(p)?.currentContent,'latest');assert.equal(subtreeGap(dir),undefined);assert.equal(pending(dir),undefined);release.resolve();assert.equal(await oldResult,null);assert.equal(subtreeGap(dir),undefined);assert.equal(pending(dir),undefined);assert.equal(tracker.fileSnapshots.has(dir),false);}
    finally{release.resolve();await oldResult;vscode.workspace.findFiles=find;fs.promises.opendir=open;}
});


for(const stop of [false,true]) test(`ROUND27 overlapping successful watch resume retains reconciliation (stop=${stop})`,async()=>{
    tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');const dir=file('overlap-resume'),sub=dir,p=path.join(sub,'known.txt'),deleted=path.join(sub,'deleted.txt');fs.mkdirSync(sub,{recursive:true});for(const f of [p,deleted])fs.writeFileSync(f,'base');listedFiles=[p,deleted].map(Uri.file);await tracker.onExternalFileCreated(Uri.file(dir));for(const f of [p,deleted])await tracker.keepAllChangesInFile(f);
    watchExclude=[path.basename(dir)+'/'];await tracker.refreshIgnoreMatchers();fs.writeFileSync(p,'gap edit');fs.unlinkSync(deleted);const q=path.join(sub,'gap-new.txt');fs.writeFileSync(q,'gap new');listedFiles=[p,q].map(Uri.file);watchExclude=[];
    const open=fs.promises.opendir,entered=deferred(),release=deferred();let first=true;fs.promises.opendir=async(directory,...args)=>{if(directory===dir&&first){first=false;entered.resolve();await release.promise;}return open(directory,...args);};
    const old=tracker.refreshIgnoreMatchers();try{await entered.promise;const newer=tracker.refreshIgnoreMatchers();if(stop)tracker.stopRecording();release.resolve();await Promise.all([old,newer]);if(stop){assert.equal(nativeDirectoryWatchers.filter(w=>w.active).length,0);assert.equal(tracker.pendingImportedDirectoryReconciliation.size,0);return;}assert.equal(pending(p)?.currentContent,'gap edit');assert.equal(pending(deleted)?.isDeleted,true);assert.ok(pending(q));assert.ok(pending(q)?.unavailableReason);assert.equal(tracker.pendingImportedDirectoryReconciliation.size,0);}
    finally{release.resolve();await old;fs.promises.opendir=open;}
});

registerOpaqueBaselineInvariants({
    test, root, Uri, DiffTracker, docs, counters, faults, document, file, pending, pause, waitUntil,
    getTracker: () => tracker,
    setTracker: value => { tracker = value; },
    setListedFiles: value => { listedFiles = value; }
});


test('S3 scope apply is blocked while baseline scan is building',async()=>{
    const roots=[{
        name:'test',
        uri:Uri.file(root).toString(),
        caseSensitive:process.platform!=='win32'&&process.platform!=='darwin'
    }];
    const requested={kind:'configured',mode:'rules',roots,includes:[],excludes:[],scopeRevision:'building-test'};
    tracker.baselineBuilding=true;
    tracker.isRecording=true;
    const before=tracker.getEffectiveMonitoringScope();
    const result=await tracker.applyConfiguredMonitoringScope(requested,false,()=>true);
    assert.equal(result.status,'conflict');
    assert.match(result.reason,/baseline scan.*building/i);
    assert.deepEqual(tracker.getEffectiveMonitoringScope(),before);
    tracker.baselineBuilding=false;
});

test('S3 scope apply rolls back when Git context pauses during include preparation',async()=>{
    const includeDir=file('scope-git-include');
    fs.mkdirSync(includeDir,{recursive:true});
    const p=path.join(includeDir,'captured.txt');
    fs.writeFileSync(p,'candidate baseline');
    const roots=[{
        name:'test',
        uri:Uri.file(root).toString(),
        caseSensitive:process.platform!=='win32'&&process.platform!=='darwin'
    }];
    const scope={
        kind:'configured',
        mode:'rules',
        roots,
        includes:[{scope:'all',path:path.relative(root,includeDir).split(path.sep).join('/')}],
        excludes:[],
        scopeRevision:''
    };
    const identity={model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes};
    scope.scopeRevision=createHash('sha256').update(JSON.stringify(identity)).digest('hex');

    const before=tracker.getEffectiveMonitoringScope();
    const gate=pause(p,'read');
    const applying=tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
    await gate.entered;
    tracker.pausedGitRepositories.set(root,'Git context changed during scope preparation');
    gate.release();
    const result=await applying;
    assert.notEqual(result.status,'applied',JSON.stringify(result));
    assert.deepEqual(tracker.getEffectiveMonitoringScope(),before);
    assert.equal(tracker.getOriginalContent(p),undefined);
    tracker.pausedGitRepositories.clear();
});


test('S4-B concrete broad include owns coverage when watcherExclude can hide a descendant',async()=>{
    const includeDir=file('scope-descendant');
    fs.mkdirSync(includeDir,{recursive:true});
    const roots=[{
        name:'test',
        uri:Uri.file(root).toString(),
        caseSensitive:process.platform!=='win32'&&process.platform!=='darwin'
    }];
    vscodeExcludes['files.watcherExclude']={'**/generated/**':true};
    const scope={
        kind:'configured',mode:'rules',roots,
        includes:[{scope:'all',path:path.relative(root,includeDir).split(path.sep).join('/')}],
        excludes:[],scopeRevision:'descendant-watch-gap'
    };
    const result=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
    assert.equal(result.status,'applied',JSON.stringify(result));
    assert.ok(tracker.supplementalCoverageRoots.has(path.resolve(includeDir)));
    assert.ok(nativeDirectoryWatchers.some(w=>w.active&&path.resolve(String(w.directory))===path.resolve(includeDir)),
        'the pattern remains a coverage obligation and requires an owned direct watch');
});


test('S4-A bounded preflight discovers Whole Workspace candidates without reading contents or mutating baseline',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('s4a-preflight-workspace');
    const keptDir=path.join(workspaceRoot,'kept');
    const excludedDir=path.join(workspaceRoot,'excluded');
    const gitDir=path.join(workspaceRoot,'.git');
    fs.mkdirSync(keptDir,{recursive:true});
    fs.mkdirSync(excludedDir,{recursive:true});
    fs.mkdirSync(gitDir,{recursive:true});
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    const keptFile=path.join(keptDir,'visible.txt');
    fs.writeFileSync(keptFile,'visible');
    fs.writeFileSync(path.join(excludedDir,'secret.txt'),'secret');
    fs.writeFileSync(path.join(gitDir,'config'),'git metadata');
    faults.set(keptFile,{read:error('preflight-must-not-read-content')});

    const folder={uri:Uri.file(workspaceRoot),name:'preflight'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
            ? folder : undefined;
    };
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        const roots=tracker.currentWorkspaceRootIdentities();
        assert.equal(roots.length,1);
        assert.equal(typeof roots[0].caseSensitive,'boolean');
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),
            includes:[],excludes:[{scope:'all',pattern:'excluded/**'}],
            scopeRevision:'s4a-preflight-whole'
        };
        const before={
            text:tracker.fileSnapshots.size,
            opaque:tracker.opaqueBaselineFiles.size,
            unresolved:tracker.unresolvedBaselineFiles.size,
            effective:tracker.getEffectiveMonitoringScope()
        };
        const result=await tracker.preflightConfiguredMonitoringScope(scope,()=>true);
        assert.equal(result.status,'ready',JSON.stringify(result));
        assert.equal(result.truncated,false);
        assert.equal(result.candidateFiles,2,'ProbeName and kept/visible.txt are Whole Workspace candidates');
        assert.ok(result.skippedExplicitExclusions>=1,'explicitly excluded descendants are pruned');
        assert.ok(result.skippedHardBoundaries>=1,'.git remains an unmonitorable hard boundary');
        assert.equal(tracker.fileSnapshots.size,before.text);
        assert.equal(tracker.opaqueBaselineFiles.size,before.opaque);
        assert.equal(tracker.unresolvedBaselineFiles.size,before.unresolved);
        assert.deepEqual(tracker.getEffectiveMonitoringScope(),before.effective,
            'preflight must not publish the candidate scope or establish baseline state');
    } finally {
        faults.delete(keptFile);
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A Rules preflight prunes ordinary-policy ignored directories unless explicitly included',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('s4a-rules-preflight-ignore');
    const ignoredDir=path.join(workspaceRoot,'node_modules');
    const gitignore=path.join(workspaceRoot,'.gitignore');
    fs.mkdirSync(ignoredDir,{recursive:true});
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    fs.writeFileSync(path.join(ignoredDir,'needed.txt'),'needed');
    fs.writeFileSync(gitignore,'node_modules/\n');
    const folder={uri:Uri.file(workspaceRoot),name:'rules-preflight'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
            ? folder : undefined;
    };
    const originalOpendir=fs.promises.opendir;
    let ignoredOpendirAttempts=0;
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        listedIgnores=[Uri.file(gitignore)];
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        await tracker.refreshIgnoreMatchers();
        const roots=tracker.currentWorkspaceRootIdentities();

        fs.promises.opendir=async(target,...args)=>{
            if(path.resolve(String(target))===path.resolve(ignoredDir)){
                ignoredOpendirAttempts++;
                throw error('EACCES');
            }
            return originalOpendir(target,...args);
        };

        const ordinaryScope={
            kind:'configured',mode:'rules',
            roots:roots.map(identity=>({...identity})),
            includes:[],excludes:[],scopeRevision:'rules-ignore-prune'
        };
        const ordinary=await tracker.preflightConfiguredMonitoringScope(ordinaryScope,()=>true);
        assert.equal(ordinary.status,'ready',JSON.stringify(ordinary));
        assert.equal(ordinary.unreadableDirectoryCount,0,
            'ordinary-policy ignored directories must not be opened during Rules preflight');
        assert.equal(ignoredOpendirAttempts,0);

        const includedScope={
            ...ordinaryScope,
            includes:[{scope:'all',path:'node_modules/needed.txt'}],
            scopeRevision:'rules-ignore-explicit-include'
        };
        const included=await tracker.preflightConfiguredMonitoringScope(includedScope,()=>true);
        assert.equal(included.status,'ready',JSON.stringify(included));
        assert.equal(included.unreadableDirectoryCount,1,
            'explicit include keeps traversal obligation through an ordinarily ignored directory');
        assert.equal(ignoredOpendirAttempts,1);
    } finally {
        fs.promises.opendir=originalOpendir;
        listedIgnores=[];
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A Rules preflight rebuilds existing-root matcher when an explicit subtree exclusion is removed',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('preflight-existing-root-scope-expansion');
    const vendor=path.join(workspaceRoot,'vendor');
    const generated=path.join(vendor,'generated');
    const gitignore=path.join(vendor,'.gitignore');
    fs.mkdirSync(generated,{recursive:true});
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    fs.writeFileSync(gitignore,'generated/\n');
    fs.writeFileSync(path.join(generated,'bulk.txt'),'ignored by nested policy');
    const folder={uri:Uri.file(workspaceRoot),name:'existing-scope-expansion'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative===''||(
            relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
        ) ? folder : undefined;
    };
    const originalOpendir=fs.promises.opendir;
    let generatedOpens=0;
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        listedIgnores=[Uri.file(gitignore)];
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        const roots=tracker.currentWorkspaceRootIdentities();

        const committed={
            kind:'configured',mode:'rules',
            roots:roots.map(identity=>({...identity})),includes:[],
            excludes:[{scope:'all',pattern:'vendor/**'}],scopeRevision:''
        };
        committed.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:committed.mode,roots:committed.roots,includes:committed.includes,excludes:committed.excludes
        })).digest('hex');
        tracker.effectiveMonitoringScope=committed;
        await tracker.refreshIgnoreMatchers();
        assert.equal(tracker.ignoreMatchers.get(workspaceRoot)?.ignores('vendor/generated/'),false,
            'committed matcher must omit nested policy from the explicitly excluded subtree');

        const requested={
            kind:'configured',mode:'rules',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        requested.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:requested.mode,roots:requested.roots,includes:requested.includes,excludes:requested.excludes
        })).digest('hex');

        fs.promises.opendir=async(target,...args)=>{
            if(path.resolve(String(target))===path.resolve(generated)){
                generatedOpens++;
                throw error('EACCES');
            }
            return originalOpendir(target,...args);
        };
        const result=await tracker.preflightConfiguredMonitoringScope(requested,()=>true);
        assert.equal(result.status,'ready',JSON.stringify(result));
        assert.equal(result.unreadableDirectoryCount,0,
            'candidate-scope nested ignore policy must prune generated before traversal');
        assert.equal(generatedOpens,0);
        assert.equal(tracker.ignoreMatchers.get(workspaceRoot)?.ignores('vendor/generated/'),false,
            'candidate matcher must remain local to preflight and not overwrite committed matcher state');
    } finally {
        fs.promises.opendir=originalOpendir;
        listedIgnores=[];
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A Rules preflight loads ordinary ignore policy for a newly added workspace root',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const rootA=file('preflight-existing-root');
    const rootB=file('preflight-added-root');
    const ignoredDir=path.join(rootB,'node_modules');
    fs.mkdirSync(rootA,{recursive:true});
    fs.mkdirSync(ignoredDir,{recursive:true});
    fs.writeFileSync(path.join(rootA,'ProbeName'),'a');
    fs.writeFileSync(path.join(rootB,'ProbeName'),'b');
    fs.writeFileSync(path.join(ignoredDir,'package.txt'),'ignored');
    const folderA={uri:Uri.file(rootA),name:'existing'};
    const folderB={uri:Uri.file(rootB),name:'added'};
    const getFolder=uri=>[folderA,folderB].find(folder=>{
        const relative=path.relative(folder.uri.fsPath,uri.fsPath);
        return relative===''||(
            relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
        );
    });
    const originalOpendir=fs.promises.opendir;
    let ignoredOpens=0;
    try{
        vscode.workspace.workspaceFolders=[folderA];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        vscodeExcludes['files.exclude']={node_modules:true};
        await tracker.refreshIgnoreMatchers();
        assert.equal(tracker.ignoreMatchers.has(rootB),false);

        vscode.workspace.workspaceFolders=[folderA,folderB];
        workspaceChanged({added:[folderB],removed:[]});
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'rules',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');

        fs.promises.opendir=async(target,...args)=>{
            if(path.resolve(String(target))===path.resolve(ignoredDir)){
                ignoredOpens++;
                throw error('EACCES');
            }
            return originalOpendir(target,...args);
        };
        const result=await tracker.preflightConfiguredMonitoringScope(scope,()=>true);
        assert.equal(result.status,'ready',JSON.stringify(result));
        assert.equal(result.unreadableDirectoryCount,0,
            'new-root node_modules must be pruned by ordinary policy before traversal');
        assert.equal(ignoredOpens,0);
        assert.equal(tracker.ignoreMatchers.has(rootB),false,
            'preflight may build a local matcher but must not publish candidate matcher state');
    } finally {
        fs.promises.opendir=originalOpendir;
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A bounded preflight truncates at its work budget and invalidates stale requests',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('s4a-preflight-limit');
    fs.mkdirSync(workspaceRoot,{recursive:true});
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    for(let index=0;index<8;index++) fs.writeFileSync(path.join(workspaceRoot,`file-${index}.txt`),'x');
    const folder={uri:Uri.file(workspaceRoot),name:'preflight-limit'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
            ? folder : undefined;
    };
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        tracker.maxScopePreflightEntries=3;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),
            includes:[],excludes:[],scopeRevision:'s4a-preflight-limit'
        };
        const bounded=await tracker.preflightConfiguredMonitoringScope(scope,()=>true);
        assert.equal(bounded.status,'ready',JSON.stringify(bounded));
        assert.equal(bounded.truncated,true);
        assert.equal(bounded.entryLimit,3);
        assert.equal(bounded.inspectedEntries,3);
        assert.ok(bounded.candidateFiles<=3);
        const stale=await tracker.preflightConfiguredMonitoringScope(scope,()=>false);
        assert.equal(stale.status,'conflict');
        assert.equal(stale.inspectedEntries,0);
        assert.match(stale.reason,/changed before preflight/i);
    } finally {
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A Whole Workspace publishes only after candidate baselines are durably prepared',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('s4a-whole-apply');
    const storage=file('s4a-whole-storage');
    fs.mkdirSync(workspaceRoot,{recursive:true});
    fs.mkdirSync(storage,{recursive:true});
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    const ordinary=path.join(workspaceRoot,'ordinary-ignored.txt');
    const visible=path.join(workspaceRoot,'visible.txt');
    const excludedDir=path.join(workspaceRoot,'excluded');
    fs.mkdirSync(excludedDir,{recursive:true});
    const excluded=path.join(excludedDir,'secret.txt');
    const gitignore=path.join(workspaceRoot,'.gitignore');
    fs.writeFileSync(gitignore,'ordinary-ignored.txt\n');
    fs.writeFileSync(ordinary,'ordinary baseline');
    fs.writeFileSync(visible,'visible baseline');
    fs.writeFileSync(excluded,'secret');
    const folder={uri:Uri.file(workspaceRoot),name:'whole'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
            ? folder : undefined;
    };
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        listedIgnores=[Uri.file(gitignore)];
        await tracker.dispose();
        tracker=new DiffTracker(Uri.file(storage));
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),
            includes:[],excludes:[{scope:'all',pattern:'excluded/**'}],
            scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');

        const result=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
        assert.equal(result.status,'applied',JSON.stringify(result));
        assert.equal(tracker.getEffectiveMonitoringScope().scopeRevision,scope.scopeRevision);
        assert.equal(tracker.getOriginalContent(ordinary),'ordinary baseline',
            'Whole Workspace overrides ordinary ignore policy during candidate capture');
        assert.equal(tracker.getOriginalContent(visible),'visible baseline');
        assert.equal(tracker.getOriginalContent(excluded),undefined,'explicit exclusions remain outside Whole Workspace');
        assert.equal(pending(ordinary),undefined);
        const saved=JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'));
        assert.equal(saved.effectiveMonitoringScope.mode,'wholeWorkspace');
        assert.ok(saved.fileSnapshots.some(([filePath])=>filePath===ordinary),
            'candidate baseline must be durable before effective scope publication returns applied');
    } finally {
        listedIgnores=[];
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A exclude-removal expansion captures newly admitted resources before publication',async()=>{
    const generated=file('s4a-generated');
    fs.mkdirSync(generated,{recursive:true});
    const admitted=path.join(generated,'new.txt');
    fs.writeFileSync(admitted,'newly admitted baseline');
    const roots=tracker.currentWorkspaceRootIdentities();
    assert.ok(roots.length>0,'fixture must expose at least one verified workspace root');
    const relativeGenerated=path.relative(root,generated).split(path.sep).join('/');
    const effective={
        kind:'configured',mode:'rules',
        roots:roots.map(identity=>({...identity})),
        includes:[],excludes:[{scope:'all',pattern:`${relativeGenerated}/**`}],
        scopeRevision:''
    };
    effective.scopeRevision=createHash('sha256').update(JSON.stringify({
        model:1,mode:effective.mode,roots:effective.roots,includes:effective.includes,excludes:effective.excludes
    })).digest('hex');
    tracker.effectiveMonitoringScope=JSON.parse(JSON.stringify(effective));
    const requested={
        kind:'configured',mode:'rules',
        roots:roots.map(identity=>({...identity})),
        includes:[],excludes:[],scopeRevision:''
    };
    requested.scopeRevision=createHash('sha256').update(JSON.stringify({
        model:1,mode:requested.mode,roots:requested.roots,includes:requested.includes,excludes:requested.excludes
    })).digest('hex');
    const result=await tracker.applyConfiguredMonitoringScope(requested,false,()=>true);
    assert.equal(result.status,'applied',JSON.stringify(result));
    assert.equal(tracker.getOriginalContent(admitted),'newly admitted baseline');
    assert.equal(tracker.getEffectiveMonitoringScope().scopeRevision,requested.scopeRevision);
});

test('S4-A Whole Workspace Start enforces persisted-byte budget during scan',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('s4a-start-byte-workspace');
    const storage=file('s4a-start-byte-storage');
    fs.mkdirSync(workspaceRoot,{recursive:true});
    fs.mkdirSync(storage,{recursive:true});
    const files=Array.from({length:20},(_,indexValue)=>{
        const target=path.join(workspaceRoot,`candidate-${indexValue}.txt`);
        fs.writeFileSync(target,String(indexValue%10).repeat(900));
        return target;
    });
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    const folder={uri:Uri.file(workspaceRoot),name:'start-byte'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative===''||(
            relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
        ) ? folder : undefined;
    };
    let originalFind;
    const originalReadFile=DiffTracker.prototype.readLocalFileBytesBounded;
    let candidateReads=0;
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker(Uri.file(storage));
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=false;tracker.baselineBuilding=true;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        tracker.effectiveMonitoringScope=scope;
        await tracker.refreshIgnoreMatchers();
        const projected=tracker.ignoreFingerprint;
        const state=tracker.buildPersistedState();
        state.scanCoverage=projected;
        tracker.maxPersistedBytes=Buffer.byteLength(JSON.stringify(state),'utf8')+1500;
        originalFind=tracker.findScopeFilesUnderDirectory.bind(tracker);
        tracker.findScopeFilesUnderDirectory=async()=>files.map(Uri.file);
        DiffTracker.prototype.readLocalFileBytesBounded=async function(uri,maxBytes){
            if(files.includes(uri.fsPath)) candidateReads++;
            return originalReadFile.call(this,uri,maxBytes);
        };

        await assert.rejects(
            ()=>tracker.initializeWorkspaceSnapshots(),
            /persisted byte capacity|exceed.*bytes/i
        );
        await new Promise(resolve=>setTimeout(resolve,25));
        assert.ok(candidateReads<files.length,
            'a failed Start budget must stop workers before the full candidate set is read');
        const retained=tracker.buildPersistedState();
        assert.ok(retained);
        assert.ok(Buffer.byteLength(JSON.stringify(retained),'utf8')<=tracker.maxPersistedBytes,
            'Start must stop retaining baselines before the durable byte limit is exceeded');
        assert.equal(tracker.getBaselineState(),'building');
    } finally {
        DiffTracker.prototype.readLocalFileBytesBounded=originalReadFile;
        if(originalFind) tracker.findScopeFilesUnderDirectory=originalFind;
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A universal root exclusion prunes preflight and candidate traversal before opendir',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('s4a-universal-prune-workspace');
    fs.mkdirSync(workspaceRoot,{recursive:true});
    for(let n=0;n<5;n++) fs.writeFileSync(path.join(workspaceRoot,`entry-${n}.txt`),'x');
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    const folder={uri:Uri.file(workspaceRoot),name:'universal-prune'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative===''||(
            relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
        ) ? folder : undefined;
    };
    const originalOpendir=fs.promises.opendir;
    let rootOpens=0;
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        tracker.maxScopePreflightEntries=1;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],
            excludes:[{scope:'all',pattern:'**'}],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        fs.promises.opendir=async(target,...args)=>{
            if(path.resolve(String(target))===path.resolve(workspaceRoot)) rootOpens++;
            return originalOpendir(target,...args);
        };
        const preflight=await tracker.preflightConfiguredMonitoringScope(scope,()=>true);
        assert.equal(preflight.status,'ready',JSON.stringify(preflight));
        assert.equal(preflight.inspectedEntries,0);
        assert.equal(preflight.truncated,false);
        const files=await tracker.enumerateConfiguredCandidateFiles(
            scope,tracker.sessionEpoch,undefined,undefined,{remainingEntries:1}
        );
        assert.deepEqual(files,[]);
        assert.equal(rootOpens,0,'universally excluded roots must be pruned before opening the directory');
    } finally {
        fs.promises.opendir=originalOpendir;
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A Whole Workspace Start does not charge a candidate excluded while its read is pending',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('start-late-exclusion-workspace');
    fs.mkdirSync(workspaceRoot,{recursive:true});
    const candidate=path.join(workspaceRoot,'candidate.txt');
    fs.writeFileSync(candidate,'x'.repeat(2048));
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    const folder={uri:Uri.file(workspaceRoot),name:'late-exclusion'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative===''||(
            relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
        ) ? folder : undefined;
    };
    let originalFind;
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker(Uri.file(file('start-late-exclusion-storage')));
        originalFind=tracker.findScopeFilesUnderDirectory.bind(tracker);
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=false;tracker.baselineBuilding=true;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        tracker.effectiveMonitoringScope=scope;
        tracker.findScopeFilesUnderDirectory=async()=>[Uri.file(candidate)];

        await tracker.refreshIgnoreMatchers();
        const state=tracker.buildPersistedState();
        state.scanCoverage=tracker.ignoreFingerprint;
        tracker.maxPersistedBytes=Buffer.byteLength(JSON.stringify(state),'utf8')+256;

        const gate=pause(candidate,'read');
        const scanning=tracker.initializeWorkspaceSnapshots();
        await gate.entered;
        const pendingScope={...scope,excludes:[{scope:'all',pattern:'candidate.txt'}],scopeRevision:'pending'};
        tracker.setPendingMonitoringScope(pendingScope);
        gate.release();
        await scanning;

        assert.equal(tracker.getOriginalContent(candidate),undefined);
        assert.equal(tracker.getBaselineState(),'ready',
            'a candidate rejected after its read must not consume the persistence budget');
    } finally {
        if(originalFind) tracker.findScopeFilesUnderDirectory=originalFind;
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A Whole Workspace Start does not double-charge existing unresolved startup evidence',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('start-existing-unresolved-workspace');
    fs.mkdirSync(workspaceRoot,{recursive:true});
    const candidate=path.join(workspaceRoot,'candidate.txt');
    fs.writeFileSync(candidate,'candidate');
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    const folder={uri:Uri.file(workspaceRoot),name:'existing-unresolved'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative===''||(
            relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
        ) ? folder : undefined;
    };
    let originalFind;
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker(Uri.file(file('start-existing-unresolved-storage')));
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=false;tracker.baselineBuilding=true;
        tracker.maxPersistedSnapshots=1;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        tracker.effectiveMonitoringScope=scope;
        tracker.unresolvedBaselineFiles.set(candidate,'File changed during ignore discovery; before-image is unknown');
        tracker.scanUncertainFiles.add(candidate);
        originalFind=tracker.findScopeFilesUnderDirectory.bind(tracker);
        tracker.findScopeFilesUnderDirectory=async()=>[Uri.file(candidate)];

        await tracker.initializeWorkspaceSnapshots();
        assert.equal(tracker.getBaselineState(),'ready');
        assert.equal(tracker.unresolvedBaselineFiles.size,1);
        assert.match(tracker.unresolvedBaselineFiles.get(candidate)??'',/before-image is unknown/i);
        assert.equal(tracker.getOriginalContent(candidate),undefined);
    } finally {
        if(originalFind) tracker.findScopeFilesUnderDirectory=originalFind;
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A stopped Whole Workspace apply publishes scope without acquiring before-images, then Start rebuilds them',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('s4a-stopped-workspace');
    fs.mkdirSync(workspaceRoot,{recursive:true});
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    const candidate=path.join(workspaceRoot,'candidate.txt');
    fs.writeFileSync(candidate,'stopped candidate');
    const folder={uri:Uri.file(workspaceRoot),name:'stopped-whole'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
            ? folder : undefined;
    };
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.stopRecording();
        const roots=tracker.currentWorkspaceRootIdentities();
        assert.equal(roots.length,1);
        assert.equal(typeof roots[0].caseSensitive,'boolean');
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        const result=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
        assert.equal(result.status,'applied',JSON.stringify(result));
        assert.equal(result.capturedBaselines,0);
        assert.equal(tracker.getOriginalContent(candidate),undefined,
            'Apply while stopped must not acquire a new before-image');
        assert.equal(tracker.getEffectiveMonitoringScope().mode,'wholeWorkspace');
        tracker.startRecording();
        await waitUntil(()=>tracker.getBaselineState()==='ready',2000);
        assert.equal(tracker.getIsRecording(),true);
        assert.equal(tracker.getOriginalContent(candidate),'stopped candidate',
            'Start must rebuild the Whole Workspace baseline under the already-effective scope');
    } finally {
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A persisted Whole Workspace recording restores when no supplemental coverage gap exists',async()=>{
    const storage=file('s4a-whole-restore-storage');
    const candidate=file('s4a-whole-restore.txt');
    fs.writeFileSync(candidate,'whole restore baseline');
    tracker.storageUri=Uri.file(storage);
    const roots=tracker.currentWorkspaceRootIdentities();
    const scope={
        kind:'configured',mode:'wholeWorkspace',
        roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
    };
    scope.scopeRevision=createHash('sha256').update(JSON.stringify({
        model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
    })).digest('hex');
    assert.equal((await tracker.applyConfiguredMonitoringScope(scope,false,()=>true)).status,'applied');
    assert.equal(tracker.getOriginalContent(candidate),'whole restore baseline');
    assert.equal(await tracker.flushPendingPersistence(),true);
    await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));
    const outcome=await tracker.restorePersistedState();
    assert.equal(outcome,'restored');
    assert.equal(tracker.getIsRecording(),true);
    assert.equal(tracker.getEffectiveMonitoringScope().mode,'wholeWorkspace');
    assert.equal(tracker.getOriginalContent(candidate),'whole restore baseline');
});

test('S4-A persistence capacity remains independent across baseline categories for apply and restore',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('s4a-category-mix-workspace');
    fs.mkdirSync(workspaceRoot,{recursive:true});
    const probe=path.join(workspaceRoot,'ProbeName');
    const opaque=path.join(workspaceRoot,'opaque.bin');
    const admitted=path.join(workspaceRoot,'admitted.txt');
    const restoredCandidate=path.join(workspaceRoot,'restored.txt');
    fs.writeFileSync(probe,'probe');
    fs.writeFileSync(opaque,Buffer.from([0,1,2,3]));
    fs.writeFileSync(admitted,'admitted');
    const folder={uri:Uri.file(workspaceRoot),name:'category-mix'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative===''||(relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative))
            ? folder : undefined;
    };
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        tracker.maxPersistedSnapshots=2;
        tracker.fileSnapshots.set(probe,'probe');
        tracker.baselineExistingFiles.add(probe);
        const opaqueStat=fs.statSync(opaque);
        tracker.opaqueBaselineFiles.set(opaque,{
            reason:'Binary content is unsupported',
            size:opaqueStat.size,
            mtime:opaqueStat.mtimeMs,
            fingerprint:'a'.repeat(64)
        });
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');

        const applied=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
        assert.equal(applied.status,'applied',JSON.stringify(applied));
        assert.equal(tracker.getOriginalContent(admitted),'admitted',
            'one text slot remains even though the combined durable-resource count already equals the per-category limit');

        fs.writeFileSync(restoredCandidate,'restored');
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        tracker.maxPersistedSnapshots=2;
        tracker.fileSnapshots.set(probe,'probe');
        tracker.baselineExistingFiles.add(probe);
        tracker.opaqueBaselineFiles.set(opaque,{
            reason:'Binary content is unsupported',
            size:opaqueStat.size,
            mtime:opaqueStat.mtimeMs,
            fingerprint:'a'.repeat(64)
        });
        tracker.effectiveMonitoringScope=JSON.parse(JSON.stringify(scope));
        await tracker.refreshIgnoreMatchers();
        await tracker.discoverRestoredFiles(tracker.sessionEpoch);
        assert.ok(tracker.unresolvedBaselineFiles.has(admitted));
        assert.ok(tracker.unresolvedBaselineFiles.has(restoredCandidate),
            'restore must use the unresolved category capacity instead of a combined global resource count');
    } finally {
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A per-category capacity overflow stops later candidate reads',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('s4a-category-overflow-workspace');
    fs.mkdirSync(workspaceRoot,{recursive:true});
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    const first=path.join(workspaceRoot,'first.txt');
    const overflow=path.join(workspaceRoot,'overflow.txt');
    const guarded=path.join(workspaceRoot,'guarded.txt');
    fs.writeFileSync(first,'first');
    fs.writeFileSync(overflow,'overflow');
    fs.writeFileSync(guarded,'must not be read');
    const folder={uri:Uri.file(workspaceRoot),name:'category-overflow'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative===''||(relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative))
            ? folder : undefined;
    };
    let originalEnumerate;
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        tracker.maxPersistedSnapshots=1;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        originalEnumerate=tracker.enumerateConfiguredCandidateFiles.bind(tracker);
        tracker.enumerateConfiguredCandidateFiles=async()=>[first,overflow,guarded];
        faults.set(guarded,{read:error('later-candidate-read-after-category-overflow')});

        const before=tracker.getEffectiveMonitoringScope();
        const result=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
        assert.equal(result.status,'failed',JSON.stringify(result));
        assert.match(result.reason??'',/text.*snapshot.*capacity|snapshot.*capacity.*text/i);
        assert.doesNotMatch(result.reason??'',/later-candidate-read-after-category-overflow/);
        assert.deepEqual(tracker.getEffectiveMonitoringScope(),before);
        assert.equal(tracker.getOriginalContent(first),undefined,
            'category-capacity failure must roll back earlier candidate baselines');
        assert.equal(tracker.getOriginalContent(overflow),undefined);
        assert.equal(tracker.getOriginalContent(guarded),undefined);
    } finally {
        if(originalEnumerate) tracker.enumerateConfiguredCandidateFiles=originalEnumerate;
        faults.delete(guarded);
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A Whole Workspace falls back to lstat for unknown Dirent types',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('unknown-dirent-workspace');
    const nested=path.join(workspaceRoot,'nested');
    fs.mkdirSync(nested,{recursive:true});
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    const unknownFile=path.join(workspaceRoot,'unknown.txt');
    const nestedFile=path.join(nested,'child.txt');
    fs.writeFileSync(unknownFile,'unknown');
    fs.writeFileSync(nestedFile,'nested');
    const folder={uri:Uri.file(workspaceRoot),name:'unknown-dirent'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative===''||(relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative))
            ? folder : undefined;
    };
    const unknown=name=>({
        name,
        isSymbolicLink:()=>false,
        isDirectory:()=>false,
        isFile:()=>false
    });
    const knownFile=name=>({
        name,
        isSymbolicLink:()=>false,
        isDirectory:()=>false,
        isFile:()=>true
    });
    const originalOpendir=fs.promises.opendir;
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        tracker.effectiveMonitoringScope=scope;
        await tracker.refreshIgnoreMatchers();

        fs.promises.opendir=async(target,...args)=>{
            if(path.resolve(String(target))!==path.resolve(workspaceRoot)){
                return originalOpendir(target,...args);
            }
            const entries=[knownFile('ProbeName'),unknown('unknown.txt'),unknown('nested')];
            return {
                readSync:()=>entries.shift()??null,
                closeSync:()=>{}
            };
        };

        const files=await tracker.enumerateConfiguredCandidateFiles(scope,tracker.sessionEpoch);
        const canonical=new Set(files.map(filePath=>path.resolve(filePath)));
        assert.ok(canonical.has(path.resolve(unknownFile)),
            'unknown file Dirent must be classified with lstat');
        assert.ok(canonical.has(path.resolve(nestedFile)),
            'unknown directory Dirent must be classified with lstat and traversed');
    } finally {
        fs.promises.opendir=originalOpendir;
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A candidate preparation bounds directory-only traversal after truncated preflight',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('s4a-directory-budget-workspace');
    fs.mkdirSync(workspaceRoot,{recursive:true});
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    for(let index=0;index<8;index++){
        fs.mkdirSync(path.join(workspaceRoot,`empty-${index}`),{recursive:true});
    }
    const folder={uri:Uri.file(workspaceRoot),name:'directory-budget'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
            ? folder : undefined;
    };
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        tracker.maxScopePreflightEntries=3;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        const preflight=await tracker.preflightConfiguredMonitoringScope(scope,()=>true);
        assert.equal(preflight.status,'ready',JSON.stringify(preflight));
        assert.equal(preflight.truncated,true,'precondition: advisory preflight reaches its entry budget');

        const before=tracker.getEffectiveMonitoringScope();
        const result=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
        assert.equal(result.status,'failed',JSON.stringify(result));
        assert.match(result.reason,/preparation work budget.*directory entries/i);
        assert.deepEqual(tracker.getEffectiveMonitoringScope(),before,
            'bounded preparation failure must not publish any part of Whole Workspace');
    } finally {
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A persisted-byte capacity failure restores the prior durable scope atomically',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('s4a-byte-workspace');
    const storage=file('s4a-byte-storage');
    fs.mkdirSync(workspaceRoot,{recursive:true});
    fs.mkdirSync(storage,{recursive:true});
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    const large=path.join(workspaceRoot,'large.txt');
    fs.writeFileSync(large,'x'.repeat(4096));
    const folder={uri:Uri.file(workspaceRoot),name:'bytes'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
            ? folder : undefined;
    };
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker(Uri.file(storage));
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        assert.equal(await tracker.flushPendingPersistence(),true);
        const primary=path.join(storage,'session-state.json');
        const beforeRaw=fs.readFileSync(primary,'utf8');
        const beforeState=JSON.parse(beforeRaw);
        tracker.maxPersistedBytes=Buffer.byteLength(beforeRaw,'utf8')+512;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        const result=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
        assert.equal(result.status,'failed',JSON.stringify(result));
        assert.match(result.reason,/durably|persist|state exceeds/i);
        assert.equal(tracker.getEffectiveMonitoringScope().scopeRevision,beforeState.effectiveMonitoringScope.scopeRevision);
        assert.equal(tracker.getOriginalContent(large),undefined);
        const afterState=JSON.parse(fs.readFileSync(primary,'utf8'));
        assert.equal(afterState.effectiveMonitoringScope.scopeRevision,beforeState.effectiveMonitoringScope.scopeRevision);
        assert.equal(fs.existsSync(path.join(storage,'session-state.unsaved')),false,
            'safe rollback clears the candidate incomplete-write marker');
    } finally {
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A persisted-byte budget aborts candidate capture before later reads',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('s4a-byte-early-workspace');
    const storage=file('s4a-byte-early-storage');
    fs.mkdirSync(workspaceRoot,{recursive:true});
    fs.mkdirSync(storage,{recursive:true});
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    const first=path.join(workspaceRoot,'first.txt');
    const overflow=path.join(workspaceRoot,'overflow.txt');
    const guarded=path.join(workspaceRoot,'guarded.txt');
    fs.writeFileSync(first,'a'.repeat(256));
    fs.writeFileSync(overflow,'b'.repeat(4096));
    fs.writeFileSync(guarded,'must not be read');
    const folder={uri:Uri.file(workspaceRoot),name:'byte-early'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative===''||(relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative))
            ? folder : undefined;
    };
    let originalEnumerate;
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker(Uri.file(storage));
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        assert.equal(await tracker.flushPendingPersistence(),true);
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');

        const committed=tracker.effectiveMonitoringScope;
        tracker.effectiveMonitoringScope=JSON.parse(JSON.stringify(scope));
        const candidateBaseBytes=Buffer.byteLength(JSON.stringify(tracker.buildPersistedState()),'utf8');
        tracker.effectiveMonitoringScope=committed;
        tracker.maxPersistedBytes=candidateBaseBytes+1024;

        originalEnumerate=tracker.enumerateConfiguredCandidateFiles.bind(tracker);
        tracker.enumerateConfiguredCandidateFiles=async()=>[first,overflow,guarded];
        faults.set(guarded,{read:error('later-candidate-read-after-byte-overflow')});

        const before=tracker.getEffectiveMonitoringScope();
        const result=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
        assert.equal(result.status,'failed',JSON.stringify(result));
        assert.match(result.reason??'',/persisted.*byte|byte.*capacity|exceed.*bytes/i);
        assert.doesNotMatch(result.reason??'',/later-candidate-read-after-byte-overflow/);
        assert.deepEqual(tracker.getEffectiveMonitoringScope(),before);
        assert.equal(tracker.getOriginalContent(first),undefined,
            'byte-capacity failure must roll back earlier candidate baselines');
        assert.equal(tracker.getOriginalContent(overflow),undefined);
        assert.equal(tracker.getOriginalContent(guarded),undefined);
    } finally {
        if(originalEnumerate) tracker.enumerateConfiguredCandidateFiles=originalEnumerate;
        faults.delete(guarded);
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A rollback retains candidate-only change evidence instead of accepting it on retry',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('s4a-event-workspace');
    fs.mkdirSync(workspaceRoot,{recursive:true});
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    const gitignore=path.join(workspaceRoot,'.gitignore');
    const candidateOnly=path.join(workspaceRoot,'candidate-only.txt');
    const guarded=path.join(workspaceRoot,'guarded-after-event.txt');
    fs.writeFileSync(gitignore,'candidate-only.txt\nguarded-after-event.txt\n');
    fs.writeFileSync(candidateOnly,'before preparation');
    fs.writeFileSync(guarded,'must not be read after invalidation');
    const folder={uri:Uri.file(workspaceRoot),name:'event'};
    let originalEnumerate;
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
            ? folder : undefined;
    };
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        listedIgnores=[Uri.file(gitignore)];
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        await tracker.refreshIgnoreMatchers();
        assert.equal(tracker.testIgnorePath(candidateOnly).ignored,true,'precondition: old Rules scope ignores the file');
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        const before=tracker.getEffectiveMonitoringScope();
        originalEnumerate=tracker.enumerateConfiguredCandidateFiles.bind(tracker);
        tracker.enumerateConfiguredCandidateFiles=async()=>[candidateOnly,guarded];
        faults.set(guarded,{read:error('continued-reading-after-transaction-invalidated')});
        const gate=pause(candidateOnly,'read');
        const applying=tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
        await gate.entered;
        fs.writeFileSync(candidateOnly,'changed during preparation');
        await tracker.onExternalFileChanged(Uri.file(candidateOnly));
        gate.release();
        const result=await applying;
        assert.notEqual(result.status,'applied',JSON.stringify(result));
        assert.doesNotMatch(result.reason??'',/continued-reading-after-transaction-invalidated/);
        assert.deepEqual(tracker.getEffectiveMonitoringScope(),before);
        const review=pending(candidateOnly);
        assert.equal(review?.reviewKind,'unknown');
        assert.match(review?.unavailableReason??'',/rejected monitoring-scope preparation/i);
        assert.ok(tracker.getRetainedReviewPaths().includes(candidateOnly),
            'candidate-only uncertainty remains retained outside the restored Rules scope');
        assert.equal(tracker.getOriginalContent(candidateOnly),undefined,
            'the changed bytes must never become an accepted baseline during rollback');
    } finally {
        if(originalEnumerate) tracker.enumerateConfiguredCandidateFiles=originalEnumerate;
        faults.delete(guarded);
        listedIgnores=[];
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A broad preparation aborts traversal immediately after transaction invalidation',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('s4a-invalidated-enumeration');
    const nested=path.join(workspaceRoot,'late');
    fs.mkdirSync(nested,{recursive:true});
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    const trigger=path.join(workspaceRoot,'trigger.txt');
    fs.writeFileSync(trigger,'before');
    for(let index=0;index<8;index++) fs.writeFileSync(path.join(nested,`file-${index}.txt`),'x');
    const folder={uri:Uri.file(workspaceRoot),name:'invalidated-enumeration'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative===''||(
            relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
        ) ? folder : undefined;
    };
    const originalOpendir=fs.promises.opendir;
    let enteredResolve,releaseResolve;
    const entered=new Promise(resolve=>{enteredResolve=resolve;});
    const release=new Promise(resolve=>{releaseResolve=resolve;});
    let nestedReads=0;
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');

        fs.promises.opendir=async(target,...args)=>{
            const handle=await originalOpendir(target,...args);
            if(tracker.baselineTransaction && path.resolve(String(target))===path.resolve(nested)){
                enteredResolve();
                await release;
                const originalRead=handle.readSync.bind(handle);
                handle.readSync=(...readArgs)=>{
                    nestedReads++;
                    return originalRead(...readArgs);
                };
            }
            return handle;
        };

        const before=tracker.getEffectiveMonitoringScope();
        const applying=tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
        await entered;
        fs.writeFileSync(trigger,'changed during enumeration');
        await tracker.onExternalFileChanged(Uri.file(trigger));
        releaseResolve();
        const result=await applying;
        assert.notEqual(result.status,'applied',JSON.stringify(result));
        assert.match(result.reason??'',/invalidated|workspace activity|preparation/i);
        assert.equal(nestedReads,0,
            'the directory returned after invalidation must not be inspected');
        assert.deepEqual(tracker.getEffectiveMonitoringScope(),before);
    } finally {
        releaseResolve?.();
        fs.promises.opendir=originalOpendir;
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A Whole Workspace ignores watcher blind spots wholly covered by explicit exclusions',async()=>{
    const storage=file('s4a-covered-watcher-storage');
    tracker.storageUri=Uri.file(storage);
    const vendor=file('vendor');
    fs.mkdirSync(vendor,{recursive:true});
    fs.writeFileSync(path.join(vendor,'ignored.txt'),'ignored');
    const relativeVendor=path.relative(root,vendor).split(path.sep).join('/');
    const roots=tracker.currentWorkspaceRootIdentities();
    const before=tracker.getEffectiveMonitoringScope();
    vscodeExcludes['files.watcherExclude']={[`${relativeVendor}/**`]:true};
    const scope={
        kind:'configured',mode:'wholeWorkspace',
        roots:roots.map(identity=>({...identity})),
        includes:[],excludes:[{scope:'all',pattern:`${relativeVendor}/**`}],scopeRevision:''
    };
    scope.scopeRevision=createHash('sha256').update(JSON.stringify({
        model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
    })).digest('hex');
    const result=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
    assert.equal(result.status,'applied',JSON.stringify(result));
    assert.equal(tracker.getOriginalContent(path.join(vendor,'ignored.txt')),undefined,
        'the explicitly excluded blind spot remains outside target scope');
    assert.notDeepEqual(tracker.getEffectiveMonitoringScope(),before);
    assert.equal(await tracker.flushPendingPersistence(),true);
    await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));
    const restored=await tracker.restorePersistedState();
    assert.equal(restored,'restored',
        'an explicitly excluded watcher blind spot must not pause a persisted Whole Workspace scope');
    assert.equal(tracker.getEffectiveMonitoringScope().mode,'wholeWorkspace');
});

for(const scenario of [
    {name:'identical wildcard exclusion',watcher:'**/generated/**',exclude:'**/generated/**',visible:true},
    {name:'universal wildcard exclusion',watcher:'**/generated/**',exclude:'**',visible:false}
]) test(`S4-A Whole Workspace accepts ${scenario.name} covering watcher blind spots`,async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('wildcard-watch-workspace');
    const generated=path.join(workspaceRoot,'generated');
    fs.mkdirSync(generated,{recursive:true});
    fs.writeFileSync(path.join(workspaceRoot,'ProbeName'),'probe');
    fs.writeFileSync(path.join(generated,'hidden.txt'),'hidden');
    const visible=path.join(workspaceRoot,'visible.txt');
    fs.writeFileSync(visible,'visible');
    const folder={uri:Uri.file(workspaceRoot),name:'wildcard-watch'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative===''||(
            relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
        ) ? folder : undefined;
    };
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        vscodeExcludes['files.watcherExclude']={[scenario.watcher]:true};
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),
            includes:[],excludes:[{scope:'all',pattern:scenario.exclude}],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');

        const result=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
        assert.equal(result.status,'applied',JSON.stringify(result));
        assert.equal(tracker.getOriginalContent(path.join(generated,'hidden.txt')),undefined,
            'watcher-hidden resources must also be outside the configured scope');
        assert.equal(tracker.getOriginalContent(visible),scenario.visible?'visible':undefined);
    } finally {
        vscodeExcludes['files.watcherExclude']={};
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A exact watcher prefix is not covered by a descendant-only exclusion',async()=>{
    const vendor=file('exact-watcher-vendor');
    fs.mkdirSync(vendor,{recursive:true});
    fs.writeFileSync(path.join(vendor,'child.txt'),'child');
    const relativeVendor=path.relative(root,vendor).split(path.sep).join('/');
    vscodeExcludes['files.watcherExclude']={[relativeVendor]:true};
    const roots=tracker.currentWorkspaceRootIdentities();
    const scope={
        kind:'configured',mode:'wholeWorkspace',
        roots:roots.map(identity=>({...identity})),
        includes:[],excludes:[{scope:'all',pattern:`${relativeVendor}/**`}],scopeRevision:''
    };
    scope.scopeRevision=createHash('sha256').update(JSON.stringify({
        model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
    })).digest('hex');
    const result=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
    assert.equal(result.status,'applied',JSON.stringify(result));
    assert.ok(tracker.supplementalCoverageRoots.has(path.resolve(vendor)));
});

test('S4-A Whole Workspace discovery skips generic explicit-include findFiles fallback',async()=>{
    const vendor=file('whole-fallback-vendor');
    fs.mkdirSync(vendor,{recursive:true});
    fs.writeFileSync(path.join(vendor,'child.txt'),'child');
    const relativeVendor=path.relative(root,vendor).split(path.sep).join('/');
    const roots=tracker.currentWorkspaceRootIdentities();
    const scope={
        kind:'configured',mode:'wholeWorkspace',
        roots:roots.map(identity=>({...identity})),
        includes:[{scope:'all',path:relativeVendor}],
        excludes:[{scope:'all',pattern:`${relativeVendor}/**`}],scopeRevision:''
    };
    scope.scopeRevision=createHash('sha256').update(JSON.stringify({
        model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
    })).digest('hex');
    tracker.effectiveMonitoringScope=scope;
    await tracker.refreshIgnoreMatchers();
    const originalFindFiles=vscode.workspace.findFiles;
    let findCalls=0;
    vscode.workspace.findFiles=async()=>{
        findCalls++;
        throw error('unbounded-include-fallback');
    };
    try{
        const files=await tracker.findScopeFilesUnderDirectory(root);
        assert.equal(findCalls,0,'Whole Workspace discovery must remain on the bounded direct enumerator');
        assert.equal(files.some(uri=>uri.fsPath===path.join(vendor,'child.txt')),false,
            'explicitly excluded descendants remain outside Whole Workspace discovery');
    } finally {
        vscode.workspace.findFiles=originalFindFiles;
    }
});

for (const slice of ['.difftracker', '.difftracker/comments', '.vscode/.difftracker/comments'])
test('Managed project boundary survives nested workspace root: ' + slice, async () => {
    const { isManagedProject } = require('../out/agentIntegration.js');
    const { validateAndCanonicalizeScope, evaluateConfiguredScope } = require('../out/monitoringScope.js');
    const previousFolders = vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
    const outer = file('managed-outer');
    const nested = path.join(outer, slice);
    const legacy = slice.startsWith('.vscode');
    const relative = slice === '.difftracker' ? 'comments/C12345678.json' : 'C12345678.json';
    const target = path.join(nested, relative);
    const manifest = path.join(outer, '.difftracker/manifest.json');
    fs.mkdirSync(path.join(outer, '.difftracker/comments'), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(target, 'comment');
    fs.writeFileSync(path.join(nested, 'notes.md'), 'notes');
    fs.writeFileSync(path.join(outer, 'ordinary.txt'), 'ordinary');
    const folders = [{ name: 'nested', uri: Uri.file(nested) }, { name: 'outer', uri: Uri.file(outer) }];
    try {
        vscode.workspace.workspaceFolders = folders;
        vscode.workspace.getWorkspaceFolder = uri => folders.find(folder =>
            uri.fsPath === folder.uri.fsPath || uri.fsPath.startsWith(folder.uri.fsPath + path.sep));
        await tracker.dispose();
        tracker = new DiffTracker();
        tracker.isRecording = true;
        tracker.externalWatcherEnabled = true;
        tracker.snapshotInitialized = true;
        const roots = tracker.currentWorkspaceRootIdentities();
        const request = { mode: 'rules', includes: [{ scope: 'folder', folder: 'nested', path: relative }], excludes: [] };
        const included = validateAndCanonicalizeScope(request, roots);
        assert.equal(included.ok, true);
        const whole = validateAndCanonicalizeScope({ mode: 'wholeWorkspace', includes: [], excludes: [] }, roots);
        assert.equal(whole.ok, true);
        tracker.effectiveMonitoringScope = { kind: 'configured', ...whole.scope };
        await tracker.refreshIgnoreMatchers();
        assert.equal(tracker.isPathIgnored(Uri.file(target)), false);
        fs.writeFileSync(manifest, JSON.stringify({ format: 'difftracker.review-comments', version: 1,
            id: '01234567-89ab-4cde-8012-3456789abcde' }));
        assert.equal(isManagedProject(outer), true);
        const preflight = await tracker.preflightConfiguredMonitoringScope(whole.scope, () => true);
        assert.equal(preflight.status, 'ready', JSON.stringify(preflight));
        const files = await tracker.findScopeFilesUnderDirectory(nested);
        assert.deepEqual({
            candidates: preflight.candidateFiles,
            files: files.map(uri => path.basename(uri.fsPath)).sort(),
            ignored: tracker.isPathIgnored(Uri.file(target)),
            blocked: !!tracker.validateResourceTarget(target),
            includeAllowed: validateAndCanonicalizeScope(request, roots).ok,
            existingInclude: evaluateConfiguredScope(included.scope, 'nested', relative, true).source
        }, {
            candidates: legacy ? 2 : 1, files: legacy ? ['notes.md'] : [],
            ignored: true, blocked: true, includeAllowed: false, existingInclude: 'hardBoundary'
        });
        assert.equal(validateAndCanonicalizeScope(request, roots.filter(root => root.name === 'nested')).ok, true,
            'a managed project outside all open roots cannot claim the nested workspace');
        assert.equal(evaluateConfiguredScope(whole.scope, 'nested', '', false, true).monitored, legacy);
        if (legacy) {
            assert.equal(tracker.validateResourceTarget(path.join(nested, 'notes.md')), undefined);
            const other = path.join(path.dirname(outer), path.basename(outer).toUpperCase());
            const alternate = path.join(other, slice);
            if (alternate !== nested && fs.existsSync(alternate)) {
                folders[0] = { name: 'nested', uri: Uri.file(alternate) };
                try {
                    const note = path.join(nested, 'notes.md');
                    const alias = path.join(alternate, 'notes.md');
                    assert.equal(tracker.canonicalTrackingPath(note), tracker.canonicalTrackingPath(alias));
                    tracker.fileSnapshots.set(note, 'earlier snapshot');
                    assert.equal(tracker.getOriginalContent(alias), 'earlier snapshot', 'preserve an existing outer key');
                    tracker.fileSnapshots.delete(note);
                } finally { folders[0] = { name: 'nested', uri: Uri.file(nested) }; }
            }
            if (process.platform !== 'win32' && !fs.existsSync(alternate)) {
                fs.mkdirSync(other);
                fs.writeFileSync(path.join(other, 'control.txt'), 'ordinary');
                fs.symlinkSync(path.join(outer, '.vscode'), path.join(other, '.vscode'), 'dir');
                folders[1] = { name: 'outer', uri: Uri.file(other) };
                try {
                    const linked = path.join(alternate, 'notes.md');
                    assert.ok(tracker.validateResourceTarget(linked));
                    assert.equal(tracker.canonicalTrackingPath(linked), linked, 'a linked path cannot borrow another root');
                } finally { folders[1] = { name: 'outer', uri: Uri.file(outer) }; }
            }
            assert.equal(validateAndCanonicalizeScope({ ...request, includes: [
                { scope: 'folder', folder: 'nested', path: 'notes.md' }
            ] }, roots).ok, true);
        } else {
            assert.deepEqual(await tracker.findScopeFilesUnderDirectory(nested, { remainingEntries: 0 }), [],
                'a protected workspace seed must be pruned before charging directory entries');
        }
        fs.writeFileSync(manifest, '{}');
        assert.equal(tracker.isPathIgnored(Uri.file(target)), false, 'do not retain stale ownership');
    } finally {
        vscode.workspace.workspaceFolders = previousFolders;
        vscode.workspace.getWorkspaceFolder = previousGetWorkspaceFolder;
    }
});

test('S4-A per-folder Whole Workspace scans do not reseed nested roots into the shared work budget',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const outerRoot=file('per-folder-outer');
    const nestedRoot=path.join(outerRoot,'nested');
    fs.mkdirSync(nestedRoot,{recursive:true});
    const outerProbe=path.join(outerRoot,'ProbeName');
    const outerFile=path.join(outerRoot,'outer.txt');
    const nestedProbe=path.join(nestedRoot,'ProbeName');
    const nestedFile=path.join(nestedRoot,'nested.txt');
    fs.writeFileSync(outerProbe,'outer probe');
    fs.writeFileSync(outerFile,'outer');
    fs.writeFileSync(nestedProbe,'nested probe');
    fs.writeFileSync(nestedFile,'nested');
    const outer={uri:Uri.file(outerRoot),name:'outer'};
    const nested={uri:Uri.file(nestedRoot),name:'nested'};
    const getFolder=uri=>[nested,outer].find(folder=>{
        const relative=path.relative(folder.uri.fsPath,uri.fsPath);
        return relative===''||(
            relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
        );
    });
    try{
        vscode.workspace.workspaceFolders=[outer,nested];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        tracker.effectiveMonitoringScope=scope;
        await tracker.refreshIgnoreMatchers();

        // Unique per-folder traversal inspects 3 outer entries (including the
        // nested-root boundary) plus 2 nested entries. Reseeding the nested root
        // during the outer call would consume 7 entries and fail this budget.
        const budget={remainingEntries:5};
        const outerFiles=await tracker.findScopeFilesUnderDirectory(outerRoot,budget);
        const nestedFiles=await tracker.findScopeFilesUnderDirectory(nestedRoot,budget);
        assert.equal(budget.remainingEntries,0);
        assert.equal(outerFiles.some(uri=>uri.fsPath===nestedFile),false,
            'the parent per-folder scan must stop at the nested workspace boundary');
        assert.equal(nestedFiles.some(uri=>uri.fsPath===nestedFile),true);
    } finally {
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A Whole Workspace restore shares traversal and capacity budgets across roots',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const rootA=file('restore-budget-root-a');
    const rootB=file('restore-budget-root-b');
    fs.mkdirSync(rootA,{recursive:true});
    fs.mkdirSync(rootB,{recursive:true});
    fs.writeFileSync(path.join(rootA,'ProbeName'),'a');
    fs.writeFileSync(path.join(rootB,'ProbeName'),'b');
    const folderA={uri:Uri.file(rootA),name:'restore-a'};
    const folderB={uri:Uri.file(rootB),name:'restore-b'};
    const getFolder=uri=>[folderA,folderB].find(folder=>{
        const relative=path.relative(folder.uri.fsPath,uri.fsPath);
        return relative===''||(
            relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
        );
    });
    try{
        vscode.workspace.workspaceFolders=[folderA,folderB];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        tracker.effectiveMonitoringScope=scope;

        tracker.maxPersistedSnapshots=1;
        await assert.rejects(
            ()=>tracker.discoverRestoredFiles(tracker.sessionEpoch),
            /snapshot capacity.*exceed/i,
            'restore capacity must be shared across roots rather than reset per folder'
        );
        assert.equal(tracker.fileSnapshots.size,0,
            'capacity failure happens before restored candidates are published');

        tracker.maxPersistedSnapshots=100;
        tracker.maxScopePreflightEntries=1;
        await assert.rejects(
            ()=>tracker.discoverRestoredFiles(tracker.sessionEpoch),
            /preparation work budget.*directory entries/i,
            'restore traversal budget must be shared across roots rather than reset per folder'
        );
        assert.equal(tracker.fileSnapshots.size,0,
            'work-budget failure also leaves restore candidate publication untouched');
    } finally {
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A Whole Workspace assigns nested paths to the deepest workspace root once',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const parentRoot=file('nested-owner-parent');
    const childRoot=path.join(parentRoot,'pkg');
    fs.mkdirSync(childRoot,{recursive:true});
    fs.writeFileSync(path.join(parentRoot,'ProbeName'),'parent');
    fs.writeFileSync(path.join(childRoot,'ProbeName'),'child');
    fs.writeFileSync(path.join(childRoot,'leaf.txt'),'leaf');
    const parentFolder={uri:Uri.file(parentRoot),name:'parent'};
    const childFolder={uri:Uri.file(childRoot),name:'child'};
    const getFolder=uri=>{
        const inRoot=folder=>{
            const relative=path.relative(folder.uri.fsPath,uri.fsPath);
            return relative===''||(relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative));
        };
        return [childFolder,parentFolder].find(inRoot);
    };
    try{
        vscode.workspace.workspaceFolders=[parentFolder,childFolder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        tracker.maxScopePreflightEntries=4;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),includes:[],excludes:[],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        tracker.effectiveMonitoringScope=scope;
        await tracker.refreshIgnoreMatchers();

        const preflight=await tracker.preflightConfiguredMonitoringScope(scope,()=>true);
        assert.equal(preflight.status,'ready',JSON.stringify(preflight));
        assert.equal(preflight.truncated,false,'nested child root must not consume the entry budget twice');
        assert.equal(preflight.inspectedEntries,4);

        const budget={remainingEntries:4};
        const files=await tracker.enumerateConfiguredCandidateFiles(
            scope,tracker.sessionEpoch,undefined,undefined,budget
        );
        const canonical=new Set(files.map(filePath=>path.resolve(filePath)));
        assert.equal(canonical.size,3);
        assert.ok(canonical.has(path.resolve(path.join(parentRoot,'ProbeName'))));
        assert.ok(canonical.has(path.resolve(path.join(childRoot,'ProbeName'))));
        assert.ok(canonical.has(path.resolve(path.join(childRoot,'leaf.txt'))));
        assert.equal(budget.remainingEntries,0);
    } finally {
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A restore filters out-of-scope open editors before charging shared capacity',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('restore-open-filter-workspace');
    fs.mkdirSync(workspaceRoot,{recursive:true});
    const probe=path.join(workspaceRoot,'ProbeName');
    const baseline=path.join(workspaceRoot,'baseline.txt');
    const excludedDir=path.join(workspaceRoot,'excluded');
    const excluded=path.join(excludedDir,'open.txt');
    const external=file('restore-open-filter-external.txt');
    fs.mkdirSync(excludedDir,{recursive:true});
    fs.writeFileSync(probe,'probe');
    fs.writeFileSync(baseline,'baseline');
    fs.writeFileSync(excluded,'excluded open');
    fs.writeFileSync(external,'external open');

    const folder={uri:Uri.file(workspaceRoot),name:'restore-open-filter'};
    const getFolder=uri=>{
        const relative=path.relative(workspaceRoot,uri.fsPath);
        return relative===''||(
            relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative)
        ) ? folder : undefined;
    };
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        const roots=tracker.currentWorkspaceRootIdentities();
        const scope={
            kind:'configured',mode:'wholeWorkspace',
            roots:roots.map(identity=>({...identity})),
            includes:[],excludes:[{scope:'all',pattern:'excluded/**'}],scopeRevision:''
        };
        scope.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
        })).digest('hex');
        tracker.effectiveMonitoringScope=scope;
        // Real restore refreshes ignore/scope matchers before offline discovery.
        // Preserve that production precondition for this custom workspace fixture.
        await tracker.refreshIgnoreMatchers();

        tracker.fileSnapshots.set(probe,'probe');
        tracker.fileSnapshots.set(baseline,'baseline');
        tracker.baselineExistingFiles.add(probe);
        tracker.baselineExistingFiles.add(baseline);
        tracker.maxPersistedSnapshots=2;

        document(excluded);
        document(external);

        await tracker.discoverRestoredFiles(tracker.sessionEpoch);
        assert.equal(tracker.fileSnapshots.size,2,
            'out-of-scope open editors must not consume capacity or become restore candidates');
        assert.equal(tracker.getOriginalContent(excluded),undefined);
        assert.equal(tracker.getOriginalContent(external),undefined);
    } finally {
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});

test('S4-A watcher-excluded include shadowed by explicit exclusion does not require S4-B',async()=>{
    const storage=file('s4a-shadowed-include-storage');
    tracker.storageUri=Uri.file(storage);
    const vendor=file('shadowed-vendor');
    fs.mkdirSync(vendor,{recursive:true});
    const shadowed=path.join(vendor,'file.txt');
    fs.writeFileSync(shadowed,'shadowed');
    const relativeVendor=path.relative(root,vendor).split(path.sep).join('/');
    const relativeFile=path.relative(root,shadowed).split(path.sep).join('/');
    vscodeExcludes['files.watcherExclude']={[`${relativeVendor}/**`]:true};
    const roots=tracker.currentWorkspaceRootIdentities();
    const scope={
        kind:'configured',mode:'wholeWorkspace',
        roots:roots.map(identity=>({...identity})),
        includes:[{scope:'all',path:relativeFile}],
        excludes:[{scope:'all',pattern:`${relativeVendor}/**`}],
        scopeRevision:''
    };
    scope.scopeRevision=createHash('sha256').update(JSON.stringify({
        model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
    })).digest('hex');

    const result=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
    assert.equal(result.status,'applied',JSON.stringify(result));
    assert.equal(tracker.getOriginalContent(shadowed),undefined,
        'excluded include target remains outside the effective monitoring scope');
    assert.equal(await tracker.flushPendingPersistence(),true);
    await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),'restored',
        'restore must preserve exclusion precedence over the shadowed include');
});

test('S4-B Rules file include under a literal watcher blind directory does not promote its parent',async()=>{
    const vendor=file('watcher-ancestor-vendor');
    const includeFile=path.join(vendor,'file.txt');
    fs.mkdirSync(vendor,{recursive:true});
    fs.writeFileSync(includeFile,'included');
    const relativeVendor=path.relative(root,vendor).split(path.sep).join('/');
    const relativeFile=path.relative(root,includeFile).split(path.sep).join('/');
    vscodeExcludes['files.watcherExclude']={[relativeVendor]:true};
    const roots=tracker.currentWorkspaceRootIdentities();
    const scope={
        kind:'configured',mode:'rules',
        roots:roots.map(identity=>({...identity})),
        includes:[{scope:'all',path:relativeFile}],excludes:[],scopeRevision:''
    };
    scope.scopeRevision=createHash('sha256').update(JSON.stringify({
        model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
    })).digest('hex');

    const before=tracker.getEffectiveMonitoringScope();
    const result=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
    assert.equal(result.status,'requiresS4',JSON.stringify(result));
    assert.deepEqual(tracker.getEffectiveMonitoringScope(),before);
    assert.equal(tracker.supplementalCoverageRoots.size,0);
    assert.equal(nativeDirectoryWatchers.some(w=>w.active),false);
});

test('S4-A Rules include prefix still requires coverage when only descendants are excluded',async()=>{
    const vendor=file('rules-prefix-vendor');
    fs.mkdirSync(vendor,{recursive:true});
    fs.writeFileSync(path.join(vendor,'child.txt'),'child');
    const relativeVendor=path.relative(root,vendor).split(path.sep).join('/');
    const roots=tracker.currentWorkspaceRootIdentities();
    const scope={
        kind:'configured',mode:'rules',
        roots:roots.map(identity=>({...identity})),
        includes:[{scope:'all',path:relativeVendor}],
        excludes:[{scope:'all',pattern:`${relativeVendor}/**`}],
        scopeRevision:''
    };
    scope.scopeRevision=createHash('sha256').update(JSON.stringify({
        model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
    })).digest('hex');

    vscodeExcludes['files.watcherExclude']={[relativeVendor]:true};
    const exact=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
    assert.equal(exact.status,'applied',JSON.stringify(exact));
    assert.ok(tracker.supplementalCoverageRoots.has(path.resolve(vendor)),
        'literal blind include prefix receives owned supplemental coverage');

    vscodeExcludes['files.watcherExclude']={[`${relativeVendor}/**`]:true};
    const descendantsOnly=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
    assert.equal(descendantsOnly.status,'applied',JSON.stringify(descendantsOnly));
});

test('S4-A Whole Workspace still defers host watcher blind spots to S4-B without publication',async()=>{
    const roots=tracker.currentWorkspaceRootIdentities();
    const before=tracker.getEffectiveMonitoringScope();
    vscodeExcludes['files.watcherExclude']={'**/node_modules/*/**':true};
    const scope={
        kind:'configured',mode:'wholeWorkspace',
        roots:roots.map(identity=>({...identity})),
        includes:[],excludes:[],scopeRevision:'s4a-whole-watcher-gap'
    };
    const result=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
    assert.equal(result.status,'requiresS4',JSON.stringify(result));
    assert.match(result.reason,/supplemental|unsupported files\.watcherExclude/i);
    assert.deepEqual(tracker.getEffectiveMonitoringScope(),before);
});

test('S3 restore-prefixed ordinary files are not treated as watcher hard boundaries',async()=>{
    const includeDir=file('scope-restore-prefix');
    fs.mkdirSync(includeDir,{recursive:true});
    const roots=[{
        name:'test',
        uri:Uri.file(root).toString(),
        caseSensitive:process.platform!=='win32'&&process.platform!=='darwin'
    }];
    vscodeExcludes['files.watcherExclude']={'**/.difftracker-restore-*':true};
    const scope={
        kind:'configured',mode:'rules',roots,
        includes:[{scope:'all',path:path.relative(root,includeDir).split(path.sep).join('/')}],
        excludes:[],scopeRevision:'restore-prefix-watch-gap'
    };
    const result=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
    assert.equal(result.status,'applied',JSON.stringify(result));
    assert.ok(tracker.supplementalCoverageRoots.has(path.resolve(includeDir)));
    assert.ok(nativeDirectoryWatchers.some(w=>w.active&&path.resolve(String(w.directory))===path.resolve(includeDir)),
        'the pattern remains a coverage obligation and requires an owned direct watch');
});

test('S3 missing explicit include that becomes a directory drops its absent-file sentinel across restore',async()=>{
    const target=file('scope-later-directory');
    const storage=file('scope-later-directory-storage');
    tracker.storageUri=Uri.file(storage);
    const roots=[{
        name:'test',
        uri:Uri.file(root).toString(),
        caseSensitive:process.platform!=='win32'&&process.platform!=='darwin'
    }];
    const scope={
        kind:'configured',mode:'rules',roots,
        includes:[{scope:'all',path:path.relative(root,target).split(path.sep).join('/')}],
        excludes:[],scopeRevision:''
    };
    scope.scopeRevision=createHash('sha256').update(JSON.stringify({
        model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
    })).digest('hex');
    assert.equal((await tracker.applyConfiguredMonitoringScope(scope,false,()=>true)).status,'applied');
    assert.equal(tracker.fileSnapshots.has(target),true,'missing include starts with an absent-file sentinel');
    assert.equal(tracker.baselineExistingFiles.has(target),false);

    fs.mkdirSync(target);
    await tracker.onExternalFileCreated(Uri.file(target));
    assert.equal(tracker.fileSnapshots.has(target),false,'directory observation removes the file sentinel');
    assert.equal(pending(target),undefined);
    assert.equal(await tracker.flushPendingPersistence(),true);

    await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),'restored');
    assert.equal(tracker.fileSnapshots.has(target),false);
    assert.equal(pending(target),undefined,'restoring the directory must not create a Resource is a directory review');
});

test('S3 watcherExclude change pauses an already-effective include and persists the gap',async()=>{
    const includeFile=file('scope-dynamic.txt');
    fs.writeFileSync(includeFile,'baseline');
    const storage=file('scope-dynamic-storage');
    tracker.storageUri=Uri.file(storage);
    const roots=[{
        name:'test',
        uri:Uri.file(root).toString(),
        caseSensitive:process.platform!=='win32'&&process.platform!=='darwin'
    }];
    const scope={
        kind:'configured',mode:'rules',roots,
        includes:[{scope:'all',path:path.relative(root,includeFile).split(path.sep).join('/')}],
        excludes:[],scopeRevision:''
    };
    scope.scopeRevision=createHash('sha256').update(JSON.stringify({
        model:1,mode:scope.mode,roots:scope.roots,includes:scope.includes,excludes:scope.excludes
    })).digest('hex');
    assert.equal((await tracker.applyConfiguredMonitoringScope(scope,false,()=>true)).status,'applied');

    vscodeExcludes['files.watcherExclude']={[`**/${path.basename(includeFile)}`]:true};
    configurationChanged({affectsConfiguration:key=>key==='files.watcherExclude'});
    await waitUntil(()=>!tracker.getIsRecording()&&tracker.baselineBuilding&&!tracker.snapshotInitialized);
    assert.equal(await tracker.flushPendingPersistence(),true);
    const saved=JSON.parse(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'));
    assert.equal(saved.isRecording,false);
    assert.equal(saved.baselineState,'building');

    await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));
    assert.equal(await tracker.restorePersistedState(),'incomplete');
    assert.equal(tracker.getIsRecording(),false);
});

test('S3 watcherExclude changing during scope preparation cannot publish the candidate',async()=>{
    const includeFile=file('scope-race.txt');
    fs.writeFileSync(includeFile,'candidate baseline');
    const roots=[{
        name:'test',
        uri:Uri.file(root).toString(),
        caseSensitive:process.platform!=='win32'&&process.platform!=='darwin'
    }];
    const scope={
        kind:'configured',mode:'rules',roots,
        includes:[{scope:'all',path:path.relative(root,includeFile).split(path.sep).join('/')}],
        excludes:[],scopeRevision:'race-watch-gap'
    };
    const before=tracker.getEffectiveMonitoringScope();
    const gate=pause(includeFile,'read');
    const applying=tracker.applyConfiguredMonitoringScope(scope,false,()=>true);
    await gate.entered;
    vscodeExcludes['files.watcherExclude']={[`**/${path.basename(includeFile)}`]:true};
    configurationChanged({affectsConfiguration:key=>key==='files.watcherExclude'});
    gate.release();
    const result=await applying;
    assert.notEqual(result.status,'applied',JSON.stringify(result));
    assert.deepEqual(tracker.getEffectiveMonitoringScope(),before);
});

test('S3 pure workspace-root removal can publish a configured contraction without clearing pending review',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders;
    const previousGetWorkspaceFolder=vscode.workspace.getWorkspaceFolder;
    const rootA=path.join(root,'scope-root-a'),rootB=path.join(root,'scope-root-b');
    fs.mkdirSync(rootA,{recursive:true});fs.mkdirSync(rootB,{recursive:true});
    fs.writeFileSync(path.join(rootA,'ProbeName'),'a');
    fs.writeFileSync(path.join(rootB,'ProbeName'),'b');
    const folders=[{uri:Uri.file(rootA),name:'a'},{uri:Uri.file(rootB),name:'b'}];
    const getFolder=uri=>(vscode.workspace.workspaceFolders??[]).find(folder=>{
        const relative=path.relative(folder.uri.fsPath,uri.fsPath);
        return relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative);
    });
    try{
        vscode.workspace.workspaceFolders=folders;
        vscode.workspace.getWorkspaceFolder=getFolder;
        await tracker.dispose();
        tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;

        const verifiedRoots=tracker.currentWorkspaceRootIdentities();
        assert.equal(verifiedRoots.length,2);
        assert.ok(verifiedRoots.every(identity=>typeof identity.caseSensitive==='boolean'),
            'precondition: root-removal fixture must provide internally verified path identities');
        const initial={
            kind:'configured',mode:'rules',
            roots:verifiedRoots.map(identity=>({...identity})),
            includes:[],excludes:[{scope:'folder',folder:'b',pattern:'private/**'}],
            scopeRevision:''
        };
        initial.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:initial.mode,roots:initial.roots,includes:initial.includes,excludes:initial.excludes
        })).digest('hex');
        assert.equal((await tracker.applyConfiguredMonitoringScope(initial,false,()=>true)).status,'applied');

        const removedPending=path.join(rootB,'pending.txt');
        fs.writeFileSync(removedPending,'changed');
        tracker.fileSnapshots.set(removedPending,'baseline');
        tracker.baselineExistingFiles.add(removedPending);
        tracker.updateTrackedDiff(removedPending,'changed');
        assert.ok(pending(removedPending));

        vscode.workspace.workspaceFolders=[folders[0]];
        workspaceChanged({added:[],removed:[folders[1]]});
        const rootAIdentity=verifiedRoots.find(identity=>identity.name==='a');
        assert.ok(rootAIdentity);
        const reduced={
            kind:'configured',mode:'rules',
            roots:[{...rootAIdentity}],
            includes:[],excludes:[],scopeRevision:''
        };
        reduced.scopeRevision=createHash('sha256').update(JSON.stringify({
            model:1,mode:reduced.mode,roots:reduced.roots,includes:reduced.includes,excludes:reduced.excludes
        })).digest('hex');
        const result=await tracker.applyConfiguredMonitoringScope(reduced,false,()=>true);
        assert.equal(result.status,'applied',JSON.stringify(result));
        assert.equal(tracker.getEffectiveMonitoringScope().scopeRevision,reduced.scopeRevision);
        assert.equal(tracker.workspaceContextChanged,true,'review remains paused until explicit rebuild');
        assert.ok(pending(removedPending),'scope reconciliation itself must not destructively clear pending review');

        tracker.startRecording();
        await waitUntil(()=>tracker.getBaselineState()==='ready');
        assert.equal(tracker.getIsRecording(),true,'explicit rebuild can resume recording after the contraction is applied');
        assert.equal(tracker.workspaceContextChanged,false);
    } finally {
        vscode.workspace.workspaceFolders=previousFolders;
        vscode.workspace.getWorkspaceFolder=previousGetWorkspaceFolder;
    }
});


test('Issue #28 production pause producer and reactivation gate preserve one notice per baseline',async()=>{
    const ts=require('typescript'),vm=require('node:vm');
    const source=ts.createSourceFile('extension.ts',fs.readFileSync(new URL('../src/extension.ts',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true);
    const names=new Set(['gitPromptInFlight','gitPromptStateKey','persistedGitPromptShown',
        'gitPromptShown','gitPromptWriteQueue','persistGitPromptShown',
        'resetGitPromptOnBaselineChanged','handleGitContextEvent']);
    const declarations=[];
    const visit=node=>{
        if(ts.isVariableDeclaration(node)&&names.has(node.name.getText(source))){
            const kind=(node.parent.flags&ts.NodeFlags.Let)?'let':'const';
            declarations.push(`${kind} ${node.getText(source)};`);
        }
        ts.forEachChild(node,visit);
    };
    visit(source);
    assert.equal(declarations.length,names.size,'use production pause handler and persistence code');

    const records=new Map(), pending=[];
    const workspaceState={
        get:(key,defaultValue)=>records.get(key)??defaultValue,
        update:async(key,value)=>{records.set(key,structuredClone(value));}
    };
    let promptCount=0;
    const createHost=()=>{
        const sandbox={
            ...englishL10n,
            context:{workspaceState},diffTracker:tracker,runningExtensionTests:false,recordingRequest:0,
            gitContextMonitor:{},
            vscode:{workspace:{getConfiguration:()=>({get:()=>true})},window:{showWarningMessage:()=>{
                promptCount++;
                return new Promise(resolve=>pending.push(resolve));
            }}},
            rebuildGitBaseline:async()=>false
        };
        vm.createContext(sandbox);
        vm.runInContext(ts.transpileModule(
            `${declarations.join('\n')}
            globalThis.handle=handleGitContextEvent;
            globalThis.reset=resetGitPromptOnBaselineChanged;
            globalThis.flushPromptState=()=>gitPromptWriteQueue;
            globalThis.shown=()=>[...gitPromptShown];`,
            {compilerOptions:{target:ts.ScriptTarget.ES2022}}
        ).outputText,sandbox);
        const subscription=tracker.onDidTrackChanges(sandbox.reset);
        return {...sandbox,dispose:()=>subscription.dispose()};
    };
    // Scope the actual Stop -> Start to a small workspace. Rebuilding the
    // entire shared fixture here can make Windows regression runs needlessly slow.
    const originalFolders=vscode.workspace.workspaceFolders;
    const originalFolderResolver=vscode.workspace.getWorkspaceFolder;
    const repoRoot=file('git-pause-small-workspace');
    fs.mkdirSync(repoRoot,{recursive:true});
    fs.writeFileSync(path.join(repoRoot,'ProbeName'),'probe');
    const folder={uri:Uri.file(repoRoot),name:'git-pause-small-workspace'};
    vscode.workspace.workspaceFolders=[folder];
    vscode.workspace.getWorkspaceFolder=uri=>{
        const rel=path.relative(repoRoot,uri.fsPath);
        return rel===''||(rel!=='..'&&!rel.startsWith(`..${path.sep}`)&&!path.isAbsolute(rel))?folder:undefined;
    };
    try {
    const base={repoRoot,kind:'repository',headName:'main',headCommit:'aaa',detached:false,inProgress:false};
    const feature={...base,headName:'feature',headCommit:'bbb'};
    tracker.setBaselineGitContexts([base]);
    const firstHost=createHost();
    const first=firstHost.handle({kind:'changed',context:feature});
    await firstHost.handle({kind:'changed',context:feature});
    await firstHost.handle({kind:'removed',repoRoot});
    assert.equal(promptCount,1,'real tracker emits just one pause transition before dismiss');
    assert.equal(tracker.getPausedGitRepositories().length,1,'review remains paused');
    pending.shift()(undefined);
    await first;
    await firstHost.handle({kind:'changed',context:feature});
    assert.equal(promptCount,1,'dismiss and repeated Git events cannot create another modal');
    await firstHost.flushPromptState();
    assert.equal(records.get('diffTracker.gitPausePromptShown.v1').length,1);

    firstHost.dispose();
    // A new extension-host activation can reconstruct the same review before
    // it has observed an already-delivered pause; the workspace notification
    // receipt must survive the activation boundary.
    tracker.pausedGitRepositories.clear();
    const restoredHost=createHost();
    await restoredHost.handle({kind:'changed',context:feature});
    assert.equal(promptCount,1,'re-activation does not repeat the old pause prompt');
    assert.equal(tracker.getPausedGitRepositories().length,1);

    // Stop and Start replace the baseline, so an identical later branch
    // transition is a new pause episode and must be reported.
    tracker.stopRecording();
    tracker.startRecording();
    tracker.setBaselineGitContexts([base]);
    await restoredHost.flushPromptState();
    assert.equal(restoredHost.shown().length,0,'new baseline invalidates the prior notice receipt');
    assert.deepEqual(records.get('diffTracker.gitPausePromptShown.v1'),[]);
    const next=restoredHost.handle({kind:'changed',context:feature});
    assert.equal(promptCount,2,'same mismatch on a new baseline produces a new prompt');
    pending.shift()(undefined);
    await next;
    restoredHost.dispose();
    } finally {
        vscode.workspace.workspaceFolders=originalFolders;
        vscode.workspace.getWorkspaceFolder=originalFolderResolver;
    }
});

test('ISSUE-26 Unknown Reset establishes a text baseline without modifying disk and tracks later edits',async()=>{
    const p=file('unknown-reset-text.txt');
    fs.writeFileSync(p,'unverified current text');
    tracker.recordUnresolvedBaseline(p,'Prior before-image unknown');
    assert.equal(pending(p)?.reviewKind,'unknown');
    const token=tracker.getUnknownReviewToken(p);
    assert.ok(token);
    const writes=counters.write;
    const result=await tracker.resetUnknownBaseline(p,token);
    assert.equal(result.status,'success',JSON.stringify(result));
    assert.equal(disk(p),'unverified current text');
    assert.equal(tracker.getOriginalContent(p),'unverified current text');
    assert.equal(tracker.unresolvedBaselineFiles.has(p),false);
    assert.equal(pending(p),undefined);
    assert.ok(counters.write>=writes,'only session persistence may write, never the workspace file');
    fs.writeFileSync(p,'future edit');
    await scan(p);
    assert.equal(pending(p)?.reviewKind,'text');
    assert.equal(pending(p)?.originalContent,'unverified current text');
});
test('ISSUE-26 Unknown Reset establishes opaque and proven-missing baselines',async()=>{
    const opaque=file('unknown-reset.png');
    fs.writeFileSync(opaque,Buffer.from([0,1,2,3]));
    tracker.recordUnresolvedBaseline(opaque,'Unknown opaque before-image');
    const result=await tracker.resetUnknownBaseline(opaque,tracker.getUnknownReviewToken(opaque));
    assert.equal(result.status,'success',JSON.stringify(result));
    assert.ok(tracker.opaqueBaselineFiles.has(opaque));
    assert.equal(pending(opaque),undefined);
    fs.writeFileSync(opaque,Buffer.from([0,1,9,3]));
    await scan(opaque);
    assert.equal(pending(opaque)?.reviewKind,'opaque');

    const missing=file('unknown-reset-missing.txt');
    tracker.recordUnresolvedBaseline(missing,'Unknown missing file');
    assert.equal((await tracker.resetUnknownBaseline(missing,tracker.getUnknownReviewToken(missing))).status,'success');
    assert.equal(fs.existsSync(missing),false);
    assert.equal(tracker.fileSnapshots.get(missing),'');
    assert.equal(tracker.baselineExistingFiles.has(missing),false);
    fs.writeFileSync(missing,'created later');
    await scan(missing);
    assert.equal(pending(missing)?.reviewKind,'text');
    assert.equal(pending(missing)?.baselineExists,false);
});
test('ISSUE-26 Unknown Reset refuses stale, dirty and unreadable file states',async()=>{
    const stale=file('unknown-reset-stale.txt');
    fs.writeFileSync(stale,'text');
    tracker.recordUnresolvedBaseline(stale,'Before unknown');
    const token=tracker.getUnknownReviewToken(stale);
    tracker.markFileUnavailable(stale,'New uncertainty');
    assert.equal((await tracker.resetUnknownBaseline(stale,token)).status,'conflict');
    assert.ok(tracker.unresolvedBaselineFiles.has(stale));

    const dirty=file('unknown-reset-dirty.txt');
    fs.writeFileSync(dirty,'unverified');
    tracker.recordUnresolvedBaseline(dirty,'Before unknown');
    const doc=document(dirty);
    doc.isDirty=true;
    assert.equal((await tracker.resetUnknownBaseline(dirty,tracker.getUnknownReviewToken(dirty))).status,'conflict');
    assert.ok(tracker.unresolvedBaselineFiles.has(dirty));
    doc.isDirty=false;

    const covered=file('unknown-reset-covered.txt');
    fs.writeFileSync(covered,'current');
    tracker.recordUnresolvedBaseline(covered,'Before unknown');
    tracker.setSubtreeCoverageGap(path.dirname(covered),'directory-runtime-coverage-gap','Watcher failed');
    const coverageConflict=await tracker.resetUnknownBaseline(covered,tracker.getUnknownReviewToken(covered));
    assert.equal(coverageConflict.status,
        'conflict','unknown reset must not promise future monitoring under a known coverage gap');
    assert.equal(coverageConflict.monitoringRecovery,'check','the notification may offer only the safe coverage check, not Reset');
    assert.equal(disk(covered),'current');
    assert.ok(tracker.unresolvedBaselineFiles.has(covered));
    tracker.clearCoverageGap(path.dirname(covered),'subtree');

    const inaccessible=file('unknown-reset-inaccessible.txt');
    fs.writeFileSync(inaccessible,'not readable now');
    tracker.recordUnresolvedBaseline(inaccessible,'Before unknown');
    faults.set(inaccessible,{read:error('NoPermissions')});
    const result=await tracker.resetUnknownBaseline(inaccessible,tracker.getUnknownReviewToken(inaccessible));
    assert.equal(result.status,'needsAttention',JSON.stringify(result));
    assert.ok(tracker.unresolvedBaselineFiles.has(inaccessible));
});
for(const phase of ['read','persistence']) test(`ISSUE-26 Unknown Reset preserves uncertainty when coverage fails during ${phase}`,async()=>{
    const storage=file(`unknown-late-gap-storage-${phase}`);
    await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));
    tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
    const directory=file(`unknown-late-gap-${phase}`);
    fs.mkdirSync(directory);
    const p=path.join(directory,'item.txt');
    fs.writeFileSync(p,'current');
    tracker.recordUnresolvedBaseline(p,'Unknown before-image');
    assert.equal(await tracker.flushPendingPersistence(),true);
    const gate=phase==='read'?pause(p,'read'):pause(path.join(storage,'session-state.tmp.json'),'write');
    const operation=tracker.resetUnknownBaseline(p,tracker.getUnknownReviewToken(p));
    await gate.entered;
    tracker.setSubtreeCoverageGap(path.dirname(p),'directory-runtime-coverage-gap','Watcher failed during reset');
    gate.release();
    const result=await operation;
    assert.notEqual(result.status,'success','late loss of ongoing coverage must invalidate Unknown reset');
    assert.equal(tracker.unresolvedBaselineFiles.get(p),'Unknown before-image');
    assert.equal(tracker.getOriginalContent(p),undefined);
    assert.equal(pending(p)?.reviewKind,'unknown');
    assert.ok(tracker.getSubtreeCoverageGaps().some(gap=>gap.targetPath===path.dirname(p)));
    assert.equal(disk(p),'current');
    assert.equal(await tracker.flushPendingPersistence(),true);
    assert.ok(fs.readFileSync(path.join(storage,'session-state.json'),'utf8').includes('Unknown before-image'));
});
for(const phase of ['write','copy']) test(`ISSUE-26 Unknown Reset preserves uncertainty when an editor becomes dirty during persistence ${phase}`,async()=>{
    const storage=file(`unknown-late-dirty-storage-${phase}`);
    await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));
    tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
    const p=file(`unknown-late-dirty-${phase}.txt`);
    fs.writeFileSync(p,'current disk text');
    const doc=document(p);
    tracker.recordUnresolvedBaseline(p,'Original unknown before-image');
    assert.equal(await tracker.flushPendingPersistence(),true);
    const persisted=fs.readFileSync(path.join(storage,'session-state.json'),'utf8');
    const token=tracker.getUnknownReviewToken(p);
    const before={apply:counters.apply,save:counters.save};
    const gate=pause(path.join(storage,phase==='write'?'session-state.tmp.json':'session-state.json'),phase);
    const operation=tracker.resetUnknownBaseline(p,token);
    await gate.entered;
    doc.text='new unsaved editor text';doc.isDirty=true;doc.version++;
    tracker.onDocumentChanged({document:doc});
    assert.deepEqual(tracker.getUnknownReviewToken(p),token,
        'the production document event has not yet published its debounced review');
    gate.release();
    const result=await operation;
    assert.notEqual(result.status,'success','dirty editor must invalidate the durable Unknown reset');
    assert.equal(tracker.unresolvedBaselineFiles.get(p),'Original unknown before-image');
    assert.equal(tracker.getOriginalContent(p),undefined);
    assert.equal(tracker.baselineExistingFiles.has(p),false);
    assert.equal(tracker.opaqueBaselineFiles.has(p),false);
    assert.equal(pending(p)?.reviewKind,'unknown');
    assert.equal(pending(p)?.unavailableReason,'Original unknown before-image');
    assert.equal(tracker.getBaselineState(),'ready');
    assert.equal(doc.getText(),'new unsaved editor text');
    assert.equal(doc.isDirty,true);
    assert.equal(disk(p),'current disk text');
    assert.deepEqual({apply:counters.apply,save:counters.save},before);
    for(const name of ['session-state.json','session-state.last-good.json']) {
        assert.equal(fs.readFileSync(path.join(storage,name),'utf8'),persisted,
            'rollback restores the original durable uncertainty, including already-published state');
    }
    assert.equal(fs.existsSync(path.join(storage,'session-state.unsaved')),false);
});
for(const excludesTarget of [true,false]) test(`ISSUE-26 Unknown Reset rechecks live scope during persistence (excluded=${excludesTarget})`,async()=>{
    const storage=file(`unknown-late-scope-storage-${excludesTarget}`);
    await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));
    tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
    const directory=file('unknown-scope-watch-resume');
    fs.mkdirSync(directory);
    await tracker.onExternalFileCreated(Uri.file(directory));
    watchExclude=[path.basename(directory)+'/'];
    await tracker.refreshIgnoreMatchers();
    const p=file('unknown-late-scope.txt');
    fs.writeFileSync(p,'current disk text');
    tracker.recordUnresolvedBaseline(p,'Original unknown before-image');
    assert.equal(await tracker.flushPendingPersistence(),true);
    const token=tracker.getUnknownReviewToken(p);
    const persistGate=pause(path.join(storage,'session-state.tmp.json'),'write');
    const operation=tracker.resetUnknownBaseline(p,token);
    await persistGate.entered;
    const entered=deferred(),release=deferred(),open=fs.promises.opendir;
    fs.promises.opendir=async(target,...args)=>{
        if(path.resolve(String(target))===directory){entered.resolve();await release.promise;}
        return open(target,...args);
    };
    let refresh;
    try {
        watchExclude=[excludesTarget?path.basename(p):'unrelated-file.txt'];
        configurationChanged({affectsConfiguration:key=>key==='diffTracker.watchExclude'});
        refresh=tracker.ignoreRefreshPromise;
        await entered.promise;
        assert.equal(tracker.isPathIgnored(Uri.file(p)),excludesTarget,
            'live policy publishes before imported watcher resumption finishes');
        assert.deepEqual(tracker.getUnknownReviewToken(p),token,
            'review pruning has not run while physical watcher resumption is pending');
        persistGate.release();
        const result=await operation;
        if(excludesTarget) {
            assert.notEqual(result.status,'success','new exclusion must invalidate the durable Unknown reset');
            assert.equal(tracker.unresolvedBaselineFiles.get(p),'Original unknown before-image');
            assert.equal(tracker.getOriginalContent(p),undefined);
            assert.equal(pending(p)?.reviewKind,'unknown');
            for(const name of ['session-state.json','session-state.last-good.json']) {
                const persisted=JSON.parse(fs.readFileSync(path.join(storage,name),'utf8'));
                assert.deepEqual(persisted.unresolvedBaselineFiles.find(([target])=>target===p),
                    [p,'Original unknown before-image']);
                assert.equal(persisted.fileSnapshots.some(([target])=>target===p),false);
            }
        } else {
            assert.equal(result.status,'success','a policy change that still includes the target remains eligible');
            assert.equal(tracker.unresolvedBaselineFiles.has(p),false);
            assert.equal(tracker.getOriginalContent(p),'current disk text');
            assert.equal(pending(p),undefined);
        }
        assert.equal(disk(p),'current disk text');
        assert.equal(fs.existsSync(path.join(storage,'session-state.unsaved')),false);
    } finally {
        persistGate.release();release.resolve();fs.promises.opendir=open;
        await operation;await refresh;
    }
    if(excludesTarget) {
        assert.equal(tracker.unresolvedBaselineFiles.get(p),'Original unknown before-image',
            'later scope pruning must not erase the rolled-back uncertainty');
    }
});
test('ISSUE-26 Unknown Reset remains eligible for retained review outside ordinary scope',async()=>{
    const {validateAndCanonicalizeScope}=require('../out/monitoringScope.js');
    const validation=validateAndCanonicalizeScope({mode:'rules',includes:[],excludes:[]},
        tracker.currentWorkspaceRootIdentities());
    assert.equal(validation.ok,true);
    tracker.effectiveMonitoringScope={kind:'configured',...validation.scope};
    await tracker.refreshIgnoreMatchers();
    const p=file('unknown-retained-scope.txt');
    fs.writeFileSync(p,'current disk text');
    tracker.recordUnresolvedBaseline(p,'Original unknown before-image');
    vscodeExcludes['files.exclude']={[path.basename(p)]:true};
    configurationChanged({affectsConfiguration:key=>key==='files.exclude'});
    await tracker.ignoreRefreshPromise;
    assert.equal(tracker.retainedReviewPaths.has(p),true);
    assert.equal(tracker.isPathIgnored(Uri.file(p),false,false),true);
    assert.equal(tracker.isPathIgnored(Uri.file(p)),false,'retained review remains minimally observable');
    const result=await tracker.resetUnknownBaseline(p,tracker.getUnknownReviewToken(p));
    assert.equal(result.status,'success',JSON.stringify(result));
    assert.equal(tracker.unresolvedBaselineFiles.has(p),false);
    assert.equal(pending(p),undefined);
    assert.equal(tracker.retainedReviewPaths.has(p),false);
    assert.equal(tracker.getOriginalContent(p),undefined,'resolved retained review releases its excluded baseline');
    assert.equal(disk(p),'current disk text');
});
test('ISSUE-26 Reset All Unknown allows partial success and preserves other text review',async()=>{
    const good=file('unknown-batch-good.txt');
    const bad=file('unknown-batch-bad.txt');
    const existing=file('unknown-batch-existing.txt');
    fs.writeFileSync(good,'current');
    fs.writeFileSync(bad,'unreadable');
    seed(existing,'original','pending');
    await scan(existing);
    tracker.recordUnresolvedBaseline(good,'Before unknown');
    tracker.recordUnresolvedBaseline(bad,'Before unknown');
    faults.set(bad,{read:error('NoPermissions')});
    const results=await tracker.resetAllUnknownBaselines(tracker.getUnknownReviewTokens());
    assert.equal(results.succeeded,1);
    assert.equal(results.failed,1);
    assert.equal(pending(good),undefined);
    assert.equal(pending(bad)?.reviewKind,'unknown');
    assert.equal(tracker.getOriginalContent(existing),'original');
    assert.equal(pending(existing)?.reviewKind,'text');
    assert.equal(disk(existing),'pending');
});
test('ISSUE-26 failed Unknown baseline publication rolls back previous persisted uncertainty',async()=>{
    const storage=file('unknown-reset-storage');
    await tracker.dispose();
    tracker=new DiffTracker(Uri.file(storage));
    tracker.isRecording=true; tracker.externalWatcherEnabled=true; tracker.snapshotInitialized=true;
    const p=file('unknown-reset-failed-save.txt');
    fs.writeFileSync(p,'current');
    tracker.recordUnresolvedBaseline(p,'Unknown before-image');
    assert.equal(await tracker.flushPendingPersistence(),true);
    const persisted=fs.readFileSync(path.join(storage,'session-state.json'),'utf8');
    const token=tracker.getUnknownReviewToken(p);
    const target=path.join(storage,'session-state.tmp.json');
    faults.set(target,{write:error('NoPermissions')});
    const result=await tracker.resetUnknownBaseline(p,token);
    assert.equal(result.status,'failed',JSON.stringify(result));
    assert.equal(tracker.unresolvedBaselineFiles.get(p),'Unknown before-image');
    assert.equal(tracker.getOriginalContent(p),undefined);
    assert.equal(pending(p)?.reviewKind,'unknown');
    assert.equal(fs.readFileSync(path.join(storage,'session-state.json'),'utf8'),persisted);
    assert.equal(disk(p),'current');
});

registerPR12BoundedInvariants({
    test, vscode, Uri, DiffTracker, file, document, pause, faults, requireSymlink,
    createStatusBarManager: current => {
        const boundary = {StatusBarAlignment:{Right:2},ThemeColor:class {constructor(id){this.id=id;}},
            window:{createStatusBarItem:()=>({show(){},dispose(){}})}};
        Module._load = function(id,...args) {return id==='vscode'?boundary:originalLoad.call(this,id,...args);};
        try {const {StatusBarManager}=require('../out/statusBarManager.js');return new StatusBarManager(current);}
        finally {Module._load=originalLoad;}
    },
    getTracker: () => tracker, setTracker: value => { tracker=value; },
    setListedFiles: value => { listedFiles=value; },
    setListedIgnores: value => { listedIgnores=value; },
    setVsCodeExcludes: value => { vscodeExcludes=value; },
    nativeDirectoryWatchers, waitUntil,
    fireConfigurationChanged: key => configurationChanged({
        affectsConfiguration: name => name === key
    })
});

registerKeepCountSnapshot({ test, root, file, seed, scan, getTracker: () => tracker });

registerLargeFileReminders({ test, Uri, DiffTracker, vscode, file, document, pause, requireWindowsSymlink, getTracker: () => tracker,
    setTracker: value => { tracker = value; }, setListedFiles: value => { listedFiles = value; } });

registerIssue41AckRecovery({
    test, Uri, DiffTracker, vscode, file, document, pause,
    getTracker: () => tracker, setTracker: value => { tracker = value; },
    setListedFiles: value => { listedFiles = value; }
});

registerEmptyWindowGit({ test, vscode, Uri, DiffTracker, file, seed, scan, getTracker: () => tracker, setTracker: value => { tracker = value; }, setListedFiles: value => { listedFiles = value; } });
registerIssue41GitResume({ test, file, seed, scan, Uri, pause, getTracker: () => tracker });

registerIssue41SelectedOpaque({ test, file, Uri, DiffTracker, pause, getTracker: () => tracker, setTracker: value => { tracker = value; }, setListedFiles: value => { listedFiles = value; } });

registerCrossBranchKeep({
    test, Uri, DiffTracker, vscode, file, document, pause,
    getTracker: () => tracker, setTracker: value => { tracker = value; },
    setListedFiles: value => { listedFiles = value; }
});

registerArchivedGitReview({
    test, Uri, DiffTracker, vscode, file, document, faults, counters, pause, emitWatcher, waitUntil, watcherInstances,
    nativeDirectoryWatchers, setVsCodeExcludes: value => { vscodeExcludes = value; },
    emitWorkspaceFilesCreated: event => workspaceFilesCreated(event),
    fireConfigurationChanged: key => configurationChanged({ affectsConfiguration: name => name === key }),
    getTracker: () => tracker,
    setTracker: value => { tracker = value; },
    setListedFiles: value => { listedFiles = value; },
    setListedIgnores: value => { listedIgnores = value; }
});

registerStoppedReviewActions({
    test, Uri, file, seed, scan, pending, pause, document, counters,
    getTracker: () => tracker
});

registerStoppedReviewFreeze({
    test, Uri, DiffTracker, vscode, file, document, counters, pause, emitWatcher, waitUntil, watcherInstances,
    getTracker: () => tracker,
    setTracker: value => { tracker = value; },
    setListedFiles: value => { listedFiles = value; },
    setWatchExclude: value => { watchExclude = value; },
    setVsCodeExcludes: value => { vscodeExcludes = value; },
    fireConfigurationChanged: key => configurationChanged({affectsConfiguration: name => name === key})
});

registerStateSchemaCompatibility({
    test, root, Uri, DiffTracker, faults, file, pending,
    getTracker: () => tracker,
    setTracker: value => { tracker = value; },
    setListedFiles: value => { listedFiles = value; }
});

registerPR11ReviewRegressions({
    test, root, Uri, DiffTracker, file, pending, pause, waitUntil, vscode, document, nativeDirectoryWatchers,
    getTracker: () => tracker, setTracker: value => { tracker = value; },
    setListedFiles: value => { listedFiles = value; },
    setListedIgnores: value => { listedIgnores = value; },
    createScopeController: context => {
        Module._load = function(id,...args) { return id==='vscode' ? vscode : originalLoad.call(this,id,...args); };
        try { const { MonitoringScopeController }=require('../out/monitoringScopeController.js'); return new MonitoringScopeController(context,tracker); }
        finally { Module._load=originalLoad; }
    },
    createScopePanel: controller => {
        Module._load = function(id,...args) { return id==='vscode' ? vscode : originalLoad.call(this,id,...args); };
        try {
            const { WatchExcludePanel }=require('../out/watchExcludePanel.js');
            return Object.assign(Object.create(WatchExcludePanel.prototype),{scopeController:controller,diffTracker:tracker,
                draftRevision:0,panel:{webview:{postMessage:async()=>true}}});
        } finally {Module._load=originalLoad;}
    },
    setVsCodeExcludes: value => { vscodeExcludes = value; },
    fireConfigurationChanged: key => configurationChanged({affectsConfiguration: name => name === key})
});

registerNativeReviewInvariants({
    test, vscode, Uri, file, seed, scan, pending, document, faults, counters,
    getTracker: () => tracker,
    createAdapter: () => {
        Module._load = function(id,...args) { return id==='vscode' ? vscode : originalLoad.call(this,id,...args); };
        try { const { NativeReviewAdapter } = require('../out/nativeReviewAdapter.js'); return new NativeReviewAdapter(tracker, result => result); }
        finally { Module._load = originalLoad; }
    },
    createOriginalProvider: () => {
        Module._load = function(id,...args) { return id==='vscode' ? vscode : originalLoad.call(this,id,...args); };
        try { const { OriginalContentProvider } = require('../out/originalContentProvider.js'); return new OriginalContentProvider(tracker); }
        finally { Module._load = originalLoad; }
    },
    createPresentation: () => {
        Module._load = function(id,...args) { return id==='vscode' ? vscode : originalLoad.call(this,id,...args); };
        try {
            const { DiffHoverProvider } = require('../out/hoverProvider.js');
            const { DecorationManager } = require('../out/decorationManager.js');
            return { hover: new DiffHoverProvider(tracker), decorations: new DecorationManager(tracker) };
        } finally { Module._load = originalLoad; }
    }
});


test('ISSUE-102 unconfigured text-only default admits LaTeX, BibTeX and extensionless text and skips disguised binary', async () => {
    mixedResourceFixture = false;
    const defaults = JSON.parse(fs.readFileSync('package.json','utf8')).contributes.configuration.properties;
    assert.equal(defaults['diffTracker.onlyRecordReviewableText'].default, true);
    assert.deepEqual(defaults['diffTracker.reviewableTextExtensions'].default, []);
    for (const name of ['paper.tex', 'refs.bib', 'LICENSE', 'file.unidentified']) {
        const p = file(name);
        fs.writeFileSync(p, 'text\n');
        await tracker.onExternalFileCreated(Uri.file(p));
        assert.equal(pending(p)?.reviewKind, 'text', name);
    }
    for (const bytes of [Buffer.from([0, 1]), Buffer.concat([Buffer.alloc(9000, 65), Buffer.from([0])]),
        Buffer.from([0xff, 0x41]), Buffer.from([0xef, 0xbb, 0xbf, 0x61])]) {
        const p = file('disguised.txt');
        fs.writeFileSync(p, bytes);
        await tracker.onExternalFileCreated(Uri.file(p));
        assert.equal(pending(p), undefined);
        assert.ok(tracker.mayHaveSuppressedResource(p));
    }
});
for (const route of ['scan','open','created','changed']) {
    test(`ISSUE-102 editor associations, default contributions and safe suffix overrides on ${route}`, async () => {
        mixedResourceFixture = false;
        const oldExtensions = vscode.extensions;
        vscode.extensions = { all: [{ packageJSON: { contributes: {
            customEditors: [
                { selector: [{ filenamePattern: '*.{svg,design}' }], priority: 'builtin' },
                { selector: [{ filenamePattern: '*.table' }], priority: 'default' },
                { selector: [{ filenamePattern: '*.md' }], priority: { textEditor: 'option', diffEditor: 'default' } },
                { selector: [{ filenamePattern: '*.opt' }], priority: 'option' }
            ],
            notebooks: [{ selector: [{ filenamePattern: '*.ipynb' }] }]
        } } }] };
        vscodeExcludes = { editorAssociations: { '*.tex': 'default', '*-special.tex': 'custom.tex', '*.svg': 'default',
            '*.data': 'custom.table', '*.opt': 'custom.opt' }, reviewableTextExtensions: ['.TABLE', 'safe.data'] };
        const cases = [
            ['a.tex', true], ['special.tex', false], ['notes.md', true], ['vector.svg', true],
            ['image.design', false], ['UPPER.DESIGN', false], ['table.table', true], ['raw.data', false],
            ['raw.safe.data', true], ['test.ipynb', false], ['picker.opt', false],
            ['binary.table', false, Buffer.from([0,1])], ['locked.table', false, 'read-only', true]
        ];
        try {
            for (const [name, allowed, bytes = 'text\n', locked] of cases) {
                const p = file(name);
                fs.writeFileSync(p, bytes);
                if (locked) { vscodeExcludes.readonlyInclude = { '**/*locked.table': true }; }
                if (route === 'scan') {
                    tracker.snapshotInitialized = false;
                    tracker.recordScannedBaseline(p, await tracker.readFileSnapshot(Uri.file(p)), 'workspace');
                } else if (route === 'open') {
                    tracker.snapshotInitialized = false;
                    tracker.ensureSnapshotForDocument(document(p), true);
                } else if (route === 'created') { await tracker.onExternalFileCreated(Uri.file(p)); }
                else { await scan(p); }
                assert.equal(tracker.mayHaveSuppressedResource(p), !allowed, name);
                if (!allowed) {
                    assert.equal(pending(p), undefined, name);
                    assert.equal(tracker.fileSnapshots.has(p), false, name);
                    assert.equal(tracker.opaqueBaselineFiles.has(p), false, name);
                } else if (route !== 'changed') {
                    assert.ok(tracker.fileSnapshots.has(p), name);
                }
            }
        } finally { vscode.extensions = oldExtensions; }
    });
}
for (const [version, builtin] of [['1.80.2', false], ['1.143.0', false], ['1.144.0', true], ['1.151.1', true]]) {
    test(`ISSUE-102 media previews without extension selectors on VS Code ${version}`, async () => {
        mixedResourceFixture = false;
        const previousVersion = vscode.version;
        const previousExtensions = vscode.extensions;
        vscode.version = version;
        vscode.extensions = { all: [] };
        try {
            const record = async (name, contents = '<svg/>\n') => {
                const p = file(name);
                fs.writeFileSync(p, contents);
                await tracker.onExternalFileCreated(Uri.file(p));
                return pending(p)?.reviewKind;
            };
            for (const name of ['vector.SVG', 'image.png', 'sound.oga', 'clip.webm']) {
                assert.equal(await record(name), builtin ? undefined : 'text', name);
            }
            assert.equal(await record('vector.svg.txt'), 'text');
            vscodeExcludes.editorAssociations = { '*.svg': 'default' };
            assert.equal(await record('source.svg'), 'text');
            vscodeExcludes.reviewableTextExtensions = ['.png'];
            assert.equal(await record('source.png'), 'text');
            assert.equal(await record('binary.png', Buffer.from([0, 1])), undefined);
        } finally {
            vscode.version = previousVersion;
            vscode.extensions = previousExtensions;
        }
    });
}
test('ISSUE-120 generated PDF and gzip empty/prefix stages do not create text baselines by default',async()=>{
    mixedResourceFixture=false;
    vscodeExcludes={onlyRecordReviewableText:true};
    const previousExtensions=vscode.extensions;
    vscode.extensions={all:[]};
    try{
        const pdf=Buffer.concat([Buffer.from('%PDF-1.7\n'),Buffer.from([0,255,1,2])]);
        const gz=require('node:zlib').gzipSync('SyncTeX Version:1\n');
        for(const [name,prefix,final] of [
            ['report.pdf','',pdf],['report.pdf','%PDF-1.7\n',pdf],
            ['REPORT.SYNCTEX.GZ','',gz],['archive.gz','',gz]
        ]){
            const p=file(name);fs.writeFileSync(p,prefix);
            await tracker.onExternalFileCreated(Uri.file(p));
            assert.equal(pending(p),undefined,`${name}: known container placeholder is not a new editable text file`);
            assert.equal(tracker.getOriginalContent(p),undefined);
            fs.writeFileSync(p,final);await scan(p);
            assert.equal(pending(p),undefined,`${name}: completed binary output remains excluded`);
            assert.equal(tracker.getOriginalContent(p),undefined);
        }
        for(const name of ['empty.tex','text.gz.txt','LICENSE']){
            const p=file(name);fs.writeFileSync(p,'');
            await tracker.onExternalFileCreated(Uri.file(p));
            assert.equal(pending(p)?.reviewKind,'text',`${name}: new empty genuine text remains reviewable`);
        }
        // Explicit allow-list or ordinary editor association still works for
        // an actually safe textual file; it must not authorize gzip bytes.
        vscodeExcludes.reviewableTextExtensions=['.gz'];
        const safe=file('safe.gz');fs.writeFileSync(safe,'intentional text');
        await tracker.onExternalFileCreated(Uri.file(safe));
        assert.equal(pending(safe)?.reviewKind,'text');
        const binary=file('binary.gz');fs.writeFileSync(binary,gz);
        await tracker.onExternalFileCreated(Uri.file(binary));
        assert.equal(pending(binary),undefined);
        vscodeExcludes.editorAssociations={'*.pdf':'default'};
        const plain=file('intentional.pdf');fs.writeFileSync(plain,'explicit text');
        await tracker.onExternalFileCreated(Uri.file(plain));
        assert.equal(pending(plain)?.reviewKind,'text');
    }finally{vscode.extensions=previousExtensions;}
});

for (const final of ['change', 'duplicate create', 'text', 'mixed', 'dirty', 'large']) {
    test(`ISSUE-123 fresh generator settles before its first durable write (${final})`, async () => {
        mixedResourceFixture = false;
        vscodeExcludes = { onlyRecordReviewableText: true };
        const folder = file('early-' + final);
        fs.mkdirSync(folder);
        const target = path.join(folder, 'generated.no-known-suffix');
        const uri = Uri.file(target);
        const storage = Uri.file(path.join(folder, 'session'));
        tracker.storageUri = storage;
        await tracker.flushPendingPersistence();
        fs.writeFileSync(target, 'short textual prefix');
        const gate = pause(path.join(storage.fsPath, 'session-state.tmp.json'), 'write');
        const creating = tracker.onExternalFileCreatedEvent(uri);
        const bytes = Buffer.from([0x50, 0x4b, 3, 4, 0, 255]);
        let timeout;
        try {
            await Promise.race([gate.entered, new Promise((_, reject) => {
                timeout = setTimeout(() => reject(new Error('Creation write not reached')), 5000);
            })]);
            await scan(target);
            assert.equal(pending(target)?.reviewKind, 'text');
            assert.equal(tracker.getReviewToken(target), undefined);
            fs.writeFileSync(target, bytes);
            if (final === 'large') { fs.truncateSync(target, 65 * 1024 * 1024); }
            if (final === 'duplicate create') { await tracker.onExternalFileCreatedEvent(uri); }
            else { await scan(target); }
            // The last notification has already been delivered. A delayed
            // publication must observe current bytes and policy, not replay it.
            if (final === 'text') { fs.writeFileSync(target, 'actual text'); }
            if (final === 'mixed') {
                vscodeExcludes.onlyRecordReviewableText = false;
                configurationChanged({ affectsConfiguration: key => key === 'diffTracker.onlyRecordReviewableText' });
            }
            if (final === 'dirty') { document(target).isDirty = true; }
        } finally { clearTimeout(timeout); gate.release(); await creating; }
        if (final === 'large') { assert.equal(fs.statSync(target).size, 65 * 1024 * 1024); }
        else if (final === 'text') { assert.equal(disk(target), 'actual text'); }
        else { assert.deepEqual(fs.readFileSync(target), bytes); }
        const expected = { text: 'text', mixed: 'opaque', dirty: 'unknown' }[final];
        if (expected) {
            assert.equal(pending(target)?.reviewKind, expected);
            if (final === 'text') { assert.equal(pending(target)?.currentContent, 'actual text'); }
            assert.equal(tracker.getOriginalContent(target), '');
            assert.equal(tracker.mayHaveSuppressedResource(target), false);
            return;
        }
        assert.equal(pending(target), undefined);
        assert.equal(tracker.getOriginalContent(target), undefined);
        assert.equal(tracker.largeFileReminders.has(target), false);
        assert.ok(tracker.mayHaveSuppressedResource(target));
        assert.equal(await tracker.flushPendingPersistence(), true);
        for (const name of ['session-state.json', 'session-state.last-good.json']) {
            const saved = JSON.parse(fs.readFileSync(path.join(storage.fsPath, name), 'utf8'));
            assert.ok(!saved.fileSnapshots.some(([key]) => key === target));
            assert.ok(!saved.unresolvedBaselineFiles.some(([key]) => key === target));
        }
    });
}

for (const final of ['binary', 'different unknown']) {
    test(`ISSUE-123 only the same fresh read race may settle as non-text (${final})`, async () => {
        mixedResourceFixture = false;
        vscodeExcludes = { onlyRecordReviewableText: true };
        const target = file('generator-raced-' + final + '.tmp');
        fs.writeFileSync(target, 'short textual prefix');
        await tracker.onExternalFileCreatedEvent(Uri.file(target));
        const gate = pause(target, 'read');
        const reading = scan(target);
        const bytes = Buffer.from([0, 255, 65]);
        try { await gate.entered; fs.writeFileSync(target, bytes); }
        finally { gate.release(); await reading; }
        assert.equal(pending(target)?.reviewKind, 'unknown', 'an unstable read cannot discard a visible review');
        if (final === 'different unknown') {
            // Identical diagnostics are not proof of ownership.
            tracker.markFileUnavailable(target, pending(target).unavailableReason);
        }
        await scan(target);
        assert.deepEqual(fs.readFileSync(target), bytes);
        const filtered = final === 'binary';
        assert.equal(tracker.mayHaveSuppressedResource(target), filtered);
        assert.equal(tracker.getOriginalContent(target), filtered ? undefined : '');
        assert.equal(!!pending(target), !filtered);
    });
}

for (const first of ['create', 'change']) {
    for (const next of ['read', 'duplicate create']) {
        test(`ISSUE-123 generator changes before the first async stat (${first}, ${next})`, async () => {
            mixedResourceFixture = false;
            vscodeExcludes = { onlyRecordReviewableText: true };
            const target = file('generator.no-known-suffix'), uri = Uri.file(target);
            fs.writeFileSync(target, 'short textual prefix');
            if (first === 'create') { await tracker.onExternalFileCreatedEvent(uri); }
            else { await scan(target); }
            assert.equal(pending(target)?.reviewKind, first === 'create' ? 'text' : 'unknown');
            // The watcher saw the prefix, but both provider stats see the final bytes.
            const gate = pause(target, 'stat');
            const reading = scan(target);
            const bytes = Buffer.from([0x50, 0x4b, 3, 4, 0, 255]);
            try { await gate.entered; fs.writeFileSync(target, bytes); }
            finally { gate.release(); await reading; }
            assert.equal(pending(target)?.reviewKind, 'unknown');
            assert.equal(tracker.mayHaveSuppressedResource(target), false);
            if (next === 'duplicate create') { await tracker.onExternalFileCreatedEvent(uri); }
            else { await scan(target); }
            assert.equal(pending(target), undefined);
            assert.equal(tracker.getOriginalContent(target), undefined);
            assert.ok(tracker.mayHaveSuppressedResource(target));
            assert.deepEqual(fs.readFileSync(target), bytes);
        });
    }
}

test('ISSUE-123 first commit cannot supersede a newer in-flight read of the generator', async () => {
    mixedResourceFixture = false;
    vscodeExcludes = { onlyRecordReviewableText: true };
    const target = file('generator-latest.tmp');
    tracker.storageUri = Uri.file(file('generator-latest-storage'));
    await tracker.flushPendingPersistence();
    fs.writeFileSync(target, 'prefix');
    const gate = pause(path.join(tracker.storageUri.fsPath, 'session-state.tmp.json'), 'write');
    const creating = tracker.onExternalFileCreatedEvent(Uri.file(target));
    let reading, read;
    try {
        await gate.entered;
        await scan(target);
        fs.writeFileSync(target, Buffer.from([0, 255, 41]));
        await tracker.onExternalFileCreatedEvent(Uri.file(target));
        fs.writeFileSync(target, 'latest contents');
        read = pause(target, 'read');
        reading = scan(target);
        await read.entered;
        gate.release();
        await creating;
        assert.notEqual(pending(target)?.currentContent, 'latest contents', 'only the latest reader may publish');
    } finally {
        gate.release();
        read?.release();
        await Promise.all([reading, creating]);
    }
    assert.equal(pending(target)?.currentContent, 'latest contents');
    assert.ok(tracker.getReviewToken(target));
    assert.equal(disk(target), 'latest contents');
});

for (const phase of ['writing', 'committed']) {
    test(`ISSUE-123 delayed duplicate prefix cannot recreate a filtered generator (${phase})`, async () => {
        mixedResourceFixture = false;
        vscodeExcludes = { onlyRecordReviewableText: true };
        const target = file('duplicate-prefix-' + phase + '.tmp');
        const uri = Uri.file(target);
        tracker.storageUri = Uri.file(file('duplicate-prefix-storage'));
        await tracker.flushPendingPersistence();
        fs.writeFileSync(target, 'prefix');
        const gate = pause(path.join(tracker.storageUri.fsPath, 'session-state.tmp.json'), 'write');
        const creating = tracker.onExternalFileCreatedEvent(uri);
        const read = tracker.readFileSnapshot;
        const delayed = pause(target, 'afterSnapshot');
        const bytes = Buffer.from([0, 255, 45]);
        let duplicate;
        try {
            await gate.entered;
            if (phase === 'committed') { gate.release(); await creating; }
            await scan(target);
            assert.equal(pending(target)?.reviewKind, 'text');
            tracker.readFileSnapshot = async function (resource) {
                const snapshot = await read.call(this, resource);
                await boundary(resource.fsPath, 'afterSnapshot');
                return snapshot;
            };
            duplicate = tracker.onExternalFileCreatedEvent(uri);
            await delayed.entered;
            fs.writeFileSync(target, bytes);
            await scan(target);
            gate.release();
            await creating;
            assert.equal(pending(target), undefined);
        } finally {
            gate.release();
            delayed.release();
            await Promise.all([creating, duplicate]);
            tracker.readFileSnapshot = read;
        }
        assert.deepEqual(fs.readFileSync(target), bytes);
        assert.equal(tracker.getOriginalContent(target), undefined);
        assert.ok(tracker.mayHaveSuppressedResource(target));
        assert.equal(pending(target), undefined, 'a delayed prefix cannot publish after a newer stable observation');
        assert.equal(await tracker.flushPendingPersistence(), true);
        const saved = JSON.parse(fs.readFileSync(path.join(tracker.storageUri.fsPath, 'session-state.json'), 'utf8'));
        assert.ok(!saved.unresolvedBaselineFiles.some(([key]) => key === target));
    });
}

test('ISSUE-123 fresh text-only generated resources are reclassified when stable non-text appears',async()=>{
    mixedResourceFixture=false;
    vscodeExcludes={onlyRecordReviewableText:true};
    for(const [name,prefix,contents] of [
        ['ppt4545.tmp','',Buffer.from([0x50,0x4b,0x03,0x04,0,255])],
        ['generated.unknown','short textual prefix',Buffer.from([0xff,0xfe,0x41,0])],
        ['generated.txt','',Buffer.from([0,1,2])],
        ['generated.dat','readable prefix',require('node:zlib').gzipSync('binary payload')]
    ]){
        const p=file(name);
        fs.writeFileSync(p,prefix);
        await tracker.onExternalFileCreatedEvent(Uri.file(p));
        assert.equal(pending(p)?.reviewKind,'text',name+': empty and ordinary new text cannot be globally prohibited');
        assert.equal(tracker.getOriginalContent(p),'');
        fs.writeFileSync(p,contents);
        await scan(p);
        assert.equal(pending(p),undefined,name+': stable non-text must not retain an unaccepted fresh text candidate');
        assert.equal(tracker.getOriginalContent(p),undefined);
        assert.equal(tracker.unresolvedBaselineFiles.has(p),false);
        assert.ok(tracker.mayHaveSuppressedResource(p));
        assert.deepEqual(fs.readFileSync(p),contents,'filtering may never change actual files');
        fs.writeFileSync(p,'later readable text');
        await scan(p);
        assert.equal(pending(p)?.reviewKind,'unknown','skipping a prior resource must not invent an empty baseline');
        assert.equal(tracker.getOriginalContent(p),undefined);
    }
});

test('ISSUE-123 vanished creation before durable acceptance leaves no temporary-file ghost and survives restart',async()=>{
    mixedResourceFixture=false;vscodeExcludes={onlyRecordReviewableText:true};
    const storage=Uri.file(file('transient-admission-storage'));
    tracker.storageUri=storage;await tracker.flushPendingPersistence();
    const p=file('pptA5C5.tmp');
    fs.writeFileSync(p,'');
    const gate=pause(path.join(storage.fsPath,'session-state.tmp.json'),'write');
    const creating=tracker.onExternalFileCreatedEvent(Uri.file(p));
    let timeout;
    try{
        await Promise.race([gate.entered,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('Creation durability gate not reached')),5000);})]);
        assert.equal(tracker.getOriginalContent(p),'');
        assert.equal(tracker.getReviewToken(p),undefined,'provisional absence must not grant an action');
        fs.unlinkSync(p);
    }finally{clearTimeout(timeout);gate.release();await creating;}
    assert.equal(pending(p),undefined,'a fresh unaccepted creation that vanished under the same verified parent is not a real review object');
    assert.equal(tracker.getOriginalContent(p),undefined);
    assert.equal(tracker.unresolvedBaselineFiles.has(p),false);
    assert.ok(tracker.mayHaveSuppressedResource(p));
    const binary=Buffer.from([0x50,0x4b,0x03,0x04,0,255]);
    fs.writeFileSync(p,binary);await scan(p);
    assert.equal(pending(p),undefined,'stable binary reappearance remains outside text review');
    // Reused names may begin with another text-looking placeholder.
    fs.writeFileSync(p,'');await tracker.onExternalFileCreatedEvent(Uri.file(p));
    assert.equal(tracker.getReviewToken(p),undefined,'known skipped history must not grant a new absence baseline');
    fs.writeFileSync(p,binary);await scan(p);
    assert.equal(pending(p),undefined,'later stable non-text must retire the same fresh placeholder observation');
    assert.equal(await tracker.flushPendingPersistence(),true);
    for(const name of ['session-state.json','session-state.last-good.json']){
        const saved=JSON.parse(fs.readFileSync(path.join(storage.fsPath,name),'utf8'));
        assert.equal(saved.fileSnapshots.some(([key])=>key===p),false);
        assert.equal(saved.unresolvedBaselineFiles.some(([key])=>key===p),false);
    }
    await tracker.dispose();tracker=new DiffTracker(storage);listedFiles=[Uri.file(p)];
    assert.equal(await tracker.restorePersistedState(),'restored');
    assert.equal(pending(p),undefined);
    assert.equal(tracker.getOriginalContent(p),undefined);
    fs.writeFileSync(p,'unverified new text');await scan(p);
    assert.equal(pending(p)?.reviewKind,'unknown');
});


test('ISSUE-123 change-first placeholder becomes non-text without erasing genuinely unknown text',async()=>{
    mixedResourceFixture=false;vscodeExcludes={onlyRecordReviewableText:true};
    const p=file('generated.no-known-suffix');fs.writeFileSync(p,'');
    // Only change/scan is delivered. No before-image or exact creation may be invented.
    await scan(p);assert.equal(pending(p)?.reviewKind,'unknown');
    assert.equal(tracker.getOriginalContent(p),undefined);
    fs.writeFileSync(p,'text that remains reviewable');await scan(p);
    assert.equal(pending(p)?.reviewKind,'unknown');
    assert.equal(tracker.getOriginalContent(p),undefined);
    fs.writeFileSync(p,Buffer.from([0,255,41]));await scan(p);
    assert.equal(pending(p),undefined,'fresh unverified observation is not historical captured text');
    assert.ok(tracker.mayHaveSuppressedResource(p));
    fs.writeFileSync(p,'text after skipping');await scan(p);
    assert.equal(pending(p)?.reviewKind,'unknown');
    assert.equal(tracker.getOriginalContent(p),undefined);
});



for(const final of ['binary','text','mixed']) test(`ISSUE-123 generator settles while an independent Keep transaction is durably committing (${final})`,async()=>{
    mixedResourceFixture=false;vscodeExcludes={onlyRecordReviewableText:true};
    tracker.storageUri=Uri.file(file('concurrent-admission-storage'));await tracker.flushPendingPersistence();
    const target=file('generated.tmp');fs.writeFileSync(target,'');await tracker.onExternalFileCreatedEvent(Uri.file(target));
    const other=file('independent.tex');seed(other,'old','accepted edit');await scan(other);
    const gate=pause(path.join(tracker.storageUri.fsPath,'session-state.tmp.json'),'write');
    const keeping=tracker.keepAllChangesInFile(other);
    let timer;
    try{
        await Promise.race([gate.entered,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Keep commit gate not reached')),5000);})]);
        assert.ok(tracker.baselineTransaction,'real independent baseline acceptance is active');
        fs.writeFileSync(target,Buffer.from([0,255,42]));
        await scan(target);
        // Do not deliver another watcher event. The deferred observation must
        // read the actual current bytes and eligibility after Keep settles.
        if(final==='text'){fs.writeFileSync(target,'later genuine text');}
        if(final==='mixed'){
            vscodeExcludes.onlyRecordReviewableText=false;
            configurationChanged({affectsConfiguration:key=>key==='diffTracker.onlyRecordReviewableText'});
        }
    }finally{clearTimeout(timer);gate.release();}
    assert.ok(succeeded(await keeping));
    assert.equal(tracker.getOriginalContent(other),'accepted edit');
    if(final==='binary'){
        await waitUntil(()=>!pending(target),3000);
        assert.equal(tracker.getOriginalContent(target),undefined);
        assert.ok(tracker.mayHaveSuppressedResource(target),'recheck after independent acceptance must not strand a proven non-text generator');
    }else if(final==='text'){
        await waitUntil(()=>pending(target)?.currentContent==='later genuine text',3000);
        assert.equal(pending(target)?.reviewKind,'text');
        assert.equal(tracker.mayHaveSuppressedResource(target),false,'never reuse the pre-commit binary classification');
    }else{
        await waitUntil(()=>pending(target)?.reviewKind==='opaque',3000);
        assert.equal(tracker.getOriginalContent(target),'');
        assert.equal(tracker.mayHaveSuppressedResource(target),false,'changing to mixed mode preserves the pending resource');
    }
});

test('ISSUE-123 delayed exact creation and repeated placeholder notifications retain fresh admission provenance',async()=>{
    mixedResourceFixture=false;vscodeExcludes={onlyRecordReviewableText:true};
    const p=file('late-created.tmp');
    fs.writeFileSync(p,'');await scan(p);
    assert.equal(pending(p)?.reviewKind,'unknown');
    await tracker.onExternalFileCreatedEvent(Uri.file(p));
    assert.equal(pending(p)?.reviewKind,'text','a valid delayed create may establish absence');
    const binary=Buffer.from([0,255,41]);fs.writeFileSync(p,binary);await scan(p);
    assert.equal(pending(p),undefined,'promotion must not drop the eligibility of a fresh candidate');
    // Previously suppressed resource: repeat both a coarse and an exact
    // placeholder observation before the final bytes are written.
    fs.writeFileSync(p,'');await tracker.onExternalFileCreatedEvent(Uri.file(p));
    assert.equal(pending(p)?.reviewKind,'unknown');
    await tracker.onExternalFileCreatedEvent(Uri.file(p));
    assert.equal(pending(p)?.reviewKind,'unknown');
    fs.writeFileSync(p,binary);await scan(p);
    assert.equal(pending(p),undefined,'duplicate create cannot strand a fresh Unknown behind a prior skipped marker');
});

test('ISSUE-123 parent replacement during publication still preserves actual lost creation proof',async()=>{
    mixedResourceFixture=false;vscodeExcludes={onlyRecordReviewableText:true};
    const storage=Uri.file(file('lost-parent-storage'));tracker.storageUri=storage;await tracker.flushPendingPersistence();
    const parent=file('original-parent');fs.mkdirSync(parent);
    const p=path.join(parent,'text.tmp');fs.writeFileSync(p,'');
    const gate=pause(path.join(storage.fsPath,'session-state.tmp.json'),'write');
    const creating=tracker.onExternalFileCreatedEvent(Uri.file(p));
    try{
        await gate.entered;
        // Renaming the old parent keeps the old filesystem object alive.
        fs.renameSync(parent,file('retired-parent'));fs.mkdirSync(parent);
        fs.writeFileSync(p,'unproven replacement text');
    }finally{gate.release();await creating;}
    assert.equal(pending(p)?.reviewKind,'unknown');
    assert.equal(tracker.getOriginalContent(p),undefined);
    assert.equal(tracker.getReviewToken(p),undefined);
    fs.writeFileSync(p,Buffer.from([0,255,41]));await scan(p);
    assert.equal(pending(p)?.reviewKind,'unknown','invalid owner context cannot be discarded under text-only policy');
});

test('ISSUE-123 new resource filtering never retires accepted, prior mixed-session, dirty or historical uncertain evidence',async()=>{
    mixedResourceFixture=false;vscodeExcludes={onlyRecordReviewableText:true};
    const binary=Buffer.from([0,65,66,255]);
    const accepted=file('accepted.unknown');fs.writeFileSync(accepted,'accepted source');
    await tracker.onExternalFileCreatedEvent(Uri.file(accepted));
    assert.ok(succeeded(await tracker.keepAllChangesInFile(accepted)));
    fs.writeFileSync(accepted,binary);await scan(accepted);
    assert.equal(tracker.getOriginalContent(accepted),'accepted source');
    assert.ok(pending(accepted));
    const mixed=file('explicit-mixed.tmp');vscodeExcludes.onlyRecordReviewableText=false;
    fs.writeFileSync(mixed,'text under mixed mode');await tracker.onExternalFileCreatedEvent(Uri.file(mixed));
    vscodeExcludes.onlyRecordReviewableText=true;fs.writeFileSync(mixed,binary);await scan(mixed);
    assert.equal(pending(mixed)?.reviewKind,'opaque','new resources from old mixed mode remain pending');
    const historical=file('historical.tmp');fs.writeFileSync(historical,binary);
    tracker.recordUnresolvedBaseline(historical,'File creation changed before its baseline was durably accepted; before-image is unknown');
    await scan(historical);
    assert.equal(pending(historical)?.reviewKind,'unknown','identical diagnostic text is not proof of a fresh observation');
    const dirty=file('dirty.tmp');fs.writeFileSync(dirty,'');await tracker.onExternalFileCreatedEvent(Uri.file(dirty));
    const editor=document(dirty);editor.isDirty=true;fs.writeFileSync(dirty,binary);await scan(dirty);
    assert.ok(pending(dirty),'dirty visible editor content is not disposable');
    assert.equal(tracker.getOriginalContent(dirty),'');
    for(const name of ['empty.tex','LICENSE','explicit.safe']){
        const p=file(name);fs.writeFileSync(p,'');await tracker.onExternalFileCreatedEvent(Uri.file(p));
        assert.equal(pending(p)?.reviewKind,'text',name);
    }
});

test('ISSUE-123 stale non-text bytes cannot suppress a replaced fresh text file',async()=>{
    mixedResourceFixture=false;vscodeExcludes={onlyRecordReviewableText:true};
    const p=file('fresh.replacement');
    fs.writeFileSync(p,'');await tracker.onExternalFileCreatedEvent(Uri.file(p));
    const time=new Date('2026-01-01T12:00:00Z');fs.writeFileSync(p,Buffer.from([65,0,66,67]));
    fs.utimesSync(p,time,time);
    const gate=pause(p,'read');const observing=scan(p);
    try{
        await gate.entered;
        fs.renameSync(p,file('old-binary'));
        fs.writeFileSync(p,'text');fs.utimesSync(p,time,time);
    }finally{gate.release();await observing;}
    assert.equal(tracker.mayHaveSuppressedResource(p),false,'retirement requires current physical identity');
    assert.equal(tracker.getOriginalContent(p),'');
    await scan(p);
    assert.equal(pending(p)?.currentContent,'text');
});

test('ISSUE-102 a user opt-out and a saved mixed session retain their old pending reviews after upgrade', async () => {
    mixedResourceFixture = false;
    vscodeExcludes = { onlyRecordReviewableText: false, editorAssociations: { '*.data': 'special' } };
    const text = file('legacy.data'), binary = file('legacy.txt'), storage = Uri.file(file('old-session'));
    tracker.storageUri = storage;
    seed(text, 'old', 'edited');
    fs.writeFileSync(binary, Buffer.from([0,1]));
    await scan(text);
    await tracker.onExternalFileCreated(Uri.file(binary));
    assert.equal(pending(binary)?.reviewKind, 'opaque');
    assert.equal(pending(text)?.reviewKind, 'text');
    assert.equal(await tracker.flushPendingPersistence(), true);
    await tracker.dispose();
    delete vscodeExcludes.onlyRecordReviewableText;
    tracker = new DiffTracker(storage);
    listedFiles = [Uri.file(text), Uri.file(binary)];
    assert.equal(await tracker.restorePersistedState(), 'restored');
    assert.equal(pending(text)?.currentContent, 'edited');
    assert.equal(pending(binary)?.reviewKind, 'opaque');
    assert.equal(tracker.getOriginalContent(text), 'old');
    assert.equal(tracker.getReviewToken(binary), undefined);
    const skipped = file('new.data');
    fs.writeFileSync(skipped, 'first version');
    await tracker.onExternalFileCreated(Uri.file(skipped));
    assert.equal(pending(skipped), undefined);
    vscodeExcludes.reviewableTextExtensions = ['.data'];
    fs.writeFileSync(skipped, 'new version');
    await tracker.onExternalFileCreated(Uri.file(skipped));
    assert.equal(pending(skipped)?.reviewKind, 'unknown');
    assert.equal(tracker.getReviewToken(skipped), undefined);
});

test('CONVENIENCE text filter suppresses new unsupported resources without per-file baselines', async()=>{
    vscodeExcludes={onlyRecordReviewableText:true};
    for (const bytes of [Buffer.from([0,1,2]),Buffer.from([0xff,0xfe,0x61]),Buffer.from([0xef,0xbb,0xbf,0x61]),Buffer.alloc(5*1024*1024+1,65)]) {
        const p=file('unsupported');fs.writeFileSync(p,bytes);
        await tracker.onExternalFileCreated(Uri.file(p));await scan(p);
        assert.equal(pending(p),undefined);assert.equal(tracker.fileSnapshots.has(p),false);
        assert.equal(tracker.opaqueBaselineFiles.has(p),false);assert.equal(tracker.unresolvedBaselineFiles.has(p),false);
        assert.ok(tracker.mayHaveSuppressedResource(p));
    }
    const large=file('large');fs.writeFileSync(large,'');fs.truncateSync(large,64*1024*1024+1);
    await tracker.onExternalFileCreated(Uri.file(large));assert.equal(pending(large),undefined);
    assert.equal(tracker.largeFileReminders.size,0);assert.equal(tracker.suppressedResourceBloom.length,2048);
    const text=file('extensionless');fs.writeFileSync(text,'#!/bin/sh\necho yes\n');
    await tracker.onExternalFileCreated(Uri.file(text));assert.equal(pending(text)?.reviewKind,'text');
    assert.equal(tracker.getOriginalContent(text),'');
});
test('CONVENIENCE filter preserves text transitions, deletions, dirty and unreadable evidence',async()=>{
    vscodeExcludes={onlyRecordReviewableText:true};
    const p=file();seed(p,'old text','pending text');await scan(p);
    fs.writeFileSync(p,Buffer.from([0,1,2]));await scan(p);
    assert.equal(tracker.getOriginalContent(p),'old text');assert.ok(pending(p));
    fs.truncateSync(p,64*1024*1024+1);await scan(p);
    assert.equal(tracker.getOriginalContent(p),'old text');assert.equal(pending(p)?.largeFileReminder?.retainedReview,true);
    fs.unlinkSync(p);await scan(p);assert.ok(pending(p));
    const deleted=file();seed(deleted,'delete me');fs.unlinkSync(deleted);await tracker.onExternalFileDeleted(Uri.file(deleted));
    assert.equal(pending(deleted)?.reviewKind,'text');assert.equal(pending(deleted)?.isDeleted,true);
    const dirty=file();fs.writeFileSync(dirty,Buffer.from([0,1,2]));const doc=document(dirty);doc.isDirty=true;
    await scan(dirty);assert.equal(pending(dirty)?.reviewKind,'unknown');
    const unreadable=file();fs.writeFileSync(unreadable,'text');faults.set(`${unreadable}:read`,error('NoPermissions'));
    await scan(unreadable);assert.equal(pending(unreadable)?.reviewKind,'unknown');
});
test('CONVENIENCE skipped content cannot become an invented empty baseline after disabling or restart',async()=>{
    await tracker.dispose();const storage=Uri.file(file('filter-storage'));
    tracker=new DiffTracker(storage);tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
    vscodeExcludes={onlyRecordReviewableText:true};const p=file('skipped');fs.writeFileSync(p,Buffer.from([0,1]));
    await tracker.onExternalFileCreated(Uri.file(p));assert.equal(pending(p),undefined);
    assert.equal(await tracker.flushPendingPersistence(),true);
    const raw=JSON.parse(fs.readFileSync(path.join(storage.fsPath,'session-state.json'),'utf8'));
    assert.equal(raw.suppressedResourceBloom.length,4096);
    assert.equal(tracker.parsePersistedState({...raw,suppressedResourceBloom:'bad'}),undefined);
    await tracker.dispose();tracker=new DiffTracker(storage);
    vscodeExcludes={};assert.equal(await tracker.restorePersistedState(),'restored');
    fs.writeFileSync(p,'now text');await tracker.onExternalFileCreated(Uri.file(p));
    assert.equal(tracker.getOriginalContent(p),undefined);assert.equal(pending(p)?.reviewKind,'unknown');
    const token=tracker.getUnknownReviewToken(p);assert.ok(token);
    assert.equal((await tracker.resetUnknownBaseline(p,token)).status,'success');
    assert.equal(tracker.getOriginalContent(p),'now text');
});

for(const current of ['binary','text'])test(`CONVENIENCE real restore enumeration preserves skipped ${current} provenance`,async()=>{
    await tracker.dispose();const storage=Uri.file(file('filter-real-restore'));
    const p=file('skip-restore');fs.writeFileSync(p,Buffer.from([0,1,2]));listedFiles=[Uri.file(p)];
    vscodeExcludes={onlyRecordReviewableText:true};tracker=new DiffTracker(storage);
    tracker.startRecording();await waitUntil(()=>tracker.getBaselineState()==='ready');
    assert.equal(tracker.getOriginalContent(p),undefined);assert.equal(pending(p),undefined);
    assert.equal(await tracker.flushPendingPersistence(),true);await tracker.dispose();
    if(current==='text')fs.writeFileSync(p,'offline text');
    tracker=new DiffTracker(storage);assert.equal(await tracker.restorePersistedState(),'restored');
    assert.equal(tracker.getOriginalContent(p),undefined);
    assert.equal(pending(p)?.reviewKind,current==='text'?'unknown':undefined);
    assert.equal(tracker.opaqueBaselineFiles.has(p),false);
});


test('CONVENIENCE missing skipped file with dirty editor never gains an empty baseline',async()=>{
    vscodeExcludes={onlyRecordReviewableText:true};const p=file('dirty-missing-skipped');
    fs.writeFileSync(p,Buffer.from([0,1,2]));await tracker.onExternalFileCreated(Uri.file(p));
    const doc=document(p);fs.unlinkSync(p);doc.isDirty=true;doc.getText=()=> 'unsaved replacement';
    tracker.ensureSnapshotForDocument(doc);
    assert.equal(tracker.getOriginalContent(p),undefined);assert.equal(pending(p)?.reviewKind,'unknown');
    assert.ok(tracker.unresolvedBaselineFiles.has(p));
});

test('CONVENIENCE initial scan and open binary document stay unrecorded while baseline text remains tracked',async()=>{
    vscodeExcludes={onlyRecordReviewableText:true};tracker.snapshotInitialized=false;
    const p=file('binary');fs.writeFileSync(p,Buffer.from([0,1,2]));
    assert.equal(tracker.recordScannedBaseline(p,await tracker.readFileSnapshot(Uri.file(p)),'workspace'),false);
    tracker.ensureSnapshotForDocument(document(p),true);
    assert.equal(pending(p),undefined);assert.equal(tracker.unresolvedBaselineFiles.has(p),false);
    const text=file('plain');fs.writeFileSync(text,'baseline');
    assert.equal(tracker.recordScannedBaseline(text,await tracker.readFileSnapshot(Uri.file(text)),'workspace'),true);
    assert.equal(tracker.getOriginalContent(text),'baseline');
});

async function withRealTextSettingToggle(run) {
    const getConfiguration = vscode.workspace.getConfiguration;
    const warning = vscode.window.showWarningMessage;
    const error = vscode.window.showErrorMessage;
    const relativePath = vscode.workspace.asRelativePath;
    Module._load = function(id,...args) { return id==='vscode' ? vscode : originalLoad.call(this,id,...args); };
    let provider;
    try {
        vscode.TreeItem ??= class {};
        const { SettingsTreeDataProvider } = require('../out/settingsTreeView.js');
        provider = new SettingsTreeDataProvider(tracker);
        const reports = [], prompts=[];
        const writes = [];
        let choose;
        vscode.workspace.getConfiguration = (...args) => ({
            ...getConfiguration(...args),
            inspect: key => ({globalValue:vscodeExcludes[key]}),
            update: async (key,value,target) => { writes.push(target); vscodeExcludes[key]=value; }
        });
        vscode.workspace.asRelativePath = target => path.relative(root,target.fsPath);
        vscode.window.showWarningMessage = async (...args) => {
            if (!args[1]?.modal) { reports.push(args[0]); return; }
            prompts.push(args);
            return choose?.(...args);
        };
        vscode.window.showInformationMessage = message => reports.push(message);
        vscode.window.showErrorMessage = message => reports.push(message);
        await run({toggle:()=>provider.toggleSetting('onlyRecordReviewableText'), reports, prompts, writes,
            choose: choice => { choose=choice; }});
    } finally {
        provider?.dispose();
        Module._load = originalLoad;
        vscode.workspace.getConfiguration=getConfiguration;
        vscode.workspace.asRelativePath=relativePath;
        vscode.window.showWarningMessage=warning;
        vscode.window.showErrorMessage=error;
        delete vscode.window.showInformationMessage;
    }
}

test('ISSUE-66 sidebar confirms once, clears existing opaque and stable Unknown, and preserves other review and Undo',async()=>{
    await tracker.dispose();
    const storage=Uri.file(file('text-cleanup-storage'));
    const initial=file('initial.txt'); fs.writeFileSync(initial,'initial'); listedFiles=[Uri.file(initial)];
    tracker=new DiffTracker(storage); assert.equal(tracker.startRecording(),true);
    await waitUntil(()=>tracker.getBaselineState()==='ready',5000);
    const binary=file('opaque.bin'); fs.writeFileSync(binary,Buffer.from([0,1]));
    await tracker.onExternalFileCreated(Uri.file(binary));
    assert.equal(pending(binary)?.reviewKind,'opaque');
    const unknown=file('unknown.pdf'); fs.writeFileSync(unknown,Buffer.from([0,2]));
    tracker.markFileUnavailable(unknown, 'File changed while being read; refresh before review');
    assert.equal(pending(unknown)?.reviewKind,'unknown');
    const uncertain=file('unresolved.txt'); fs.writeFileSync(uncertain,'unclassified');
    faults.set(uncertain,{ read:error('NoPermissions') });
    await scan(uncertain); assert.equal(pending(uncertain)?.reviewKind,'unknown');

    const text=file('pending.txt'); seed(text,'before','after');await scan(text);
    const undo=file('undo.txt'); seed(undo,'before','after'); await scan(undo);
    assert.ok(succeeded(await tracker.revertFile(undo)));
    const history=tracker.revertHistory;
    await withRealTextSettingToggle(async ({toggle,choose,prompts,reports})=>{
        choose((title,options,retire)=>retire);
        await toggle();
        assert.equal(prompts.length,1);assert.match(prompts[0][1].detail,/opaque\.bin/);
        assert.match(prompts[0][1].detail,/unknown\.pdf/);assert.doesNotMatch(prompts[0][1].detail,/unresolved\.txt/);
        assert.equal(vscodeExcludes.onlyRecordReviewableText,true);
        assert.ok(reports.some(message=>/Stopped tracking 2 item/.test(message)),reports.join('\n'));
    });
    assert.equal(pending(binary),undefined); assert.equal(pending(unknown),undefined);
    assert.equal(pending(uncertain)?.reviewKind,'unknown');
    assert.equal(pending(text)?.reviewKind,'text'); assert.deepEqual(tracker.revertHistory,history);
    assert.deepEqual(fs.readFileSync(binary),Buffer.from([0,1]));
    fs.writeFileSync(binary,Buffer.from([0,3]));await scan(binary); assert.equal(pending(binary),undefined);
    assert.equal(await tracker.flushPendingPersistence(),true);await tracker.dispose();
    listedFiles=[Uri.file(binary),Uri.file(unknown),Uri.file(text),Uri.file(undo),Uri.file(uncertain)];
    tracker=new DiffTracker(storage);assert.equal(await tracker.restorePersistedState(),'restored',tracker.persistenceIssue);
    assert.equal(pending(binary),undefined);assert.equal(pending(unknown),undefined);
    fs.writeFileSync(binary,'became reviewable'); await scan(binary);
    assert.equal(pending(binary)?.reviewKind,'unknown'); assert.equal(tracker.getOriginalContent(binary),undefined);
});

test('ISSUE-66 duplicate binary observation keeps the sidebar confirmation valid', async () => {
    const target = file('report.pdf');
    fs.writeFileSync(target, Buffer.from([0, 1]));
    listedFiles = [Uri.file(target)];
    assert.equal(await tracker.resetBaselineToCurrentState(), true);
    const current = Buffer.from([0, 2, 3]);
    fs.writeFileSync(target, current);
    await scan(target);
    assert.equal(pending(target)?.reviewKind, 'opaque');
    await withRealTextSettingToggle(async ({ toggle, choose, prompts, reports }) => {
        choose(async (_title, _options, retire) => {
            await scan(target); // A second notification for the same write.
            return retire;
        });
        await toggle();
        assert.equal(prompts.length, 1);
        assert.ok(reports.some(message => message.includes('Stopped tracking 1 item')), reports.join('\n'));
    });
    assert.equal(pending(target), undefined);
    assert.deepEqual(fs.readFileSync(target), current);
});

test('ISSUE-66 a duplicate change after binary creation does not invalidate cleanup', async () => {
    const target = file('new.pdf'), bytes = Buffer.from([0, 1, 2]);
    fs.writeFileSync(target, bytes);
    await tracker.onExternalFileCreated(Uri.file(target));
    const { candidates } = await tracker.previewUnsupportedReviewCleanup();
    assert.equal(candidates.length, 1);
    vscodeExcludes.onlyRecordReviewableText = true;
    const updates = [];
    const listener = tracker.onDidTrackChanges(event => updates.push(...event.changedFiles));
    try { await scan(target); }
    finally { listener.dispose(); }
    assert.deepEqual(updates, [], 'the same file observation should not refresh the review');
    const result = await tracker.retireUnsupportedReviews(candidates);
    assert.equal(result.succeeded, 1, JSON.stringify(result.results));
    assert.equal(pending(target), undefined);
    assert.deepEqual(fs.readFileSync(target), bytes);
});

test('ISSUE-66 duplicate observation during preview still lists the pending binary', async () => {
    const target = file('baseline.txt');
    seed(target, 'original text', Buffer.from([65, 0, 66]));
    await scan(target);
    const reading = pause(target, 'read');
    const preview = tracker.previewUnsupportedReviewCleanup();
    try { await reading.entered; await scan(target); }
    finally { reading.release(); }
    const { candidates, unverified } = await preview;
    assert.deepEqual(candidates.map(item => item.filePath), [target]);
    assert.equal(unverified, 0);
    assert.equal(tracker.getOriginalContent(target), 'original text');
});

for (const change of ['rewrite', 'identical replacement', 'lost and restored evidence']) {
    test(`ISSUE-66 stale binary confirmation cannot discard a review after ${change}`, async () => {
        const target = file('pending.bin'), initial = Buffer.from([0, 1, 2]);
        seed(target, 'original text', initial);
        await scan(target);
        const { candidates } = await tracker.previewUnsupportedReviewCleanup();
        assert.equal(candidates.length, 1);
        vscodeExcludes.onlyRecordReviewableText = true;
        if (change === 'rewrite') {
            fs.writeFileSync(target, Buffer.from([0, 3, 4]));
        } else if (change === 'identical replacement') {
            const replacement = file('replacement.bin');
            fs.writeFileSync(replacement, initial);
            fs.renameSync(replacement, target);
        } else {
            faults.set(target, { read: error('NoPermissions') });
            await scan(target);
            assert.equal(pending(target)?.reviewKind, 'unknown');
            faults.delete(target);
        }
        await scan(target);
        assert.notStrictEqual(pending(target), candidates[0].review, 'the old review must be invalidated');
        const result = await tracker.retireUnsupportedReviews(candidates);
        assert.equal(result.results[0].status, 'conflict');
        assert.equal(pending(target)?.reviewKind, 'opaque');
        assert.equal(tracker.getOriginalContent(target), 'original text');
        assert.deepEqual(fs.readFileSync(target), change === 'rewrite' ? Buffer.from([0, 3, 4]) : initial);
    });
}

for (const decision of ['cancel','keep','changed','setting changed']) {
    test(`ISSUE-66 sidebar safely handles ${decision} while confirming`,async()=>{
        const p=file('prior-review'); fs.writeFileSync(p,Buffer.from([0,1]));
        await tracker.onExternalFileCreated(Uri.file(p)); assert.equal(pending(p)?.reviewKind,'opaque');
        await withRealTextSettingToggle(async ({toggle,choose,prompts,reports,writes})=>{
            choose((title,options,retire,keep)=>{
                if (decision==='changed') fs.writeFileSync(p,'now text');
                if (decision==='setting changed') vscodeExcludes.onlyRecordReviewableText=true;
                if (decision==='cancel') return undefined;
                return decision==='keep'?keep:retire;
            });
            await toggle();
            assert.equal(prompts.length,1);
            assert.equal(writes.length,['cancel','setting changed'].includes(decision)?0:1);
            assert.equal(vscodeExcludes.onlyRecordReviewableText,decision==='cancel'?undefined:true);
            assert.equal(pending(p)?.reviewKind,'opaque');
            if (decision==='changed') assert.ok(reports.some(message=>/Stopped tracking 0 item/.test(message)));
        });
    });
}

test('ISSUE-66 no eligible sidebar cleanup does not ask for confirmation',async()=>{
    const p=file('reviewable'); seed(p,'old','new'); await scan(p);
    await withRealTextSettingToggle(async ({toggle,prompts,writes})=>{
        await toggle();assert.equal(prompts.length,0);assert.equal(writes.length,1);
    });
    assert.equal(pending(p)?.reviewKind,'text');
});

test('ISSUE-66 sidebar persistence failure preserves approved previous review',async()=>{
    await tracker.dispose();
    const storage=Uri.file(file('text-cleanup-failure'));
    tracker=new DiffTracker(storage);tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
    const p=file('review'); fs.writeFileSync(p,Buffer.from([0,2]));
    await tracker.onExternalFileCreated(Uri.file(p)); assert.equal(pending(p)?.reviewKind,'opaque');
    assert.equal(await tracker.flushPendingPersistence(),true);
    faults.set(path.join(storage.fsPath,'session-state.tmp.json'),{write:error('NoPermissions')});
    await withRealTextSettingToggle(async ({toggle,choose,reports})=>{
        choose((title,options,retire)=>retire);
        await toggle();assert.ok(reports.some(message=>/Stopped tracking 0 item/.test(message)),reports.join('\n'));
    });
    assert.equal(pending(p)?.reviewKind,'opaque');
    assert.equal(tracker.mayHaveSuppressedResource(p),false,'failed cleanup never marks the old review as skipped');
    assert.deepEqual(fs.readFileSync(p),Buffer.from([0,2]));
});

test('ISSUE-66 text filter reclassifies a newly created file after its initial read race',async()=>{
    vscodeExcludes={onlyRecordReviewableText:true};
    const p=file('producer-output'); fs.writeFileSync(p,Buffer.from([0,1]));
    const read=pause(p,'read');
    const created=tracker.onExternalFileCreated(Uri.file(p));
    await read.entered;
    fs.writeFileSync(p,Buffer.from([0,2,3])); read.release();
    await created;
    assert.equal(pending(p),undefined);
    assert.equal(tracker.unresolvedBaselineFiles.has(p),false);
    assert.equal(tracker.fileSnapshots.has(p),false);
    assert.equal(tracker.mayHaveSuppressedResource(p),true);
});

test('ISSUE-66 a first read race does not hide a proven new text change',async()=>{
    vscodeExcludes={onlyRecordReviewableText:true};
    const p=file('producer-text'); fs.writeFileSync(p,'write in progress');
    const read=pause(p,'read');
    const created=tracker.onExternalFileCreated(Uri.file(p));
    await read.entered;
    fs.writeFileSync(p,'stable reviewable text'); read.release();
    await created;
    assert.equal(pending(p)?.reviewKind,'text');
    assert.equal(tracker.getOriginalContent(p),'');
    assert.equal(tracker.mayHaveSuppressedResource(p),false);
});

test('ISSUE-66 persistent temporary races resolve only after stable unsupported classification',async()=>{
    vscodeExcludes={onlyRecordReviewableText:true};
    const p=file('race-then-binary'); fs.writeFileSync(p,Buffer.from([0,1]));
    const first=pause(p,'read');
    const created=tracker.onExternalFileCreated(Uri.file(p));
    await first.entered;
    fs.writeFileSync(p,Buffer.from([0,2,3]));
    const second=pause(p,'read'); first.release();
    await second.entered;
    fs.writeFileSync(p,Buffer.from([0,3,4,5])); second.release();
    await created;
    assert.equal(pending(p)?.reviewKind,'unknown');
    await scan(p);
    assert.equal(pending(p),undefined);
    assert.equal(tracker.mayHaveSuppressedResource(p),true);
});

test('ISSUE-66 text filter preserves historical and dirty Unknown evidence',async()=>{
    const historical=file('historical'); fs.writeFileSync(historical,Buffer.from([0,2]));
    tracker.markFileUnavailable(historical,'File changed while being read; refresh before review');
    vscodeExcludes={onlyRecordReviewableText:true};
    const dirty=file('dirty-race'); fs.writeFileSync(dirty,'data'); const doc=document(dirty);doc.isDirty=true;
    tracker.markFileUnavailable(dirty,'File changed while being read; refresh before review');
    fs.writeFileSync(dirty,Buffer.from([0,3])); doc.isDirty=false;
    await scan(historical); await scan(dirty);
    assert.equal(pending(historical)?.reviewKind,'unknown');
    assert.equal(pending(dirty)?.reviewKind,'unknown');
});

for(const action of ['keep','revert','keep-external']) test(`ISSUE-114 exact block receipt ${action}`,async()=>{
    const p=file();seed(p,'a\nseparator\nb\n','A\nseparator\nB\n');await scan(p);
    const before=tracker.getReviewToken(p),block=tracker.getChangeBlocks(p)[0];
    assert.equal(tracker.getChangeBlocks(p).length,2);
    if(action==='keep-external'){
        const originalRefresh=tracker.refreshAfterKeep.bind(tracker);
        tracker.refreshAfterKeep=async(...args)=>{
            fs.writeFileSync(p,'A\nseparator\nexternal\n');
            return originalRefresh(...args);
        };
    }
    const result=action==='revert'?await tracker.revertBlock(p,block.blockId,before):
        await tracker.keepBlock(p,block.blockId,before);
    assert.equal(result.status,'success',result.reason);
    const receipt=result.completedReviewToken;
    assert.equal(receipt.filePath,p);
    assert.equal(receipt.epoch,before.epoch);
    if(action==='revert'){
        assert.equal(receipt.baselineRevision,before.baselineRevision);
        assert.equal(receipt.currentRevision,tracker.getReviewToken(p).currentRevision);
        assert.notEqual(receipt.currentRevision,before.currentRevision);
        assert.equal(disk(p),'a\nseparator\nB\n');
    }else{
        assert.equal(receipt.currentRevision,before.currentRevision);
        assert.notEqual(receipt.baselineRevision,before.baselineRevision);
        assert.equal(receipt.baselineRevision,tracker.getReviewToken(p).baselineRevision);
        if(action==='keep-external'){
            assert.notEqual(receipt.currentRevision,tracker.getReviewToken(p).currentRevision,
                'receipt describes the reviewed current content, never a same-side later refresh');
            assert.equal(disk(p),'A\nseparator\nexternal\n');
        }else assert.deepEqual(receipt,tracker.getReviewToken(p));
    }
});

const webviewUndoReceipt=(result,kind)=>({kind,token:result.completedReviewToken,
    scopeRevision:result.completedScopeRevision,revertRecordId:result.completedRevertRecordId,keepUndoId:result.completedKeepUndoId});
for(const action of ['keepBlock','revertBlock']) for(const oneBlock of [false,true]) test(`ISSUE-114 Ctrl+Z ${action} matches editor semantics, final block=${oneBlock}`,async()=>{
    const p=file(),original='a\nseparator\nb\n',changed=oneBlock?'A\nseparator\nb\n':'A\nseparator\nB\n';
    seed(p,original,changed);await scan(p);
    const result=await tracker[action](p,tracker.getChangeBlocks(p)[0].blockId,tracker.getReviewToken(p));
    assert.equal(result.status,'success',result.reason);
    const afterDisk=disk(p);
    if(oneBlock)assert.equal(pending(p),undefined,'last block can be undone without a pending review token');
    const receipt=webviewUndoReceipt(result,action);
    const undone=await tracker.undoWebviewBlock(receipt);
    assert.equal(undone.status,'success',undone.reason);
    assert.equal(tracker.getOriginalContent(p),original);
    assert.equal(pending(p)?.currentContent,changed);
    if(action==='keepBlock'){
        assert.equal(disk(p),changed);
        assert.equal(undone.bufferNeedsSave,undefined);
    }else{
        assert.equal(disk(p),afterDisk,'Webview undo of Revert must not invoke an extra save');
        assert.equal(document(p).getText(),changed);
        assert.equal(document(p).isDirty,true);
        assert.equal(undone.bufferNeedsSave,true);
        assert.ok(tracker.revertHistory.some(record=>record.id===receipt.revertRecordId),'durable recovery survives dirty buffer');
    }
    assert.notEqual((await tracker.undoWebviewBlock(receipt)).status,'success','exact receipt cannot be replayed');
    assert.equal(disk(p),afterDisk);
});

for (const event of ['notification', 'delayed read']) {
    for (const state of ['unchanged', 'other file', 'other file and external write',
        'external write', 'new editor version', 'new baseline']) {
        test(`ISSUE-114 late Revert save ${event} after Webview Undo: ${state}`, async () => {
            const target = file('undo.txt'), baseline = 'a\nseparator\nb\n', edited = 'A\nseparator\nB\n';
            seed(target, baseline, edited);
            await scan(target);
            const result = await tracker.revertBlock(target, tracker.getChangeBlocks(target)[0].blockId, tracker.getReviewToken(target));
            assert.equal(result.status, 'success', result.reason);
            const saved = disk(target), doc = document(target);
            assert.equal(saved, 'a\nseparator\nB\n');
            const apply = vscode.workspace.applyEdit;
            vscode.workspace.applyEdit = async edit => {
                const applied = await apply(edit);
                if (applied) { tracker.onDocumentChanged({ document: doc }); }
                return applied;
            };
            const receipt = webviewUndoReceipt(result, 'revertBlock');
            try { assert.equal((await tracker.undoWebviewBlock(receipt)).status, 'success'); }
            finally { vscode.workspace.applyEdit = apply; }
            assert.equal(doc.isDirty, true);
            assert.equal(tracker.getChangeBlocks(target).length, 2);
            const before = tracker.getReviewToken(target);
            if (state.startsWith('other file')) {
                const other = file('other.txt');
                seed(other, baseline, edited);
                await scan(other);
                const next = await tracker.revertBlock(other, tracker.getChangeBlocks(other)[0].blockId,
                    tracker.getReviewToken(other));
                assert.equal(next.status, 'success', next.reason);
                assert.deepEqual(tracker.getReviewToken(target), before);
            }
            const external = state.endsWith('external write');
            if (external) { fs.writeFileSync(target, saved.replace('a', 'x')); }
            if (state === 'new editor version') { doc.version++; }
            if (state === 'new baseline') { tracker.fileSnapshots.set(target, 'different baseline'); }
            if (event === 'notification') { await tracker.onExternalFileChanged(Uri.file(target)); }
            else { await scan(target); }
            if (state === 'unchanged' || state === 'other file') {
                assert.deepEqual(tracker.getReviewToken(target), before);
                assert.equal(tracker.getChangeBlocks(target).length, 2);
                assert.equal(pending(target)?.currentContent, edited);
                assert.equal((await tracker.undoWebviewBlock(receipt)).status, 'conflict');
            } else {
                assert.equal(pending(target)?.reviewKind, 'unknown');
                assert.equal(tracker.getReviewToken(target), undefined);
                if (external) {
                    await waitUntil(() => !tracker.documentChangeTimers.has(target), 5000);
                    assert.equal(pending(target)?.reviewKind, 'unknown', 'an older editor event cannot clear the conflict');
                }
            }
            assert.equal(doc.isDirty, true);
            assert.equal(doc.getText(), edited);
            assert.equal(disk(target), external ? saved.replace('a', 'x') : saved);
            assert.ok(tracker.revertHistory.some(record => record.id === receipt.revertRecordId));
        });
    }
}

for(const action of ['keepBlock','revertBlock']) test(`ISSUE-114 Ctrl+Z refuses a different latest file or newer review`,async()=>{
    const p=file('first.txt'),q=file('second.txt');
    for(const f of [p,q]){seed(f,'base\n','current\n');await scan(f);}
    const previous=await tracker[action](p,tracker.getChangeBlocks(p)[0].blockId,tracker.getReviewToken(p));
    assert.equal(previous.status,'success',previous.reason);
    const second=await tracker[action](q,tracker.getChangeBlocks(q)[0].blockId,tracker.getReviewToken(q));
    assert.equal(second.status,'success',second.reason);
    const beforeP=disk(p),beforeQ=disk(q);
    assert.notEqual((await tracker.undoWebviewBlock(webviewUndoReceipt(previous,action))).status,'success');
    assert.equal(disk(p),beforeP);assert.equal(disk(q),beforeQ);
    const doc=document(q);doc.text='externally edited';doc.isDirty=true;doc.version++;
    tracker.processDocumentChange(doc);
    assert.notEqual((await tracker.undoWebviewBlock(webviewUndoReceipt(second,action))).status,'success');
    assert.equal(doc.getText(),'externally edited');assert.equal(disk(q),beforeQ);
});

test('ISSUE-114 Ctrl+Z refuses an identical result from a later Keep action',async()=>{
    const p=file(),original='a\nseparator\nb\n',changed='A\nseparator\nB\n';
    seed(p,original,changed);await scan(p);
    const keep=()=>tracker.keepBlock(p,tracker.getChangeBlocks(p)[0].blockId,tracker.getReviewToken(p));
    const first=await keep();
    assert.equal(first.status,'success',first.reason);
    const oldReceipt=webviewUndoReceipt(first,'keepBlock');
    assert.equal((await tracker.undoLastKeep()).status,'success');
    assert.equal(tracker.getOriginalContent(p),original);
    const second=await keep();
    assert.equal(second.status,'success',second.reason);
    assert.deepEqual(first.completedReviewToken,second.completedReviewToken,'identical content hashes do not prove operation identity');
    assert.equal((await tracker.undoWebviewBlock(oldReceipt)).status,'conflict','late receipt cannot undo a different Keep with identical bytes');
    assert.equal(tracker.getOriginalContent(p),'A\nseparator\nb\n');
    assert.equal((await tracker.undoWebviewBlock(webviewUndoReceipt(second,'keepBlock'))).status,'success');
    assert.equal(tracker.getOriginalContent(p),original);
});

test('ISSUE-118 scope phase is live during a blocked rule refresh and avoids repeated affected-review scans',async()=>{
    const previousFolders=vscode.workspace.workspaceFolders,previousGet=vscode.workspace.getWorkspaceFolder;
    const workspaceRoot=file('progress-workspace');fs.mkdirSync(workspaceRoot);
    const paths=[];
    for(let i=0;i<50;i++){
        const target=path.join(workspaceRoot,'file-'+i+'.txt');fs.writeFileSync(target,'local');paths.push(target);
    }
    const folder={uri:Uri.file(workspaceRoot),name:'progress'};
    try{
        vscode.workspace.workspaceFolders=[folder];
        vscode.workspace.getWorkspaceFolder=uri=>uri.fsPath===workspaceRoot||uri.fsPath.startsWith(workspaceRoot+path.sep)?folder:undefined;
        await tracker.dispose();tracker=new DiffTracker();
        tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
        const {validateAndCanonicalizeScope}=require('../out/monitoringScope.js');
        const roots=tracker.currentWorkspaceRootIdentities();
        const initial=validateAndCanonicalizeScope({mode:'rules',includes:[],excludes:[]},roots).scope;
        assert.equal((await tracker.applyConfiguredMonitoringScope(initial)).status,'applied');
        for(const target of paths){seed(target,'baseline','local');await scan(target);}
        const requested=validateAndCanonicalizeScope({mode:'rules',includes:[],excludes:[{scope:'all',pattern:'**/*.tmp'}]},roots).scope;
        let calls=0;const pathsFn=tracker.getExplicitlyExcludedPendingReviewPaths.bind(tracker);
        tracker.getExplicitlyExcludedPendingReviewPaths=(...args)=>{calls++;return pathsFn(...args);};
        const entered=deferred(),release=deferred(),refresh=tracker.refreshIgnoreMatchers.bind(tracker);
        tracker.refreshIgnoreMatchers=async(...args)=>{if(tracker.baselineTransaction){entered.resolve();await release.promise;}return refresh(...args);};
        const stages=[];
        const applying=tracker.applyConfiguredMonitoringScope(requested,false,()=>true,undefined,undefined,update=>stages.push(update.phase));
        try{
            await entered.promise;
            assert.equal(stages.at(-1),'preparing-rules');
            assert.equal(tracker.getMonitoringLifecycleStatus().baselineTransactionActive,true);
        }finally{release.resolve();}
        const result=await applying;
        assert.equal(result.status,'applied',JSON.stringify(result));
        assert.ok(calls<35,`full affected-list scans must not scale with each inspected entry: ${calls}`);
        assert.deepEqual([...new Set(stages)],['draining-events','preparing-rules','installing-watchers','classifying-reviews','capturing-baselines','persisting','committing']);
        assert.equal(tracker.getTrackedChanges().length,50);
        assert.equal(tracker.getMonitoringLifecycleStatus().baselineTransactionActive,false);
    }finally{vscode.workspace.workspaceFolders=previousFolders;vscode.workspace.getWorkspaceFolder=previousGet;}
});

for(const phase of ['classifying-reviews','persisting','committing']) test(`ISSUE-118 exact affected approval rechecked at ${phase} despite unchanged review version`,async()=>{
    const p=file('scope-approval.txt');seed(p,'baseline','newer local work');await scan(p);
    tracker.storageUri=Uri.file(file('scope-progress-storage'));
    const {validateAndCanonicalizeScope}=require('../out/monitoringScope.js');
    const roots=tracker.currentWorkspaceRootIdentities();
    const initial=validateAndCanonicalizeScope({mode:'rules',includes:[],excludes:[]},roots).scope;
    assert.equal((await tracker.applyConfiguredMonitoringScope(initial)).status,'applied');
    const before=tracker.getEffectiveMonitoringScope().scopeRevision;
    const requested=validateAndCanonicalizeScope({mode:'rules',includes:[],excludes:[{scope:'all',pattern:'**/*.tmp'}]},roots).scope;
    const original=tracker.getExplicitlyExcludedPendingReviewPaths.bind(tracker);
    // Model a late change in physical exclusion identity while the review
    // version is unchanged, exactly at the semantic/durable barrier.
    let changed=false;
    tracker.getExplicitlyExcludedPendingReviewPaths=(candidate,...args)=>
        changed&&candidate.scopeRevision===requested.scopeRevision?[p]:original(candidate,...args);
    const phases=[];
    const result=await tracker.applyConfiguredMonitoringScope(requested,false,()=>true,undefined,undefined,update=>{
        phases.push(update.phase);
        if(update.phase===phase)changed=true;
    });
    assert.notEqual(result.status,'applied',JSON.stringify(result));
    assert.ok(phases.includes('rolling-back'),JSON.stringify(phases));
    assert.equal(tracker.getEffectiveMonitoringScope().scopeRevision,before);
    assert.equal(tracker.getOriginalContent(p),'baseline');
    assert.equal(disk(p),'newer local work');
    assert.ok(pending(p));
    assert.equal(tracker.getMonitoringLifecycleStatus().baselineTransactionActive,false);
});

test('ISSUE-118 stopped scope Apply skips observation acquisition and ignores a failed observer',async()=>{
    tracker.isRecording=false;
    const {validateAndCanonicalizeScope}=require('../out/monitoringScope.js');
    const scope=validateAndCanonicalizeScope({mode:'rules',includes:[],excludes:[]},tracker.currentWorkspaceRootIdentities()).scope;
    const stages=[];
    const result=await tracker.applyConfiguredMonitoringScope(scope,false,()=>true,undefined,undefined,update=>{
        stages.push(update.phase);throw Error('closed observer');
    });
    assert.equal(result.status,'applied',JSON.stringify(result));
    assert.equal(stages.includes('installing-watchers'),false);
    assert.equal(stages.includes('capturing-baselines'),false);
    assert.equal(tracker.getIsRecording(),false);
});

if(process.env.DT_TEST_FILTER) {const selected=tests.filter(t=>t.name.includes(process.env.DT_TEST_FILTER));tests.splice(0,tests.length,...selected);}
if(process.env.DT_EXPECT_LEGACY_REJECTION==='1') { const selected=tests.filter(t=>t.name.startsWith('SCHEMA-DOWNGRADE '));tests.splice(0,tests.length,...selected); }
if(process.env.DT_PARENT_ONLY==='1') { const selected=tests.filter(t=>t.name.startsWith('PARENT '));tests.splice(0,tests.length,...selected); }
if(process.env.DT_AUDIT_ONLY==='1') { const selected=tests.filter(t=>t.name.startsWith('AUDIT-'));tests.splice(0,tests.length,...selected); }
if(process.env.DT_KNOWN_P0==='1'||process.env.DT_LEGACY_MANUAL==='1') {tests.splice(stage1Count+4);tests.splice(0,stage1Count+(process.env.DT_LEGACY_MANUAL==='1'?2:0));}
let failures=0;
let symlinkSkips=0;
for(const {name,run} of tests) {
    // Configured-scope policy discovery now reads the real filesystem. Keep
    // top-level regressions isolated so a .gitignore created by one fixture
    // cannot alter a later fixture merely because they share the harness root.
    clearPriorPolicyArtifacts();
    mixedResourceFixture = true;
    docs.length=0; watcherInstances.length=0; nativeDirectoryWatchers.length=0; faults.clear(); barriers.clear(); automationOnly=false;watchExclude=[];listedFiles=[];listedIgnores=[];vscodeExcludes={}; tracker=new DiffTracker();
    tracker.isRecording=true; tracker.externalWatcherEnabled=true; tracker.snapshotInitialized=true;
    try { await run(); console.log(`PASS ${name}`); }
    catch(e) {
        if (e instanceof SymlinkUnavailable) {
            symlinkSkips++;
            console.log(`SKIP ${name} (${e.message})`);
        } else {
            failures++;
            console.error(`FAIL ${name}\n${e.stack}`);
        }
    }
    finally { await tracker.dispose(); }
}
removeFixtureDirectorySync(root);
if (symlinkSkips) { console.log(`Symlink permission skips: ${symlinkSkips}`); }
console.log(`${tests.length-failures-symlinkSkips}/${tests.length} ${process.env.DT_LEGACY_MANUAL==='1'?'historical authorship-inference diagnostics':process.env.DT_KNOWN_P0==='1'?'known-P0 conservative safety probes':'production tracker regressions'} passed (mocked VS Code boundary; not Extension Host).`);
process.exitCode = failures || (symlinkSkips && process.env.DT_TEST_FILTER) ? 1 : 0;
