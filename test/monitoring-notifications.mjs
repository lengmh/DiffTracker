import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { englishL10n } from './english-l10n-fixture.mjs';

const CHECK='Check Observation Coverage';
const REBUILD='Rebuild Observation Coverage';
const MANAGE='Manage Monitoring Scope';
function harness() {
    const state={epoch:1,generation:2,revision:'rules-1',requestVersion:'request-1',requestedRevision:'rules-1',
        configured:true,pending:false,valid:true,busy:false,disposed:false,checkBlocker:undefined,rebuildBlocker:undefined};
    const notices=[], commands=[];
    const vscode={window:{showWarningMessage:(message,...choices)=>new Promise(resolve=>notices.push({message,choices,resolve}))},
        commands:{executeCommand:async(...args)=>{commands.push(args);}}};
    const tracker={
        getMonitoringLifecycleStatus:()=>({sessionEpoch:state.epoch,disposed:state.disposed}),
        getCoverageGeneration:()=>state.generation,
        getEffectiveMonitoringScope:()=>({kind:state.configured?'configured':'legacyV3',scopeRevision:state.revision}),
        getPendingMonitoringScope:()=>state.pending?{scopeRevision:'pending'}:undefined,
        getObservationCoverageRecheckBlocker:()=>state.checkBlocker,
        getObservationCoverageRebuildBlocker:()=>state.rebuildBlocker
    };
    const scope={
        hasActiveScopeAction:()=>state.busy,
        getRequestedScope:()=>state.valid?{ok:true,scope:{scopeRevision:state.requestedRevision}}:{ok:false,errors:[]},
        getRequestVersion:()=>state.requestVersion
    };
    const filename=path.resolve('out/monitoringNotifications.js'), module={exports:{}};
    vm.runInNewContext(readFileSync(filename,'utf8'),{module,exports:module.exports,console,
        require:n=>{if(n==='vscode')return vscode;if(n==='./l10n')return englishL10n;throw new Error(n);}}, {filename});
    const controller=new module.exports.MonitoringNotifications(tracker,scope);
    return {state,notices,commands,controller};
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));
test('ISSUE-113 check and rebuild use the actual existing non-destructive commands',async()=>{
    for(const [intent,label,command] of [['check',CHECK,'diffTracker.recheckObservationCoverage'],['rebuild',REBUILD,'diffTracker.rebuildObservationCoverage']]){
        const h=harness(), p=h.controller.warn('Coverage failure',intent);
        assert.deepEqual(h.notices[0].choices,[label,MANAGE]);
        h.notices[0].resolve(label);await p;
        assert.deepEqual(h.commands,[[command]]);
        assert.equal(h.notices.length,1);
    }
});
test('ISSUE-113 pending, invalid, uncommitted or blocked scope offers only Manage',async()=>{
    for(const patch of [{pending:true},{valid:false},{requestedRevision:'new request'},
        {configured:false},{checkBlocker:'Save the dirty editor first'}]){
        const h=harness();Object.assign(h.state,patch);
        const p=h.controller.warn('Coverage requires attention','check');
        assert.deepEqual(h.notices[0].choices,[MANAGE],JSON.stringify(patch));
        h.notices[0].resolve(MANAGE);await p;
        assert.deepEqual(h.commands,[['diffTracker.manageMonitoringScope']]);
    }
});
test('ISSUE-113 busy, disposed, ignored and duplicate notices never start a review operation',async()=>{
    const h=harness();
    const p=h.controller.warn('Coverage requires attention','rebuild');
    await h.controller.warn('Coverage requires attention','rebuild');
    assert.equal(h.notices.length,1,'do not duplicate one still-open notice');
    h.notices[0].resolve(undefined);await p;assert.deepEqual(h.commands,[]);
    h.state.busy=true;
    const q=h.controller.warn('Settings are settling','rebuild');
    assert.deepEqual(h.notices.at(-1).choices,[]);
    h.notices.at(-1).resolve(undefined);await q;
    h.state.disposed=true;
    await h.controller.warn('Closed session','check');
    assert.equal(h.notices.length,2);
    assert.deepEqual(h.commands,[]);
});
test('ISSUE-113 stale check and rebuild buttons revalidate session, coverage, request and current blocker',async()=>{
    for(const patch of [{epoch:4},{generation:3},{requestVersion:'request-2'},{pending:true},{checkBlocker:'Dirty editor'},
        {requestedRevision:'pending-request'}]){
        const h=harness();const p=h.controller.warn('Coverage changed','check');
        Object.assign(h.state,patch);h.notices[0].resolve(CHECK);await flush();
        assert.deepEqual(h.commands,[],JSON.stringify(patch));
        assert.deepEqual(h.notices[1].choices,[MANAGE]);
        h.notices[1].resolve(MANAGE);await p;
        assert.deepEqual(h.commands,[['diffTracker.manageMonitoringScope']]);
        assert.equal(h.notices.length,2,'stale recovery does not run a repeated action');
    }
});
test('ISSUE-113 an older Manage click still respects an active scope operation or disposal',async()=>{
    const h=harness();h.state.pending=true;
    const p=h.controller.warn('Pending scope','manage');
    h.state.busy=true;h.notices[0].resolve(MANAGE);await p;
    assert.deepEqual(h.commands,[]);
    assert.match(h.notices[1].message,/Wait for the monitoring-scope action/);
    assert.deepEqual(h.notices[1].choices,[]);
    h.notices[1].resolve(undefined);
    h.state.busy=false;
    const q=h.controller.warn('Pending scope','manage');h.controller.dispose();
    h.notices[2].resolve(MANAGE);await q;assert.deepEqual(h.commands,[]);
});
