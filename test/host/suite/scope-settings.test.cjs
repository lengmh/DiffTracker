const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const vscode = require('vscode');

module.exports = async function scopeSettingsCheckpoint() {
    const workspace = process.env.DIFF_TRACKER_HOST_WORKSPACE;
    const uri = name => vscode.Uri.file(path.join(workspace,name));
    const state = () => vscode.commands.executeCommand('diffTracker._testState');
    const scopeStatus = () => vscode.commands.executeCommand('diffTracker._testMonitoringScopeStatus');
    const trace = [];
    const {DiffTracker}=require('../../../out/diffTracker.js');
    const {MonitoringScopeController}=require('../../../out/monitoringScopeController.js');
    const lifecycle=require('./host-lifecycle-trace.cjs').createHostLifecycleTrace(vscode,workspace,['.vscode/settings.json']);
    lifecycle.hookTracker(DiffTracker);
    const updateSetting=MonitoringScopeController.prototype.updateOwnedScopeSetting;
    MonitoringScopeController.prototype.updateOwnedScopeSetting=function(config,key,value,before,expected){
        const details=()=>{
            const scope=this.getRequestedScope().scope;
            const tracker=this.tracker;
            return {settingsMatch:this.settingsFingerprint()===this.settingsFingerprint(expected),
                revision:scope?.scopeRevision,effective:tracker.getEffectiveMonitoringScope().scopeRevision,
                review:scope?tracker.getExplicitlyExcludedReviewRevision(scope):null,
                paths:scope?tracker.getExplicitlyExcludedPendingReviewPaths(scope).map(file=>({path:path.relative(workspace,file),
                    kind:tracker.getTrackedChange(file)?.reviewKind,reason:tracker.coverageGaps.get(file)?.file})):[]};
        };
        const entry={stage,kind:'owned-setting',key,before:details()};trace.push(entry);
        lifecycle.attachController(this);
        lifecycle.setExpected(expected,before,key);
        lifecycle.add('owned-setting-start',{stage,key,inspect:lifecycle.inspect(),state:lifecycle.snapshot()});
        // Observe the actual API promise, returning it unchanged to production.
        const observedConfig=Object.create(config);
        Object.defineProperty(observedConfig,'update',{value:(...args)=>lifecycle.observeApi(config,...args)});
        return Promise.resolve(updateSetting.call(this,observedConfig,key,value,before,expected)).finally(()=>{
            entry.after=details();lifecycle.add('owned-setting-return',{stage,key,inspect:lifecycle.inspect(),state:lifecycle.snapshot()});
        });
    };
    const wrapped=new Map();
    let stage = 'activation';
    const until = async (description,predicate) => {
        const deadline = Date.now()+10_000;
        while (Date.now()<deadline) {
            const result = await predicate();
            if (result) { return result; }
            await new Promise(resolve=>setTimeout(resolve,100));
        }
        throw new Error(`Scope settings Host timed out: ${description}; trace=${JSON.stringify(trace)}`);
    };
    await vscode.extensions.getExtension('lengmh.code-diff-tracker').activate();
    const configurationSources=()=>({
        workspace:vscode.workspace.getConfiguration('diffTracker').inspect('watchExclude').workspaceValue,
        folder:vscode.workspace.getConfiguration('diffTracker',vscode.workspace.workspaceFolders[0].uri)
            .inspect('watchExclude').workspaceFolderValue
    });
    for(const method of ['prepareOwnedScopeSettings','recordBaselineTransactionEvent','commitPreparedScopePersistence']){
        const original=DiffTracker.prototype[method];wrapped.set(method,original);
        DiffTracker.prototype[method]=function(...args){
            const transaction=this.baselineTransaction;
            const enabled=method!=='recordBaselineTransactionEvent'||!!transaction;
            const details=()=>({epoch:this.sessionEpoch,ignoreRevision:this.ignorePolicyRevision,
                ignoreRefresh:this.ignoreRefreshVersion,scope:this.getEffectiveMonitoringScope().scopeRevision,
                proof:method==='prepareOwnedScopeSettings'?this.settledScopeSettings.has(args[0]):!!transaction?.settledSettingsWrite,
                events:[...(transaction?.observedEvents?.values()??[])].map(event=>({
                    kind:event.kind,path:path.relative(workspace,event.uri.fsPath).startsWith('..')?'outside fixture':path.relative(workspace,event.uri.fsPath)
                }))});
            const entry=enabled&&trace.length<64?{stage,kind:method,before:details()}:undefined;
            if(entry){trace.push(entry);}
            if(method==='recordBaselineTransactionEvent'){
                const result=original.apply(this,args);if(entry){entry.after=details();}return result;
            }
            return Promise.resolve(original.apply(this,args)).finally(()=>{if(entry){entry.after=details();}});
        };
    }
    const observe = vscode.workspace.onDidChangeConfiguration(event => {
        const keys = ['monitoringScope','watchInclude','watchExclude'].filter(key=>event.affectsConfiguration(`diffTracker.${key}`));
        if (keys.length) { trace.push({stage,kind:'notification',keys}); }
    });
    // Only manual fixture edits use this barrier. Never delay, reorder or
    // retry the controller's own settings writes or its confirmation.
    const roundTrip = async (key,value) => {
        const config = vscode.workspace.getConfiguration('diffTracker');
        const before = Object.fromEntries(['monitoringScope','watchInclude','watchExclude']
            .map(name => [name,config.inspect(name).workspaceValue]));
        const matches = () => isDeepStrictEqual(
            vscode.workspace.getConfiguration('diffTracker').inspect(key).workspaceValue,value);
        lifecycle.setExpected({...before,[key]:value},before,key);
        let timer;
        let listener;
        const publication = new Promise(resolve => {
            timer=setTimeout(()=>resolve(new Error('Real configuration notification did not publish the written value')),5000);
            listener=vscode.workspace.onDidChangeConfiguration(event=>{
                if (event.affectsConfiguration(`diffTracker.${key}`) && matches()) {
                    trace.push({stage,kind:'matching-readback'});
                    resolve();
                }
            });
        });
        try {
            await lifecycle.observeApi(config,key,value,vscode.ConfigurationTarget.Workspace);
            trace.push({stage,kind:'update-response',matches:matches()});
            const error=await publication;
            if(error){throw error;}
            assert.ok(matches(), `Manual ${key} did not persist in Workspace configuration`);
            const file = uri('.vscode/settings.json').fsPath;
            const settings = JSON.parse(fs.readFileSync(file,'utf8'));
            assert.ok(isDeepStrictEqual(settings[`diffTracker.${key}`],value), `Manual ${key} differs on disk`);
            assert.ok(!vscode.workspace.textDocuments.some(doc => doc.uri.fsPath === file && doc.isDirty),
                'Manual settings edit left a dirty document');
        } finally { clearTimeout(timer);listener.dispose(); }
    };
    try {
        assert.equal((await state()).isRecording,false,'the configuration checkpoint must begin stopped');
        assert.equal(vscode.workspace.getConfiguration('diffTracker').inspect('watchInclude').workspaceValue,undefined,
            'the single-folder fixture must exercise unset-to-empty settings');
        stage='stopped-save';
        trace.push({stage,kind:'sources-before',...configurationSources()});
        lifecycle.observeSettingsPublication();
        let first;
        try {
            first = await vscode.commands.executeCommand('diffTracker._testSaveAndApplyScope',{
                mode:'rules',includes:[],excludes:[{scope:'all',pattern:'/.vscode/'},{scope:'all',pattern:'/prior-cache/'},{scope:'all',pattern:'/generated-cache/'}]
            });
            trace.push({stage,kind:'sources-after',...configurationSources()});
            lifecycle.add('first-action-return',{status:first.status,scopeCommitted:first.scopeCommitted});
            if(first.status!=='applied'){
                // Observe only the already-issued write after failure; do not retry
                // or resume Apply. The original assertion below remains failing.
                await lifecycle.observeAfterFailure();
                console.error('HOST-LIFECYCLE settings failure:',JSON.stringify(lifecycle.dump()));
            }
        } finally { lifecycle.finishSettingsPublication(); }
        assert.equal(first.status,'applied',JSON.stringify({first,trace}));
        assert.equal(first.scopeCommitted,true);
        assert.equal((await state()).isRecording,false,'saving exclusions must not start recording');
        assert.deepEqual(vscode.workspace.getConfiguration('diffTracker').inspect('watchExclude').workspaceValue,[
            {scope:'all',pattern:'/.vscode/'},{scope:'all',pattern:'/generated-cache/'},{scope:'all',pattern:'/prior-cache/'}
        ]);
        stage='real-api-include';
        await roundTrip('watchInclude',[{scope:'all',path:'watched.txt'}]);
        stage='real-api-withdraw';
        await roundTrip('watchInclude',[]);
        const settled = await scopeStatus();
        assert.equal(settled.requested.scope.scopeRevision,settled.effective.scopeRevision);

        assert.equal(await vscode.commands.executeCommand('diffTracker.startRecording'),true);
        await until('initial baseline ready',async()=> (await state()).baselineState==='ready');
        fs.writeFileSync(uri('watched.txt').fsPath,'pending before exclusion\n');
        await until('unrelated pending text',async()=> (await state()).trackedChanges.some(change=>
            change.filePath===uri('watched.txt').fsPath && change.currentContent==='pending before exclusion\n'));
        stage='active-save';
        const active = await vscode.commands.executeCommand('diffTracker._testSaveAndApplyScope',{
            mode:'rules',includes:[],excludes:[{scope:'all',pattern:'/.vscode/'},{scope:'all',pattern:'/prior-cache/'},
                {scope:'all',pattern:'/generated-cache/'},{scope:'all',pattern:'/second-cache/'}]
        });
        assert.equal(active.status,'applied',JSON.stringify({active,trace}));
        assert.equal(active.scopeCommitted,true);
        const after = await scopeStatus();
        assert.equal(after.requested.scope.scopeRevision,after.effective.scopeRevision);
        assert.ok(after.effective.excludes.some(rule=>rule.pattern==='/.vscode/'),'real active Apply retains the excluded settings directory');
        stage='active-shortcut';
        const {WatchExcludePanel}=require('../../../out/watchExcludePanel.js');
        await vscode.commands.executeCommand('diffTracker.manageMonitoringScope');
        const editor=await until('real scope renderer initialized',()=> {
            const panel=WatchExcludePanel.currentPanel;
            return panel?.draftKnown && panel;
        });
        // Change Recording can issue the command while the scope tab is in
        // the background. Use the actual retained renderer and message path.
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri('watched.txt')),vscode.ViewColumn.One);
        await until('scope renderer hidden',()=>!editor.panel.visible);
        const shortcut=await vscode.commands.executeCommand('diffTracker.excludeResource',uri('quick-cache'));
        assert.equal(shortcut.status,'applied',JSON.stringify({shortcut,trace}));
        assert.equal(shortcut.scopeCommitted,true);
        const quickStatus=await scopeStatus();
        assert.deepEqual(quickStatus.operationOutcome,JSON.parse(JSON.stringify(shortcut)),
            'the actual quick command result remains available in scope diagnostics');
        assert.equal(quickStatus.requested.scope.scopeRevision,quickStatus.effective.scopeRevision);
        assert.ok(quickStatus.effective.excludes.some(rule=>rule.pattern==='/quick-cache/'));

        assert.equal(WatchExcludePanel.currentPanel,editor,'the quick action must not reopen or replace the scope panel');
        assert.equal((await vscode.commands.executeCommand('diffTracker.excludeResource',uri('quick-cache'))).status,'alreadyExcluded');
        editor.dispose();

        stage='apply-saved-request';
        // Keep the noncanonical order: Apply must still publish the sorted
        // exclusions. The earlier stopped-Save trace has its own event budget.
        lifecycle.observeSettingsPublication();
        const savedExcludes=[...quickStatus.effective.excludes,{scope:'all',pattern:'/saved-cache/'}];
        await roundTrip('watchExclude',savedExcludes);
        const savedConfirmation=await vscode.commands.executeCommand('diffTracker._testApplyMonitoringScope');
        assert.equal(savedConfirmation.status,'needsDiscardConfirmation',JSON.stringify({savedConfirmation,trace}));
        assert.deepEqual(savedConfirmation.affectedReviewPaths,[uri('saved-cache/existing.txt').fsPath]);
        assert.equal((await scopeStatus()).effective.scopeRevision,quickStatus.effective.scopeRevision,
            'manual pending settings cannot commit before the bound review confirmation');
        // The public Apply Saved Request UI invokes saveAndApplyScope on the
        // current raw request, with one bound confirmation (see applyInteractively).
        // Exercise that production entry, rather than the lower-level Apply
        // primitive which deliberately rejects unowned concurrent file events.
        const savedRequest=(await scopeStatus()).rawRequested;
        const appliedSaved=await vscode.commands.executeCommand('diffTracker._testSaveAndApplyScope',savedRequest);
        if (appliedSaved.status !== 'applied') {
            // Even without the opt-in trace, distinguish an outstanding API
            // call from a returned call with no matching publication.
            const receipt = () => {
                const {pendingApis,expectedVisible,documents} = lifecycle.dump();
                return {pendingApis,expectedVisible,documents};
            };
            const atReturn = receipt();
            await lifecycle.observeAfterFailure();
            console.error('HOST-SAVED-REQUEST-FAILURE',JSON.stringify({atReturn,later:receipt()}));
        }
        lifecycle.finishSettingsPublication('HOST-SAVED-REQUEST-PUBLICATION');
        assert.equal(appliedSaved.status,'applied',JSON.stringify({appliedSaved,trace}));
        const appliedStatus=await scopeStatus();
        assert.equal(appliedStatus.requested.scope.scopeRevision,appliedStatus.effective.scopeRevision);

        stage='restore-saved-request';
        await roundTrip('watchExclude',[...savedExcludes,{scope:'all',pattern:'/temporary-draft/'}]);
        const restored=await vscode.commands.executeCommand('diffTracker._testRestoreEffectiveScope');
        assert.equal(restored.status,'restored',JSON.stringify({restored,trace}));
        const restoredStatus=await scopeStatus();
        assert.equal(restoredStatus.requested.scope.scopeRevision,appliedStatus.effective.scopeRevision);
        assert.equal(restoredStatus.effective.scopeRevision,appliedStatus.effective.scopeRevision);
        assert.equal(await vscode.commands.executeCommand('diffTracker._testOriginalContent',uri('watched.txt').fsPath),'baseline\n');
        assert.equal(fs.readFileSync(uri('second-cache/existing.txt').fsPath,'utf8'),'cache baseline\n');
        fs.writeFileSync(uri('watched.txt').fsPath,'later observed text\n');
        fs.writeFileSync(uri('second-cache/existing.txt').fsPath,'excluded later text\n');
        fs.writeFileSync(uri('quick-cache/existing.txt').fsPath,'excluded shortcut text\n');
        fs.writeFileSync(uri('saved-cache/existing.txt').fsPath,'excluded saved request text\n');
        await until('later real observation',async()=> (await state()).trackedChanges.some(change=>
            change.filePath===uri('watched.txt').fsPath && change.currentContent==='later observed text\n'));
        const final = await state();
        assert.equal(final.isRecording,true);
        assert.equal(final.trackedChanges.some(change=>change.filePath===uri('second-cache/existing.txt').fsPath),false);
        for(const folder of ['quick-cache','saved-cache']){
            assert.equal(final.trackedChanges.some(change=>change.filePath===uri(`${folder}/existing.txt`).fsPath),false);
        }
        console.log('HOST-LIFECYCLE settings success:',JSON.stringify(lifecycle.dump()));
        console.log(`PASS HOST-EXCLUDES real configuration with excluded settings: Save and Apply, shortcut, Apply Saved Request, Restore and continued observation: ${JSON.stringify({vscodeVersion:vscode.version,trace})}`);
    } finally {
        lifecycle.finishSettingsPublication('HOST-SAVED-REQUEST-PUBLICATION');
        lifecycle.dispose();observe.dispose();for(const [method,original] of wrapped){DiffTracker.prototype[method]=original;}
        MonitoringScopeController.prototype.updateOwnedScopeSetting=updateSetting; }
};
