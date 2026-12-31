const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');

// Teardown only: a deletion being tested must still be attempted exactly once.
// Retry the whole fixture, not each level of a tree with a busy descendant.
const transientErrors = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EMFILE', 'ENFILE']);

function directoryOptions({ nonWindowsRetries = 0, retryDelay = 200 } = {}) {
    return {
        recursive: true, force: true, retryDelay,
        maxRetries: process.platform === 'win32' ? 0 : nonWindowsRetries
    };
}

function retryDelay(error, retry, options) {
    if (process.platform !== 'win32' || retry > 5 || !transientErrors.has(error?.code)) {
        throw error;
    }
    return retry * options.retryDelay;
}

async function removeFixtureDirectory(directory, settings) {
    const options = directoryOptions(settings);
    for (let retry = 1; ; retry++) {
        try {
            await fs.promises.rm(directory, options);
            return;
        } catch (error) {
            await delay(retryDelay(error, retry, options));
        }
    }
}

function removeFixtureDirectorySync(directory, settings) {
    // On Windows rmSync can fail immediately on a locked child even with
    // maxRetries set. Keep synchronous callers synchronous without spinning.
    const options = directoryOptions(settings);
    for (let retry = 1; ; retry++) {
        try {
            fs.rmSync(directory, options);
            return;
        } catch (error) {
            const ms = retryDelay(error, retry, options);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
        }
    }
}

module.exports = { removeFixtureDirectory, removeFixtureDirectorySync };
