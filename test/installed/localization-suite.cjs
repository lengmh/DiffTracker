const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const vscode = require('vscode');
const ID='lengmh.code-diff-tracker';
const title = value => typeof value === 'string' ? value : value?.value;
exports.run = async()=>{
    const locale=process.env.DT_NATIVE_LOCALE;
    assert.equal(vscode.env.language.toLowerCase(),locale,'this is the actual VS Code display locale');
    const zh=locale==='zh-cn';
    const extension=vscode.extensions.getExtension(ID);
    assert.ok(extension,'the exact candidate is CLI-installed');
    assert.equal(extension.packageJSON.version,process.env.DT_NATIVE_VERSION);
    const relative=path.relative(process.env.DT_NATIVE_EXTENSIONS,extension.extensionPath);
    assert.ok(relative&&!relative.startsWith('..')&&!path.isAbsolute(relative));
    assert.equal(createHash('sha256').update(fs.readFileSync(path.join(extension.extensionPath,'out/extension.js'))).digest('hex'),
        process.env.DT_NATIVE_ENTRY_HASH);
    const manifest=extension.packageJSON;
    assert.equal(title(manifest.contributes.views.diffTracker.find(view=>view.id==='diffTracker.changesView').name),
        zh?'更改记录':'Change Recording');
    for(const [id,en,cn] of [
        ['startRecording','Start Recording','开始记录'],['stopRecording','Stop Recording','停止记录'],
        ['clearDiffs','Clear Pending Diffs','清除待审差异'],['undoLastRevert','Undo Last Revert','恢复上次撤销'],
        ['rebuildGitBaseline','Archive and Rebuild Paused Git Baseline','归档并重建已暂停的 Git 审阅基线'],
        ['rebuildObservationCoverage','Rebuild Observation Coverage','重建监听覆盖'],
        ['nativeReview.openChanges','Review Text Changes Natively','用原生视图审阅文本更改']]){
        assert.equal(title(manifest.contributes.commands.find(command=>command.command==='diffTracker.'+id).title),zh?cn:en,id);
    }
    await extension.activate();
    assert.equal((await vscode.commands.getCommands(true)).some(command=>command.startsWith('diffTracker._test')),false);
    await vscode.commands.executeCommand('workbench.view.extension.diffTracker');
    await vscode.commands.executeCommand('diffTracker.changesView.focus');
    // Give the actual title toolbar room rather than inspecting off-screen or
    // overflowing actions. This is an isolated installed Host only.
    for(let i=0;i<3;i++){await vscode.commands.executeCommand('workbench.action.increaseViewWidth').catch(()=>undefined);}
    const observe=async mode=>{
        const {stdout}=await promisify(execFile)(process.env.DT_NATIVE_NODE,[
            process.env.DT_NATIVE_UI_DRIVER,process.env.DT_NATIVE_CDP_PORT,'native-localization',locale+':'+mode
        ],{timeout:30_000,maxBuffer:1024*1024});
        const result=JSON.parse(stdout);
        assert.equal(result.title,zh?'更改记录':'Change Recording');
        assert.ok(result.tooltip.includes(zh?'清除待审差异':'Clear Pending Diffs'));
        assert.ok(result.menu.some(name=>name.includes(zh?'用原生视图审阅文本更改':'Review Text Changes Natively')));
        return result;
    };
    const until=async(label,read)=>{
        const deadline=Date.now()+20_000;
        while(Date.now()<deadline){
            try{const value=await read();if(value)return value;}catch{/* Wait for the isolated fixture. */}
            await new Promise(resolve=>setTimeout(resolve,100));
        }
        throw Error('Installed localization timed out: '+label);
    };
    const results=[await observe('stopped')];
    assert.equal(await vscode.commands.executeCommand('diffTracker.startRecording'),true);
    try{
        results.push(await observe('recording'));
        const uri=vscode.Uri.file(path.join(vscode.workspace.workspaceFolders[0].uri.fsPath,'observed.txt'));
        const driver=await vscode.extensions.getExtension('difftracker-internal-tests.difftracker-installed-rc-driver').activate();
        const stateFile=path.join(path.dirname(driver.storageUri.fsPath),ID,'session-state.json');
        const document=await vscode.workspace.openTextDocument(uri);
        const before=document.getText();
        await until('accepted ready baseline',()=>{
            const state=JSON.parse(fs.readFileSync(stateFile,'utf8'));
            return state.baselineState==='ready'&&new Map(state.fileSnapshots).get(uri.fsPath)===before;
        });
        const after=before.replace(/=old/g,'=NEW');
        const edit=new vscode.WorkspaceEdit();
        edit.replace(uri,new vscode.Range(document.positionAt(0),document.positionAt(before.length)),after);
        assert.equal(await vscode.workspace.applyEdit(edit),true);
        assert.equal(await document.save(),true);
        const editor=await vscode.window.showTextDocument(document);
        const lenses=await until('three live CodeLens blocks',async()=>{
            const all=await vscode.commands.executeCommand('vscode.executeCodeLensProvider',uri,50);
            const navigation=all.filter(lens=>lens.command?.command==='diffTracker.goToBlock');
            return navigation.length===4?navigation:undefined;
        });
        assert.deepEqual(lenses.map(lens=>[lens.range.start.line,lens.command.title]),[
            [1,zh?'↓ 下一处':'↓ Next'],[3,zh?'↑ 上一处':'↑ Previous'],
            [3,zh?'↓ 下一处':'↓ Next'],[5,zh?'↑ 上一处':'↑ Previous']
        ]);
        for(const [index,line] of [[0,3],[2,5],[3,3],[1,1]]){
            const command=lenses[index].command;
            await vscode.commands.executeCommand(command.command,...command.arguments);
            assert.equal(editor.selection.active.line,line);
        }
        assert.equal(document.getText(),after);
        assert.equal(fs.readFileSync(uri.fsPath,'utf8'),after);
        const hover=await vscode.commands.executeCommand('vscode.executeHoverProvider',uri,new vscode.Position(1,0));
        const markdown=hover.flatMap(item=>item.contents).find(item=>item.value?.includes('diffEditor-removedLineBackground'));
        assert.ok(markdown);
        const expectedRows=['- '+before.split('\n')[1],'+ '+after.split('\n')[1]];
        const text=markdown.value.replace(/<br>/g,'\n').replace(/<[^>]*>/g,'').replace(/&lt;/g,'<').replace(/&gt;/g,'>');
        assert.equal(text,expectedRows.join('\n'));
        assert.notEqual(markdown.isTrusted,true);
        assert.match(markdown.value,/removedTextBackground.*<strong>old<\/strong>.*insertedTextBackground.*<strong>NEW<\/strong>/);
        results.push({sourceNavigation:lenses.map(lens=>lens.command.title),hover:true});
        // Read the native Hover's computed backgrounds and emphasis, not just its Markdown.
        if(!zh){
            const themes=[
                {id:'Light+',kind:vscode.ColorThemeKind.Light,css:'vs'},
                {id:'Dark+',kind:vscode.ColorThemeKind.Dark,css:'vs-dark'},
                {id:'Default High Contrast',kind:vscode.ColorThemeKind.HighContrast,css:'hc-black'}
            ];
            const builtIn=vscode.extensions.getExtension('vscode.theme-defaults');
            assert.ok(builtIn,'VS Code built-in themes are installed');
            const workbench=vscode.workspace.getConfiguration('workbench');
            const previousTheme=workbench.inspect('colorTheme').globalValue;
            const rendered=[];
            try{
                for(const theme of themes){
                    assert.ok(builtIn.packageJSON.contributes.themes.some(item=>item.id===theme.id),theme.id);
                    await vscode.commands.executeCommand('editor.action.hideHover');
                    await workbench.update('colorTheme',theme.id,vscode.ConfigurationTarget.Global);
                    await until('actual active theme '+theme.id,()=>vscode.window.activeColorTheme.kind===theme.kind);
                    const active=await vscode.window.showTextDocument(document,{preview:false});
                    active.selection=new vscode.Selection(1,0,1,0);
                    active.revealRange(new vscode.Range(1,0,1,0));
                    await vscode.commands.executeCommand('editor.action.showHover');
                    const {stdout}=await promisify(execFile)(process.env.DT_NATIVE_NODE,[
                        process.env.DT_NATIVE_UI_DRIVER,process.env.DT_NATIVE_CDP_PORT,'rendered-diff-hover',theme.css
                    ],{timeout:25_000,maxBuffer:1024*1024});
                    const evidence=JSON.parse(stdout);
                    assert.deepEqual(evidence.rows,expectedRows);
                    assert.equal(evidence.embeddedElements,0,'source markup must stay literal');
                    assert.equal(evidence.horizontalOverflow,false,'long prose must fit the native Hover');
                    assert.deepEqual(evidence.changedFragments,['old','NEW']);
                    assert.equal(evidence.emphasized,true);
                    // High contrast themes may intentionally leave diff fills transparent.
                    if(theme.kind!==vscode.ColorThemeKind.HighContrast){
                        for(const [removed,added] of [evidence.rowBackgrounds,evidence.wordBackgrounds]){
                            assert.ok(removed&&added&&removed!==added);
                            assert.ok(![removed,added].includes('rgba(0, 0, 0, 0)'));
                        }
                    }
                    assert.equal(evidence.theme,theme.css);
                    rendered.push({id:theme.id,...evidence});
                    await vscode.commands.executeCommand('editor.action.hideHover');
                }
            }finally{
                await vscode.commands.executeCommand('editor.action.hideHover');
                await workbench.update('colorTheme',previousTheme,vscode.ConfigurationTarget.Global);
            }
            assert.equal(document.getText(),after);
            assert.equal(fs.readFileSync(uri.fsPath,'utf8'),after);
            results.push({renderedDiffHover:rendered});
            console.log('PASS HOST ISSUE-132 visible in-place diff Hover in light/dark/high contrast themes',JSON.stringify(rendered));
        }
    }finally{await vscode.commands.executeCommand('diffTracker.stopRecording');}
    // The localized Manage button is exercised in the actual production
    // notification after an invalid, disposable scope request.
    const config=vscode.workspace.getConfiguration('diffTracker');
    const previous=config.inspect('watchExclude').workspaceValue;
    try{
        await vscode.commands.executeCommand('notifications.clearAll');
        await config.update('watchExclude',[{scope:'all',pattern:'../outside'}],vscode.ConfigurationTarget.Workspace);
        assert.equal(await vscode.commands.executeCommand('diffTracker.startRecording'),false);
        const label=zh?'管理监控范围':'Manage Monitoring Scope';
        const {stdout}=await promisify(execFile)(process.env.DT_NATIVE_NODE,[
            process.env.DT_NATIVE_UI_DRIVER,process.env.DT_NATIVE_CDP_PORT,'click-monitoring-notice',label
        ],{timeout:25_000,maxBuffer:1024*1024});
        assert.equal(JSON.parse(stdout).clicked,true);
        await until('actual installed scope manager opened',()=>{
            const input=vscode.window.tabGroups.activeTabGroup.activeTab?.input;
            return input instanceof vscode.TabInputWebview&&input.viewType.includes('diffTrackerMonitoringScope');
        });
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        results.push({notification:label});
    }finally{await config.update('watchExclude',previous,vscode.ConfigurationTarget.Workspace);}
    console.log('PASS HOST ISSUE-112 installed real locale, view toolbar and hovered tooltip',JSON.stringify({locale,results}));
    fs.writeFileSync(process.env.DT_NATIVE_REPORT,JSON.stringify({locale,vscode:vscode.version,results},null,2));
};
