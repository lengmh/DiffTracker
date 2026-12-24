// Test-only actual Webview iframe/keyboard acceptance. Observe rendered DOM
// through the disposable loopback workbench CDP endpoint; never dispatch a
// synthetic DOM event, inject a review token or call a review command.
function inspectWorkbenchFrame() {
    const frames = [...document.querySelectorAll('iframe.webview.ready')].filter(frame => {
        const box = frame.getBoundingClientRect(), style = getComputedStyle(frame);
        return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' &&
            style.display !== 'none' && box.right > 0 && box.bottom > 0 &&
            box.left < innerWidth && box.top < innerHeight;
    });
    if (frames.length !== 1) { return { count: frames.length }; }
    const frame = frames[0], box = frame.getBoundingClientRect();
    return { count: 1, src: frame.src, x: box.x, y: box.y, width: box.width, height: box.height };
}

function inspectReviewFrame() {
    const frame = document.getElementById('active-frame');
    const doc = frame?.contentDocument;
    const name = doc?.getElementById('filename'), selection = doc?.getElementById('review-selection');
    const container = doc?.getElementById('diff-container');
    if (!name || !selection || !container) { return undefined; }
    const gather = root => [...root.querySelectorAll('.hunk-actions'),
        ...[...root.querySelectorAll('*')].filter(el => el.shadowRoot).flatMap(el => gather(el.shadowRoot))];
    const blocks = [...new Set(gather(container))];
    const frameRect = frame.getBoundingClientRect();
    const point = node => {
        if (!node) { return undefined; }
        const bounds = node.getBoundingClientRect();
        if (!bounds.width || !bounds.height || bounds.top < 0 || bounds.bottom > doc.documentElement.clientHeight ||
            bounds.left < 0 || bounds.right > doc.documentElement.clientWidth) { return undefined; }
        const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
        const hit = doc.elementFromPoint(x, y);
        return hit && (hit === node || node.contains(hit)) ? { x: x + frameRect.x, y: y + frameRect.y } : undefined;
    };
    const unified = doc.getElementById('btn-unified');
    return {
        name: name.textContent, hasFocus: doc.hasFocus(), count: blocks.length,
        selected: blocks.filter(block => block.classList.contains('is-selected')).length,
        selection: selection.hidden ? '' : selection.textContent,
        busy: blocks.some(block => block.classList.contains('is-busy') ||
            block.querySelector('.btn-keep')?.disabled || block.querySelector('.btn-revert')?.disabled),
        unified: !unified?.classList.contains('secondary'),
        filenamePoint: point(name), unifiedPoint: point(unified),
        noChanges: !!container.querySelector('.no-changes'),
        editStatus: doc.getElementById('edit-status')?.textContent
    };
}

function findFrame(tree, sameURL) {
    if (sameURL(tree?.frame?.url)) { return tree.frame; }
    for (const child of tree?.childFrames ?? []) {
        const found = findFrame(child, sameURL);
        if (found) { return found; }
    }
}

/** Connect only to the visible Webview belonging to the already verified
 * workbench. Chromium can expose it as a same-process frame or an OOPIF. */
async function reviewFrameContext(cdp, src) {
    const sameURL = value => typeof value === 'string' && value.split('#')[0] === src.split('#')[0];
    const tree = await cdp.send('Page.getFrameTree');
    const frame = findFrame(tree.frameTree, sameURL);
    if (frame) {
        try {
            const context = await cdp.send('Page.createIsolatedWorld', {
                frameId: frame.id, worldName: 'diffTrackerKeyboardReadOnly'
            });
            return { contextId: context.executionContextId };
        } catch { /* An OOPIF owns its own CDP session. */ }
    }
    const targets = await cdp.send('Target.getTargets');
    const matches = targets.targetInfos.filter(info => info.type === 'iframe' && sameURL(info.url));
    if (matches.length > 1) { throw new Error('Ambiguous Webview frame; refusing a key press'); }
    if (!matches.length) { return undefined; }
    const attached = await cdp.send('Target.attachToTarget', { targetId: matches[0].targetId, flatten: true });
    return { sessionId: attached.sessionId };
}

