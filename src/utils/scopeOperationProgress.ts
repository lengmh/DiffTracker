/** Transient, presentation-only progress. No scope, approval or persistence
 * decision can depend on the observer or on its delivery. */
export type ScopeOperationPhase =
    'validating' | 'waiting-confirmation' | 'saving-settings' |
    'waiting-policy' | 'preflight' | 'draining-events' |
    'preparing-rules' | 'installing-watchers' | 'classifying-reviews' |
    'capturing-baselines' | 'persisting' | 'committing' |
    'checking-coverage' | 'rolling-back';

export interface ScopeProgressUpdate {
    phase: ScopeOperationPhase;
    inspected?: number;
    captured?: number;
}
export type ScopeProgressReporter = (update: ScopeProgressUpdate) => void;
export interface ScopeProgressSnapshot {
    version: number;
    active?: ScopeProgressUpdate & { id: number; elapsedMs: number; phaseElapsedMs: number };
    last?: { id: number; elapsedMs: number; status: string; stages: Array<{phase: ScopeOperationPhase; elapsedMs: number}> };
}

export function notifyScopeProgress(report: ScopeProgressReporter | undefined, update: ScopeProgressUpdate): void {
    try { report?.(update); } catch { /* A UI observer must not affect a transaction. */ }
}

/** One active observer lease. A rejected nested/concurrent operation cannot
 * replace or finish an existing scope operation's progress. */
export class ScopeOperationProgress {
    private version = 0;
    private nextId = 0;
    private active?: {
        id: number; started: number; phaseStarted: number; lastEmitted: number;
        update: ScopeProgressUpdate; stages: Array<{phase: ScopeOperationPhase; elapsedMs: number}>;
    };
    private last?: ScopeProgressSnapshot['last'];

    constructor(private readonly changed: (value: ScopeProgressSnapshot) => void,
        private readonly now: () => number = Date.now) {}

    snapshot(): ScopeProgressSnapshot {
        const time = this.now(), live = this.active;
        return {
            version: this.version,
            active: live ? { ...live.update, id: live.id, elapsedMs: Math.max(0,time-live.started),
                phaseElapsedMs: Math.max(0,time-live.phaseStarted) } : undefined,
            last: this.last ? {...this.last, stages:this.last.stages.map(stage=>({...stage}))} : undefined
        };
    }

    private emit(): void {
        // Observation and presentation are out of the transaction's control.
        try { this.changed(this.snapshot()); } catch { /* disposed view or other observer */ }
    }

    begin(): { report: ScopeProgressReporter; finish: (status: string) => void } | undefined {
        if (this.active) { return undefined; }
        const time = this.now(), id = ++this.nextId;
        const live = { id, started:time, phaseStarted:time, lastEmitted:time,
            update:{phase:'validating' as ScopeOperationPhase}, stages:[] as Array<{phase:ScopeOperationPhase;elapsedMs:number}> };
        this.active = live;
        this.version++;
        this.emit();
        return {
            report: update => {
                if (this.active !== live) { return; }
                const current = this.now();
                const advances = update.phase !== live.update.phase;
                if (advances) {
                    live.stages.push({phase:live.update.phase,elapsedMs:Math.max(0,current-live.phaseStarted)});
                    live.phaseStarted=current;
                }
                live.update={...update};
                this.version++;
                // Phase transitions are immediate; streaming count updates are
                // bounded, with no additional scanning or polling.
                if (advances || current-live.lastEmitted>=250) {
                    live.lastEmitted=current; this.emit();
                }
            },
            finish: status => {
                if (this.active !== live) { return; }
                const current=this.now();
                live.stages.push({phase:live.update.phase,elapsedMs:Math.max(0,current-live.phaseStarted)});
                this.last={id,elapsedMs:Math.max(0,current-live.started),status,stages:live.stages};
                this.active=undefined;
                this.version++;
                this.emit();
            }
        };
    }

    clear(): void {
        if (!this.active) { return; }
        this.active=undefined;
        this.version++;
        this.emit();
    }
}
