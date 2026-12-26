import * as fs from 'node:fs';
import * as path from 'node:path';

// The migration inventory is deliberately closed. Never derive a deletion
// list from the contents of the extension's workspace storage directory.
export const storeDirectory = 'review-sessions-v1';
export const fencePrefix = 'Code Diff Tracker review storage has moved to SQLite.\n';
export const storeName = /^store-[0-9a-f-]{36}$/;

/** A switch leaves its original downgrade fence inside the store as well
 * as a copy at the legacy entry point. Use the former only to veto fallback
 * if all top-level controls were lost, never to select a store for repair. */
export function hasSwitchTrace(home: string): boolean {
    return fs.readdirSync(home, { withFileTypes: true }).some(entry => {
        if (!storeName.test(entry.name)) { return false; }
        if (!entry.isDirectory() || entry.isSymbolicLink()) { return true; }
        return fs.readdirSync(path.join(home, entry.name)).some(name => name.startsWith('fence-'));
    });
}

export const names = {
    primary: 'session-state.json',
    temp: 'session-state.tmp.json',
    lastGood: 'session-state.last-good.json',
    archive: 'session-state.archive.json',
    failure: 'session-state.unsaved'
} as const;

export const rollbackFiles = {
    keep: {
        operation: 'Baseline acceptance',
        backup: 'session-state.pre-keep.json',
        intent: 'session-state.keep-in-progress.json'
    },
    restore: {
        operation: 'Archived review',
        backup: 'session-state.pre-restore.json',
        intent: 'session-state.restore-in-progress.json'
    }
} as const;
