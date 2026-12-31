(() => {
  const vscode = acquireVsCodeApi();
  const messages = JSON.parse(document.getElementById('difftracker-webview-l10n')?.getAttribute?.('content') || '{}');
  const t = key => Object.prototype.hasOwnProperty.call(messages, key) ? messages[key] : key;
  const mode = document.getElementById('mode');
  const includes = document.getElementById('includes');
  const excludes = document.getElementById('excludes');
  const presets = ['md', 'txt', 'json', 'log'].map(suffix => [suffix, document.getElementById('suffix-' + suffix)]);
  const suffixInput = document.getElementById('suffix-input');
  const suffixAdd = document.getElementById('suffix-add');
  const suffixCustom = document.getElementById('suffix-custom');
  const suffixRemove = document.getElementById('suffix-remove');
  const suffixStatus = document.getElementById('suffix-status');
  const status = document.getElementById('status');
  const testInput = document.getElementById('test-path');
  const testResult = document.getElementById('test-result');
  const storageEnabled = document.getElementById('storage-enabled');
  const storageCleanup = document.getElementById('storage-cleanup');
  const storageBar = document.getElementById('storage-progress-bar');
  let storageState;
  let storageReceivedAt;
  const renderStorageProgress = () => {
    const progress = storageState?.progress;
    storageBar.hidden = !progress;
    if (progress && Number.isFinite(progress.completed) && progress.total > 0) {
      storageBar.max = progress.total;
      storageBar.value = progress.completed;
    } else {
      storageBar.removeAttribute('value');
    }
    const parts = [];
    if (progress) {
      if (progress.message) parts.push(progress.message);
      if (Number.isFinite(progress.completed)) {
        parts.push(Number.isFinite(progress.total) ? `${progress.completed} / ${progress.total}` : progress.completed);
      }
      const elapsed = progress.elapsedMs + Math.max(0, Date.now() - storageReceivedAt);
      parts.push(t('Elapsed') + ' ' + elapsedText(elapsed));
    }
    document.getElementById('storage-progress').textContent = parts.join(' · ');
  };
  const renderStorage = (state, pending) => {
    if (!Number.isSafeInteger(state?.version) || state.version < storageState?.version) return;
    storageState = state;
    storageReceivedAt = Date.now();
    storageEnabled.checked = state.enabled;
    storageEnabled.disabled = pending || !state.canToggle;
    storageCleanup.disabled = pending || !state.canClean;
    document.getElementById('storage-backend').textContent = state.backend;
    document.getElementById('storage-detail').textContent = state.detail;
    renderStorageProgress();
    document.getElementById('storage-result').textContent = state.result || '';
  };
  storageEnabled.addEventListener('change', () => {
    if (!storageState || storageEnabled.disabled) return;
    const enabled = storageEnabled.checked;
    renderStorage(storageState, true);
    vscode.postMessage({command: 'setStorageEnabled', enabled, version: storageState.version});
  });
  storageCleanup.addEventListener('click', () => {
    if (!storageState || storageCleanup.disabled) return;
    renderStorage(storageState, true);
    vscode.postMessage({command: 'cleanupLegacyReviewData', version: storageState.version});
  });
  const saved = vscode.getState?.();
  let dirty = saved?.dirty === true;
  let initialized = dirty;
  let draftRevision = saved?.draftRevision || 0;
  let baseVersion = saved?.baseVersion;
  let draftBase = saved?.draftBase;
  let baseRoots = saved?.baseRoots;
  let currentRaw;
  let currentRoots;
  let currentVersion;
  let actionId = saved?.actionId || 0;
  let activeAction;
  let busy = false;
  let leaseId;
  let lifecycle;
  let operationProgress;
  let progressVersion=-1;
  let progressReceivedAt=Date.now();
  const progressBox=document.getElementById('scope-progress');
  const progressBar=document.getElementById('scope-progress-bar');
  const progressPhase=document.getElementById('scope-progress-phase');
  const progressDetails=document.getElementById('scope-progress-details');
  const phaseLabels={
    'validating':'Validating the requested scope',
    'waiting-confirmation':'Waiting for your confirmation',
    'saving-settings':'Writing and verifying Workspace settings',
    'waiting-policy':'Waiting for existing ignore-policy refresh',
    'preflight':'Checking candidate scope and paths',
    'draining-events':'Settling existing file events',
    'preparing-rules':'Preparing monitoring rules and ignore policy',
    'installing-watchers':'Preparing observation watchers',
    'classifying-reviews':'Checking retained reviews and baselines',
    'capturing-baselines':'Scanning and capturing newly included baselines',
    'persisting':'Preparing durable review state',
    'committing':'Committing the effective monitoring scope',
    'checking-coverage':'Verifying observation coverage',
    'rolling-back':'Restoring prior scope or settings'
  };
  const elapsedText=ms=>{
    const seconds=Math.floor(Math.max(0,ms)/1000);
    const minutes=Math.floor(seconds/60);
    return minutes+':'+String(seconds%60).padStart(2,'0');
  };
  const renderProgress=()=>{
    const active=operationProgress?.active;
    const last=operationProgress?.last;
    progressBox.hidden=!active&&!last;
    // The progress indicator is deliberately indeterminate: coverage and
    // directory discovery can change the work set. Never invent percentages.
    progressBar.hidden=!active;
    if(active){
      progressPhase.textContent=t(phaseLabels[active.phase]||'Monitoring-scope action in progress…');
      const details=[];
      if(Number.isFinite(active.inspected))details.push(t('Inspected')+' '+active.inspected);
      if(Number.isFinite(active.captured))details.push(t('Captured baselines')+' '+active.captured);
      const delta=Math.max(0,Date.now()-progressReceivedAt);
      details.push(t('Elapsed')+' '+elapsedText(active.elapsedMs+delta));
      details.push(t('Current stage')+' '+elapsedText(active.phaseElapsedMs+delta));
      progressDetails.textContent=details.join(' · ');
    }else{
      progressPhase.textContent=last?t('Last scope operation'):'';
      progressDetails.textContent=last?t('Elapsed')+' '+elapsedText(last.elapsedMs):'';
    }
  };
  const receiveProgress=value=>{
    if(!value||!Number.isSafeInteger(value.version)||value.version<progressVersion)return;
    progressVersion=value.version;
    operationProgress=value;
    progressReceivedAt=Date.now();
    renderProgress();
  };
  // The elapsed clock is local to the Webview and never polls the filesystem
  // or extension host. Display the real last phase even while the host waits.
  if (typeof setInterval === 'function') setInterval(() => {
    if (operationProgress?.active) renderProgress();
    if (storageState?.progress) renderStorageProgress();
  }, 1000);

  const updateLifecycleControls = () => {
    const blocked=!!(lifecycle?.blocker || lifecycle?.settingsWritePending || lifecycle?.scopeActionPending || lifecycle?.controllerDisposed);
    for(const id of ['save-apply','apply'])document.getElementById(id).disabled=busy || blocked;
    document.getElementById('retry-recovery').disabled=!!(busy || !lifecycle?.recoveryBlocked || lifecycle?.disposed || lifecycle?.recoveryRequiresReload || lifecycle?.recoveryRetryActive || lifecycle?.baselineTransactionActive || lifecycle?.settingsWritePending);
    document.getElementById('discard-recovery').disabled=!!(busy || !lifecycle?.recoveryBlocked || lifecycle?.disposed || lifecycle?.recording || lifecycle?.recoveryRetryActive || lifecycle?.baselineTransactionActive || lifecycle?.settingsWritePending);
  };
  const controls = ['mode','includes','excludes','save-apply','save','apply','reload',
    'migrate','complete-migration','restore','dismiss','discard-draft','review-conflict'].map(id=>document.getElementById(id));
  const updateDraftNotice = () => {
    const conflict=dirty && currentVersion && baseVersion!==currentVersion;
    document.getElementById('review-conflict').disabled=busy || !conflict;
    document.getElementById('draft-state').textContent=busy?t('Monitoring-scope action in progress…')
      : conflict?t('Workspace settings changed. Your draft is preserved. Review Settings Conflict to keep it, or explicitly discard it and reload.')
        : dirty?t('Unsaved draft. Save and Apply completes the scope change; Save Request Only leaves it pending.'):t('Editor matches the saved monitoring request.');
  };
  const setBusy = value => {busy=value;for(const control of controls)control.disabled=value;updateDraftNotice();updateLifecycleControls();syncSuffixControls();};
  if (dirty) {
    mode.value = saved.mode;
    includes.value = saved.includes;
    excludes.value = saved.excludes;
  }
  const persist = () => vscode.setState?.({dirty,draftRevision,baseVersion,draftBase,baseRoots,actionId,
    mode:mode.value,includes:includes.value,excludes:excludes.value});
  const publishDraft = () => {
    persist();
    updateDraftNotice();
    vscode.postMessage({command:'draftChanged',dirty,draftRevision,baseVersion});
  };
  const markDraftChanged = () => {dirty=true;draftRevision++;publishDraft();};

  const parseArray = (value, label) => {
    let parsed;
    try { parsed = JSON.parse(value || '[]'); } catch (error) {
      if (t('Invalid JSON') === 'Invalid JSON') throw error;
      throw new Error(label + '：' + t('Invalid JSON') + ' (' + String(error) + ')');
    }
    if (!Array.isArray(parsed)) throw new Error(label + t(' must be a JSON array'));
    return parsed;
  };

  // Only project the exact all-root rule shape we can round trip without
  // changing the meaning of hand-written patterns or root-specific exclusions.
  const isExtension = value => value.length <= 64 && /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9][A-Za-z0-9_-]*)*$/.test(value);
  const patternFor = suffix => '**/*.' + suffix;
  const ruleExtension = rule => {
    if (rule?.scope !== 'all' || Object.keys(rule).length !== 2 || typeof rule.pattern !== 'string' ||
        !rule.pattern.startsWith('**/*.')) return undefined;
    const suffix = rule.pattern.slice(5);
    return isExtension(suffix) ? suffix : undefined;
  };

  const syncSuffixControls = () => {
    let extensions;
    try {
      extensions = new Set(parseArray(excludes.value,t('Excludes')).map(ruleExtension).filter(Boolean));
      suffixStatus.textContent = '';
    } catch {
      suffixStatus.textContent = t('Fix the Explicit excludes JSON to use these controls. Your draft is unchanged.');
    }
    const blocked = busy || !initialized || !extensions;
    for (const [suffix, field] of presets) {
      field.checked = extensions?.has(suffix) ?? false;
      field.disabled = blocked;
    }
    const previous = suffixCustom.value;
    suffixCustom.replaceChildren();
    const custom = [...(extensions ?? [])].filter(suffix => !presets.some(([preset]) => preset === suffix)).sort();
    for (const suffix of custom) {
      const option = document.createElement('option');
      option.value = suffix;
      option.textContent = '.' + suffix;
      suffixCustom.append(option);
    }
    suffixCustom.value = custom.includes(previous) ? previous : custom[0] ?? '';
    suffixInput.disabled = suffixAdd.disabled = blocked;
    suffixCustom.disabled = suffixRemove.disabled = blocked || custom.length === 0;
  };

  const editSuffix = (suffix, exclude) => {
    if (busy || !initialized) return false;
    if (!isExtension(suffix)) {
      suffixStatus.textContent = t('Enter one file extension, such as .csv or .tar.gz. Do not enter paths or wildcards.');
      return false;
    }
    try {
      const rules = parseArray(excludes.value,t('Excludes'));
      if (rules.some(rule => ruleExtension(rule) === suffix) !== exclude) {
        const updated = exclude ? [...rules, {scope:'all',pattern:patternFor(suffix)}]
          : rules.filter(rule => ruleExtension(rule) !== suffix);
        excludes.value = JSON.stringify(updated, null, 2);
        markDraftChanged();
      }
      syncSuffixControls();
      return true;
    } catch {
      syncSuffixControls();
      return false;
    }
  };

  const addCustomSuffix = () => {
    if (editSuffix(suffixInput.value.trim().replace(/^\./, ''),true)) suffixInput.value = '';
  };
  for (const [suffix, field] of presets) {
    field.addEventListener('change', () => editSuffix(suffix, field.checked));
  }
  suffixAdd.addEventListener('click', addCustomSuffix);
  suffixInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') {event.preventDefault();addCustomSuffix();}
  });
  suffixRemove.addEventListener('click', () => editSuffix(suffixCustom.value,false));
  for (const field of [mode,includes,excludes]) {
    const changed = () => {
      markDraftChanged();
      if (field === excludes) syncSuffixControls();
    };
    field.addEventListener('input', changed);
    field.addEventListener('change', changed);
  }
  syncSuffixControls();

  const submitDraft = command => {
    if (busy) return;
    try {
      const request = {command,mode:mode.value,
        includes:parseArray(includes.value,t('Includes')),excludes:parseArray(excludes.value,t('Excludes')),
        baseVersion,draftRevision,actionId:++actionId};
      activeAction = request.actionId;
      setBusy(true);
      persist();
      vscode.postMessage(request);
    } catch (error) {activeAction=undefined;setBusy(false);status.textContent=error instanceof Error?error.message:String(error);}
  };
  document.getElementById('save-apply').addEventListener('click',()=>submitDraft('saveAndApply'));
  const submitAction = command => {
    if(busy)return;
    activeAction=++actionId;setBusy(true);persist();
    vscode.postMessage({command,actionId:activeAction,draftRevision,baseVersion});
  };

  document.getElementById('save').addEventListener('click', () => {
    try {
      submitDraft('saveRequest');
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : String(error);
    }
  });
  document.getElementById('apply').addEventListener('click', () => submitAction('apply'));
  document.getElementById('retry-recovery').addEventListener('click',()=>{if(!busy)vscode.postMessage({command:'retryRecovery'});});
  document.getElementById('discard-recovery').addEventListener('click',()=>{if(!busy)vscode.postMessage({command:'discardRecovery'});});
  document.getElementById('reload').addEventListener('click', () => vscode.postMessage({ command: 'reload' }));
  document.getElementById('migrate').addEventListener('click', () => vscode.postMessage({ command: 'migrateLegacy' }));
  document.getElementById('complete-migration').addEventListener('click',()=>submitDraft('completeLegacyMigration'));
  document.getElementById('restore').addEventListener('click', () => submitAction('restoreEffective'));
  document.getElementById('discard-draft').addEventListener('click', () => submitAction('discardDraft'));
  document.getElementById('review-conflict').addEventListener('click', () => submitAction('reviewConflict'));
  document.getElementById('dismiss').addEventListener('click', () => vscode.postMessage({ command: 'dismissConsent' }));
  document.getElementById('edit-cache-directories').addEventListener('click', () =>
    vscode.postMessage({ command: 'editCacheDirectories' }));
  document.getElementById('test-btn').addEventListener('click', () => {
    testResult.textContent = t('Testing…');
    vscode.postMessage({ command: 'testPath', testPath: testInput.value.trim() });
  });

  window.addEventListener('message', event => {
    const message = event.data;
    if (message.command === 'storageStatus') {
      renderStorage(message.state, message.busy);
      return;
    }
    if (message.command === 'lockDraft') {
      const ready = !busy && initialized;
      if (ready) {leaseId=message.leaseId;setBusy(true);}
      vscode.postMessage({command:'draftLockAck',leaseId:message.leaseId,ready,dirty,draftRevision,
        snapshot:ready?{mode:mode.value,includes:includes.value,excludes:excludes.value,base:draftBase,baseRoots,baseVersion}:undefined});
    }
    if (message.command === 'unlockDraft' && leaseId === message.leaseId) {
      const update=message.update;
      if (update?.draftRevision === draftRevision) {
        mode.value=update.request.mode;
        includes.value=JSON.stringify(update.request.includes,null,2);
        excludes.value=JSON.stringify(update.request.excludes,null,2);
        dirty=update.dirty;
        baseVersion=update.baseVersion;
        draftBase=update.base;
        baseRoots=update.baseRoots;
        draftRevision++;
      }
      leaseId=undefined;setBusy(false);publishDraft();
    }
    if (message.command === 'scopeProgress') {
      receiveProgress(message.progress);
    }
    if (message.command === 'scopeStatus') {
      receiveProgress(message.operationProgress);
      const cacheNames = message.ignoredCacheDirectories || [];
      document.getElementById('cache-directories').textContent = cacheNames.length
        ? cacheNames.map(name => name + '/').join('  ·  ') : t('No cache defaults enabled');
      currentVersion=message.requestVersion;
      currentRaw=message.rawRequested;
      currentRoots=message.requestRoots;
      lifecycle=message.lifecycle;
      const notice = document.getElementById('pending-scope');
      const pending = message.requested?.ok && message.requested.scopeRevision &&
        message.effective?.kind === 'configured' && message.requested.scopeRevision !== message.effective.scopeRevision;
      notice.hidden = !(pending && message.coverageGaps?.length);
      notice.textContent = notice.hidden ? '' :
        t('Coverage checks are paused. Choose Apply Saved Request to use the saved rules or Restore Effective Configuration to keep the current rules. Check any remaining warnings separately.');
      document.getElementById('lifecycle-status').textContent=lifecycle?.blocker?.reason ||
        (lifecycle?.settingsWritePending?t('A scope settings write is still pending. Wait for it to finish.'):lifecycle?.scopeActionPending?t('A monitoring scope action is in progress. Wait for it to finish.'):lifecycle?.controllerDisposed?t('This Monitoring Scope controller is closed. Reopen it after reloading the window.'):t('No lifecycle blocker.'));
      document.getElementById('migration-status').textContent=message.migration?.reason || '';
      updateLifecycleControls();
      if (!initialized || (!dirty && !busy)) {
        mode.value = message.rawRequested?.mode || 'rules';
        includes.value = JSON.stringify(message.rawRequested?.includes || [], null, 2);
        excludes.value = JSON.stringify(message.rawRequested?.excludes || [], null, 2);
        baseVersion = message.requestVersion;
        draftBase = message.rawRequested;
        baseRoots = message.requestRoots;
        initialized = true;
      }
      syncSuffixControls();
      publishDraft();
      status.textContent = JSON.stringify({
        lifecycle: message.lifecycle,
        operationProgress: operationProgress,
        migration: message.migration,
        requested: message.requested,
        effective: message.effective,
        consented: message.consented,
        dismissed: message.dismissed,
        legacyMigrationComplete: message.legacyMigrationComplete,
        legacyGlobalRules: message.legacyGlobalRules,
        legacyCommittedRules: message.legacyCommittedRules,
        expansionReasons: message.expansionReasons,
        explicitlyExcludedPendingReviews: message.explicitlyExcludedPendingReviews,
        retainedReviewPaths: message.retainedReviewPaths,
        coverageGaps: message.coverageGaps,
        coverageGeneration: message.coverageGeneration,
        policyFingerprint: message.policyFingerprint,
        operationOutcome: message.operationOutcome
      }, null, 2);
    }
    if (message.command === 'draftBaseAccepted' && activeAction===message.actionId && draftRevision===message.draftRevision) {
      baseVersion=message.baseVersion;
      draftBase=currentVersion===baseVersion?currentRaw:undefined;
      baseRoots=currentVersion===baseVersion?currentRoots:undefined;
      draftRevision++;publishDraft();
    }
    if (message.command === 'scopeOperation' && activeAction !== undefined && message.actionId === activeAction) {
      if (message.acceptDraft && message.draftRevision === draftRevision) {dirty=false;}
      activeAction = undefined;
      setBusy(false);
      publishDraft();
      status.textContent = JSON.stringify(message.outcome,null,2);
    }
    if (message.command === 'testResult') {
      testResult.textContent = message.reason || (message.ignored ? t('Ignored') : t('Monitored'));
    }
  });

  vscode.postMessage({ command: 'reload' });
})();
