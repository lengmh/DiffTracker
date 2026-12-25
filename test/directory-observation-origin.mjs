import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

function deferred() { let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve}; }
async function bounded(promise) {
    let timer;
    try { return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Directory observation boundary was not reached')),6000);})]); }
    finally { clearTimeout(timer); }
}

export function registerDirectoryObservationOrigin(h,fixture) {
    const {test,Uri,vscode,DiffTracker,setTracker}=h;
    for (const mode of ['rules','wholeWorkspace'])
    test(`ISSUE-120 ${mode} directory-only discovery filters stable non-text without erasing genuine Unknown`,()=>fixture(async({tracker:initialTracker,dir,scope})=>{
        let tracker=initialTracker;
        h.setVsCodeExcludes({onlyRecordReviewableText:true});
        const destination=path.join(dir,'generated-output');
        const known=path.join(destination,'known.tex');
        const pdf=path.join(destination,'report.pdf'),gzip=path.join(destination,'report.synctex.gz');
        const disguised=path.join(destination,'binary.txt'),text=path.join(destination,'unproven.tex');
        const historical=path.join(destination,'historical.pdf');
        fs.mkdirSync(destination);
        fs.writeFileSync(known,'recorded text');
        h.setListedFiles([Uri.file(known)]);
        assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status,'applied');
        tracker.stopRecording();
        assert.equal(tracker.startRecording(),true);
        await h.waitUntil(()=>tracker.getBaselineState()==='ready');
        assert.equal(tracker.getOriginalContent(known),'recorded text');
        assert.equal(await tracker.flushPendingPersistence(),true);
        const pdfBytes=Buffer.concat([Buffer.from('%PDF-1.7\n'),Buffer.from([0,255,1,2])]);
        const gzBytes=gzipSync('SyncTeX Version:1\nInput:1:source.tex\n');
        fs.writeFileSync(pdf,pdfBytes);
        fs.writeFileSync(gzip,gzBytes);
        fs.writeFileSync(disguised,Buffer.from([65,0,66]));
        fs.writeFileSync(text,'before-image is not known');
        fs.writeFileSync(historical,pdfBytes);
        tracker.recordUnresolvedBaseline(historical,'Historical unknown before-image');
        fs.writeFileSync(known,'updated known text');
        h.setListedFiles([known,pdf,gzip,disguised,text,historical].map(Uri.file));
        // No exact child-created evidence is delivered. This is the production
        // directory observation route confirmed in the Windows report.
        await tracker.onExternalFileChanged(Uri.file(destination));
        assert.equal(tracker.getTrackedChange(known)?.currentContent,'updated known text');
        assert.equal(tracker.getOriginalContent(known),'recorded text');
        assert.equal(tracker.getTrackedChange(text)?.reviewKind,'unknown');
        assert.equal(tracker.getOriginalContent(text),undefined);
        assert.equal(tracker.getTrackedChange(historical)?.reviewKind,'unknown','historical evidence must survive');
        for (const f of [pdf,gzip,disguised]) {
            assert.equal(tracker.getTrackedChange(f),undefined,`${path.basename(f)}: new stable unsupported resource must not enter review`);
            assert.equal(tracker.getOriginalContent(f),undefined);
            assert.equal(tracker.getReviewToken(f),undefined);
        }
        assert.deepEqual(tracker.getCoverageGaps(),[]);
        assert.equal(await tracker.flushPendingPersistence(),true);
        const storage=tracker.storageUri;
        await tracker.dispose();tracker=new DiffTracker(storage);setTracker(tracker);
        assert.equal(await tracker.restorePersistedState(),'restored');
        for (const f of [pdf,gzip,disguised]) {
            assert.equal(tracker.getTrackedChange(f),undefined,`${path.basename(f)}: restored stable unsupported resource must stay suppressed`);
            assert.equal(tracker.getOriginalContent(f),undefined);
        }
        assert.equal(tracker.getTrackedChange(text)?.reviewKind,'unknown');
        assert.equal(tracker.getTrackedChange(historical)?.reviewKind,'unknown');
        // Opening a clean, unrecorded resource in a forced text editor cannot
        // reintroduce a ghost Unknown before its eligibility is checked.
        const opened=h.document(pdf);
        assert.equal(opened.isDirty,false);
        const reopenedRead=h.pause(pdf,'read');
        tracker.ensureSnapshotForDocument(opened,true);
        try{await bounded(reopenedRead.entered);}
        finally{reopenedRead.release();}
        await bounded(h.waitUntil(()=>!tracker.pendingSnapshotReads.has(pdf)));
        assert.equal(tracker.getTrackedChange(pdf),undefined,'stable PDF remains outside text review on document observation');
        assert.equal(tracker.getOriginalContent(pdf),undefined);
        // A formerly suppressed path becoming reviewable cannot acquire an
        // invented empty before-image, even with a later create notification.
        h.setVsCodeExcludes({onlyRecordReviewableText:true,reviewableTextExtensions:['.gz']});
        fs.writeFileSync(gzip,'now valid text');
        await tracker.onExternalFileCreatedEvent(Uri.file(gzip));
        assert.equal(tracker.getTrackedChange(gzip)?.reviewKind,'unknown');
        assert.equal(tracker.getOriginalContent(gzip),undefined);
        assert.equal(tracker.getReviewToken(gzip),undefined);
        assert.deepEqual(fs.readFileSync(pdf),pdfBytes);
    },mode));


    for(const mode of ['rules','wholeWorkspace'])
    test(`ISSUE-123 ${mode} coarse observation reclassifies a fresh generated placeholder but not prior Unknown`,()=>fixture(async({tracker,dir,scope})=>{
        h.setVsCodeExcludes({onlyRecordReviewableText:true});
        const root=path.join(dir,'generator');
        const known=path.join(root,'existing.tex'),target=path.join(root,'pptA5C5.tmp'),prior=path.join(root,'prior.tmp');
        fs.mkdirSync(root);fs.writeFileSync(known,'captured text');
        h.setListedFiles([Uri.file(known)]);
        assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status,'applied');
        tracker.stopRecording();assert.equal(tracker.startRecording(),true);
        await h.waitUntil(()=>tracker.getBaselineState()==='ready');
        fs.writeFileSync(target,'');fs.writeFileSync(prior,'historical text');
        tracker.recordUnresolvedBaseline(prior,'Directory observation discovered a file without proven creation; before-image is unknown');
        h.setListedFiles([known,target,prior].map(Uri.file));
        await tracker.onExternalFileChanged(Uri.file(root));
        assert.equal(tracker.getTrackedChange(target)?.reviewKind,'unknown','coarse observation never proves absence');
        const bytes=Buffer.from([0x50,0x4b,3,4,0,255]);
        fs.writeFileSync(target,bytes);fs.writeFileSync(prior,bytes);
        await tracker.onExternalFileChanged(Uri.file(root));
        assert.equal(tracker.getTrackedChange(target),undefined,'temporary new observation should be retired after stable non-text classification');
        assert.equal(tracker.getOriginalContent(target),undefined);
        assert.equal(tracker.getTrackedChange(prior)?.reviewKind,'unknown','historical uncertainty is not an admission candidate');
        assert.equal(tracker.getOriginalContent(known),'captured text');
        assert.deepEqual(fs.readFileSync(target),bytes);
        assert.equal(await tracker.flushPendingPersistence(),true);
    },mode));

    test('ISSUE-120 stale directory binary observation cannot suppress same-size replacement text',()=>fixture(async({tracker,dir,scope})=>{
        h.setVsCodeExcludes({onlyRecordReviewableText:true});
        const root=path.join(dir,'generated');
        const known=path.join(root,'known.tex'),target=path.join(root,'unknown.data');
        fs.mkdirSync(root);fs.writeFileSync(known,'baseline');
        h.setListedFiles([Uri.file(known)]);
        assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status,'applied');
        tracker.stopRecording();assert.equal(tracker.startRecording(),true);
        await h.waitUntil(()=>tracker.getBaselineState()==='ready');
        assert.equal(tracker.getOriginalContent(known),'baseline');
        const time=new Date('2026-01-01T12:00:00Z');
        fs.writeFileSync(target,Buffer.from([65,0,66,67]));fs.utimesSync(target,time,time);
        h.setListedFiles([known,target].map(Uri.file));
        const gate=h.pause(target,'read');
        const change=tracker.onExternalFileChanged(Uri.file(root));
        try {
            await bounded(gate.entered);
            // Same path, length and mtime do not establish the same identity.
            fs.renameSync(target,h.file('retired-binary'));
            fs.writeFileSync(target,'text');fs.utimesSync(target,time,time);
        }finally{gate.release();await change;}
        assert.equal(fs.readFileSync(target,'utf8'),'text');
        assert.equal(tracker.getOriginalContent(target),undefined);
        assert.equal(tracker.getReviewToken(target),undefined);
        assert.ok(tracker.getTrackedChange(target)?.reviewKind==='unknown' || tracker.getCoverageGaps().length>0,
            'the old binary read must not silently suppress the later unproven text');
    }));
    for (const variant of ['exact-first','coarse-only','coarse-then-exact','replaced','dirty','reload','historical','edited','replaced-during-write','known-replaced']) test(`COPY-LATE ${variant}`,()=>fixture(async({tracker:initialTracker,dir,scope})=>{
        let tracker=initialTracker;
        const destination=path.join(dir,'established');
        const original=path.join(destination,'original.tex');
        const target=path.join(destination,'copied.tex');
        fs.mkdirSync(destination);fs.writeFileSync(original,'\\section{original}\n');
        const knownTarget=variant==='known-replaced';
        if(knownTarget)fs.writeFileSync(target,'recorded before image');
        h.setListedFiles([Uri.file(original),...(knownTarget?[Uri.file(target)]:[])]);
        assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status,'applied');
        assert.equal(await tracker.flushPendingPersistence(),true);
        tracker.activateExternalWatchers(tracker.createExternalWatchers(tracker.sessionEpoch));
        assert.equal(fs.existsSync(target),knownTarget);
        assert.equal(tracker.getOriginalContent(original),'\\section{original}\n');
        assert.deepEqual(tracker.getCoverageGaps(),[]);
        if(knownTarget)fs.renameSync(target,path.join(dir,'retained.tex'));
        fs.copyFileSync(original,target);
        if(variant==='historical')tracker.recordUnresolvedBaseline(target,'Directory observation discovered a file without proven creation; before-image is unknown');
        h.setListedFiles([Uri.file(original),Uri.file(target)]);
        if(knownTarget){
            await tracker.onExternalFileChanged(Uri.file(destination));
            assert.equal(tracker.getOriginalContent(target),'recorded before image');
            await tracker.onExternalFileCreatedEvent(Uri.file(target));
            assert.equal(tracker.getOriginalContent(target),'recorded before image','exact create cannot replace a captured before-image with absence');
            assert.equal(tracker.getTrackedChange(target)?.isDeleted,false);
            assert.ok(tracker.getReviewToken(target));
            assert.equal(await tracker.flushPendingPersistence(),true);
            const storage=tracker.storageUri;await tracker.dispose();tracker=new DiffTracker(storage);setTracker(tracker);
            assert.equal(await tracker.restorePersistedState(),'restored');
            assert.equal(tracker.getOriginalContent(target),'recorded before image');
            assert.ok(tracker.baselineExistingFiles.has(target));
            return;
        }
        if(variant!=='exact-first'){
            await tracker.onExternalFileChanged(Uri.file(destination));
            assert.match(tracker.unresolvedBaselineFiles.get(target)??'',/Directory observation discovered a file without proven creation/);
            assert.deepEqual(tracker.getCoverageGaps(),[]);
            assert.equal(tracker.fileSnapshots.has(target),false);
        }
        if(variant==='reload'){
            const storage=tracker.storageUri;
            assert.equal(await tracker.flushPendingPersistence(),true);
            await tracker.dispose();tracker=new DiffTracker(storage);setTracker(tracker);
            assert.equal(await tracker.restorePersistedState(),'restored');
        }
        if(variant==='replaced'){
            fs.renameSync(target,path.join(dir,'retained.tex'));fs.copyFileSync(original,target);
        }
        if(variant==='edited')fs.appendFileSync(target,'later edit');
        const dirty=variant==='dirty'?h.document(target):undefined;
        if(dirty){dirty.text='unsaved';dirty.isDirty=true;dirty.version++;}
        if(variant!=='coarse-only'){
            const context=tracker.captureFileCreationContext(Uri.file(target));
            assert.ok(context?.(),'physical context validates at exact event arrival');
            if(variant==='replaced-during-write'){
                const gate=h.pause(path.join(tracker.storageUri.fsPath,'session-state.tmp.json'),'write');
                const created=tracker.onExternalFileCreatedEvent(Uri.file(target));
                try{
                    await bounded(gate.entered);
                    fs.renameSync(target,path.join(dir,'retained.tex'));
                    fs.copyFileSync(original,target);
                }finally{gate.release();await created;}
                assert.equal(tracker.postBaselineUnknownFiles.has(target),false,'revoked delayed proof cannot turn historical uncertainty into a promotable generic unknown');
            }else{await tracker.onExternalFileCreatedEvent(Uri.file(target));}
        }
        if(dirty){assert.equal(dirty.getText(),'unsaved');assert.equal(dirty.isDirty,true);dirty.isDirty=false;}
        console.log('COPY-LATE outcome',variant,JSON.stringify({
            unknown:tracker.unresolvedBaselineFiles.get(target),snapshot:tracker.fileSnapshots.has(target),
            before:tracker.getOriginalContent(target),hasReviewToken:!!tracker.getReviewToken(target),
            coverageGaps:tracker.getCoverageGaps(),postBaselineUnknown:tracker.postBaselineUnknownFiles.has(target)
        }));
        const expectAdded=variant==='exact-first'||variant==='coarse-then-exact';
        assert.equal(tracker.fileSnapshots.has(target),expectAdded,'repro: a delayed but valid same-incarnation file creation leaves the directory-discovered Unknown sticky');
        assert.equal(!!tracker.getReviewToken(target),expectAdded);
        assert.equal(fs.readFileSync(target,'utf8'),fs.readFileSync(original,'utf8')+(variant==='edited'?'later edit':''));
        assert.equal(await tracker.flushPendingPersistence(),true);
        if(!expectAdded){
            const storage=tracker.storageUri;await tracker.dispose();tracker=new DiffTracker(storage);setTracker(tracker);
            assert.equal(await tracker.restorePersistedState(),'restored',variant);
            assert.equal(tracker.fileSnapshots.has(target),false,variant);
            assert.equal(tracker.getReviewToken(target),undefined,variant);
            assert.ok(tracker.unresolvedBaselineFiles.has(target),variant);
        }
    }));

    test('DIRECTORY-ORIGIN source-only records retain the existing persistence count budget',()=>fixture(async({tracker,dir,scope})=>{
        const known=path.join(dir,'known.txt');fs.writeFileSync(known,'original');h.setListedFiles([Uri.file(known)]);
        assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status,'applied');
        tracker.coverageGaps.set(path.join(dir,'observed'),{unprovenDirectoryObservation:true});
        const limit=tracker.maxPersistedSnapshots;tracker.maxPersistedSnapshots=1;
        try {
            const budget=tracker.createCandidatePersistenceBudget();
            assert.equal(budget.coverageGaps,1,'source-only records occupy a real persisted array entry');
            assert.throws(()=>tracker.reserveCandidateCoverageGap(path.join(dir,'another'),
                {targetKind:'subtree',reasonCode:'coverage-recheck-incomplete',reason:'Synthetic new observation'},budget,false,true),
                /coverage-gap capacity/);
            assert.equal(tracker.coverageGaps.size,1);assert.equal(tracker.getOriginalContent(known),'original');
        } finally {tracker.maxPersistedSnapshots=limit;}
    }));
    for(const origin of [false,true]) test(`DIRECTORY-ORIGIN ordinary control recovery origin=${origin}`,()=>fixture(async({tracker,dir,scope})=>{
        const root=path.join(dir,'already-observed'),known=path.join(root,'known.txt');
        fs.mkdirSync(root);fs.writeFileSync(known,'original');h.setListedFiles([Uri.file(known)]);
        assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status,'applied');
        fs.writeFileSync(known,'pending');await tracker.readFileAndUpdate(known,Uri.file(known));
        tracker.setCoverageGap(root,{targetKind:'subtree',reasonCode:'scope-recheck-incomplete',reason:'Synthetic withdrawn control gap'});
        if(origin){tracker.coverageGaps.set(root,{...tracker.coverageGaps.get(root),unprovenDirectoryObservation:true});}
        for(let n=0;n<3;n++){assert.equal((await tracker.recheckObservationCoverage()).status,'rechecked');}
        assert.equal(tracker.getOriginalContent(known),'original');
        assert.equal(tracker.getTrackedChange(known)?.currentContent,'pending');
        assert.equal(tracker.supplementalDirectoryWatchers.size,0,'origin alone does not require an independent owner');
        assert.deepEqual(tracker.getCoverageGaps(),[]);
        assert.equal(tracker.coverageGaps.get(root)?.unprovenDirectoryObservation,origin?true:undefined);
    }));
    for(const variant of ['quota-late-child','quota-file','kind-unavailable','missing-file','exact-child',
        'historical-unknown','reload-before-repair','import-rollback','scope-rollback'])
    test(`DIRECTORY-ORIGIN ${variant}`,()=>fixture(async({tracker:initialTracker,dir,scope})=>{
        let tracker=initialTracker;
        const known=path.join(dir,'known.txt'),lead=path.join(dir,'lead.txt'),root=path.join(dir,'observed');
        const child=path.join(root,'original-unproven.txt'),late=path.join(root,'later.txt');
        fs.writeFileSync(known,'known baseline');fs.writeFileSync(lead,'lead baseline');
        h.setVsCodeExcludes({});h.setListedFiles([known,lead].map(Uri.file));
        assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status,'applied');
        fs.writeFileSync(known,'retained edit');await tracker.readFileAndUpdate(known,Uri.file(known));
        if(variant==='historical-unknown'){tracker.recordUnresolvedBaseline(late,'Historical unknown before-image');}
        assert.equal(await tracker.flushPendingPersistence(),true);
        tracker.activateExternalWatchers(tracker.createExternalWatchers(tracker.sessionEpoch));
        const storage=tracker.storageUri,allowance=tracker.maxScopePreflightEntries;
        const previousGaps=new Map(tracker.coverageGaps),previousImport=tracker.captureImportedDirectoryRollbackState(root);
        const firstSave=h.pause(path.join(storage.fsPath,'session-state.tmp.json'),'write');
        const replayEntered=deferred(),releaseReplay=deferred();let armed=false,replayTaken=false,unavailable=false;
        const originalStat=vscode.workspace.fs.stat,originalLstat=fs.lstatSync;
        vscode.workspace.fs.stat=async function(uri){
            if(armed&&!replayTaken&&uri.fsPath===lead&&tracker.restoringEpoch===undefined&&tracker.coverageRecheckEpoch===tracker.sessionEpoch){
                replayTaken=true;replayEntered.resolve();await releaseReplay.promise;
            }
            return originalStat.call(this,uri);
        };
        if(variant==='kind-unavailable'){
            fs.lstatSync=function(value,...args){
                if(unavailable&&String(value)===root){throw Object.assign(new Error('Synthetic type-read failure'),{code:'EACCES'});}
                return originalLstat(value,...args);
            };
        }
        const operation=tracker.recheckObservationCoverage();
        try {
            await bounded(firstSave.entered);
            const watcher=tracker.fileWatchers.find(w=>(typeof w.pattern==='string'?w.pattern:w.pattern?.pattern)==='**/*');
            assert.ok(watcher);
            fs.writeFileSync(lead,'lead pending');watcher.emit('change',Uri.file(lead));
            fs.mkdirSync(root);fs.writeFileSync(child,'unproven original child');watcher.emit('create',Uri.file(root));
            armed=true;firstSave.release();
            await bounded(replayEntered.promise);
            assert.equal(tracker.restoreEvents.get(root)?.reconcileDirectory,true);
            assert.equal(tracker.restoreEvents.get(root)?.creationCurrent,undefined);
            if(variant==='kind-unavailable'){fs.rmSync(root,{recursive:true});fs.writeFileSync(root,'replacement file');unavailable=true;}
            if(variant==='missing-file'){fs.rmSync(root,{recursive:true});}
            tracker.maxScopePreflightEntries=0;releaseReplay.resolve();
            assert.notEqual((await operation).status,'rechecked');
            tracker.maxScopePreflightEntries=allowance;
            if(variant==='missing-file'){
                await tracker.recheckObservationCoverage();fs.writeFileSync(root,'replacement file');
            }else if(variant==='kind-unavailable'){
                assert.notEqual((await tracker.recheckObservationCoverage()).status,'rechecked');unavailable=false;
            }else{
                const cap=tracker.maxImportedDirectoryWatchers;tracker.maxImportedDirectoryWatchers=0;
                try{assert.notEqual((await tracker.recheckObservationCoverage()).status,'rechecked');}
                finally{tracker.maxImportedDirectoryWatchers=cap;}
                if(variant==='quota-file'){fs.rmSync(root,{recursive:true});fs.writeFileSync(root,'replacement file');}
                else{
                    fs.writeFileSync(late,'unproven late child');
                    if(variant==='exact-child'||variant==='historical-unknown'){
                        const current=tracker.fileWatchers.find(w=>(typeof w.pattern==='string'?w.pattern:w.pattern?.pattern)==='**/*');
                        assert.ok(current);current.emit('create',Uri.file(late));
                        if(variant==='exact-child'){await bounded(h.waitUntil(()=>!!tracker.getReviewToken(late)));}
                    }
                }
            }
            if(variant==='import-rollback'){tracker.restoreImportedDirectoryRollbackState(root,previousImport);}
            if(variant==='scope-rollback'){tracker.restoreCoverageGapsPreservingSupplemental(previousGaps,new Set());}
            if(variant==='reload-before-repair'){
                assert.equal(await tracker.flushPendingPersistence(),true);await tracker.dispose();
                tracker=new DiffTracker(storage);setTracker(tracker);assert.equal(await tracker.restorePersistedState(),'restored');
            }
            for(let n=0;n<3;n++){await tracker.recheckObservationCoverage();}
            const examined=['quota-file','kind-unavailable','missing-file'].includes(variant)?root:late;
            const contents=fs.readFileSync(examined,'utf8'),doc=h.document(examined),before=doc.getText(),dirty=doc.isDirty;
            if(variant==='exact-child'){
                assert.equal(tracker.getOriginalContent(examined),'');assert.ok(tracker.getReviewToken(examined));
            }else{
                assert.equal((await tracker.revertBlock(examined,0)).status,'conflict','an unproven before-image cannot authorize a buffer mutation');
                assert.equal(doc.getText(),before);assert.equal(doc.isDirty,dirty);
                assert.equal(tracker.fileSnapshots.has(examined),false);assert.equal(tracker.getReviewToken(examined),undefined);
                assert.equal(tracker.unresolvedBaselineFiles.has(examined),true);
            }
            assert.equal(fs.readFileSync(examined,'utf8'),contents);
            assert.equal((await tracker.recheckObservationCoverage()).status,'rechecked');
            assert.deepEqual(tracker.getCoverageGaps(),[]);
            assert.equal(tracker.coverageGaps.get(root)?.unprovenDirectoryObservation,true,'source survives retirement independently of diagnostics');
            assert.equal(tracker.getOriginalContent(known),'known baseline');assert.equal(tracker.getTrackedChange(known)?.currentContent,'retained edit');
            assert.equal(await tracker.flushPendingPersistence(),true);
            for(const name of ['session-state.json','session-state.last-good.json']){
                const saved=JSON.parse(fs.readFileSync(path.join(storage.fsPath,name)));
                assert.equal(new Map(saved.coverageGaps).get(root)?.unprovenDirectoryObservation,true);
                assert.equal(new Map(saved.fileSnapshots).has(examined),variant==='exact-child');
            }
            await tracker.dispose();tracker=new DiffTracker(storage);setTracker(tracker);
            assert.equal(await tracker.restorePersistedState(),'restored');
            for(let n=0;n<3;n++){await tracker.recheckObservationCoverage();}
            assert.equal((await tracker.recheckObservationCoverage()).status,'rechecked');
            if(variant==='exact-child'){assert.equal(tracker.getOriginalContent(examined),'');assert.ok(tracker.getReviewToken(examined));}
            else{
                const reopened=h.document(examined),text=reopened.getText();
                assert.equal((await tracker.revertBlock(examined,0)).status,'conflict');assert.equal(reopened.getText(),text);
                assert.equal(tracker.fileSnapshots.has(examined),false);assert.equal(tracker.getReviewToken(examined),undefined);
            }
            assert.equal(fs.readFileSync(examined,'utf8'),contents);
        } finally {
            firstSave.release();releaseReplay.resolve();await operation;tracker.maxScopePreflightEntries=allowance;
            vscode.workspace.fs.stat=originalStat;fs.lstatSync=originalLstat;
        }
    }));
}
