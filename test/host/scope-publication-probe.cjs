// Scope fixture sequencing and separate opt-in publication diagnostics.
const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');

// Only for the fixture's own edits. VS Code 1.80 reloads .code-workspace
// both on update and independently 50 ms after a file event. Leave a quiet
// period between writes to this shared file; it is not proof of ownership.
// Do not delay product calls, retry a write or accept a remove/add pair.
exports.workspaceFixtureSettings = (vscode, publication) => {
    const workspace = vscode.workspace;
    const quietMs = 250;
    const roots = workspace.workspaceFolders.map(folder => folder.uri.fsPath);
    let membershipChanged = false;
    let lastPublication = 0;
    const folders = workspace.onDidChangeWorkspaceFolders(() => { membershipChanged = true; });
    const changes = workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('diffTracker') || event.affectsConfiguration('files.watcherExclude')) {
            lastPublication = Date.now();
        }
    });
    const checkRoots = () => {
        assert.equal(membershipChanged, false, 'Workspace membership changed during the scope fixture');
        assert.ok(isDeepStrictEqual(workspace.workspaceFolders?.map(folder => folder.uri.fsPath), roots),
            'Workspace roots no longer match the scope fixture');
    };
    const waitFor = async (condition, message) => {
        const deadline = Date.now() + 5000;
        while (!condition()) {
            checkRoots();
            assert.ok(Date.now() < deadline, message);
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        checkRoots();
    };
    const assertSettled = () => waitFor(() => Date.now() - lastPublication >= quietMs,
        'Workspace configuration did not settle after a fixture write');
    return {
        assertSettled,
        configuration(section) {
            const current = () => workspace.getConfiguration(section);
            return {
                get: (...args) => current().get(...args),
                inspect: key => current().inspect(key),
                async update(key, value, target) {
                    assert.equal(target, vscode.ConfigurationTarget.Workspace);
                    await assertSettled();
                    const published = () => current().inspect(key)?.workspaceValue;
                    // An unchanged setting need not produce a notification.
                    let notified = isDeepStrictEqual(published(), value);
                    const listener = workspace.onDidChangeConfiguration(event => {
                        if (event.affectsConfiguration(`${section}.${key}`) && isDeepStrictEqual(published(), value)) {
                            notified = true;
                        }
                    });
                    try {
                        await publication.configuration(section).update(key, value, target);
                        await waitFor(() => notified, `${section}.${key} was not published`);
                        assert.ok(isDeepStrictEqual(published(), value), `${section}.${key} Workspace readback`);
                        lastPublication = Date.now();
                    } finally {
                        listener.dispose();
                    }
                }
            };
        },
        dispose() { folders.dispose(); changes.dispose(); }
    };
};

// Passive observer: no notification is delayed, replayed or suppressed.
exports.observeScopePublication=vscode=>{
    if(process.env.DIFF_TRACKER_HOST_TRACE_PUBLICATION!=='1'){
        return {configuration:section=>vscode.workspace.getConfiguration(section),finish:()=>{}};
    }
    const started=Date.now(),trace=[];
    const target=vscode.workspace.workspaceFile.fsPath;
    let closed=false;
    const folders=()=>vscode.workspace.workspaceFolders?.length??0;
    const disk=()=>{
        try{
            const bytes=fs.readFileSync(target);let parsed;
            try{parsed=JSON.parse(bytes);}catch{/* Record invalid/empty data without its contents. */}
            return {bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),folders:parsed?.folders?.length};
        }catch(error){return {error:error.code};}
    };
    const push=(kind,data)=>{if(!closed&&trace.length<400){trace.push({ms:Date.now()-started,kind,...data});}};
    const listeners=[
        vscode.workspace.onDidChangeWorkspaceFolders(event=>push('folders',{
            added:event.added.length,removed:event.removed.length,current:folders(),disk:disk()
        })),
        vscode.workspace.onDidChangeConfiguration(event=>{
            if(['diffTracker.watchInclude','diffTracker.watchExclude','diffTracker.monitoringScope','files.watcherExclude'].some(key=>event.affectsConfiguration(key))){
                push('configuration',{folders:folders(),disk:disk()});
            }
        })
    ];
    const watcher=fs.watch(path.dirname(target),{persistent:false},(kind,name)=>{
        if(String(name)===path.basename(target)){push('disk',{event:kind,...disk()});}
    });
    return {
        configuration(section){
            const configuration=vscode.workspace.getConfiguration(section);
            // VS Code freezes its configuration object. Delegate through an
            // empty target rather than replacing its read-only update member.
            return new Proxy({},{get(_target,key){
                if(key==='update')return async(setting,value,target,override)=>{
                    if(closed){return configuration.update(setting,value,target,override);}
                    push('api-start',{section,setting,target,clearing:value===undefined,folders:folders(),disk:disk()});
                    try{return await configuration.update(setting,value,target,override);}
                    finally{push('api-end',{section,setting,folders:folders(),disk:disk()});}
                };
                const value=configuration[key];return typeof value==='function'?value.bind(configuration):value;
            }});
        },
        finish(){
            if(closed){return;}
            closed=true;watcher.close();for(const listener of listeners){listener.dispose();}
            console.log('HOST-SCOPE-PUBLICATION',JSON.stringify({version:vscode.version,trace}));
        }
    };
};
