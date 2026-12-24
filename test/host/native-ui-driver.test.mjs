import test from 'node:test';
import assert from 'node:assert/strict';
import * as driver from './native-ui-driver.mjs';

const until=async(_description,predicate)=>{
    for(let sample=0;sample<8;sample++){const result=await predicate();if(result){return result;}}
    throw new Error('Controlled renderer deadline');
};

test('Quick Diff waits for hover layout before one real action click',async()=>{
    assert.equal(typeof driver.clickStableQuickDiffAction,'function');
    let point={x:100,y:60},awaitedFrame=false;
    const pressed=[],released=[];
    const cdp={send:async(method,params)=>{
        if(method==='Runtime.evaluate'&&params.awaitPromise){awaitedFrame=true;point={x:100,y:90};}
        if(method==='Input.dispatchMouseEvent'&&params.type==='mousePressed'){
            assert.equal(awaitedFrame,true);assert.deepEqual({x:params.x,y:params.y},point);pressed.push(params);
        }
        if(method==='Input.dispatchMouseEvent'&&params.type==='mouseReleased'){released.push(params);}
    }};
    const inspect=async()=>({quickDiff:[{provider:'Code Diff Tracker Review'}],actionPoint:{...point}});
    const before=await driver.clickStableQuickDiffAction(cdp,inspect,until);
    assert.deepEqual(before.actionPoint,{x:100,y:90});
    assert.equal(pressed.length,1);assert.equal(released.length,1);
});

test('Quick Diff never clicks another provider or retries an uncertain press',async()=>{
    assert.equal(typeof driver.clickStableQuickDiffAction,'function');
    let presses=0;
    const cdp={send:async(method,params)=>{
        if(method==='Input.dispatchMouseEvent'&&params.type==='mousePressed'){presses++;throw new Error('Unknown press acknowledgement');}
    }};
    await assert.rejects(driver.clickStableQuickDiffAction(cdp,async()=>({
        quickDiff:[{provider:'Git local working changes'}],actionPoint:{x:100,y:90}
    }),until),/Controlled renderer deadline/);
    assert.equal(presses,0);
    await assert.rejects(driver.clickStableQuickDiffAction(cdp,async()=>({
        quickDiff:[{provider:'Code Diff Tracker Review'}],actionPoint:{x:100,y:90}
    }),until),/Unknown press acknowledgement/);
    assert.equal(presses,1);
});

test('Webview keyboard driver sends trusted-input CDP chords once and refuses ambiguity', async () => {
    // This is only a driver protocol fixture. Actual key routing and review
    // effects are asserted in the Stable/1.80 extension Host checkpoint.
    const { driveWebviewKeyboardReview } = await import('./webview-keyboard-driver.mjs');
    const src='vscode-webview://fixture/index.html';
    let count=3, selection=0, focused=false, unified=false, clicks=0;
    const keys=[];
    const cdp={send:async(method,params,sessionId)=>{
        assert.equal(sessionId,undefined);
        if(method==='Page.getFrameTree')return {frameTree:{frame:{url:src,id:'frame'}}};
        if(method==='Page.createIsolatedWorld')return {executionContextId:123};
        if(method==='Runtime.evaluate'){
            if(params.expression.includes('function inspectWorkbenchFrame'))return {result:{value:{count:1,src,x:0,y:0}}};
            if(params.expression.includes('function inspectReviewFrame'))return {result:{value:{
                name:'native-webview-keys.txt',count,selected:selection?1:0,selection:selection?`Change ${selection} of ${count}`:'',
                hasFocus:focused,busy:false,unified,filenamePoint:{x:10,y:10},unifiedPoint:{x:20,y:20},
                noChanges:count===0
            }}};
            return {result:{value:true}};
        }
        if(method==='Input.dispatchMouseEvent'&&params.type==='mouseReleased'){focused=true;if(++clicks===2)unified=true;}
        if(method==='Input.dispatchKeyEvent'&&params.type==='keyDown'){
            assert.equal(params.modifiers,1);keys.push(params.key);
            if(params.key==='ArrowDown')selection=Math.min(count,selection+1);
            else if(params.key==='ArrowUp')selection=selection?Math.max(1,selection-1):count;
            else if(selection){count--;selection=count?selection<=count?selection:1:0;}
        }
    }};
    const result=await driveWebviewKeyboardReview(cdp,until,'native-webview-keys.txt');
    assert.equal(result.completed,true);
    assert.deepEqual(keys,['y','ArrowDown','ArrowDown','ArrowDown','ArrowDown','ArrowUp','y','n','n']);
    assert.equal(clicks,2);
    let input=0;
    await assert.rejects(driveWebviewKeyboardReview({send:async(method)=>{
        if(method.startsWith('Input.'))input++;
        return {result:{value:{count:2}}};
    }},until,'native-webview-keys.txt'),/Controlled renderer deadline/);
    assert.equal(input,0);
});
