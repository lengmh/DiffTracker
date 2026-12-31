const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const vscode = require('vscode');

module.exports = async function monitoringNotificationsCheckpoint() {
    const workspace = process.env.DIFF_TRACKER_HOST_WORKSPACE;
    const uri = vscode.Uri.file(path.join(workspace,'observed.txt'));
    const extension = vscode.extensions.getExtension('lengmh.code-diff-tracker');
    await extension.activate();
    const {WatchExcludePanel} = require('../../../out/watchExcludePanel.js');
    const {MonitoringScopeController} = require('../../../out/monitoringScopeController.js');
    const state=()=>vscode.commands.executeCommand('diffTracker._testState');
    const scope=()=>vscode.commands.executeCommand('diffTracker._testMonitoringScopeStatus');
    const config=vscode.workspace.getConfiguration('diffTracker');
    const previous=config.inspect('watchExclude').workspaceValue;
    const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    const until=async(label,read)=>{
        const deadline=Date.now()+12_000;
        while(Date.now()<deadline){const value=await read();if(value)return value;await delay(100);}
        throw new Error('Monitoring notification Host timed out: '+label);
    };
    const click=async label=>{
        const {stdout}=await promisify(execFile)(process.env.DIFF_TRACKER_HOST_NODE,[
            path.join(extension.extensionPath,'test','host','native-ui-driver.mjs'),process.env.DIFF_TRACKER_HOST_CDP_PORT,
            'click-monitoring-notice',label],{timeout:25_000,maxBuffer:1024*1024});
        assert.equal(JSON.parse(stdout).clicked,true);
    };
    const calls={check:[],rebuild:[]};
    const original={check:MonitoringScopeController.prototype.recheckObservationCoverage,
        rebuild:MonitoringScopeController.prototype.rebuildObservationCoverage};
    MonitoringScopeController.prototype.recheckObservationCoverage=function(...args){
        const operation=original.check.apply(this,args);calls.check.push(operation);return operation;
    };
    MonitoringScopeController.prototype.rebuildObservationCoverage=function(...args){
        const operation=original.rebuild.apply(this,args);calls.rebuild.push(operation);return operation;
    };
    let tracker, scopeController;
    try{
        assert.equal((await state()).isRecording,false);
        await vscode.commands.executeCommand('notifications.clearAll');
        // Invalid Workspace request is a real product condition; Start must
        // refuse it, then the actual notification's Manage button opens the
        // existing scope editor without applying or changing the baseline.
        await config.update('watchExclude',[{scope:'all',pattern:'../outside'}],vscode.ConfigurationTarget.Workspace);
        await until('settled invalid requested scope',async()=>{
            const current=await scope();return !current.requested.ok&&!current.lifecycle.scopeActionPending&&!current.lifecycle.settingsWritePending;
        });
        assert.equal(await vscode.commands.executeCommand('diffTracker.startRecording'),false);
        await click('Manage Monitoring Scope');
        const manager=await until('Manage panel opened by notification',()=>WatchExcludePanel.currentPanel);
        tracker=manager.diffTracker;
        scopeController=manager.scopeController;
        assert.equal((await state()).isRecording,false);
        assert.equal(fs.readFileSync(uri.fsPath,'utf8'),'baseline\n');
        manager.dispose();
        await config.update('watchExclude',previous,vscode.ConfigurationTarget.Workspace);
        await until('restored effective request',async()=>{
            const status=await scope();return status.requested.ok&&status.requested.scope.scopeRevision===status.effective.scopeRevision&&
                !status.lifecycle.scopeActionPending&&!status.lifecycle.settingsWritePending;
        });
        assert.equal(await vscode.commands.executeCommand('diffTracker.startRecording'),true);
        await until('ready',async()=>(await state()).baselineState==='ready');
        const document=await vscode.workspace.openTextDocument(uri);
        const edit=new vscode.WorkspaceEdit();
        edit.replace(uri,new vscode.Range(document.positionAt(0),document.positionAt(document.getText().length)),'local change\n');
        assert.equal(await vscode.workspace.applyEdit(edit),true);
        assert.equal(await document.save(),true);
        const before=await until('pending observed text',async()=>{
            const s=await state();
            return s.reviewTokens.some(token=>token.filePath===uri.fsPath)?s:undefined;
        });
        const beforeImage=await vscode.commands.executeCommand('diffTracker._testOriginalContent',uri.fsPath);
        // Let the real save and watcher handoff finish without manufacturing
        // test-only coverage evidence. The fixture owns only this one file.
        await until('observed file remains settled',async()=>{
            const current=await state();
            return current.coverageGaps.length===0&&current.subtreeCoverageGaps.length===0&&
                current.trackedChanges.some(change=>change.filePath===uri.fsPath&&change.currentContent==='local change\n');
        });
        for(const [intent,label] of [['check','Check Observation Coverage'],['rebuild','Rebuild Observation Coverage']]){
            // Manage, Check and its success notice can exhaust the workbench's
            // three-toast / 800 ms window. Clear All does not reset that budget.
            // Separate the next fixture before checking readiness and showing it.
            if (intent === 'rebuild') { await delay(950); }
            // The real previous command must have settled and the new
            // recovery action must be available before presenting its notice.
            const readiness=()=>({
                busy:scopeController.hasActiveScopeAction(),
                blocker:intent==='check'?tracker.getObservationCoverageRecheckBlocker():tracker.getObservationCoverageRebuildBlocker(),
                pending:!!tracker.getPendingMonitoringScope()
            });
            try{
                await until('available '+intent+' action',()=>{
                    const live=readiness();return !live.busy&&!live.blocker&&!live.pending;
                });
            }catch(error){throw Error(error.message+' '+JSON.stringify(readiness()));}
            await vscode.commands.executeCommand('notifications.clearAll');
            // Use distinct real notice text for each separately initiated
            // scenario; VS Code coalesces equal notification messages.
            tracker.notifyMonitoringIssue('Observation coverage needs '+intent+' (isolated Host fixture).',intent);
            await click(label);
            const promise=await until('actual '+intent+' command',()=>calls[intent][0]&&{promise:calls[intent][0]});
            const outcome=await promise.promise;
            console.log('HOST ISSUE-113 clicked '+intent+' result',JSON.stringify(outcome));
            assert.equal(outcome.status,'rechecked',intent+' '+JSON.stringify(outcome));
            assert.equal(calls[intent].length,1);
            assert.equal(await vscode.commands.executeCommand('diffTracker._testOriginalContent',uri.fsPath),beforeImage);
            assert.deepEqual((await state()).reviewTokens.filter(token=>token.filePath===uri.fsPath),
                before.reviewTokens.filter(token=>token.filePath===uri.fsPath));
            assert.equal(fs.readFileSync(uri.fsPath,'utf8'),'local change\n');
        }
        console.log('PASS HOST ISSUE-113 real Manage, Check and Rebuild notification buttons; review baseline, pending token and workspace bytes preserved');
    } finally {
        MonitoringScopeController.prototype.recheckObservationCoverage=original.check;
        MonitoringScopeController.prototype.rebuildObservationCoverage=original.rebuild;
        WatchExcludePanel.currentPanel?.dispose();
        await vscode.commands.executeCommand('diffTracker.stopRecording');
        await vscode.commands.executeCommand('notifications.clearAll');
    }
};