export async function driveWebviewKeyboardReview(cdp, until, filename, mode = 'review') {
    const evaluate = async (func, context = {}, args = []) => {
        const { sessionId, contextId } = context;
        const response = await cdp.send('Runtime.evaluate', {
            expression: `(${func.toString()})(${args.map(arg=>JSON.stringify(arg)).join(',')})`,
            returnByValue: true, ...(contextId ? { contextId } : {})
        }, sessionId);
        if (response.exceptionDetails) {
            throw new Error('Review DOM observation failed: ' + JSON.stringify(response.exceptionDetails));
        }
        return response.result?.value;
    };
    let context, lastState, outer;
    const inspect = async () => {
        lastState = await evaluate(inspectReviewFrame, context);
        return lastState;
    };
    const observations = [];
    const waitFor = (description, predicate) => until(description, async () => {
        const state = await inspect();
        return state?.name === filename && predicate(state) ? state : undefined;
    });
    const click = async pointName => {
        // Verify the actual neutral filename/Unified control in the inner
        // document, then hit-test its translated point in the workbench.
        const state = await waitFor('visible Webview ' + pointName, s => !!s[pointName]);
        const current = await evaluate(inspectWorkbenchFrame);
        if (current.count !== 1 || current.src !== outer.src) { throw new Error('Review Webview changed before click'); }
        const point = { x: current.x + state[pointName].x, y: current.y + state[pointName].y };
        const hit = await evaluate((x, y, src) => {
            const element = document.elementFromPoint(x, y);
            return element?.tagName === 'IFRAME' && element.src === src;
        }, {}, [point.x, point.y, outer.src]);
        if (!hit) { throw new Error('Webview control is obscured; refusing click'); }
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point,
            button: 'left', buttons: 1, clickCount: 1 });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point,
            button: 'left', buttons: 0, clickCount: 1 });
    };
    const key = async (key, code, windowsVirtualKeyCode, modifiers = 1) => {
        const state = await inspect();
        if (state?.name !== filename || !state.hasFocus) { throw new Error('Review lost keyboard focus before ' + key); }
        for (const type of ['keyDown', 'keyUp']) {
            await cdp.send('Input.dispatchKeyEvent', { type, modifiers, key, code, windowsVirtualKeyCode });
        }
    };
    const next = () => key('ArrowDown', 'ArrowDown', 40);
    const previous = () => key('ArrowUp', 'ArrowUp', 38);
    const keep = () => key('y', 'KeyY', 89);
    const revert = () => key('n', 'KeyN', 78);
    const undo = () => key('z', 'KeyZ', 90, process.platform === 'darwin' ? 4 : 2);
    const selected = async (position, count) => {
        const state = await waitFor(`selected Change ${position} of ${count}`, s =>
            s.count === count && s.hasFocus && !s.busy && s.selected === 1 &&
            s.selection === `Change ${position} of ${count}`);
        observations.push({ count: state.count, selection: state.selection, unified: state.unified });
    };
    try {
        outer = await until('one actual review Webview iframe', async () => {
            const state = await evaluate(inspectWorkbenchFrame);
            return state?.count === 1 ? state : undefined;
        });
        context = await until('the review Webview CDP frame', () => reviewFrameContext(cdp, outer.src));
        if (mode === 'undo') {
            await waitFor('two rendered review blocks', s => s.count === 2 && !s.busy && !s.selected);
            await click('filenamePoint');
            await waitFor('focused Webview', s => s.hasFocus);
            await next(); await selected(1, 2);
            await keep(); await selected(1, 1);
            await undo();
            const keptUndo = await waitFor('Keep undone, two review blocks restored', s =>
                s.count === 2 && s.hasFocus && !s.busy && !s.selected);
            observations.push({ action: 'Undo Keep', count: keptUndo.count, selection: keptUndo.selection });
            await click('unifiedPoint');
            await waitFor('unified review for Revert', s => s.unified && s.hasFocus);
            await next(); await selected(1, 2);
            await revert(); await selected(1, 1);
            await undo();
            const revertedUndo = await waitFor('Revert undone in source buffer', s =>
                s.count === 2 && s.hasFocus && !s.busy && !s.selected &&
                s.editStatus?.includes('Save the file'));
            observations.push({ action: 'Undo Revert', count: revertedUndo.count, selection: revertedUndo.selection,
                editStatus: revertedUndo.editStatus });
            // A second Ctrl+Z cannot undo an older action or the source's
            // independent editor history while this Webview is focused.
            await undo();
            const final = await inspect();
            if (final.count !== 2 || final.selected || final.busy) {
                throw new Error('A second Undo changed the Webview review');
            }
            return { operation: 'webview-keyboard-undo', observations, completed: true };
        }
        await waitFor('three rendered review blocks', s => s.count === 3 && !s.busy && !s.selected);
        await click('filenamePoint');
        await waitFor('focused Webview', s => s.hasFocus);
        // No selected block means Y cannot review anything. The next true key
        // sequence checks both the initial selection and the manual boundaries.
        await keep();
        await next(); await selected(1, 3);
        await next(); await selected(2, 3);
        await next(); await selected(3, 3);
        await next(); await selected(3, 3);
        await previous(); await selected(2, 3);
        await click('unifiedPoint');
        await waitFor('same selection in unified review', s => s.unified && s.selection === 'Change 2 of 3');
        await keep(); await selected(2, 2);
        await revert(); await selected(1, 1);
        await revert();
        await waitFor('all three real reviews completed', s => s.count === 0 && s.noChanges && !s.selected);
        return { operation: 'webview-keyboard-review', observations, completed: true };
    } catch (error) {
        throw new Error('Webview keyboard acceptance: ' + error.message + '\n' +
            JSON.stringify({ outer, lastState, observations }));
    } finally {
        if (context?.sessionId) {
            try { await cdp.send('Target.detachFromTarget', { sessionId: context.sessionId }); }
            catch { /* The disposed workbench is already disconnected. */ }
        }
    }
}
