import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { validateAndCanonicalizeScope } from '../out/monitoringScope.js';

export function registerRecheckObservationCoverage(h, fixture) {
    const { test, setVsCodeExcludes, nativeDirectoryWatchers, waitUntil, Uri, vscode, fireConfigurationChanged } = h;
    const ownerFor = directory => [...nativeDirectoryWatchers].reverse().find(owner =>
        owner.active && path.resolve(String(owner.directory)) === directory);
    const savedState = tracker => JSON.parse(fs.readFileSync(path.join(tracker.storageUri.fsPath, 'session-state.json'), 'utf8'));
    const caches = ['__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache'];
    for (const pending of [false, true]) {
        test(`ISSUE-71 cache contraction and reload preserve only pending reviews (pending=${pending})`, () => fixture(async context => {
            let { tracker } = context;
            const cache = path.join(context.dir, '__pycache__');
            const target = path.join(cache, 'module.txt');
            fs.mkdirSync(cache);
            fs.writeFileSync(target, 'captured\n');
            setVsCodeExcludes({ ignoredCacheDirectories: [] });
            await tracker.refreshIgnoreMatchers();
            tracker.recordScannedBaseline(target, await tracker.readFileSnapshot(Uri.file(target)), 'workspace');
            if (pending) {
                fs.writeFileSync(target, 'reviewed\n');
                await tracker.readFileAndUpdate(target, Uri.file(target));
            }
            setVsCodeExcludes({});
            fireConfigurationChanged('diffTracker.ignoredCacheDirectories');
            await tracker.ignoreRefreshPromise;
            if (pending) {
                const token = tracker.getReviewToken(target);
                const block = tracker.getChangeBlocks(target)[0];
                assert.equal((await tracker.keepBlock(target, block.blockId, token)).status, 'success');
                assert.equal(tracker.getOriginalContent(target), undefined, 'completed retained review releases its baseline');
                assert.equal(tracker.isPathIgnored(Uri.file(target)), true);
                const undone = await tracker.undoLastKeep();
                assert.equal(undone?.status, 'success', undone?.reason);
                assert.deepEqual(tracker.getReviewToken(target), token);
                assert.equal(tracker.retainedReviewPaths.has(target), true);
                assert.equal(fs.readFileSync(target, 'utf8'), 'reviewed\n');
            } else {
                assert.equal(tracker.getOriginalContent(target), undefined, 'clean paths leave the session immediately');
                fs.writeFileSync(target, 'ignored update\n');
            }
            assert.equal(await tracker.flushPendingPersistence(), true);
            const storage = tracker.storageUri;
            await tracker.dispose();
            tracker = new h.DiffTracker(storage); h.setTracker(tracker);
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.equal(tracker.getOriginalContent(target), pending ? 'captured\n' : undefined);
            assert.equal(tracker.getTrackedChange(target)?.currentContent, pending ? 'reviewed\n' : undefined);
        }, 'rules'));
    }
    for (const outcome of ['commit', 'rollback']) {
        test(`ISSUE-71 cache refresh during Keep preserves the pending review on ${outcome}`, () => fixture(async ({ tracker, dir }) => {
            const target = path.join(dir, '__pycache__', 'pending.txt');
            const uri = Uri.file(target);
            fs.mkdirSync(path.dirname(target));
            setVsCodeExcludes({ ignoredCacheDirectories: [] });
            await tracker.refreshIgnoreMatchers();
            fs.writeFileSync(target, 'before\n');
            tracker.recordScannedBaseline(target, await tracker.readFileSnapshot(uri), 'workspace');
            fs.writeFileSync(target, 'pending\n');
            await tracker.readFileAndUpdate(target, uri);
            setVsCodeExcludes({});
            await tracker.refreshIgnoreMatchers();
            assert.ok(tracker.retainedReviewPaths.has(target));
            assert.equal(await tracker.flushPendingPersistence(), true);
            const token = tracker.getReviewToken(target);
            const staging = path.join(tracker.storageUri.fsPath, 'session-state.tmp.json');
            const gate = h.pause(staging, 'write');
            const keeping = tracker.keepAllChangesInFile(target, token);
            await gate.entered;
            try {
                // A refresh already enumerating retained paths may read this
                // one while its candidate baseline is still being published.
                await tracker.readFileAndUpdate(target, uri);
                if (outcome === 'rollback') {
                    h.faults.set(staging, { rename: Object.assign(new Error('Cannot save'), { code: 'EACCES' }) });
                }
            } finally { gate.release(); }
            let kept;
            try { kept = await keeping; } finally { h.faults.delete(staging); }
            if (outcome === 'commit') {
                assert.equal(kept.status, 'success', kept.reason);
                assert.equal(tracker.getTrackedChange(target), undefined, 'Keep must not create an unknown review');
                assert.equal(tracker.getOriginalContent(target), undefined);
                assert.equal(tracker.isPathIgnored(uri), true);
                const restored = await tracker.undoLastKeep();
                assert.equal(restored?.status, 'success', restored?.reason);
            } else {
                assert.equal(kept.status, 'failed');
                assert.equal(tracker.getUndoKeepTarget(), undefined);
            }
            assert.equal(tracker.getOriginalContent(target), 'before\n');
            assert.deepEqual(tracker.getReviewToken(target), token);
            assert.ok(tracker.retainedReviewPaths.has(target));
            assert.equal(fs.readFileSync(target, 'utf8'), 'pending\n');
        }, 'rules'));
    }
    test('ISSUE-100 committed explicit exclusion retires Keep undo even after re-inclusion', () => fixture(async ({ tracker, dir, scope }) => {
        const target = path.join(dir, 'reinclude.txt');
        await tracker.refreshIgnoreMatchers();
        fs.writeFileSync(target, 'before');
        tracker.recordScannedBaseline(target, await tracker.readFileSnapshot(Uri.file(target)), 'workspace');
        fs.writeFileSync(target, 'after');
        await tracker.readFileAndUpdate(target, Uri.file(target));
        assert.equal((await tracker.keepAllChangesInFile(target)).status, 'success');
        assert.equal(tracker.getUndoKeepTarget(), target);
        const exclusion = validateAndCanonicalizeScope({
            mode: 'rules', includes: [], excludes: [{ scope: 'all', pattern: '/reinclude.txt' }]
        }, tracker.currentWorkspaceRootIdentities());
        assert.ok(exclusion.ok);
        assert.equal((await tracker.applyConfiguredMonitoringScope(exclusion.scope)).status, 'applied');
        assert.equal(tracker.getOriginalContent(target), undefined);
        assert.equal(tracker.getUndoKeepTarget(), undefined);
        assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status, 'applied');
        assert.equal(await tracker.undoLastKeep(), undefined);
        assert.equal(tracker.getTrackedChange(target), undefined);
        assert.equal(fs.readFileSync(target, 'utf8'), 'after');
    }, 'rules'));
    for (const event of ['save failure', 'new bytes', 'new policy']) {
        test(`ISSUE-71 retained Keep undo refuses ${event} without reactivating a released path`, () => fixture(async ({ tracker, dir }) => {
            const target = path.join(dir, '.ruff_cache', 'record.txt');
            fs.mkdirSync(path.dirname(target));
            setVsCodeExcludes({ ignoredCacheDirectories: [] });
            await tracker.refreshIgnoreMatchers();
            fs.writeFileSync(target, 'before');
            tracker.recordScannedBaseline(target, await tracker.readFileSnapshot(Uri.file(target)), 'workspace');
            fs.writeFileSync(target, 'pending');
            await tracker.readFileAndUpdate(target, Uri.file(target));
            setVsCodeExcludes({});
            await tracker.refreshIgnoreMatchers();
            assert.equal((await tracker.keepAllChangesInFile(target)).status, 'success');
            assert.equal(tracker.getUndoKeepTarget(), target);
            assert.equal(tracker.getOriginalContent(target), undefined);
            assert.equal(await tracker.flushPendingPersistence(), true);
            if (event === 'save failure') {
                h.faults.set(path.join(tracker.storageUri.fsPath, 'session-state.tmp.json'), {
                    write: Object.assign(new Error('Cannot save'), { code: 'EACCES' })
                });
            } else if (event === 'new bytes') {
                fs.writeFileSync(target, 'later');
            } else {
                setVsCodeExcludes({ ignoredCacheDirectories: ['.ruff_cache'] });
                await tracker.refreshIgnoreMatchers();
            }
            try {
                const result = await tracker.undoLastKeep();
                assert.notEqual(result?.status, 'success');
                assert.equal(tracker.getOriginalContent(target), undefined);
                assert.equal(tracker.getTrackedChange(target), undefined);
                assert.equal(tracker.retainedReviewPaths.has(target), false);
                assert.equal(tracker.isPathIgnored(Uri.file(target)), true);
                assert.equal(fs.readFileSync(target, 'utf8'), event === 'new bytes' ? 'later' : 'pending');
                assert.ok(!savedState(tracker).fileSnapshots.some(([p]) => p === target));
            } finally { h.faults.clear(); }
        }, 'rules'));
    }
    test('ISSUE-71 Rules defaults ignore only named cache directories at any depth', () => fixture(async ({ tracker, dir }) => {
        const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8')).contributes.configuration.properties;
        assert.deepEqual(manifest['diffTracker.ignoredCacheDirectories'].default, caches);
        assert.deepEqual(manifest['diffTracker.watchExclude'].default, []);
        await tracker.refreshIgnoreMatchers();
        for (const name of caches) {
            assert.equal(tracker.isPathIgnored(Uri.file(path.join(dir, name))), false, 'a regular file is not a directory');
            for (const parent of [dir, path.join(dir, 'src', 'module')]) {
                const cache = path.join(parent, name);
                fs.mkdirSync(cache, {recursive:true});
                const entry = path.join(cache, 'generated.txt');
                fs.writeFileSync(entry, 'generated text');
                assert.equal(tracker.isPathIgnored(Uri.file(cache), true), true, cache);
                assert.equal(tracker.testIgnorePath(entry).ignored, true);
                await tracker.onExternalFileCreated(Uri.file(entry));
                await tracker.readFileAndUpdate(entry, Uri.file(entry));
                assert.equal(tracker.getTrackedChange(entry), undefined);
                assert.equal(tracker.getOriginalContent(entry), undefined);
            }
        }
        for (const name of ['cache', '.cache', 'docs', 'pycache', '__pycache__-manual', 'notes.pyc']) {
            assert.equal(tracker.isPathIgnored(Uri.file(path.join(dir, name, 'user.txt'))), false, name);
        }
    }, 'rules'));
    for (const mode of ['include-file', 'include-directory', 'explicit-exclude', 'disabled', 'partial', 'wholeWorkspace']) {
        test(`ISSUE-71 cache policy respects ${mode}`, () => fixture(async ({ tracker, dir }) => {
            const cache = path.join(dir, 'src', '__pycache__');
            fs.mkdirSync(cache, { recursive: true });
            const entry = path.join(cache, 'manual.txt'), other = path.join(cache, 'other.txt');
            const includes = mode.startsWith('include') || mode === 'explicit-exclude'
                ? [{scope:'all', path:mode === 'include-file' ? 'src/__pycache__/manual.txt' : 'src/__pycache__'}] : [];
            const excludes = mode === 'explicit-exclude' ? [{scope:'all',pattern:'/src/__pycache__/manual.txt'}] : [];
            const request = validateAndCanonicalizeScope({
                mode:mode === 'wholeWorkspace' ? 'wholeWorkspace' : 'rules', includes, excludes
            }, tracker.currentWorkspaceRootIdentities());
            assert.ok(request.ok, JSON.stringify(request.errors));
            tracker.effectiveMonitoringScope = { kind: 'configured', ...request.scope };
            if (mode === 'disabled') { setVsCodeExcludes({ ignoredCacheDirectories: [] }); }
            if (mode === 'partial') { setVsCodeExcludes({ ignoredCacheDirectories: ['.pytest_cache'] }); }
            await tracker.refreshIgnoreMatchers();
            assert.equal(tracker.testIgnorePath(entry).ignored, mode === 'explicit-exclude');
            assert.equal(tracker.testIgnorePath(other).ignored, mode === 'include-file');
            if (mode === 'partial') { assert.equal(tracker.testIgnorePath('.pytest_cache/file.txt').ignored, true); }
            if (mode === 'wholeWorkspace') {
                const fingerprint = tracker.getPolicyFingerprint();
                setVsCodeExcludes({ ignoredCacheDirectories: [] });
                fireConfigurationChanged('diffTracker.ignoredCacheDirectories');
                await tracker.refreshIgnoreMatchers();
                assert.equal(tracker.getPolicyFingerprint(), fingerprint);
            }
            fs.writeFileSync(entry, 'manual');
            await tracker.onExternalFileCreated(Uri.file(entry));
            assert.equal(tracker.getTrackedChange(entry)?.reviewKind, mode === 'explicit-exclude' ? undefined : 'text');
        }, 'rules'));
    }
    for (const timing of ['live', 'reload', 'stopped']) {
        test(`ISSUE-71 cache default preserves existing review on ${timing} without admitting siblings`, () => fixture(async context => {
            let {tracker} = context;
            const cache = path.join(context.dir, '__pycache__'), old = path.join(cache, 'old.txt');
            const fresh = path.join(cache, 'new.txt');
            fs.mkdirSync(cache);
            setVsCodeExcludes({ ignoredCacheDirectories: [] });
            await tracker.refreshIgnoreMatchers();
            fs.writeFileSync(old, 'before');
            tracker.recordScannedBaseline(old, await tracker.readFileSnapshot(Uri.file(old)), 'workspace');
            fs.writeFileSync(old, 'pending');
            await tracker.readFileAndUpdate(old, Uri.file(old));
            assert.equal(tracker.getTrackedChange(old)?.currentContent, 'pending');
            if (timing === 'stopped') { tracker.stopRecording(); }
            const storage = tracker.storageUri;
            if (timing === 'live') {
                setVsCodeExcludes({});
                fireConfigurationChanged('diffTracker.ignoredCacheDirectories');
                await tracker.ignoreRefreshPromise;
                assert.equal(tracker.isPathIgnored(Uri.file(fresh)), true);
                assert.equal(tracker.getTrackedChange(old)?.currentContent, 'pending');
            }
            assert.equal(await tracker.flushPendingPersistence(), true);
            await tracker.dispose();
            setVsCodeExcludes({});
            if (timing === 'stopped') { fs.writeFileSync(old, 'changed after Stop'); }
            fs.writeFileSync(fresh, 'new cache entry');
            tracker = new h.DiffTracker(storage); h.setTracker(tracker);
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.equal(tracker.getOriginalContent(old), 'before');
            assert.equal(tracker.getTrackedChange(old)?.currentContent, 'pending');
            assert.equal(tracker.getTrackedChange(fresh), undefined);
            assert.equal(tracker.isPathIgnored(Uri.file(fresh)), true);
            if (timing !== 'stopped') {
                assert.equal((await tracker.keepAllChangesInFile(old)).status, 'success');
                assert.equal(tracker.isPathIgnored(Uri.file(old)), true);
            }
        }, 'rules'));
    }
    test('RECHECK ignored directory gap sleeps across reload and wakes on policy removal', () => fixture(async context => {
        // Isolate the repository's .gitignore policy, including its removal.
        setVsCodeExcludes({ ignoredCacheDirectories: [] });
        let {tracker} = context;
        const {dir, scope} = context;
        const parent = path.join(dir, 'scripts');
        const cache = path.join(parent, '__pycache__');
        const policy = path.join(dir, '.gitignore');
        const text = path.join(dir, 'review.txt');
        fs.mkdirSync(cache, {recursive:true});
        fs.writeFileSync(text, 'original');
        fs.writeFileSync(policy, '');
        assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status, 'applied');
        // Rules Apply does not capture unrelated ordinary files as a new baseline.
        tracker.fileSnapshots.set(text, 'original');
        tracker.baselineExistingFiles.add(text);
        fs.writeFileSync(text, 'edited');
        await tracker.readFileAndUpdate(text, Uri.file(text));
        assert.equal(tracker.getTrackedChange(text)?.reviewKind, 'text');
        tracker.importedCoverageObligations.add(parent);
        tracker.setUnprovenDirectoryCoverageGap(cache, 'supplemental-watcher-directory-change-gap', 'Unverified directory');
        const visible = () => tracker.getSubtreeCoverageGaps().some(gap => gap.targetPath === cache);
        assert.equal(visible(), true);
        fs.writeFileSync(policy, '__pycache__/\n');
        await tracker.refreshIgnoreMatchers();
        assert.equal(tracker.isPathIgnored(Uri.file(cache), true), true);
        assert.equal(visible(), false);
        assert.equal((await tracker.recheckObservationCoverage()).status, 'rechecked');
        assert.ok(savedState(tracker).coverageGaps.some(([key, record]) => key === cache && record.subtree));

        const storage = tracker.storageUri;
        await tracker.dispose();
        tracker = new h.DiffTracker(storage);
        h.setTracker(tracker);
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(visible(), false);
        assert.equal(tracker.getCoverageGaps().some(([key]) => key === cache), false);
        assert.equal((await tracker.recheckObservationCoverage()).status, 'rechecked');
        assert.equal(tracker.getOriginalContent(text), 'original');
        assert.equal(tracker.getTrackedChange(text)?.currentContent, 'edited');
        fs.writeFileSync(policy, '');
        await tracker.refreshIgnoreMatchers();
        assert.equal(visible(), true, 'the ignored directory was never certified');
        assert.equal((await tracker.recheckObservationCoverage()).status, 'rechecked');
        assert.equal(visible(), false);
    }, 'rules'));
    for (const guard of ['include', 'review', 'unknown', 'wholeWorkspace', 'unverified', 'active sibling']) {
        test(`RECHECK ignored directory preserves ${guard}`, () => fixture(async ({tracker, dir, scope}) => {
            const cache = path.join(dir, 'cache');
            const child = path.join(cache, 'pending.txt');
            const sibling = path.join(dir, 'watched');
            fs.mkdirSync(cache);
            fs.mkdirSync(sibling);
            fs.writeFileSync(child, 'original');
            const policy = path.join(dir, '.gitignore');
            fs.writeFileSync(policy, '');
            if (guard === 'include') {
                scope = validateAndCanonicalizeScope({
                    mode:'rules', includes:[{scope:'all', path:'cache/pending.txt'}], excludes:[]
                }, tracker.currentWorkspaceRootIdentities()).scope;
            }
            assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status, 'applied');
            if (guard === 'review') {
                tracker.fileSnapshots.set(child, 'original');
                tracker.baselineExistingFiles.add(child);
                fs.writeFileSync(child, 'edited');
                await tracker.readFileAndUpdate(child, Uri.file(child));
                assert.equal(tracker.getTrackedChange(child)?.reviewKind, 'text');
            } else if (guard === 'unknown') {
                tracker.recordUnresolvedBaseline(child, 'Unknown original');
            }
            tracker.setUnprovenDirectoryCoverageGap(cache, 'supplemental-watcher-directory-change-gap', 'Unverified directory');
            fs.writeFileSync(policy, 'cache/\n');
            await tracker.refreshIgnoreMatchers();
            if (guard === 'unverified') { tracker.ignoreRefreshVersion++; }
            if (guard === 'active sibling') {
                tracker.setSubtreeCoverageGap(sibling, 'supplemental-watcher-runtime-gap', 'Watcher failed');
            }
            const expected = guard === 'active sibling' ? sibling : cache;
            assert.deepEqual(tracker.getSubtreeCoverageGaps().map(gap => gap.targetPath), [expected]);
            assert.ok(tracker.getCoverageGaps().some(([target]) => target === expected));
            if (guard === 'review') { assert.equal(tracker.getTrackedChange(child)?.currentContent, 'edited'); }
            if (guard === 'unknown') { assert.equal(tracker.getTrackedChange(child)?.reviewKind, 'unknown'); }
        }, guard === 'wholeWorkspace' ? 'wholeWorkspace' : 'rules'));
    }
    for(const failure of ['none','native','persistence'])
    test(`RECHECK upgrades a 0.8.10 unnamed runtime record without replacing baselines or Undo (${failure})`, () => fixture(async context => {
        let {tracker}=context;
        const {dir}=context,storage=tracker.storageUri;
        const fixtureState=JSON.parse(fs.readFileSync(new URL('./fixtures/unnamed-runtime-0.8.10.json',import.meta.url),'utf8'));
        assert.equal(fixtureState.sourceVersion,'0.8.10');
        assert.equal(fixtureState.sourceCommit,'ddc2190cc0dba35944fc80dfba8ba963a2d850ca');
        const bind=value=>{
            if(Array.isArray(value)){return value.map(bind);}
            if(value&&typeof value==='object'){return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,bind(item)]));}
            if(typeof value!=='string'){return value;}
            const uriPrefix='file://FIXTURE_WORKSPACE';
            if(value.startsWith(uriPrefix)){return Uri.file(path.join(dir,...value.slice(uriPrefix.length).split('/').filter(Boolean))).toString();}
            if(value.startsWith('FIXTURE_WORKSPACE')){return path.join(dir,...value.slice('FIXTURE_WORKSPACE'.length).split('/').filter(Boolean));}
            return value;
        };
        const state=bind(fixtureState.state);
        // Rebind only fixture location/root identity; retain old diagnostics,
        // snapshots, unknown before-image and the actual persisted Undo record.
        const checked=validateAndCanonicalizeScope(state.effectiveMonitoringScope,tracker.currentWorkspaceRootIdentities());
        assert.equal(checked.ok,true,JSON.stringify(checked.errors));
        state.effectiveMonitoringScope={kind:'configured',...checked.scope};
        const blind=path.join(dir,'native-owner'),target=path.join(blind,'tracked.txt'),undo=path.join(dir,'undo.txt');
        fs.mkdirSync(blind);fs.writeFileSync(target,'pending');fs.writeFileSync(undo,'undo baseline');
        fs.writeFileSync(path.join(blind,'unknown.txt'),'unknown before');
        setVsCodeExcludes({'files.watcherExclude':{'native-owner/**':true}});
        await tracker.dispose();
        fs.mkdirSync(storage.fsPath,{recursive:true});
        fs.writeFileSync(path.join(storage.fsPath,'session-state.json'),JSON.stringify(state));
        tracker=new h.DiffTracker(storage);h.setTracker(tracker);
        assert.equal(await tracker.restorePersistedState(),'restored');
        assert.equal(tracker.getOriginalContent(target),'original');
        assert.equal(tracker.getOriginalContent(path.join(blind,'unknown.txt')),undefined);
        const watch=fs.watch,write=vscode.workspace.fs.writeFile;let injected=false;
        if(failure==='native'){
            const error=Object.assign(new Error('Synthetic upgraded native owner unavailable'),{code:'ENOSPC'});
            ownerFor(blind)?.error(error);
            fs.watch=(directory,...args)=>{if(String(directory)===blind){injected=true;throw error;}return watch(directory,...args);};
        }
        if(failure==='persistence'){
            vscode.workspace.fs.writeFile=async(uri,bytes)=>{
                if(!injected&&path.basename(uri.fsPath)==='session-state.tmp.json'){
                    const candidate=JSON.parse(Buffer.from(bytes).toString());
                    if(!candidate.coverageGaps.some(([,record])=>record.subtree?.reasonCode==='coverage-recheck-incomplete')){
                        injected=true;throw new Error('Synthetic upgraded retirement persistence failure');
                    }
                }
                return write(uri,bytes);
            };
        }
        let result;
        try{result=await tracker.recheckObservationCoverage();}
        finally{fs.watch=watch;vscode.workspace.fs.writeFile=write;}
        assert.equal(result.status,failure==='none'?'rechecked':failure==='native'?'limited':'failed',JSON.stringify(result));
        if(failure!=='none'){
            assert.equal(injected,true);assert.ok(tracker.getSubtreeCoverageGaps().length>0);
            assert.equal(tracker.getOriginalContent(target),'original');
            assert.equal(tracker.getOriginalContent(path.join(blind,'unknown.txt')),undefined);
            assert.deepEqual(tracker.revertHistory,state.revertHistory);
            assert.ok(savedState(tracker).coverageGaps.length>0,'unverified recovery must remain durable');
            return;
        }
        assert.deepEqual(tracker.getSubtreeCoverageGaps(),[]);
        assert.equal(tracker.getTrackedChange(target)?.currentContent,'pending');
        assert.equal(tracker.getTrackedChange(path.join(blind,'unknown.txt'))?.reviewKind,'unknown');
        assert.deepEqual(tracker.revertHistory,state.revertHistory);
        fs.writeFileSync(target,'observed after upgrade');ownerFor(blind).listener('change','tracked.txt');
        await waitUntil(()=>tracker.getTrackedChange(target)?.currentContent==='observed after upgrade');
        assert.equal((await tracker.undoLastRevert()).succeeded,1);
        assert.equal(fs.readFileSync(undo,'utf8'),'undo pending');
    }));
    for (const scenario of ['success','dirty','native-failure'])
    test(`RECHECK unnamed callback preserves review and Undo (${scenario})`, () => fixture(async ({tracker,scope,dir}) => {
        const blind=path.join(dir,'native-owner');fs.mkdirSync(blind);
        const target=path.join(blind,'tracked.txt'),undo=path.join(dir,'undo.txt');
        fs.writeFileSync(target,'original');fs.writeFileSync(undo,'undo baseline');
        setVsCodeExcludes({'files.watcherExclude':{'native-owner/**':true}});
        assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status,'applied');
        fs.writeFileSync(target,'pending');await tracker.readFileAndUpdate(target,Uri.file(target));
        fs.writeFileSync(undo,'undo pending');await tracker.readFileAndUpdate(undo,Uri.file(undo));
        assert.equal((await tracker.revertFile(undo)).status,'success');
        const history=structuredClone(tracker.revertHistory),token=tracker.getReviewToken(target);
        const unknown=path.join(blind,'unknown.txt');fs.writeFileSync(unknown,'unknown before');
        tracker.recordUnresolvedBaseline(unknown,'Unverified before-image');
        await tracker.readFileAndUpdate(unknown,Uri.file(unknown));
        ownerFor(blind).listener('change',undefined);
        assert.equal(tracker.getSubtreeCoverageGaps().find(gap=>gap.targetPath===blind)?.reasonCode,
            'supplemental-watcher-runtime-gap');
        const watch=fs.watch;
        if(scenario==='native-failure'){
            const failure=Object.assign(new Error('Synthetic native owner unavailable'),{code:'ENOSPC'});
            ownerFor(blind).error(failure);
            fs.watch=(directory,...args)=>{if(String(directory)===blind){throw failure;}return watch(directory,...args);};
        }
        if(scenario==='dirty'){vscode.workspace.textDocuments.push({uri:Uri.file(target),isDirty:true});}
        try{
            const result=await tracker.recheckObservationCoverage();
            assert.equal(result.status,scenario==='success'?'rechecked':scenario==='dirty'?'conflict':'limited',
                JSON.stringify({result,gaps:tracker.getSubtreeCoverageGaps()}));
            assert.equal(tracker.getOriginalContent(target),'original');
            assert.deepEqual(tracker.getReviewToken(target),token);
            assert.equal(tracker.getOriginalContent(unknown),undefined);
            assert.equal(tracker.getTrackedChange(unknown).reviewKind,'unknown');
            assert.deepEqual(tracker.revertHistory,history);
            if(scenario==='success'){
                fs.writeFileSync(target,'later native edit');ownerFor(blind).listener('change','tracked.txt');
                await waitUntil(()=>tracker.getTrackedChange(target)?.currentContent==='later native edit');
                assert.equal((await tracker.undoLastRevert()).succeeded,1);
                assert.equal(fs.readFileSync(undo,'utf8'),'undo pending');
            }else{assert.ok(tracker.getSubtreeCoverageGaps().some(gap=>gap.targetPath===blind));}
        }finally{fs.watch=watch;if(scenario==='dirty'){vscode.workspace.textDocuments.pop();}}
    }));
    async function seed({ tracker, scope, dir }) {
        const target = path.join(dir, 'baseline.txt');
        fs.writeFileSync(target, 'baseline');
        assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status, 'applied');
        if (scope.mode === 'rules') {
            h.setListedFiles([Uri.file(target)]);
            tracker.startRecording();
            await waitUntil(() => tracker.getBaselineState() === 'ready');
        }
        fs.writeFileSync(target, 'pending');
        await tracker.onExternalFileChanged(Uri.file(target));
        await waitUntil(() => tracker.getTrackedChanges().some(change => change.filePath === target && change.currentContent === 'pending'));
        return target;
    }
    test('REBUILD observation coverage forces a clean owner handoff without replacing review state', () => fixture(async context => {
        const { tracker } = context;
        const target = await seed(context);
        const original = tracker.getOriginalContent(target);
        const token = tracker.getReviewToken(target);
        const history = structuredClone(tracker.revertHistory);
        const disposeWatchers = tracker.disposeFileWatchers.bind(tracker);
        let disposed = 0;
        tracker.disposeFileWatchers = () => { disposed++; return disposeWatchers(); };
        const result = await tracker.rebuildObservationCoverage();
        assert.equal(result.status, 'rechecked', JSON.stringify(result));
        assert.equal(disposed, 1, 'Rebuild must perform an explicit clean observer handoff');
        assert.equal(tracker.getOriginalContent(target), original);
        assert.deepEqual(tracker.getReviewToken(target), token);
        assert.equal(tracker.getTrackedChange(target)?.currentContent, 'pending');
        assert.deepEqual(tracker.revertHistory, history);
        tracker.stopRecording();
        const blocked = await tracker.rebuildObservationCoverage();
        assert.equal(blocked.status, 'conflict', JSON.stringify(blocked));
        assert.match(blocked.reason ?? '', /active|recording/i);
    }));
    async function atEnumeration(dir, run) {
        const original = fs.promises.opendir;
        let enter, release, used = false;
        const entered = new Promise(resolve => { enter = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        fs.promises.opendir = async (directory, ...args) => {
            if (path.resolve(String(directory)) === dir && !used) { used = true; enter(); await gate; }
            return original(directory, ...args);
        };
        try { await run(entered, release); }
        finally { release(); fs.promises.opendir = original; }
    }

    test('RECHECK one quiet public recheck retires an exact busy-directory gap without accepting review', () => fixture(async context => {
        const {tracker, dir, scope} = context;
        const unrelated = await seed(context);
        const blind = path.join(dir, 'busy-blind'), child = path.join(blind, 'child');
        fs.mkdirSync(child, {recursive:true});
        const target = path.join(child, 'tracked.txt'); fs.writeFileSync(target, 'original');
        setVsCodeExcludes({'files.watcherExclude': {'busy-blind/**':true}});
        assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status, 'applied');
        const unknown = path.join(child, 'unknown.txt'); fs.writeFileSync(unknown, 'unknown original');
        tracker.recordUnresolvedBaseline(unknown, 'Original before-image is unknown');
        const token = tracker.getReviewToken(unrelated);
        const opendir = fs.promises.opendir;
        let activity = 0;
        fs.promises.opendir = async (directory, ...args) => {
            const result = await opendir(directory, ...args);
            if (String(directory) === child) {
                fs.writeFileSync(target, `busy ${++activity}`);
                ownerFor(child).listener('change', 'tracked.txt');
            }
            return result;
        };
        try { await tracker.onExternalFileChanged(Uri.file(child)); }
        finally { fs.promises.opendir = opendir; }
        assert.ok(activity > 0 && activity < 24);
        assert.equal(tracker.directoryObservations.size, 0);
        assert.equal(tracker.getSubtreeCoverageGaps().find(gap => gap.targetPath === child)?.reasonCode,
            'directory-runtime-coverage-gap');
        const disk = fs.readFileSync(target, 'utf8');
        const result = await tracker.recheckObservationCoverage();
        assert.equal(result.status, 'rechecked', JSON.stringify({result,gaps:tracker.getSubtreeCoverageGaps()}));
        assert.deepEqual(tracker.getSubtreeCoverageGaps(), []);
        assert.equal(tracker.getOriginalContent(target), 'original');
        assert.equal(tracker.getTrackedChange(target)?.currentContent, disk);
        assert.equal(tracker.getOriginalContent(unknown), undefined);
        assert.equal(tracker.getTrackedChange(unknown)?.reviewKind, 'unknown');
        assert.deepEqual(tracker.getReviewToken(unrelated), token);
        assert.equal(fs.readFileSync(target, 'utf8'), disk);
        assert.equal(await tracker.flushPendingPersistence(), true);
        const saved = savedState(tracker);
        assert.equal(new Map(saved.fileSnapshots).get(target), 'original');
        assert.notEqual(saved.coverageGaps.find(([directory]) => directory === child)?.[1].subtree?.reasonCode,
            'directory-runtime-coverage-gap');
        fs.writeFileSync(target, 'native edit after public recheck');
        ownerFor(child).listener('change', 'tracked.txt');
        await waitUntil(() => tracker.getTrackedChange(target)?.currentContent === 'native edit after public recheck');
        assert.equal(tracker.getOriginalContent(target), 'original');
    }));

    for(const code of ['directory-runtime-coverage-gap','directory-scan-coverage-gap']) for(const failure of ['none','reload','overlap','native','bytes'])
    test(`RECHECK restores an old ${code} without a saved imported-owner descriptor (${failure})`,()=>fixture(async context=>{
        let {tracker}=context;const {dir}=context;
        const unrelated=await seed(context);
        const directory=failure==='overlap'?path.join(dir,'cache','imported'):path.join(dir,'old-import');fs.mkdirSync(directory,{recursive:true});
        if(failure==='overlap'){setVsCodeExcludes({'files.watcherExclude':{'cache/**':true}});}
        const child=path.join(directory,'tracked.txt');fs.writeFileSync(child,'original');
        assert.equal((await tracker.applyConfiguredMonitoringScope(context.scope)).status,'applied');
        assert.equal(tracker.getOriginalContent(child),'original');
        tracker.setSubtreeCoverageGap(directory,code,'Imported directory watch coverage is incomplete; current files were scanned, but rebuild the baseline after reducing watched directories or resolving the system watcher limit');
        let token=tracker.getReviewToken(unrelated);
        if(failure==='reload'||failure==='overlap'){
            assert.equal(await tracker.flushPendingPersistence(),true);
            const storage=tracker.storageUri;await tracker.dispose();
            tracker=new h.DiffTracker(storage);h.setTracker(tracker);
            await tracker.restorePersistedState();
            token=tracker.getReviewToken(unrelated);
            assert.equal(tracker.getOriginalContent(child),'original');
        }
        const unknown=path.join(directory,'unknown.txt');fs.writeFileSync(unknown,'unknown before-image');
        tracker.recordUnresolvedBaseline(unknown,'An earlier interval is unverified');
        const watch=fs.watch;let acquired=0;
        fs.watch=(target,...args)=>{
            if(path.resolve(String(target))===directory){acquired++;if(failure==='native'){throw Object.assign(new Error('Native owner unavailable'),{code:'ENOSPC'});}}
            return watch(target,...args);
        };
        if(failure==='bytes'){tracker.maxPersistedBytes=Buffer.byteLength(JSON.stringify(tracker.buildPersistedState()));}
        let result;
        try{result=await tracker.recheckObservationCoverage();}finally{fs.watch=watch;}
        assert.equal(tracker.getOriginalContent(child),'original');
        assert.equal(tracker.getOriginalContent(unknown),undefined);
        assert.deepEqual(tracker.getReviewToken(unrelated),token);
        if(failure==='native'||failure==='bytes'){
            assert.notEqual(result.status,'rechecked',JSON.stringify(result));
            assert.ok(tracker.getSubtreeCoverageGaps().some(gap=>gap.targetPath===directory));
            if(failure==='bytes'){assert.equal(acquired,0,'reserve descriptor bytes before installing an owner');}
            return;
        }
        assert.equal(result.status,'rechecked',JSON.stringify(result));
        assert.equal(tracker.getTrackedChange(unknown)?.reviewKind,'unknown');
        assert.equal(tracker.getSubtreeCoverageGaps().some(gap=>gap.targetPath===directory),false);
        assert.deepEqual(tracker.getReviewToken(unrelated),token);
        assert.equal(nativeDirectoryWatchers.filter(owner=>owner.active&&path.resolve(String(owner.directory))===directory).length,1,
            'certified recovery releases its exact restored bridge instead of retaining duplicate owners');
        const baseline=tracker.getOriginalContent(child);
        fs.writeFileSync(child,'after repair');ownerFor(directory).listener('change','tracked.txt');
        await waitUntil(()=>tracker.getTrackedChange(child)?.currentContent==='after repair');
        assert.equal(tracker.getOriginalContent(child),baseline);
        assert.equal(await tracker.flushPendingPersistence(),true);
        assert.equal(savedState(tracker).coverageGaps.some(([target,record])=>target===directory&&record.importedCoverageRequired),true,JSON.stringify({saved:savedState(tracker).coverageGaps.map(([p,r])=>[path.relative(dir,p),r]),live:[...tracker.importedCoverageObligations].map(p=>path.relative(dir,p)),owners:[...tracker.supplementalDirectoryWatchers].map(([p,r])=>[path.relative(dir,p),path.relative(dir,r.coverageRoot)])}));
    }));

    for(const [nested,excludedOuter] of [[false,false],[true,false],[true,true]])
    test(`PR60 REVIEW regional overflow retains ancestor deletion across workspace ownership (nested=${nested}, excludedOuter=${excludedOuter})`,()=>fixture(async context=>{
        const previousFolders=vscode.workspace.workspaceFolders,previousGet=vscode.workspace.getWorkspaceFolder;
        let tracker=context.tracker;
        const outer=path.join(context.dir,'outer'),parent=path.join(outer,'work'),inner=path.join(parent,'pkg');
        fs.mkdirSync(path.join(inner,'selected'),{recursive:true});
        const target=path.join(inner,'selected','tracked.txt');fs.writeFileSync(target,'baseline');
        const folders=[{name:'outer',uri:Uri.file(outer)},...(nested?[{name:'inner',uri:Uri.file(inner)}]:[])];
        vscode.workspace.workspaceFolders=folders;
        vscode.workspace.getWorkspaceFolder=uri=>[...folders].reverse().find(folder=>{
            const relative=path.relative(folder.uri.fsPath,uri.fsPath);return relative===''||relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative);
        });
        const open=fs.promises.open;
        let enter,release,held=false;const entered=new Promise(resolve=>{enter=resolve;}),gate=new Promise(resolve=>{release=resolve;});
        try{
            const storage=tracker.storageUri;await tracker.dispose();tracker=new h.DiffTracker(storage);h.setTracker(tracker);
            tracker.isRecording=true;tracker.externalWatcherEnabled=true;tracker.snapshotInitialized=true;
            const scope=validateAndCanonicalizeScope({mode:'wholeWorkspace',includes:[],excludes:excludedOuter?[{scope:'folder',folder:'outer',pattern:'/work/'}]:[]},tracker.currentWorkspaceRootIdentities()).scope;
            tracker.effectiveMonitoringScope={kind:'configured',...scope};
            assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status,'applied');
            fs.writeFileSync(target,'pending');await tracker.readFileAndUpdate(target,Uri.file(target));
            tracker.setFileCoverageGap(target,'pending-scope-gap','Earlier pending interval');tracker.markFileUnavailable(target,'Earlier pending interval');
            const targets=[{path:target,kind:'file',workspaceRoot:folders.at(-1).uri.toString()}];
            assert.equal(await tracker.retainScopeOperationRecovery(targets,scope.scopeRevision),true);
            fs.promises.open=async(file,...args)=>{
                const handle=await open(file,...args);
                if(!held&&String(file)===target&&!tracker.baselineTransaction&&!tracker.coverageGaps.get(target)?.file&&tracker.restoringEpoch===tracker.sessionEpoch){held=true;enter();await gate;}
                return handle;
            };
            const action=tracker.recheckScopeOperationCoverage(targets,scope.scopeRevision);let outcome;
            try{
                await Promise.race([entered,action.then(result=>assert.fail(`Post-certification read was not reached: ${JSON.stringify(result)}`))]);
                tracker.maxScopePreflightEntries=2;
                for(const name of ['late-a.txt','late-b.txt']){const file=path.join(outer,name);fs.writeFileSync(file,'late');tracker.dispatchExternalEvent(Uri.file(file),'create',tracker.sessionEpoch);}
                const deleted=excludedOuter?inner:parent;
                fs.rmSync(deleted,{recursive:true});tracker.dispatchExternalEvent(Uri.file(deleted),'delete',tracker.sessionEpoch);
            }finally{release();outcome=await action;}
            assert.equal(outcome.status,'limited',JSON.stringify(outcome));
            assert.equal(tracker.getOriginalContent(target),'baseline');
            assert.equal(tracker.getScopeOperationCoverageGaps(targets).related.length,1);
            assert.equal(await tracker.flushPendingPersistence(),true);
            const marker=savedState(tracker).coverageGaps.find(([file])=>file===target)?.[1]?.file;
            assert.equal(marker?.scopeOperationRevision,scope.scopeRevision);
        }finally{release();fs.promises.open=open;vscode.workspace.workspaceFolders=previousFolders;vscode.workspace.getWorkspaceFolder=previousGet;}
    }));

    for(const c of [
        {name:'excluded-full',excluded:true,nested:true,fill:true},
        {name:'excluded-empty',excluded:true,nested:true,fill:false},
        {name:'no-exclusion',excluded:false,nested:true,fill:true},
        {name:'no-nested',excluded:true,nested:false,fill:true},
        {name:'direct-root',excluded:true,nested:true,fill:true,direct:true},
        {name:'direct-root-empty',excluded:true,nested:true,fill:false,direct:true}
    ]) test(`F2 nested ancestor deletion ${c.name} preserves independent coverage without scanning exclusions`,()=>fixture(async context=>{
        const {tracker,dir,folder:outer}=context,previousFolders=vscode.workspace.workspaceFolders,previousGet=vscode.workspace.getWorkspaceFolder;
        const ancestor=path.join(dir,'excluded','container'),inner=path.join(ancestor,'nested');
        fs.mkdirSync(path.join(inner,'selected'),{recursive:true});fs.writeFileSync(path.join(inner,'ProbeName'),'synthetic');
        fs.writeFileSync(path.join(dir,'excluded','blind.txt'),'excluded synthetic content');
        const innerFolder={name:'nested-fixture',uri:Uri.file(inner)},folders=c.nested?[outer,innerFolder]:[outer];
        vscode.workspace.workspaceFolders=folders;
        vscode.workspace.getWorkspaceFolder=uri=>[...folders].reverse().find(folder=>{
            const rel=path.relative(folder.uri.fsPath,uri.fsPath);return rel===''||rel!=='..'&&!rel.startsWith(`..${path.sep}`)&&!path.isAbsolute(rel);
        });
        const one=c.nested?path.join(inner,'selected','one.txt'):path.join(dir,'outside-one.txt');
        const two=c.nested?path.join(inner,'selected','two.txt'):path.join(dir,'outside-two.txt');
        for(const [file,label] of [[one,'one'],[two,'two']]){fs.writeFileSync(file,`${label} baseline`);}
        const open=fs.promises.open,opendir=fs.promises.opendir,readdir=fs.readdirSync,oldLimit=tracker.maxScopePreflightEntries;
        let enter,release,held=false;const entered=new Promise(resolve=>{enter=resolve;}),gate=new Promise(resolve=>{release=resolve;});
        const inside=(file,root)=>{const rel=path.relative(root,path.resolve(String(file)));return rel===''||rel!=='..'&&!rel.startsWith(`..${path.sep}`)&&!path.isAbsolute(rel);};
        const excludedContent=file=>c.excluded&&inside(file,path.join(dir,'excluded'))&&!(c.nested&&inside(file,inner));
        try{
            const checked=validateAndCanonicalizeScope({mode:'wholeWorkspace',includes:[],excludes:c.excluded?[{scope:'folder',folder:outer.name,pattern:'/excluded/'}]:[]},tracker.currentWorkspaceRootIdentities());
            assert.equal(checked.ok,true);const scope=checked.scope;
            assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status,'applied');
            assert.equal(tracker.startRecording(),true);await waitUntil(()=>tracker.getBaselineState()==='ready',5000);
            for(const [file,label] of [[one,'one'],[two,'two']]){
                fs.writeFileSync(file,`${label} pending`);await tracker.readFileAndUpdate(file,Uri.file(file));
                tracker.setFileCoverageGap(file,'pending-scope-gap','Synthetic earlier pending interval');tracker.markFileUnavailable(file,'Synthetic earlier pending interval');
            }
            const owner=c.nested?innerFolder:outer,targets=[one,two].map(file=>({path:file,kind:'file',workspaceRoot:owner.uri.toString()}));
            assert.equal(await tracker.retainScopeOperationRecovery(targets,scope.scopeRevision),true);
            const watcher=tracker.fileWatchers.find(w=>w.pattern?.base?.uri?.toString()===outer.uri.toString());assert.ok(watcher?.active);
            fs.promises.open=async(file,...args)=>{
                const handle=await open(file,...args);
                if(!held&&String(file)===two&&!tracker.baselineTransaction&&!tracker.coverageGaps.get(two)?.file&&tracker.restoringEpoch===tracker.sessionEpoch){held=true;enter();await gate;}
                return handle;
            };
            let outcome,retained,overflow;const deleted=c.direct?inner:ancestor;
            const action=tracker.recheckScopeOperationCoverage(targets,scope.scopeRevision);
            try{
                await Promise.race([entered,action.then(result=>assert.fail(`Post-certification gate not reached: ${JSON.stringify(result)}`))]);
                assert.equal(tracker.getTrackedChange(one)?.currentContent,'one pending');assert.equal(tracker.getTrackedChange(one)?.isDeleted,false);
                assert.equal(tracker.coverageGaps.get(one)?.file,undefined);assert.equal(tracker.restoreEvents.size,0);
                const gatedOpen=fs.promises.open;
                fs.promises.open=(file,...args)=>{assert.equal(excludedContent(file),false,'excluded content must not be opened during replay');return gatedOpen(file,...args);};
                fs.promises.opendir=(file,...args)=>{assert.equal(excludedContent(file),false,'excluded ancestors must not be traversed during replay');return opendir(file,...args);};
                fs.readdirSync=(file,...args)=>{assert.equal(excludedContent(file),false,'excluded ancestors must not be enumerated for replay');return readdir(file,...args);};
                tracker.maxScopePreflightEntries=2;
                if(c.fill){for(let n=0;n<2;n++){const file=path.join(dir,`filler-${n}.txt`);fs.writeFileSync(file,'synthetic filler');watcher.emit('create',Uri.file(file));}assert.equal(tracker.restoreEvents.size,2);}
                fs.rmSync(deleted,{recursive:true});watcher.emit('delete',Uri.file(deleted));
                retained=tracker.restoreEvents.has(deleted);overflow=tracker.coverageRecheckOverflow;
            }finally{release();outcome=await action;}
            assert.equal(tracker.getOriginalContent(one),'one baseline');assert.equal(tracker.getOriginalContent(two),'two baseline');
            if(c.nested&&c.fill){
                assert.equal(overflow,true);assert.equal(retained,false);assert.equal(outcome.status,'limited',JSON.stringify(outcome));
                assert.deepEqual(tracker.getScopeOperationCoverageGaps(targets).related.map(([file])=>file).sort(),[one,two].sort());
                const persisted=new Map(savedState(tracker).coverageGaps);
                for(const target of targets){for(const evidence of [tracker.coverageGaps.get(target.path)?.file,persisted.get(target.path)?.file]){
                    assert.equal(evidence?.reasonCode,'scope-recheck-incomplete');assert.equal(evidence?.scopeOperationRevision,scope.scopeRevision);
                }}
                const retry=await tracker.recheckScopeOperationCoverage(targets,scope.scopeRevision);
                assert.notEqual(retry.status,'rechecked');assert.doesNotMatch(retry.reason??'',/operation recovery scope changed before verification/i);
                assert.equal(tracker.getScopeOperationCoverageGaps(targets).related.length,2);
            }else if(c.nested){
                assert.equal(overflow,false);assert.equal(retained,true);
                const review=tracker.getTrackedChange(one);
                assert.ok(review?.isDeleted===true||!!review?.unavailableReason,`earlier reread cannot remain trusted after ancestor deletion: ${JSON.stringify({outcome,review,gaps:tracker.getCoverageGaps()})}`);
                assert.ok(['limited','rechecked'].includes(outcome.status),JSON.stringify(outcome));
                const persisted=new Map(savedState(tracker).coverageGaps);
                for(const target of outcome.status==='limited'?targets:[]){
                    assert.equal(tracker.coverageGaps.get(target.path)?.file?.scopeOperationRevision,scope.scopeRevision);
                    assert.equal(persisted.get(target.path)?.file?.scopeOperationRevision,scope.scopeRevision);
                }
                if(outcome.status==='limited'){
                    const retry=await tracker.recheckScopeOperationCoverage(targets,scope.scopeRevision);
                    assert.notEqual(retry.status,'rechecked');assert.doesNotMatch(retry.reason??'',/operation recovery scope changed before verification/i);
                }
            }else{
                assert.equal(outcome.status,'rechecked',JSON.stringify(outcome));assert.equal(overflow,false);assert.equal(retained,false);
                assert.equal(tracker.getScopeOperationCoverageGaps(targets).related.length,0);
                for(const file of [one,two]){assert.equal(tracker.coverageGaps.get(file)?.file,undefined);}
                const review=tracker.getTrackedChange(one);assert.equal(review?.currentContent,'one pending');assert.equal(review?.isDeleted,false);assert.equal(review?.unavailableReason,undefined);
            }
            tracker.maxScopePreflightEntries=oldLimit;
            if(c.nested){
                fs.mkdirSync(path.join(inner,'selected'),{recursive:true});fs.writeFileSync(path.join(inner,'ProbeName'),'synthetic');
                fs.writeFileSync(one,'one recreated');fs.writeFileSync(two,'two recreated');
                const recovered=await tracker.recheckObservationCoverage();
                assert.equal(recovered.status,'rechecked',JSON.stringify({recovered,gaps:tracker.getScopeOperationCoverageGaps(targets)}));
                assert.equal(tracker.getTrackedChange(one)?.currentContent,'one recreated');
                const nestedWatcher=tracker.fileWatchers.find(w=>w.pattern?.base?.uri?.toString()===innerFolder.uri.toString());
                assert.ok(nestedWatcher?.active);fs.writeFileSync(one,'one later edit');nestedWatcher.emit('change',Uri.file(one));
                await waitUntil(()=>tracker.getTrackedChange(one)?.currentContent==='one later edit');
                assert.equal(tracker.getOriginalContent(one),'one baseline');assert.equal(tracker.getOriginalContent(two),'two baseline');
            }
        }finally{release();fs.promises.open=open;fs.promises.opendir=opendir;fs.readdirSync=readdir;tracker.maxScopePreflightEntries=oldLimit;vscode.workspace.workspaceFolders=previousFolders;vscode.workspace.getWorkspaceFolder=previousGet;}
    }));

    test('PR60 REVIEW buffered host directory change discovers unknown children before Recheck completes',()=>fixture(async context=>{
        const {tracker,dir}=context,target=await seed(context);
        const directory=path.join(dir,'observed');fs.mkdirSync(directory);
        assert.equal((await tracker.applyConfiguredMonitoringScope(context.scope)).status,'applied');
        tracker.setFileCoverageGap(target,'pending-scope-gap','Earlier pending interval');tracker.markFileUnavailable(target,'Earlier pending interval');
        const child=path.join(directory,'unknown.txt'),open=fs.promises.open;
        let enter,release,held=false;const entered=new Promise(resolve=>{enter=resolve;}),gate=new Promise(resolve=>{release=resolve;});
        fs.promises.open=async(file,...args)=>{
            const handle=await open(file,...args);
            if(!held&&String(file)===target&&!tracker.baselineTransaction&&!tracker.coverageGaps.get(target)?.file&&tracker.restoringEpoch===tracker.sessionEpoch){held=true;enter();await gate;}
            return handle;
        };
        const action=tracker.recheckObservationCoverage();let outcome;
        try{
            await Promise.race([entered,action.then(result=>assert.fail(`Post-certification read was not reached: ${JSON.stringify(result)}`))]);
            const host=tracker.fileWatchers[0];assert.ok(host?.active,'use the registered VS Code watcher callback');
            fs.writeFileSync(child,'unknown before-image');host.emit('change',Uri.file(directory));
        }finally{release();try{outcome=await action;}finally{fs.promises.open=open;}}
        assert.equal(outcome.status,'rechecked',JSON.stringify(outcome));
        assert.equal(tracker.getTrackedChange(child)?.reviewKind,'unknown');
        assert.equal(tracker.getOriginalContent(child),undefined);
        assert.equal(tracker.getOriginalContent(target),'baseline');
    }));

    test('PR60 REVIEW Stop during final replay supersedes Recheck completion',()=>fixture(async context=>{
        const {tracker,dir}=context,target=await seed(context),late=path.join(dir,'replayed.txt');
        fs.writeFileSync(late,'original later file');assert.equal((await tracker.applyConfiguredMonitoringScope(context.scope)).status,'applied');
        tracker.setFileCoverageGap(target,'pending-scope-gap','Earlier pending interval');tracker.markFileUnavailable(target,'Earlier pending interval');
        const open=fs.promises.open;let postEnter,postRelease,replayEnter,replayRelease,postHeld=false,replayHeld=false;
        const postEntered=new Promise(resolve=>{postEnter=resolve;}),postGate=new Promise(resolve=>{postRelease=resolve;});
        const replayEntered=new Promise(resolve=>{replayEnter=resolve;}),replayGate=new Promise(resolve=>{replayRelease=resolve;});
        fs.promises.open=async(file,...args)=>{
            const handle=await open(file,...args);
            if(!postHeld&&String(file)===target&&!tracker.baselineTransaction&&!tracker.coverageGaps.get(target)?.file&&tracker.restoringEpoch===tracker.sessionEpoch){postHeld=true;postEnter();await postGate;}
            if(!replayHeld&&String(file)===late&&tracker.restoringEpoch===undefined&&tracker.coverageRecheckEpoch===tracker.sessionEpoch){replayHeld=true;replayEnter();await replayGate;}
            return handle;
        };
        const action=tracker.recheckObservationCoverage();let outcome;
        try{
            await Promise.race([postEntered,action.then(result=>assert.fail(`Post-certification read was not reached: ${JSON.stringify(result)}`))]);
            fs.writeFileSync(late,'late pending');tracker.fileWatchers[0].emit('change',Uri.file(late));postRelease();
            await Promise.race([replayEntered,action.then(result=>assert.fail(`Final replay read was not reached: ${JSON.stringify(result)}`))]);
            tracker.stopRecording();
        }finally{postRelease();replayRelease();try{outcome=await action;}finally{fs.promises.open=open;}}
        assert.equal(outcome.status,'conflict',JSON.stringify(outcome));
        assert.equal(tracker.getIsRecording(),false);assert.equal(tracker.getOriginalContent(late),'original later file');
    }));

    for(const late of ['transient-identity','owner-failure','overflow','excluded-noise','overflow-budget','stop','regional-unrelated-overflow','regional-selected-overflow','regional-parent-overflow'])
    test(`RECHECK reports post-certification ${late} after replay without accepting new baselines${late === 'transient-identity' ? ' (symlink)' : ''}`,()=>fixture(async context=>{
        let {tracker}=context;const {dir}=context;
        const identityTarget=path.join(dir,'src','a.ts'),surrogate=path.join(dir,'surrogate.txt');
        if(late==='transient-identity'){
            fs.mkdirSync(path.dirname(identityTarget));fs.writeFileSync(identityTarget,'identity baseline');fs.writeFileSync(surrogate,'surrogate');
            h.requireSymlink(surrogate, path.join(dir, 'identity-probe'));
        }
        let target=await seed(context);
        const regional=late.startsWith('regional-');
        if(regional){
            const folder=path.join(dir,'selected');fs.mkdirSync(folder);target=path.join(folder,'tracked.txt');
            fs.writeFileSync(target,'baseline');assert.equal((await tracker.applyConfiguredMonitoringScope(context.scope)).status,'applied');
            fs.writeFileSync(target,'pending');await tracker.readFileAndUpdate(target,Uri.file(target));
        }
        tracker.setFileCoverageGap(target,'pending-scope-gap','Earlier pending scope interval');
        tracker.markFileUnavailable(target,'Earlier pending scope interval');
        const targets=[{path:target,kind:'file',workspaceRoot:context.scope.roots[0].uri}];
        if(regional){assert.equal(await tracker.retainScopeOperationRecovery(targets,context.scope.scopeRevision),true);}
        const watch=fs.watch,open=fs.promises.open,limit=tracker.maxScopePreflightEntries,byteLimit=tracker.maxPersistedBytes;
        let enter,release,held=false;const entered=new Promise(resolve=>{enter=resolve;});const gate=new Promise(resolve=>{release=resolve;});
        fs.promises.open=async(file,...args)=>{
            const handle=await open(file,...args);
            if(!held&&String(file)===target&&!tracker.baselineTransaction&&!tracker.coverageGaps.get(target)?.file&&tracker.restoringEpoch===tracker.sessionEpoch){
                held=true;enter();await gate;
            }
            return handle;
        };
        const lateDirectory=path.join(dir,'late-import');
        const action=regional?tracker.recheckScopeOperationCoverage(targets,context.scope.scopeRevision):tracker.recheckObservationCoverage();let outcome;
        try{
            await Promise.race([entered,action.then(result=>assert.fail(`Post-certification read was not reached: ${JSON.stringify(result)}`))]);
            if(late==='stop'){tracker.stopRecording();}
            else if(late==='transient-identity'){
                fs.unlinkSync(identityTarget);fs.symlinkSync(surrogate,identityTarget);
                try{tracker.fileWatchers[0].emit('change',Uri.file(identityTarget));}
                finally{fs.unlinkSync(identityTarget);fs.writeFileSync(identityTarget,'replacement text');}
            }
            else if(late==='owner-failure'){
                fs.mkdirSync(lateDirectory);fs.writeFileSync(path.join(lateDirectory,'unverified.txt'),'late content');
                fs.watch=(directory,...args)=>{
                    if(path.resolve(String(directory))===lateDirectory){throw Object.assign(new Error('Late native owner failed'),{code:'ENOSPC'});}
                    return watch(directory,...args);
                };
                tracker.dispatchExternalEvent(Uri.file(lateDirectory),'create',tracker.sessionEpoch);
            }else{
                tracker.maxScopePreflightEntries=2;
                const parent=late==='excluded-noise'?path.join(dir,'excluded'):dir;
                        if(late==='excluded-noise'){fs.mkdirSync(parent);}
                for(let index=0;index<3;index++){
                    const selected=late==='regional-selected-overflow'&&index===2,ancestor=late==='regional-parent-overflow'&&index===2;
                    const file=selected?target:ancestor?path.dirname(target):path.join(parent,`late-${index}.txt`);
                    if(ancestor){fs.rmSync(file,{recursive:true});}else if(!selected){fs.writeFileSync(file,'unverified late content');}
                    tracker.dispatchExternalEvent(Uri.file(file),ancestor?'delete':selected?'change':'create',tracker.sessionEpoch);
                }
                if(late==='overflow-budget'){tracker.maxPersistedBytes=1;}
            }
        }finally{release();try{outcome=await action;}finally{fs.watch=watch;fs.promises.open=open;tracker.maxScopePreflightEntries=limit;tracker.maxPersistedBytes=byteLimit;}}
        assert.equal(tracker.getOriginalContent(target),'baseline');
        if(late==='transient-identity'){
            assert.equal(outcome.status,'rechecked',JSON.stringify(outcome));
            assert.equal(tracker.getTrackedChange(identityTarget)?.currentContent,'replacement text');
            assert.equal(tracker.getOriginalContent(identityTarget),'identity baseline');return;
        }
        if(late==='stop'||late==='overflow-budget'){
            assert.notEqual(outcome.status,'rechecked',JSON.stringify(outcome));assert.equal(tracker.getIsRecording(),false);
            if(late==='overflow-budget'){assert.equal(outcome.status,'failed');assert.match(outcome.reason,/overflow/);}
            return;
        }
        if(regional){
            assert.equal(outcome.status,late==='regional-unrelated-overflow'?'rechecked':'limited',JSON.stringify(outcome));
            const classification=tracker.getScopeOperationCoverageGaps(targets);
            assert.equal(classification.related.length,late==='regional-unrelated-overflow'?0:1);
            assert.ok(classification.unrelated.length>0,'unselected overflow uncertainty remains separately visible');
            if(late!=='regional-unrelated-overflow'){
                assert.equal(await tracker.flushPendingPersistence(),true);
                const marker=savedState(tracker).coverageGaps.find(([file])=>file===target)?.[1]?.file;
                assert.equal(marker?.reasonCode,'scope-recheck-incomplete');
                assert.equal(marker?.scopeOperationRevision,context.scope.scopeRevision);
                // A scoped retry must not misclassify this still-outstanding
                // obligation as an unrelated background failure.
                const retry=await tracker.recheckScopeOperationCoverage(targets,context.scope.scopeRevision);
                assert.notEqual(retry.status,'rechecked',JSON.stringify(retry));
                assert.equal(tracker.getScopeOperationCoverageGaps(targets).related.length,1);
                const storage=tracker.storageUri;await tracker.dispose();tracker=new h.DiffTracker(storage);h.setTracker(tracker);
                assert.equal(await tracker.restorePersistedState(),'restored');
                assert.equal(tracker.getScopeOperationCoverageGaps(targets).related.length,1);
                assert.equal(tracker.getOriginalContent(target),'baseline');
                // The deleted parent cannot host the required native owner.
                // Restore that directory, leaving the file deleted, then prove
                // coverage without accepting its missing current state.
                if(late==='regional-parent-overflow'){fs.mkdirSync(path.dirname(target));}
                assert.equal((await tracker.recheckObservationCoverage()).status,'rechecked');
                assert.deepEqual(tracker.getCoverageGaps(),[]);
                assert.equal(tracker.getOriginalContent(target),'baseline');
                if(late==='regional-parent-overflow'){assert.equal(tracker.getTrackedChange(target)?.isDeleted,true);}
            }
            return;
        }
        if(late==='excluded-noise'){
            assert.equal(outcome.status,'rechecked',JSON.stringify(outcome));assert.deepEqual(tracker.getCoverageGaps(),[]);return;
        }
        assert.notEqual(outcome.status,'rechecked',JSON.stringify(outcome));
        if(late==='owner-failure'){
            assert.ok(tracker.getSubtreeCoverageGaps().some(gap=>gap.targetPath===lateDirectory));
        }else{
            assert.ok(tracker.getSubtreeCoverageGaps().length>0,'dropped notifications retain durable subtree uncertainty');
            assert.equal(tracker.getOriginalContent(path.join(dir,'late-2.txt')),undefined);
            assert.equal(await tracker.flushPendingPersistence(),true);
            assert.ok(savedState(tracker).coverageGaps.some(([,record])=>record.subtree));
        }
    },'wholeWorkspace',[{scope:'all',pattern:'/.vscode/'},{scope:'all',pattern:'/excluded/'}]));

    async function seedDirectoryGap(context, code = 'directory-runtime-coverage-gap') {
        const {tracker, dir, scope} = context;
        const unrelated = await seed(context);
        const blind = path.join(dir, 'import-gap'), child = path.join(blind, 'child');
        fs.mkdirSync(child, {recursive:true});
        const target = path.join(child, 'tracked.txt'); fs.writeFileSync(target, 'original');
        setVsCodeExcludes({'files.watcherExclude': {'import-gap/**':true}});
        assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status, 'applied');
        const unknown = path.join(child, 'unknown.txt'); fs.writeFileSync(unknown, 'unknown original');
        tracker.recordUnresolvedBaseline(unknown, 'Original before-image is unknown');
        tracker.setSubtreeCoverageGap(child, code, 'Old directory observation interval');
        return {unrelated, child, target, unknown, evidence:tracker.coverageGaps.get(child).subtree,
            token:tracker.getReviewToken(unrelated)};
    }

    test('RECHECK exact scan-gap repair retains unknown before-images and future native observation', () => fixture(async context => {
        const {tracker} = context;
        const files = await seedDirectoryGap(context, 'directory-scan-coverage-gap');
        assert.equal((await tracker.recheckObservationCoverage()).status, 'rechecked');
        assert.equal(tracker.getOriginalContent(files.target), 'original');
        assert.equal(tracker.getOriginalContent(files.unknown), undefined);
        assert.equal(tracker.getTrackedChange(files.unknown)?.reviewKind, 'unknown');
        assert.deepEqual(tracker.getReviewToken(files.unrelated), files.token);
        fs.writeFileSync(files.target, 'after scan-gap repair');
        ownerFor(files.child).listener('change', 'tracked.txt');
        await waitUntil(() => tracker.getTrackedChange(files.target)?.currentContent === 'after scan-gap repair');
    }));

    for (const barrier of ['new-evidence', 'identity', 'durable-copy', 'new-evidence-at-copy']) test(`RECHECK exact import-gap retirement refuses ${barrier}`, () => fixture(async context => {
        const {tracker, dir} = context;
        const files = await seedDirectoryGap(context);
        let result, replacement;
        if (barrier === 'durable-copy' || barrier === 'new-evidence-at-copy') {
            const copy = vscode.workspace.fs.copy;
            let injected = false;
            vscode.workspace.fs.copy = async (...args) => {
                if (tracker.baselineTransaction && !injected) {
                    injected = true;
                    if (barrier === 'durable-copy') { throw new Error('Injected certification copy failure'); }
                    tracker.setSubtreeCoverageGap(files.child, 'directory-runtime-coverage-gap', 'New uncertainty at durable copy');
                    replacement = tracker.coverageGaps.get(files.child).subtree;
                }
                return copy(...args);
            };
            try { result = await tracker.recheckObservationCoverage(); }
            finally { vscode.workspace.fs.copy = copy; }
            assert.equal(injected, true);
            assert.equal(result.status, barrier === 'durable-copy' ? 'failed' : 'limited');
        } else {
            await atEnumeration(barrier === 'identity' ? dir : files.child, async (entered, release) => {
                const recheck = tracker.recheckObservationCoverage();
                try {
                    await entered;
                    if (barrier === 'identity') {
                        fs.renameSync(files.child, path.join(dir, 'old-owner'));
                        fs.mkdirSync(files.child); fs.writeFileSync(files.target, 'replacement');
                    } else {
                        tracker.setSubtreeCoverageGap(files.child, 'directory-runtime-coverage-gap', 'New uncertainty during Recheck');
                        replacement = tracker.coverageGaps.get(files.child).subtree;
                    }
                } finally { release(); }
                result = await recheck;
            });
            assert.equal(result.status, 'limited');
        }
        assert.equal(tracker.coverageGaps.get(files.child)?.subtree, replacement ?? files.evidence);
        assert.equal(tracker.getOriginalContent(files.target), 'original');
        assert.equal(tracker.getOriginalContent(files.unknown), undefined);
        assert.equal(tracker.getTrackedChange(files.unknown)?.reviewKind, 'unknown');
        assert.deepEqual(tracker.getReviewToken(files.unrelated), files.token);
        if (barrier === 'new-evidence-at-copy') {
            assert.equal(await tracker.flushPendingPersistence(), true);
            assert.equal(savedState(tracker).coverageGaps.find(([directory]) => directory === files.child)?.[1].subtree?.reason,
                'New uncertainty at durable copy');
        }
        if (barrier === 'durable-copy') {
            assert.equal(await tracker.flushPendingPersistence(), true);
            const savedGap=savedState(tracker).coverageGaps.find(([directory])=>directory===files.child)?.[1];
            assert.equal(savedGap?.importedCoverageRequired,true,'failed certification retains its independent restart obligation');
            assert.equal(savedGap?.subtree?.reasonCode,'imported-coverage-restart-required');
            assert.equal(savedGap?.subtree?.reason,files.evidence.reason,'the old unverified interval remains durable');
            assert.equal((await tracker.recheckObservationCoverage()).status, 'rechecked', 'a quiet retry is idempotent');
        }
    }));

    test('RECHECK reinstalls failed coverage without accepting pending text or opaque changes', () => fixture(async ({ tracker, scope, dir }) => {
        const blind = path.join(dir, 'blind');
        fs.mkdirSync(blind);
        const text = path.join(blind, 'pending.txt');
        const opaque = path.join(blind, 'pending.bin');
        fs.writeFileSync(text, 'original baseline');
        fs.writeFileSync(opaque, Buffer.from([0, 1, 2]));
        setVsCodeExcludes({ 'files.watcherExclude': { 'blind/**': true } });
        assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status, 'applied');
        const originalOpaque = structuredClone(tracker.opaqueBaselineFiles.get(opaque));
        let owner = ownerFor(blind);
        assert.ok(owner);
        fs.writeFileSync(text, 'pending before failure');
        fs.writeFileSync(opaque, Buffer.from([0, 3, 4]));
        owner.listener('change', 'pending.txt');
        owner.listener('change', 'pending.bin');
        await waitUntil(() => tracker.getTrackedChanges().length >= 2);
        owner.error(Object.assign(new Error('watch limit'), { code: 'ENOSPC' }));
        fs.writeFileSync(text, 'missed while watcher failed');
        const result = await tracker.recheckObservationCoverage();
        assert.equal(result.status, 'rechecked', JSON.stringify(result));
        assert.equal(tracker.getIsRecording(), true);
        assert.equal(tracker.getOriginalContent(text), 'original baseline');
        assert.deepEqual(tracker.opaqueBaselineFiles.get(opaque), originalOpaque);
        assert.equal(tracker.getTrackedChanges().find(change => change.filePath === text)?.currentContent, 'missed while watcher failed');
        assert.equal(tracker.getTrackedChanges().find(change => change.filePath === opaque)?.reviewKind, 'opaque');
        assert.ok(tracker.getReviewToken(text));
        assert.ok(tracker.getOpaqueReviewToken(opaque));
        assert.deepEqual(tracker.getSubtreeCoverageGaps(), []);
        owner = ownerFor(blind);
        assert.ok(owner);
        fs.writeFileSync(text, 'later native edit');
        owner.listener('change', 'pending.txt');
        await waitUntil(() => tracker.getTrackedChanges().some(change => change.currentContent === 'later native edit'));
        assert.equal(tracker.getOriginalContent(text), 'original baseline');
        assert.equal(await tracker.flushPendingPersistence(), true);
        const saved = JSON.parse(fs.readFileSync(path.join(tracker.storageUri.fsPath, 'session-state.json'), 'utf8'));
        assert.equal(new Map(saved.fileSnapshots).get(text), 'original baseline');
        assert.deepEqual(saved.coverageGaps, [[blind,{unprovenDirectoryObservation:true}]],
            'healthy configured coverage keeps only its independent before-image origin, not a new imported owner');
    }));

    for (const mode of ['rules', 'wholeWorkspace']) test(`RECHECK ${mode} preserves token and unknown before-images without unbounded host search`, () => fixture(async context => {
        const { tracker, dir } = context;
        const target = await seed(context);
        const token = tracker.getReviewToken(target);
        const fingerprint = tracker.scanCoverage;
        tracker.scanCoverage = undefined;
        const unknown = path.join(dir, 'unseen.txt');
        fs.writeFileSync(unknown, 'not an accepted baseline');
        const find = vscode.workspace.findFiles;
        vscode.workspace.findFiles = async () => { throw new Error('unbounded host search'); };
        try {
            const result = await tracker.recheckObservationCoverage();
            assert.equal(result.status, 'rechecked', JSON.stringify(result));
            assert.deepEqual(tracker.getReviewToken(target), token);
            assert.equal(tracker.getOriginalContent(target), 'baseline');
            assert.equal(tracker.getOriginalContent(unknown), undefined);
            assert.equal(tracker.getTrackedChanges().find(change => change.filePath === unknown)?.reviewKind, 'unknown');
            assert.equal(tracker.scanCoverage, undefined, 'current discovery must not become original-baseline absence proof');
            assert.ok(fingerprint);
        } finally { vscode.workspace.findFiles = find; }
    }, mode));

    for (const state of ['stopped', 'pending', 'dirty', 'building']) test(`RECHECK refuses ${state} without altering review or recording intent`, () => fixture(async context => {
        const { tracker, scope } = context;
        const target = await seed(context);
        if (state === 'stopped') { tracker.stopRecording(); }
        if (state === 'pending') { tracker.setPendingMonitoringScope({ ...scope, scopeRevision: 'pending' }); }
        if (state === 'building') { tracker.baselineBuilding = true; }
        const docs = vscode.workspace.textDocuments;
        if (state === 'dirty') { docs.push({ uri: Uri.file(target), isDirty: true }); }
        const before = JSON.stringify(tracker.getTrackedChanges());
        const recording = tracker.getIsRecording();
        try {
            assert.equal((await tracker.recheckObservationCoverage()).status, 'conflict');
            assert.equal(tracker.getIsRecording(), recording);
            assert.equal(tracker.getOriginalContent(target), 'baseline');
            assert.equal(JSON.stringify(tracker.getTrackedChanges()), before);
        } finally { if (state === 'dirty') { docs.pop(); } }
    }));

    test('RECHECK concurrent command and Apply cannot replace the original scope or baselines', () => fixture(async context => {
        const { tracker, scope, dir } = context;
        const target = await seed(context);
        await atEnumeration(dir, async (entered, release) => {
            const recheck = tracker.recheckObservationCoverage();
            await entered;
            assert.equal((await tracker.recheckObservationCoverage()).status, 'conflict');
            assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status, 'conflict');
            release();
            assert.equal((await recheck).status, 'rechecked');
        });
        assert.equal(tracker.getOriginalContent(target), 'baseline');
    }));

    test('RECHECK Stop and newer Start invalidate old scan without changing new owner state', () => fixture(async context => {
        const { tracker, dir } = context;
        const target = await seed(context);
        await atEnumeration(dir, async (entered, release) => {
            const recheck = tracker.recheckObservationCoverage();
            await entered;
            tracker.stopRecording();
            assert.equal(tracker.getOriginalContent(target), 'baseline');
            tracker.startRecording();
            await waitUntil(() => tracker.getBaselineState() === 'ready');
            const generation = tracker.getCoverageGeneration();
            release();
            assert.equal((await recheck).status, 'conflict');
            assert.equal(tracker.getCoverageGeneration(), generation);
            assert.equal(tracker.getIsRecording(), true);
            assert.equal(tracker.getOriginalContent(target), 'pending', 'only the explicit Start adopts a new baseline');
        });
    }));

    test('RECHECK settings change during enumeration retains durable uncertainty and original review', () => fixture(async context => {
        const { tracker, dir } = context;
        const target = await seed(context);
        await atEnumeration(dir, async (entered, release) => {
            const recheck = tracker.recheckObservationCoverage();
            await entered;
            fireConfigurationChanged('files.watcherExclude');
            release();
            assert.notEqual((await recheck).status, 'rechecked');
        });
        assert.equal(tracker.getOriginalContent(target), 'baseline');
        assert.ok(tracker.getSubtreeCoverageGaps().some(gap => gap.reasonCode === 'coverage-recheck-incomplete'));
        assert.ok(savedState(tracker).coverageGaps.some(([, gap]) => gap.subtree?.reasonCode === 'coverage-recheck-incomplete'));
        await tracker.ignoreRefreshPromise;
        assert.equal((await tracker.recheckObservationCoverage()).status, 'rechecked', 'a later quiet retry retires the previous marker');
    }));

    test('RECHECK direct create and save events invalidate certification and replay without adopting current bytes', () => fixture(async context => {
        const { tracker, dir } = context;
        const target = await seed(context);
        const created = path.join(dir, 'during-recheck.txt');
        await atEnumeration(dir, async (entered, release) => {
            const recheck = tracker.recheckObservationCoverage();
            await entered;
            fs.writeFileSync(created, 'new contents');
            await tracker.onExternalFileCreated(Uri.file(created));
            fs.writeFileSync(target, 'saved during recheck');
            tracker.onDidSaveDocument({ uri: Uri.file(target), isDirty: false });
            release();
            assert.equal((await recheck).status, 'limited');
        });
        await waitUntil(() => tracker.getTrackedChanges().some(change => change.currentContent === 'saved during recheck'));
        assert.equal(tracker.getOriginalContent(target), 'baseline');
        assert.equal(tracker.getOriginalContent(created), '');
        assert.equal(tracker.getTrackedChanges().find(change => change.filePath === created)?.baselineExists, false);
        assert.ok(tracker.getSubtreeCoverageGaps().length > 0);
    }));

    async function seedCertification(context, store = 'json') {
        const { dir } = context;
        let { tracker } = context;
        const sibling = path.join(dir, 'sibling.txt');
        fs.writeFileSync(sibling, 'original sibling');
        const target = await seed(context);
        if (store === 'sqlite') {
            const storage = tracker.storageUri;
            await tracker.dispose();
            tracker = new h.DiffTracker(storage, store);
            h.setTracker(tracker);
            assert.equal(await tracker.restorePersistedState(), 'restored');
            assert.ok(tracker.sessionStore.incremental);
        }
        const token = tracker.getReviewToken(target);
        assert.ok(token);
        const editSibling = () => {
            fs.writeFileSync(sibling, 'edited during certification');
            tracker.fileWatchers[0].emit('change', Uri.file(sibling));
        };
        const checkReview = () => {
            assert.equal(tracker.getOriginalContent(target), 'baseline');
            assert.deepEqual(tracker.getReviewToken(target), token);
            assert.equal(tracker.getOriginalContent(sibling), 'original sibling');
            assert.equal(tracker.getTrackedChange(sibling)?.currentContent, 'edited during certification');
        };
        const checkUnverified = () => {
            assert.ok(tracker.getSubtreeCoverageGaps().some(gap =>
                gap.targetPath === dir && gap.reasonCode === 'coverage-recheck-incomplete'));
            if (store === 'json') {
                assert.ok(savedState(tracker).coverageGaps.some(([root, gap]) =>
                    root === dir && gap.subtree?.reasonCode === 'coverage-recheck-incomplete'));
            }
            checkReview();
        };
        return { tracker, editSibling, checkReview, checkUnverified };
    }

    test('RECHECK certification interrupted by a watcher preserves the review and replays the edit', () => fixture(async context => {
        const { tracker, editSibling, checkReview, checkUnverified } = await seedCertification(context);
        const gate = h.pause(path.join(tracker.storageUri.fsPath, 'session-state.json'), 'copy',
            () => tracker.getMonitoringLifecycleStatus().baselineTransactionActive);
        const recheck = tracker.recheckObservationCoverage();
        try {
            await Promise.race([gate.entered, recheck.then(result => assert.fail(JSON.stringify(result)))]);
            editSibling();
        } finally { gate.release(); }
        const result = await recheck;
        assert.equal(result.status, 'limited', result.reason);
        checkUnverified();
        assert.equal((await tracker.recheckObservationCoverage()).status, 'rechecked');
        assert.deepEqual(tracker.getSubtreeCoverageGaps(), []);
        checkReview();
    }));

    const stores = isBuiltin('node:sqlite') ? ['json', 'sqlite'] : ['json'];
    for (const store of stores) {
        for (const overLimit of [false, true]) {
            test(`RECHECK certification with an early notification (${store}, over limit=${overLimit})`, () => fixture(async context => {
                const { tracker, editSibling, checkUnverified } = await seedCertification(context, store);
                const limit = tracker.maxPersistedSnapshots;
                let delivered = false;
                const listener = tracker.onDidChangeLifecycleState(() => {
                    if (!tracker.getMonitoringLifecycleStatus().baselineTransactionActive) {
                        tracker.maxPersistedSnapshots = limit;
                    } else if (!delivered) {
                        delivered = true;
                        // Only the certification candidate can exceed the limit, not the cleanup save.
                        if (overLimit) { tracker.maxPersistedSnapshots = 0; }
                        editSibling();
                    }
                });
                try {
                    const result = await tracker.recheckObservationCoverage();
                    assert.equal(delivered, true);
                    assert.equal(result.status, overLimit ? 'failed' : 'limited', result.reason);
                    assert.equal(tracker.getIsRecording(), true);
                    checkUnverified();
                } finally {
                    listener.dispose();
                    tracker.maxPersistedSnapshots = limit;
                }
            }));
        }
    }

    for (const failure of ['backup copy', 'marker rewrite']) {
        test(`RECHECK certification reports a failed ${failure} despite a watcher notification`, () => fixture(async context => {
            const { tracker, editSibling, checkUnverified } = await seedCertification(context);
            const atCopy = failure === 'backup copy';
            const file = path.join(tracker.storageUri.fsPath, atCopy ? 'session-state.json' : 'session-state.unsaved');
            const gate = h.pause(file, atCopy ? 'copy' : 'afterDelete',
                () => tracker.getMonitoringLifecycleStatus().baselineTransactionActive);
            let failed = false;
            const listener = tracker.onDidChangeLifecycleState(() => {
                const state = tracker.getMonitoringLifecycleStatus();
                if (!state.baselineTransactionActive || !state.persistenceFailed || failed) { return; }
                failed = true;
                h.faults.delete(file); // The subsequent cleanup save can succeed.
                if (atCopy) { editSibling(); } // Late activity did not cause the copy failure.
            });
            const recheck = tracker.recheckObservationCoverage();
            try {
                await Promise.race([gate.entered, recheck.then(result => assert.fail(JSON.stringify(result)))]);
                h.faults.set(file, { [atCopy ? 'copy' : 'write']: new Error('Cannot complete ' + failure) });
                if (!atCopy) { editSibling(); } // The veto requires the deleted marker to be restored.
                gate.release();
                const result = await recheck;
                assert.equal(failed, true);
                assert.equal(result.status, 'failed', result.reason);
                assert.equal(tracker.getIsRecording(), true);
                checkUnverified();
            } finally {
                gate.release();
                listener.dispose();
                h.faults.delete(file);
            }
        }));
    }

    test('RECHECK event overflow remains visibly unverified after bounded replay', () => fixture(async context => {
        const { tracker, dir } = context;
        await seed(context);
        tracker.maxScopePreflightEntries = 3;
        await atEnumeration(dir, async (entered, release) => {
            const recheck = tracker.recheckObservationCoverage();
            await entered;
            for (let index = 0; index < 4; index++) {
                await tracker.onExternalFileCreated(Uri.file(path.join(dir, `event-${index}`)));
            }
            assert.equal(tracker.restoreEvents.size, 3);
            release();
            assert.notEqual((await recheck).status, 'rechecked');
        });
        assert.ok(savedState(tracker).coverageGaps.some(([, gap]) => gap.subtree?.reasonCode === 'coverage-recheck-incomplete'));
    }));

    test('RECHECK bounded enumeration failure preserves baseline and persists a retryable gap', () => fixture(async context => {
        const { tracker, dir } = context;
        const target = await seed(context);
        for (let index = 0; index < 5; index++) { fs.writeFileSync(path.join(dir, `extra-${index}`), 'unseen'); }
        tracker.maxScopePreflightEntries = 2;
        assert.equal((await tracker.recheckObservationCoverage()).status, 'failed');
        assert.equal(tracker.getOriginalContent(target), 'baseline');
        assert.equal(tracker.getIsRecording(), true);
        assert.ok(savedState(tracker).coverageGaps.some(([, gap]) => gap.subtree?.reasonCode === 'coverage-recheck-incomplete'));
    }));

    test('RECHECK an in-flight Apply preflight excludes Recheck before its first scan', () => fixture(async context => {
        const { tracker, dir, scope } = context;
        await seed(context);
        await atEnumeration(dir, async (entered, release) => {
            const apply = tracker.applyConfiguredMonitoringScope(scope);
            await entered;
            assert.equal((await tracker.recheckObservationCoverage()).status, 'conflict');
            release();
            assert.equal((await apply).status, 'applied');
        });
    }));

    for (const failure of ['write', 'settings']) test(`RECHECK ${failure} at gap retirement retains durable unverified state`, () => fixture(async context => {
        const { tracker } = context;
        const target = await seed(context);
        const write = vscode.workspace.fs.writeFile;
        let injected = false;
        vscode.workspace.fs.writeFile = async (uri, bytes) => {
            if (!injected && path.basename(uri.fsPath) === 'session-state.tmp.json') {
                const candidate = JSON.parse(Buffer.from(bytes).toString());
                if (!candidate.coverageGaps.some(([, gap]) => gap.subtree?.reasonCode === 'coverage-recheck-incomplete')) {
                    injected = true;
                    if (failure === 'write') { throw new Error('injected retirement persistence failure'); }
                    fireConfigurationChanged('files.watcherExclude');
                }
            }
            return write(uri, bytes);
        };
        try {
            assert.equal((await tracker.recheckObservationCoverage()).status, 'failed');
            assert.equal(injected, true);
            assert.equal(tracker.getOriginalContent(target), 'baseline');
            assert.equal(tracker.getTrackedChanges().find(change => change.filePath === target)?.currentContent, 'pending');
            assert.ok(tracker.getSubtreeCoverageGaps().some(gap => gap.reasonCode === 'coverage-recheck-incomplete'));
            assert.ok(savedState(tracker).coverageGaps.some(([, gap]) => gap.subtree?.reasonCode === 'coverage-recheck-incomplete'));
        } finally { vscode.workspace.fs.writeFile = write; }
    }));

    test('RECHECK repeated storage failure pauses rather than claiming healthy recording', () => fixture(async context => {
        const { tracker } = context;
        const target = await seed(context);
        const write = vscode.workspace.fs.writeFile;
        vscode.workspace.fs.writeFile = async (uri, bytes) => {
            if (path.basename(uri.fsPath) === 'session-state.tmp.json') { throw new Error('storage unavailable'); }
            return write(uri, bytes);
        };
        try {
            assert.equal((await tracker.recheckObservationCoverage()).status, 'failed');
            assert.equal(tracker.getIsRecording(), false);
            assert.equal(tracker.getOriginalContent(target), 'baseline');
            assert.equal(tracker.getTrackedChanges().find(change => change.filePath === target)?.currentContent, 'pending');
            assert.ok(fs.existsSync(path.join(tracker.storageUri.fsPath, 'session-state.unsaved')));
        } finally { vscode.workspace.fs.writeFile = write; }
    }));

    test('RECHECK native owner identity replacement cannot retire uncertainty', () => fixture(async context => {
        const { tracker, scope, dir } = context;
        const blind = path.join(dir, 'blind');
        fs.mkdirSync(blind); fs.writeFileSync(path.join(blind, 'original.txt'), 'baseline');
        setVsCodeExcludes({ 'files.watcherExclude': { 'blind/**': true } });
        assert.equal((await tracker.applyConfiguredMonitoringScope(scope)).status, 'applied');
        await atEnumeration(dir, async (entered, release) => {
            const recheck = tracker.recheckObservationCoverage();
            await entered;
            fs.renameSync(blind, path.join(dir, 'previous-directory'));
            fs.mkdirSync(blind); fs.writeFileSync(path.join(blind, 'original.txt'), 'replaced');
            release();
            assert.notEqual((await recheck).status, 'rechecked');
        });
        assert.equal(tracker.getOriginalContent(path.join(blind, 'original.txt')), 'baseline');
        assert.ok(tracker.getSubtreeCoverageGaps().length > 0);
    }));

    test('RECHECK root marker survives reload and only the exact safe shape is accepted', () => fixture(async context => {
        let { tracker } = context;
        const { dir } = context;
        const target = await seed(context);
        tracker.maxScopePreflightEntries = 1;
        assert.equal((await tracker.recheckObservationCoverage()).status, 'failed');
        const state = savedState(tracker);
        assert.ok(tracker.parsePersistedState(state));
        const rootEntry = state.coverageGaps.find(([target]) => target === dir);
        assert.ok(rootEntry);
        for (const mutate of [
            entry => { entry[1].file = entry[1].subtree; },
            entry => { entry[1].subtree.reasonCode = 'unrelated-gap'; },
            entry => { entry[1].importedCoverageRequired = true; },
            entry => { entry[0] = path.dirname(dir); },
            entry => { entry[1].subtree.targetKind = 'file'; }
        ]) {
            const invalid = structuredClone(state);
            mutate(invalid.coverageGaps.find(([target]) => target === dir));
            assert.equal(tracker.parsePersistedState(invalid), undefined);
        }
        const storage = tracker.storageUri;
        await tracker.dispose();
        tracker = new h.DiffTracker(storage); h.setTracker(tracker);
        assert.equal(await tracker.restorePersistedState(), 'restored');
        assert.equal(tracker.getOriginalContent(target), 'baseline');
        assert.ok(tracker.getSubtreeCoverageGaps().some(gap => gap.reasonCode === 'coverage-recheck-incomplete'));
        assert.equal((await tracker.recheckObservationCoverage()).status, 'rechecked');
        assert.deepEqual(tracker.getSubtreeCoverageGaps(), []);
        assert.equal(tracker.getOriginalContent(target), 'baseline');
    }));

    test('RECHECK stale initial save cannot pause a newer Stop then Start session', () => fixture(async context => {
        const { tracker } = context;
        const target = await seed(context);
        const write = vscode.workspace.fs.writeFile;
        let enter, release, held = false;
        const entered = new Promise(resolve => { enter = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        vscode.workspace.fs.writeFile = async (uri, bytes) => {
            if (!held && path.basename(uri.fsPath) === 'session-state.tmp.json') {
                held = true; enter(); await gate;
            }
            return write(uri, bytes);
        };
        const recheck = tracker.recheckObservationCoverage();
        try {
            await entered;
            tracker.stopRecording();
            tracker.startRecording();
            release();
            assert.equal((await recheck).status, 'conflict');
            await waitUntil(() => tracker.getBaselineState() === 'ready');
            assert.equal(tracker.getIsRecording(), true);
            assert.equal(tracker.getOriginalContent(target), 'pending');
            assert.equal(await tracker.flushPendingPersistence(), true);
            assert.equal(fs.existsSync(path.join(tracker.storageUri.fsPath, 'session-state.unsaved')), false);
        } finally { release(); await recheck; vscode.workspace.fs.writeFile = write; }
    }));

    for (const bound of ['entries', 'bytes']) test(`RECHECK ${bound} marker capacity refuses without evicting prior evidence`, () => fixture(async context => {
        const { tracker, dir } = context;
        const target = await seed(context);
        tracker.setSubtreeCoverageGap(path.join(dir, 'prior-a'), 'prior-gap', 'Prior uncertainty');
        tracker.setSubtreeCoverageGap(path.join(dir, 'prior-b'), 'prior-gap', 'Prior uncertainty');
        assert.equal(await tracker.flushPendingPersistence(), true);
        const before = JSON.stringify(savedState(tracker));
        const gaps = tracker.getSubtreeCoverageGaps();
        if (bound === 'entries') { tracker.maxPersistedSnapshots = 2; }
        else { tracker.maxPersistedBytes = Buffer.byteLength(JSON.stringify(tracker.buildPersistedState())); }
        assert.equal((await tracker.recheckObservationCoverage()).status, 'failed');
        assert.deepEqual(tracker.getSubtreeCoverageGaps(), gaps);
        assert.equal(JSON.stringify(savedState(tracker)), before);
        assert.equal(tracker.getOriginalContent(target), 'baseline');
        assert.equal(tracker.getIsRecording(), true);
    }));

    test('RECHECK final cleanup save failure reports failure after its safe pause', () => fixture(async context => {
        const { tracker } = context;
        const target = await seed(context);
        const write = vscode.workspace.fs.writeFile;
        let writes = 0;
        vscode.workspace.fs.writeFile = async (uri, bytes) => {
            if (path.basename(uri.fsPath) === 'session-state.tmp.json' && ++writes === 3) {
                throw new Error('final cleanup save failure');
            }
            return write(uri, bytes);
        };
        try {
            const result = await tracker.recheckObservationCoverage();
            assert.equal(result.status, 'failed', JSON.stringify(result));
            assert.equal(tracker.getIsRecording(), false);
            assert.equal(tracker.getOriginalContent(target), 'baseline');
            assert.equal(tracker.getTrackedChanges().find(change => change.filePath === target)?.currentContent, 'pending');
            assert.ok(fs.existsSync(path.join(tracker.storageUri.fsPath, 'session-state.unsaved')));
        } finally { vscode.workspace.fs.writeFile = write; }
    }));
}
