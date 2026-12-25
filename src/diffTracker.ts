import type { MonitoringNoticeIntent } from './monitoringNotifications';
import { notifyScopeProgress, ScopeProgressReporter } from './utils/scopeOperationProgress';
import { localizeReason } from './l10n';
import * as vscode from 'vscode';
import { displayFileName } from './utils/displayPath';
import { TextEditorPolicy } from './utils/textEditorPolicy';
import { ignoredCacheDirectories, isInCacheDirectory } from './utils/cacheDirectories';
import * as Diff from 'diff';
import * as path from 'path';
import * as fs from 'fs';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';
import ignore, { Ignore } from 'ignore';
import { canKeepAcrossGitBranches, compareGitContexts, GitContextSnapshot } from './gitContext';
import { asciiCaseFold, detectLocalPathCaseSensitivity, PathIdentityWorkBudget, resolveRelativePathIdentity, sameExistingDirectoryEntry } from './utils/pathIdentity';
import { cachedExclusionDirectoryCaseSensitivity, CanonicalMonitoringScope, configuredScopeExplicitlyExcludesPath, configuredScopeExplicitlyExcludesSubtree, createLegacyEffectiveScope, detectScopeExpansion, EffectiveMonitoringScope, evaluateConfiguredScope, isHardUnmonitorableRelativePath, parseEffectiveMonitoringScope, validateAndCanonicalizeScope, WorkspaceRootIdentity } from './monitoringScope';

export type ReviewKind = 'text' | 'opaque' | 'unknown';

const UNNAMED_SUPPLEMENTAL_REASON = 'Supplemental watcher returned an unnamed event; observation coverage for the current subtree is unverified.';
const UNNAMED_IMPORTED_REASON = 'Directory watcher returned an unnamed event; observation coverage for the current subtree is unverified.';

export interface ObservationCoverageRecheckResult {
    status: 'rechecked' | 'limited' | 'conflict' | 'failed';
    reason?: string;
}

export interface ScopeOperationObservation {
    readonly activity: {active: boolean};
    settledSettingsPath?:string;
    wasMonitored: (target: string, directory: boolean) => boolean | undefined;
    hadGapTarget: (target: string, kind: 'file' | 'subtree') => boolean;
}

export interface ScopeCoverageTarget {
    path: string;
    kind: 'file' | 'subtree';
    workspaceRoot: string;
}

export type ArchivedGitReviewPreview = {
    status: 'ready';
    token: string;
    archive: {
        workspaceRoots: string[];
        gitContext: GitContextSnapshot;
        textBaselines: number;
        opaqueBaselines: number;
        unknownBaselines: number;
        recoveryRecords: number;
        isRecording: boolean;
    };
} | { status: 'refused' | 'missing' | 'invalid'; reason: string };

export interface ArchivedGitReviewRestoreResult {
    status: 'restored' | 'refused' | 'rolled-back' | 'failed';
    reason?: string;
}

export interface FileDiff {
    largeFileReminder?: { pending: boolean; retainedReview: boolean; currentExists: boolean; currentSize?: number };
    sourceNote?: string;
    filePath: string;
    fileName: string;
    originalContent: string;
    currentContent: string;
    isDeleted: boolean;
    reviewKind: ReviewKind;
    reviewReason?: string;
    unavailableReason?: string;
    baselineExists?: boolean;
    currentExists?: boolean;
    baselineSize?: number;
    currentSize?: number;
    baselineFingerprint?: string;
    currentFingerprint?: string;
    changes: Diff.Change[];
    timestamp: Date;
}

export interface LineChange {
    lineNumber: number;  // 1-based line number in current document
    type: 'added' | 'deleted' | 'modified' | 'unchanged';
    originalLineNumber?: number;  // Original line number for reference
    oldText?: string;  // Original text content (for modified/deleted lines)
    newText?: string;  // New text content (for modified lines)
    anchorLineNumber?: number;  // For deleted lines: the line in current doc where badge should show
    segmentId?: number; // Internal segment id to keep block grouping stable across EOF edge cases
}

export type InlineLineType = 'added' | 'deleted' | 'unchanged';

export interface InlineDiffView {
    content: string;
    lineTypes: InlineLineType[];
}

export interface ChangeBlock {
    blockId: string;
    blockIndex: number;
    startLine: number;
    endLine: number;
    type: 'added' | 'modified' | 'deleted';
    changes: LineChange[];
}

export interface MonitoringLifecycleStatus {
    disposed: boolean;
    sessionEpoch: number;
    recoveryBlocked: boolean;
    recoveryRequiresReload: boolean;
    baselineTransactionActive: boolean;
    baselineScanActive: boolean;
    recoveryRetryActive: boolean;
    recording: boolean;
    baselineState: 'idle' | 'building' | 'ready';
    persistenceIssue?: string;
    persistenceFailed: boolean;
    transactionPhase?: 'durable-preparation' | 'baseline-scan' | 'scope-or-review-update';
    blocker?: {code:'disposed'|'recovery-reload-required'|'recovery-blocked'|'recovery-retry'|'baseline-transaction'|'baseline-scan';reason:string};
}

export interface SavedSessionRecoveryRetryResult {
    status: 'restored' | 'recovered' | 'incomplete' | 'blocked' | 'absent' | 'conflict';
    reason?: string;
}

export interface TrackChangesEvent {
    changedFiles: string[];
    removedFiles: string[];
    fullRefresh: boolean;
    baselineChanged: boolean;
}

interface PendingRemovedLine {
    text: string;
    normalized: string;
    originalLineNumber: number;
}

interface TextLineModel {
    lines: string[];
    hasFinalEol: boolean;
    dominantEol: '\n' | '\r\n' | '\r';
}

interface AutomationSession {
    id: string;
    filePaths: string[];
    allFiles: boolean;
    timeout: NodeJS.Timeout;
}

interface PersistedFileState {
    exists: boolean;
    content: string;
    mode?: number;
}

interface PersistedRevertItem {
    filePath: string;
    baselineRevision: string;
    before: PersistedFileState;
    after: PersistedFileState;
    saveMode: 'disk' | 'buffer';
}

interface PersistedRevertRecord {
    id: string;
    createdAt: string;
    items: PersistedRevertItem[];
}

interface PreparedBatchRevert {
    record: PersistedRevertRecord;
    retainPaths: Set<string>;
}

interface ImportedDirectoryWatch {
    watcher: vscode.Disposable;
    epoch: number;
    identity?: fs.BigIntStats;
    provenAbsent: boolean;
    eventRevision?: number;
}

interface SupplementalDirectoryWatch {
    watcher: vscode.Disposable;
    epoch: number;
    coverageRoot: string;
    identity: fs.BigIntStats;
    // A missing target owns only its reconstruction chain, never ancestor contents.
    observationDirectory?: string;
    eventRevision?: number;
    preparationClaim?: symbol;
    // Transient cause on this exact physical owner; never serialized.
    scopeOperation?: {revision: string; activity: {active: boolean}};
}

interface DirectoryRetirementEvent {
    path: string;
    deleted: boolean;
}

interface ImportedCoverageHandoff {
    bridges: Map<string, ImportedDirectoryWatch>;
    owners: Map<string, SupplementalDirectoryWatch>;
    gaps: Map<string, CoverageGapEvidence | undefined>;
    stillCurrent: (onActivity?: () => void) => boolean;
}

interface DirectoryObservation {
    interruptedHandoffPath?: string;
    onActivity?: () => void;
    confirmQuiet?: () => Promise<void>;
    current: () => boolean;
    settlePreparation: () => Promise<boolean>;
    beginProof: (directory: string) => void;
    budget: { remainingEntries: number };
    created?: boolean;
}

const DEFERRED_RECHECK_REASON = 'The bounded Recheck replay left a deferred observation; original before-images are preserved and this target remains unverified.';
const DIRECTORY_PUBLICATION_REASON = 'Directory publication was interrupted; before-images for unobserved descendants remain unknown. Recheck observation coverage.';

const dormantExcludedDirectoryGapCodes = new Set([
    'directory-scan-coverage-gap', 'directory-runtime-coverage-gap',
    'supplemental-watcher-directory-change-gap', 'supplemental-watcher-target-missing-gap',
    'supplemental-watcher-identity-gap', 'supplemental-watcher-runtime-gap',
    'supplemental-watcher-installation-gap', 'supplemental-watcher-capacity-gap',
    'supplemental-watcher-system-limit-gap', 'supplemental-watcher-preparation-gap',
    'supplemental-watcher-policy-change-gap', 'imported-coverage-restart-required',
    'scope-preparation-event', 'scope-apply-event', 'legacy-directory-sentinel', 'coverage-recheck-incomplete'
]);

interface SupplementalCoveragePlan {
    targets: string[];
    importedTargets?: string[];
    issue?: string;
}

interface SupplementalCoverageInstall {
    desiredRoots: string[];
    successfulRoots: string[];
    acquired: Map<string, SupplementalDirectoryWatch>;
    reconciliationGaps: Map<string, CoverageGapEvidence | undefined>;
}

interface CandidateCapacityGuard {
    // Coarse pre-read bound only. A candidate's durable category is unknown
    // until its current state has been read, so category limits are enforced
    // separately before the baseline is retained.
    remaining: number;
    exemptPaths: ReadonlySet<string>;
    countedCandidates: Set<string>;
}

/** Revision tracking avoids rescanning the unresolved ledger after each
 * scanner-owned write, while still detecting equal-size live replacements. */
class UnresolvedBaselineMap extends Map<string, string> {
    public revision = 0;
    public constructor(entries?: Iterable<readonly [string, string]>) {
        super();
        if (entries) { for (const [key, value] of entries) { super.set(key, value); } }
    }
    public set(key: string, value: string): this {
        if (!this.has(key) || this.get(key) !== value) { this.revision++; }
        return super.set(key, value);
    }
    public delete(key: string): boolean {
        const removed = super.delete(key);
        if (removed) { this.revision++; }
        return removed;
    }
    public clear(): void {
        if (this.size > 0) { this.revision++; }
        super.clear();
    }
}

class IgnoreDiscoveryError extends Error {
    public constructor(public readonly limit: 'entries' | 'bytes' | 'invalidated', message: string) {
        super(message);
    }
}

interface IgnoreDiscoveryBudget {
    // Directory/policy traversal allowance for this discovery phase.
    remainingEntries: number;
    // Identity fallback allowance may be shared across the whole Apply.
    identityBudget: PathIdentityWorkBudget;
    remainingBytes: number;
    seenEntries: Set<string>;
    policyBytes: Map<string, number>;
    stillCurrent: () => boolean;
    onUnreadableDirectory?: (directory: string, error: unknown) => void;
}

interface CandidatePersistenceBudget {
    creationPublications?: Set<RuntimeCreationPublication>;
    creationCurrent?: (ancestor?: string) => boolean;
    creationBatch?: DirectoryCreationBatch;
    remainingBytes: number;
    fileSnapshots: number;
    fileModes: number;
    baselineExistingFiles: number;
    unresolvedBaselineFiles: number;
    opaqueBaselineFiles: number;
    largeFileReminders: number;
    coverageGaps: number;
    failedReason?: string;
    accountedUnresolvedBaselineFiles: Map<string, string>;
    observedUnresolvedBaselineFiles: Map<string, string>;
    observedUnresolvedMap: Map<string, string>;
    observedUnresolvedRevision?: number;
}

interface ImportedDirectoryRollbackState {
    fileSnapshots: Map<string, string>;
    fileModes: Map<string, number>;
    baselineExistingFiles: Set<string>;
    unresolvedBaselineFiles: Map<string, string>;
    opaqueBaselineFiles: Map<string, OpaqueBaselineState>;
    largeFileReminders: Map<string, LargeFileReminderState>;
    trackedChanges: Map<string, FileDiff>;
    lineChanges: Map<string, LineChange[]>;
    inlineViews: Map<string, InlineDiffView>;
    postBaselineUnknownFiles: Set<string>;
    retainedReviewPaths: Set<string>;
    coverageGaps: Map<string, CoverageGapRecord>;
    pendingReconciliation: Set<string>;
    revertHistory: PersistedRevertRecord[];
}

interface BaselineTransaction {
    epoch: number;
    valid?: () => boolean;
    // Scope preparation can reuse the checked affected-review set until its
    // review version changes. Durable barriers always use valid above.
    preparationValid?: () => boolean;
    // Authoritative identity check only at the synchronous durable commit barrier.
    commitValid?: () => boolean;
    observedEvents?: Map<string, StartupEvent>;
    outsideBothScopes?: (uri: vscode.Uri,kind:StartupEvent['kind']) => boolean;
    settledSettingsWrite?: SettledSettingsWrite;
    deferReady?: boolean;
    readyPrepared?: boolean;
    baselineRecovery?: { payload: Uint8Array; digest: string; prepared: boolean };
    durablyCommitted?: boolean;
    suppressedResourcePath?: string;
    rollback: () => void;
    done: Promise<void>;
    finish: () => void;
}

interface SettledSettingsWrite {
    matches: (uri: vscode.Uri, kind: StartupEvent['kind']) => boolean;
    verify: () => boolean;
    ownsCurrent: () => boolean;
}

interface StartupEvent {
    uri: vscode.Uri;
    firstKind: 'change' | 'create' | 'delete';
    kind: 'change' | 'create' | 'delete';
}

type CreationCheck = ((ancestor?: string) => boolean) & { release?: () => void };

interface QueuedExternalEvent {
    uri: vscode.Uri;
    kind: StartupEvent['kind'];
    reconcileDirectory?: boolean;
    revoked?: boolean;
    creationCurrent?: CreationCheck;
}

// A queued create owns its physical witness until it is superseded, discarded
// or transferred to replay. A coalesced change keeps the same witness.
class RestoreEventQueue extends Map<string, QueuedExternalEvent> {
    public set(key: string, event: QueuedExternalEvent): this {
        const previous = this.get(key)?.creationCurrent;
        if (previous !== event.creationCurrent) { previous?.release?.(); }
        return super.set(key, event);
    }

    public delete(key: string): boolean {
        this.get(key)?.creationCurrent?.release?.();
        return super.delete(key);
    }

    public takeForReplay(event: QueuedExternalEvent, reconcileDirectory: boolean): void {
        if (event.kind === 'create' && !reconcileDirectory) { super.delete(event.uri.fsPath); }
        else { this.delete(event.uri.fsPath); }
    }

    public clear(): void {
        for (const event of this.values()) { event.creationCurrent?.release?.(); }
        super.clear();
    }
}

// Live observation provenance only. A restored or opted-out mixed review
// cannot acquire this eligibility merely because its diagnostic looks similar.
interface FreshTextOnlyAdmission {
    current: () => boolean;
    exactCreation: boolean;
    unknown?: UnknownReviewToken;
    deferredAfter?: BaselineTransaction;
}

interface RuntimeCreationPublication {
    filePath: string;
    snapshots: Map<string,string>;
    current: (ancestor?: string) => boolean;
    revoked: boolean;
    committed: boolean;
    batch?: DirectoryCreationBatch;
    preserveUnresolved?: boolean;
    textAdmission?: FreshTextOnlyAdmission;
}

interface DirectoryCreationBatch {
    epoch: number;
    documents: Set<string>;
    root: string;
    prepared: boolean;
    ready: Promise<void>;
    release: () => void;
}

interface LargeFileObservation { exists: boolean; size?: number; }
interface LargeFileReminderState {
    observed: LargeFileObservation;
    acknowledged: LargeFileObservation;
    retainedReview: boolean;
}

interface OpaqueBaselineState {
    reason: string;
    size: number;
    mtime: number;
    fingerprint?: string;
}

interface CoverageGapEvidence {
    targetKind: 'file' | 'subtree';
    reasonCode: string;
    reason: string;
    scopeOperationRevision?: string;
}

interface CoverageGapRecord {
    file?: CoverageGapEvidence;
    subtree?: CoverageGapEvidence;
    /** Before-image provenance for this baseline, independent of watcher health. */
    unprovenDirectoryObservation?: true;
}

interface PersistedCoverageGapRecord extends CoverageGapRecord {
    /** Durable ownership obligation, independent of control/health diagnostics. */
    importedCoverageRequired?: true;
}

export interface SubtreeCoverageDiagnostic {
    targetPath: string;
    reasonCode: string;
    reason: string;
}

type StoppedReviewSnapshot = Omit<FileDiff, 'fileName' | 'originalContent' | 'changes' | 'timestamp'> & { timestamp: number };

interface PersistedTrackerState {
    version: 4 | 5;
    stoppedReviews?: StoppedReviewSnapshot[];
    suppressedResourceBloom?: string;
    /** Parser-only provenance; never copied from JSON or emitted by buildPersistedState. */
    migratedFromV1?: boolean;
    isRecording: boolean;
    baselineState: 'building' | 'ready';
    /** V5 readers without this flag conservatively pause on an uninitialized baseline. */
    baselineStarted?: boolean;
    scanCoverage?: string;
    workspaceRoots: string[];
    effectiveMonitoringScope: EffectiveMonitoringScope;
    retainedReviewPaths: string[];
    coverageGaps: Array<[string, PersistedCoverageGapRecord]>;
    legacyWatchExcludeByRoot: Array<[string, string[]]>;
    fileSnapshots: Array<[string, string]>;
    fileModes: Array<[string, number]>;
    baselineExistingFiles: string[];
    unresolvedBaselineFiles: Array<[string, string]>;
    opaqueBaselineFiles: Array<[string, OpaqueBaselineState]>;
    largeFileReminders: Array<[string, LargeFileReminderState]>;
    revertHistory: PersistedRevertRecord[];
    gitContexts: GitContextSnapshot[];
}

export type RestoreOutcome = 'absent' | 'restored' | 'recovered' | 'incomplete' | 'blocked';

export interface ActionResult {
    status: 'success' | 'failed' | 'conflict' | 'cancelled' | 'needsConfirmation' | 'needsAttention';
    filePath: string;
    reason?: string;
    bufferChanged?: boolean;
    /** Optional non-destructive next step for an incomplete-coverage result. */
    monitoringRecovery?: 'check' | 'manage';
    /** Exact intended successful block result, not a later observed refresh.
     * It is only a navigation receipt, never authorization for a mutation. */
    completedReviewToken?: ReviewToken;
    completedScopeRevision?: string;
    completedRevertRecordId?: string;
    completedKeepUndoId?: number;
    /** True only for a recovery that intentionally leaves an editor buffer dirty. */
    bufferNeedsSave?: boolean;
}

export interface BlockReviewUndoReceipt {
    kind: 'keepBlock' | 'revertBlock';
    token: ReviewToken;
    scopeRevision: string;
    revertRecordId?: string;
    keepUndoId?: number;
}

export interface BatchActionResult {
    results: ActionResult[];
    succeeded: number;
    failed: number;
}

export interface MixedBatchActionResult extends BatchActionResult {
    accepted: number;
    acknowledged: number;
    reverted: number;
    needsConfirmation: number;
    needsAttention: number;
    failures: number;
    conflicts: number;
    cancelled: number;
}

export interface ReviewToken {
    /** Live Git context at review/confirmation time; only text Keep consumes this. */
    keepGitContextSignature?: string;
    filePath: string;
    epoch: number;
    baselineRevision: string;
    currentRevision: string;
}

interface KeptReview {
    id: number;
    review: ReviewToken;
    signature: string;
    scopeRevision: string;
    releasedAtPolicy?: number;
    previous: FileDiff;
    existed: boolean;
    mode: number | undefined;
    acceptedRevision: string;
    acceptedMode: number | undefined;
}

/** The extension retains this object. The Webview receives only the draft text. */
export interface CurrentTextEdit {
    readonly review: ReviewToken;
    readonly document: vscode.TextDocument;
    readonly version: number;
    readonly content: string;
}

type ReviewedEdit = CurrentTextEdit & { next: string; source: 'block' | 'webview' };

export interface OpaqueReviewToken {
    filePath: string;
    epoch: number;
    reviewRevision: string;
    /** Only the explicit selected-file route may use this observed context. */
    gitContextSignature?: string;
}

export interface LargeFileReminderToken { filePath: string; epoch: number; reviewRevision: string; }

export interface UnknownReviewToken {
    filePath: string;
    epoch: number;
    reviewRevision: string;
}

export interface MonitoringScopeApplyResult {
    status: 'applied' | 'failed' | 'conflict' | 'requiresS4';
    reason?: string;
    retainedReviews: number;
    discardedReviews: number;
    releasedBaselines: number;
    capturedBaselines: number;
}

export interface MonitoringScopePreflightDirectorySummary {
    root: string;
    path: string;
    entries: number;
}

export interface MonitoringScopePreflightDiagnostic {
    root: string;
    path: string;
    reason: string;
}

export interface MonitoringScopePreflightResult {
    status: 'ready' | 'conflict' | 'failed';
    scopeRevision: string;
    inspectedEntries: number;
    candidateFiles: number;
    candidateDirectories: number;
    skippedSymlinks: number;
    skippedHardBoundaries: number;
    skippedExplicitExclusions: number;
    truncated: boolean;
    entryLimit: number;
    unreadableDirectoryCount: number;
    unreadableDirectories: MonitoringScopePreflightDiagnostic[];
    largestDirectories: MonitoringScopePreflightDirectorySummary[];
    reason?: string;
}

type CurrentFileState =
    | { kind: 'text'; content: string; mode?: number; readOnly?: boolean }
    | { kind: 'missing' }
    | { kind: 'unavailable'; reason: string; reasonCode?: string; targetKind?: 'file' | 'directory'; size?: number; mtime?: number; fingerprint?: string };

const readRaceReason = 'File changed while being read; refresh before review';
const textFilterReadRaceReason = readRaceReason + ' (text-only recording)';

interface UnsupportedReviewCandidate {
    filePath: string;
    review: FileDiff;
    state: CurrentFileState;
    identity: fs.BigIntStats;
    epoch: number;
}

type CandidateBaselinePlan =
    | { kind: 'text'; content: string; mode?: number; baselineExists: boolean }
    | { kind: 'large'; state: LargeFileReminderState }
    | { kind: 'opaque'; state: Extract<CurrentFileState, { kind: 'unavailable' }> & { size: number; mtime: number } }
    | { kind: 'unresolved'; reason: string };

export class DiffTracker {
    private sessionEpoch = 0;
    private disposed = false;
    private workspaceContextChanged = false;
    private sessionWorkspaceRoots: string[] = [];
    private latestGitContexts = new Map<string, GitContextSnapshot | undefined>();
    private fileActionQueues = new Map<string, Promise<unknown>>();
    private recoveryActionQueue: Promise<void> = Promise.resolve();
    private readonly creationTempRoots = new Set<string>();
    private readonly creationTempExpiryTimers = new Map<string, NodeJS.Timeout>();
    private readonly creationTempGraceMs = 5000;
    private fileModes = new Map<string, number>();
    private baselineTransaction?: BaselineTransaction;
    private restoringEpoch?: number;
    private coverageRecheckEpoch?: number;
    private coverageRecheckOverflow = false;
    private coverageRecheckOverflowRoots = new Set<string>();
    private coverageRecheckSelection?: (filePath:string) => boolean;
    private coverageRecheckSelectedOverflow = false;
    private activeScopeApplications = 0;
    private initialIgnoreEpoch?: number;
    private initialWatchBoundaryMs?: number;
    private initialWatchBoundaryMonotonicNs?: bigint;
    private readonly startupTimestampSafetyMarginMs = 2000;
    private initialIgnoreEvents = new Map<string, StartupEvent>();
    private restoreEvents = new RestoreEventQueue();
    private activeQueuedCreations = new Set<QueuedExternalEvent>();
    private readonly creationDirectoryPins = new Map<string, {fd: number; users: number}>();
    private readonly maxCreationDirectoryPins = 256;
    private restoreDirectoryAttempts = new Map<string, number>();
    private restoreDirectoryBudget?: { remainingEntries: number };
    // Only same-session post-baseline notifications can be resolved by a later
    // create event. Restored or scan-time uncertainty still requires a rebuild.
    private postBaselineUnknownFiles = new Set<string>();
    // A newly observed text-looking resource may be a generator's temporary
    // shell. Do not attach this eligibility to an existing/restored baseline.
    private readonly freshTextOnlyAdmissions = new Map<string, FreshTextOnlyAdmission>();
    // Never serialized: a directory-only observation is not absence proof.
    // Preserve its exact live file identity only so a delayed independent
    // creation of that same stable file can complete the proof.
    private directoryUnknownCandidates = new Map<string, {
        identity: fs.BigIntStats;
        current: () => boolean;
        token: UnknownReviewToken;
        ledger: Map<string,string>;
    }>();

    private readonly _onDidChangeLifecycleState = new vscode.EventEmitter<void>();
    public readonly onDidChangeLifecycleState = this._onDidChangeLifecycleState.event;
    private recoveryRequiresReload = false;
    private savedSessionRetryActive = false;
    private savedSessionRetryTask?: Promise<SavedSessionRecoveryRetryResult>;

    private monitoringNoticeHandler?: (reason: string, preferred: MonitoringNoticeIntent) => void;

    public setMonitoringNoticeHandler(handler: (reason: string, preferred: MonitoringNoticeIntent) => void): void {
        this.monitoringNoticeHandler = handler;
    }

    public notifyMonitoringIssue(reason: string, preferred: MonitoringNoticeIntent = 'manage'): void {
        if (this.monitoringNoticeHandler) {
            try { this.monitoringNoticeHandler(reason, preferred); return; } catch { /* Preserve a usable notification. */ }
        }
        void vscode.window.showWarningMessage(localizeReason(reason));
    }

    public getMonitoringLifecycleStatus(): MonitoringLifecycleStatus {
        const status: MonitoringLifecycleStatus = {
            disposed:this.disposed,sessionEpoch:this.sessionEpoch,recoveryBlocked:this.recoveryBlocked,recoveryRequiresReload:this.recoveryRequiresReload,
            baselineTransactionActive:!!this.baselineTransaction,baselineScanActive:this.baselineBuilding && this.isRecording,
            recoveryRetryActive:this.savedSessionRetryActive,recording:this.isRecording,baselineState:this.getBaselineState(),
            persistenceIssue:this.persistenceIssue,persistenceFailed:this.persistenceFailed,
            transactionPhase:this.baselineTransaction
                ? this.baselineTransaction.baselineRecovery?.prepared ? 'durable-preparation'
                    : this.baselineTransaction.deferReady ? 'baseline-scan' : 'scope-or-review-update'
                : undefined
        };
        if (status.disposed) { status.blocker={code:'disposed',reason:'This tracker instance is closed. Reopen Monitoring Scope after reloading the window.'}; }
        else if (status.recoveryRequiresReload) { status.blocker={code:'recovery-reload-required',reason:'Baseline acceptance was interrupted during durable preparation. Preserve any unsaved scope draft, then reload the window to recover the saved review.'}; }
        else if (status.recoveryRetryActive) { status.blocker={code:'recovery-retry',reason:'Saved review recovery is running and will finish in paused mode. Wait before other scope actions; the requested scope and before-images remain preserved.'}; }
        else if (status.baselineTransactionActive) { status.blocker={code:'baseline-transaction',reason:`A ${status.transactionPhase==='durable-preparation'?'durable baseline preparation':'baseline or scope update'} is in progress. Wait for it to finish before retrying.`}; }
        else if (status.recoveryBlocked) { status.blocker={code:'recovery-blocked',reason:`Saved review recovery is blocked${status.persistenceIssue ? ': '+status.persistenceIssue : '.'} Use Retry Saved Review Recovery in Monitoring Scope. Discarding the saved session is a separate, destructive action.`}; }
        else if (status.baselineScanActive) { status.blocker={code:'baseline-scan',reason:'The recording baseline scan is still building. Wait for the scan to finish before applying monitoring scope.'}; }
        return status;
    }

    private beginBaselineTransaction(rollback: () => void): BaselineTransaction {
        if (this.baselineTransaction) { throw new Error('Baseline transaction already active'); }
        if (this.persistTimer) { clearTimeout(this.persistTimer); this.persistTimer = undefined; }
        let finish!: () => void;
        const done = new Promise<void>(resolve => { finish = resolve; });
        this.baselineTransaction = { epoch: this.sessionEpoch, rollback, done, finish };
        this._onDidChangeLifecycleState.fire();
        return this.baselineTransaction;
    }

    private endBaselineTransaction(transaction: BaselineTransaction, commit: boolean): void {
        if (this.baselineTransaction !== transaction) { return; }
        if (!commit && !transaction.durablyCommitted) { transaction.rollback(); }
        this.baselineTransaction = undefined;
        transaction.finish();
        this._onDidChangeLifecycleState.fire();
    }
    private cancelBaselineForReplacement(): () => void {
        const transaction = this.baselineTransaction;
        if (transaction) { this.endBaselineTransaction(transaction, false); }
        const incomplete = this.baselineBuilding || !this.snapshotInitialized;
        const epoch = this.sessionEpoch;
        return () => {
            // A rejected replacement cannot leave a cancelled scan displaying
            // Building forever, nor pause a newer operation started meanwhile.
            if (!transaction || !this.isCurrentEpoch(epoch) || this.baselineTransaction) { return; }
            if (incomplete) {
                this.snapshotInitialized = false;
                this.scanCoverage = undefined;
            }
            this.stopRecording();
        };
    }
    private mayAdoptLegacyGitContexts = false;
    private gitContextPending = false;

    private recoveryActionRunning = false;

    private queueRecoveryAction<T>(action: () => Promise<T>): Promise<T> {
        const operation = this.recoveryActionQueue.then(async () => {
            // Stopped Git events are silent. Reconcile an existing pause only at
            // the boundary of a new explicit action, before it becomes in-flight.
            // observeGitContext retains all transaction/recovery gates; a write
            // that already observed an incompatible branch must still abort.
            if (!this.isRecording && this.pausedGitRepositories.size > 0) {
                let contexts: GitContextSnapshot[] | undefined;
                try { contexts = this.gitContextProvider?.(); } catch { /* Unverified stays paused. */ }
                for (const context of contexts ?? []) {
                    if (this.pausedGitRepositories.has(context.repoRoot)) { this.observeGitContext(context); }
                }
            }
            this.recoveryActionRunning = true;
            try { return await action(); }
            finally {
                this.recoveryActionRunning = false;
                // A→B→A must not revive a write that already observed B. Only
                // re-enable future actions after the in-flight action has settled.
                this.revalidatePausedGitContexts();
            }
        });
        this.recoveryActionQueue = operation.then(() => undefined, () => undefined);
        return operation;
    }
    private scanUncertainFiles = new Set<string>();
    private activeCreations = new Map<string, { duringScan: boolean; cancelled?: boolean; evidenceCurrent?: () => boolean }>();
    private nextExternalOperationId = 1;
    private activeExternalOperations = new Map<number, { uri: vscode.Uri; kind: 'change' | 'delete' }>();

    private recordBaselineTransactionEvent(uri: vscode.Uri, kind: StartupEvent['kind']): void {
        const transaction = this.baselineTransaction;
        const events = transaction?.observedEvents;
        if (!events) { return; }
        // Only a notification for the already-reconciled, exact settings write
        // may be a duplicate. New bytes, identity, dirty state or other paths
        // retain the ordinary transaction invalidation and replay path.
        if (transaction?.settledSettingsWrite?.matches(uri,kind)) { return; }
        // A strict descendant of an explicit directory exclusion in BOTH the
        // committed and candidate scopes cannot change either review. This is
        // scope classification, not authority over the settings write. The
        // request/configuration and policy guards still run at every barrier.
        if (transaction?.outsideBothScopes?.(uri,kind)) { return; }
        const previous = events.get(uri.fsPath);
        events.set(uri.fsPath, { uri, firstKind: previous?.firstKind ?? kind, kind });
    }

    private beginExternalOperation(uri: vscode.Uri, kind: 'change' | 'delete'): number {
        const id = this.nextExternalOperationId++;
        this.activeExternalOperations.set(id, { uri, kind });
        return id;
    }

    private endExternalOperation(id: number): void {
        this.activeExternalOperations.delete(id);
    }

    private isCurrentEpoch(epoch: number): boolean {
        return !this.disposed && epoch === this.sessionEpoch;
    }

    private advanceEpoch(): number {
        this.setUndoKeep(undefined);
        this.freshTextOnlyAdmissions.clear();
        for (const batch of new Set([...this.runtimeCreationPublications.values()].map(item=>item.batch))) {
            if (batch) { this.retainDirectoryPublicationUncertainty(batch.root); }
        }
        this.invalidateRuntimeCreationPublications(undefined, true);
        if (this.baselineTransaction?.baselineRecovery?.prepared && !this.baselineTransaction.durablyCommitted) {
            // An in-flight intent write may still finish after cancellation. Do
            // not let a new baseline overwrite its recovery source before reload.
            this.recoveryBlocked = true;
            this.recoveryRequiresReload = true;
            this.persistenceIssue = 'Baseline acceptance was interrupted during durable preparation; reload to recover the saved review before starting a new baseline.';
        }
        if (this.baselineTransaction) { this.endBaselineTransaction(this.baselineTransaction, false); }
        this.restoringEpoch = undefined;
        this.initialIgnoreEpoch = undefined;
        this.initialWatchBoundaryMs = undefined;
        this.initialWatchBoundaryMonotonicNs = undefined;
        this.initialIgnoreEvents.clear();
        this.restoreEvents.clear();
        for (const event of this.activeQueuedCreations) { event.creationCurrent?.release?.(); }
        this.activeQueuedCreations.clear();
        this.restoreDirectoryAttempts.clear();
        this.restoreDirectoryBudget = undefined;
        this.postBaselineUnknownFiles.clear();
        this.directoryUnknownCandidates.clear();
        this.mayAdoptLegacyGitContexts = false;
        this.clearExternalChangeTimers();
        this.clearDocumentChangeTimers();
        this.scanUncertainFiles.clear();
        for (const creation of this.activeCreations.values()) { creation.cancelled = true; }
        this.activeCreations.clear();
        for (const job of this.directoryObservations.values()) {
            job.settleSignal?.(false);
            for (const creation of job.creations.values()) { creation.current?.release?.(); }
        }
        this.directoryObservations.clear();
        this.runtimeBaselinePublications.clear();
        this.activeExternalOperations.clear();
        this.pendingImportedDirectoryReconciliation.clear();
        this.importedDirectoryResumePromise = undefined;
        this.workspaceRootCaseSensitivityCache.clear();
        this.activeWriteFiles.clear();
        this.activeReviewedEdit = undefined;
        this.pendingWriteFiles.clear();
        const epoch = ++this.sessionEpoch;
        this._onDidChangeLifecycleState.fire();
        return epoch;
    }

    private revision(content: string, exists: boolean): string {
        return createHash('sha256').update(exists ? 'exists:' : 'missing:').update(content).digest('hex');
    }

    public getReviewToken(filePath: string): ReviewToken | undefined {
        filePath = this.canonicalTrackingPath(filePath);
        if (this.runtimeCreationPublications.has(filePath)) { return undefined; }
        const change = this.trackedChanges.get(filePath);
        const baseline = this.fileSnapshots.get(filePath);
        if (!change || change.largeFileReminder || change.reviewKind !== 'text' || change.unavailableReason || baseline === undefined ||
            !!this.coverageGaps.get(filePath)?.file || this.disposed) { return undefined; }
        return {
            filePath, epoch: this.sessionEpoch,
            baselineRevision: this.revision(baseline, this.baselineExistingFiles.has(filePath)),
            currentRevision: this.revision(change.currentContent, !change.isDeleted),
            ...(this.gitContextProvider && this.getRepositoryOwner(filePath)
                ? { keepGitContextSignature: this.observedKeepGitSignature(filePath) } : {})
        };
    }

    public getReviewTokens(): ReviewToken[] {
        return [...this.trackedChanges.keys()].map(filePath => this.getReviewToken(filePath))
            .filter((token): token is ReviewToken => !!token);
    }

    private opaqueReviewRevision(change: FileDiff): string {
        return createHash('sha256').update(JSON.stringify({
            reviewKind: change.reviewKind,
            baselineExists: change.baselineExists ?? null,
            currentExists: change.currentExists ?? null,
            baselineSize: change.baselineSize ?? null,
            currentSize: change.currentSize ?? null,
            baselineFingerprint: change.baselineFingerprint ?? null,
            currentFingerprint: change.currentFingerprint ?? null,
            reviewReason: change.reviewReason ?? null,
            isDeleted: change.isDeleted
        })).digest('hex');
    }

    public getOpaqueReviewToken(filePath: string): OpaqueReviewToken | undefined {
        filePath = this.canonicalTrackingPath(filePath);
        if (this.runtimeCreationPublications.has(filePath)) { return undefined; }
        const change = this.trackedChanges.get(filePath);
        if (!change || change.largeFileReminder || change.reviewKind !== 'opaque' || change.unavailableReason ||
            !!this.coverageGaps.get(filePath)?.file || this.disposed) { return undefined; }
        return { filePath, epoch: this.sessionEpoch, reviewRevision: this.opaqueReviewRevision(change),
            ...(this.gitContextProvider && this.getRepositoryOwner(filePath)
                ? { gitContextSignature: this.observedKeepGitSignature(filePath) } : {}) };
    }

    public getOpaqueReviewTokens(): OpaqueReviewToken[] {
        return [...this.trackedChanges.keys()].map(filePath => this.getOpaqueReviewToken(filePath))
            .filter((token): token is OpaqueReviewToken => !!token);
    }

    public getUnknownReviewPaths(): string[] {
        return [...this.trackedChanges.values()]
            .filter(change => change.reviewKind === 'unknown')
            .map(change => change.filePath);
    }

    private unknownReviewRevision(change: FileDiff): string {
        // A new tracked-change object always has a new generation, including
        // rapid same-millisecond updates with an unchanged displayed reason.
        let instance = this.unknownReviewInstances.get(change);
        if (instance === undefined) {
            instance = this.nextUnknownReviewInstance++;
            this.unknownReviewInstances.set(change, instance);
        }
        return createHash('sha256').update(JSON.stringify({
            instance,
            reviewKind: change.reviewKind,
            unavailableReason: change.unavailableReason ?? null,
            reviewReason: change.reviewReason ?? null,
            baselineExists: change.baselineExists ?? null,
            currentExists: change.currentExists ?? null,
            currentFingerprint: change.currentFingerprint ?? null,
            currentSize: change.currentSize ?? null,
            isDeleted: change.isDeleted,
            timestamp: change.timestamp
        })).digest('hex');
    }

    public getUnknownReviewToken(filePath: string): UnknownReviewToken | undefined {
        filePath = this.canonicalTrackingPath(filePath);
        if (this.runtimeCreationPublications.has(filePath)) { return undefined; }
        const change = this.trackedChanges.get(filePath);
        if (!change || change.largeFileReminder || change.reviewKind !== 'unknown' || this.disposed) { return undefined; }
        return { filePath, epoch: this.sessionEpoch, reviewRevision: this.unknownReviewRevision(change) };
    }

    public getUnknownReviewTokens(): UnknownReviewToken[] {
        return [...this.trackedChanges.keys()].map(filePath => this.getUnknownReviewToken(filePath))
            .filter((token): token is UnknownReviewToken => !!token);
    }

    private matchesUnknownReview(token: UnknownReviewToken | undefined): token is UnknownReviewToken {
        if (!token || !this.isCurrentEpoch(token.epoch)) { return false; }
        const change = this.trackedChanges.get(token.filePath);
        return !!change && change.reviewKind === 'unknown' &&
            token.reviewRevision === this.unknownReviewRevision(change);
    }

    private matchesOpaqueReview(token: OpaqueReviewToken | undefined): token is OpaqueReviewToken {
        if (!token || !this.isCurrentEpoch(token.epoch)) { return false; }
        const change = this.trackedChanges.get(token.filePath);
        return !!change && change.reviewKind === 'opaque' && !change.unavailableReason &&
            this.opaqueReviewRevision(change) === token.reviewRevision;
    }

    private currentStateMatchesOpaqueReview(change: FileDiff, state: CurrentFileState): boolean {
        if (change.currentExists === false) { return state.kind === 'missing'; }
        if (state.kind === 'text') {
            if (change.currentExists !== true || !change.currentFingerprint) { return false; }
            const fingerprint = createHash('sha256').update(state.content, 'utf8').digest('hex');
            return change.currentFingerprint === fingerprint &&
                (change.currentSize === undefined || change.currentSize === Buffer.byteLength(state.content, 'utf8'));
        }
        if (this.isStableUnsupportedState(state)) {
            return change.currentExists === true && !!change.currentFingerprint && !!state.fingerprint &&
                change.currentFingerprint === state.fingerprint &&
                (change.currentSize === undefined || change.currentSize === state.size);
        }
        return false;
    }

    private async verifyOpaqueReview(token: OpaqueReviewToken | undefined): Promise<CurrentFileState | undefined> {
        if (!this.matchesOpaqueReview(token)) { return undefined; }
        const state = await this.readCurrentFileState(token.filePath);
        if (!this.matchesOpaqueReview(token)) { return undefined; }
        const change = this.trackedChanges.get(token.filePath);
        return change && this.currentStateMatchesOpaqueReview(change, state) ? state : undefined;
    }

    private queueOpaqueFileAction(
        filePath: string,
        token: OpaqueReviewToken | undefined,
        action: (review: OpaqueReviewToken, state: CurrentFileState) => Promise<ActionResult>
    ): Promise<ActionResult> {
        const previous = this.fileActionQueues.get(filePath) ?? Promise.resolve();
        const task = previous.catch(() => undefined).then(async () => {
            const state = token?.filePath === filePath ? await this.verifyOpaqueReview(token) : undefined;
            if (!token || token.filePath !== filePath || !state) {
                const reason = this.hasDirtyDocument(filePath)
                    ? 'Save or discard editor changes before acknowledging this read-only review'
                    : !this.isRecording
                        ? 'The working file differs from the stopped review. The captured review is unchanged; reconcile the file or explicitly start a new baseline.'
                        : 'Read-only review is stale or unavailable; refresh and review again';
                if (token && this.isCurrentEpoch(token.epoch)) { await this.refreshRejectedReview(filePath); }
                return this.actionResult(filePath, 'conflict', reason);
            }
            return action(token, state);
        });
        this.fileActionQueues.set(filePath, task);
        void task.finally(() => {
            if (this.fileActionQueues.get(filePath) === task) { this.fileActionQueues.delete(filePath); }
        }).catch(() => undefined);
        return task;
    }

    private matchesReview(token: ReviewToken | undefined): token is ReviewToken {
        if (!token || !this.isCurrentEpoch(token.epoch)) { return false; }
        const current = this.getReviewToken(token.filePath);
        return !!current && current.baselineRevision === token.baselineRevision && current.currentRevision === token.currentRevision;
    }

    private async verifyReview(token: ReviewToken | undefined): Promise<boolean> {
        if (!this.matchesReview(token)) { return false; }
        if (this.trackedChanges.get(token.filePath)?.unavailableReason) { return false; }
        const state = await this.readCurrentFileState(token.filePath);
        if (!this.matchesReview(token) || state.kind === 'unavailable') { return false; }
        const doc = vscode.workspace.textDocuments.find(value => value.uri.scheme === 'file' && this.canonicalTrackingPath(value.uri.fsPath) === token.filePath);
        if (state.kind === 'text' && doc && this.revision(doc.getText(), true) !== token.currentRevision) { return false; }
        return this.revision(state.kind === 'text' ? state.content : '', state.kind === 'text') === token.currentRevision;
    }

    private queueFileAction(filePath: string, token: ReviewToken | undefined,
        action: (review: ReviewToken) => Promise<ActionResult>): Promise<ActionResult> {
        const previous = this.fileActionQueues.get(filePath) ?? Promise.resolve();
        const task = previous.catch(() => undefined).then(async () => {
            if (!token || token.filePath !== filePath || !await this.verifyReview(token)) {
                const dirty = vscode.workspace.textDocuments.some(document =>
                    document.uri.scheme === 'file' && this.canonicalTrackingPath(document.uri.fsPath) === filePath && document.isDirty
                );
                const reason = dirty
                    ? 'Save the file before Keep or Revert so the reviewed content matches disk'
                    : this.trackedChanges.get(filePath)?.unavailableReason
                        ?? (!this.isRecording
                            ? 'The working file differs from the stopped review. The captured review is unchanged; reconcile the file or explicitly start a new baseline.'
                            : 'Review is stale or unavailable; refresh and review again');
                if (token && this.isCurrentEpoch(token.epoch)) { await this.refreshRejectedReview(filePath); }
                return this.actionResult(filePath, 'conflict', reason);
            }
            return action(token);
        });
        this.fileActionQueues.set(filePath, task);
        void task.finally(() => {
            if (this.fileActionQueues.get(filePath) === task) { this.fileActionQueues.delete(filePath); }
        }).catch(() => undefined);
        return task;
    }
    private async refreshRejectedReview(filePath: string): Promise<void> {
        // Rejection must not turn a stopped review into a fresh capture. The
        // action reports the stale disk/buffer state while its snapshot stays
        // available for inspection until an explicit new baseline is started.
        if (!this.isRecording) { return; }
        const document = vscode.workspace.textDocuments.find(value =>
            value.uri.scheme === 'file' && this.canonicalTrackingPath(value.uri.fsPath) === filePath
        );
        if (document?.isDirty) {
            this.processDocumentChange(document);
            return;
        }
        await this.readFileAndUpdate(filePath, vscode.Uri.file(filePath));
    }

    private isRecording = false;
    private pendingWriteFiles = new Set<string>();
    private activeWriteFiles = new Set<string>();
    private activeReviewedEdit?: ReviewedEdit;
    private fileSnapshots = new Map<string, string>();
    private baselineExistingFiles = new Set<string>();
    private unresolvedBaselineFiles: Map<string, string> = new UnresolvedBaselineMap();
    // Fixed-size conservative membership: no content or per-file persistent records.
    // False positives require explicit baseline reset; false absence is never inferred.
    private suppressedResourceBloom = Buffer.alloc(2048);
    private readonly textEditors = new TextEditorPolicy(pattern => this.expandSimpleBraceGlob(pattern));

    private opaqueBaselineFiles = new Map<string, OpaqueBaselineState>();
    private largeFileReminders = new Map<string, LargeFileReminderState>();
    private readonly maxFullContentBytes = 64 * 1024 * 1024;
    private readonly largeReminderInstances = new WeakMap<LargeFileReminderState, number>();
    private nextLargeReminderInstance = 1;
    private trackedChanges = new Map<string, FileDiff>();
    // A file can produce two Unknown reviews within one millisecond. A local
    // instance sequence keeps their review tokens distinct without invalidating
    // other files' tokens or persisting transient UI identities.
    private readonly unknownReviewInstances = new WeakMap<FileDiff, number>();
    private nextUnknownReviewInstance = 1;
    private trackedChangesVersion = 0;
    private trackedChangesCacheVersion = -1;
    private trackedChangesCache: FileDiff[] = [];
    private lineChanges = new Map<string, LineChange[]>();
    private lineChangesVersionByFile = new Map<string, number>();
    private changeBlocksCache = new Map<string, { version: number; blocks: ChangeBlock[] }>();
    private inlineViews = new Map<string, InlineDiffView>();
    private disposables: vscode.Disposable[] = [];
    private fileWatchers: vscode.FileSystemWatcher[] = [];
    private importedDirectoryWatchers = new Map<string, ImportedDirectoryWatch>();
    private supplementalDirectoryWatchers = new Map<string, SupplementalDirectoryWatch>();
    private supplementalIdentityTimer?: NodeJS.Timeout;
    private supplementalIdentitySweepRunning = false;
    private missingDirectoryRetirement?: {epoch:number; targets:string[]; dirty:Map<string,DirectoryRetirementEvent>;
        createdFiles:Set<string>; overflow:boolean};
    private missingDirectoryRetirementQueue: Promise<readonly DirectoryRetirementEvent[]> = Promise.resolve([]);
    private supplementalCoverageRoots = new Set<string>();
    // Historical kind only; never coverage proof or child absence provenance.
    private excludedDirectoryKinds = new Map<string, {epoch:number; workspaceRoot:string; parent:fs.BigIntStats}>();
    private directoryObservations = new Map<string, {
        directory: string; workspaceRoot: string; dirty: boolean; done: Promise<void>;
        settleSignal?: (repeat: boolean) => void;
        creations: Map<string, {identity:fs.BigIntStats;current?:CreationCheck}>; active: () => boolean; current: () => boolean;
    }>();
    private runtimeBaselinePublications = new Set<Promise<boolean>>();
    private runtimeCreationPublications = new Map<string, RuntimeCreationPublication>();
    private directoryCreationBatches = new Set<DirectoryCreationBatch>();
    private directoryDocumentRevision = 0;
    private settledScopeSettings = new WeakMap<ScopeOperationObservation,SettledSettingsWrite>();
    // Persisted as restart uncertainty, never as proof that an OS handle lives.
    private importedCoverageObligations = new Set<string>();
    private readonly importedCoverageRestartCode = 'imported-coverage-restart-required';
    private readonly importedCoverageRestartReason =
        'Imported-directory observation must be independently restored and reconciled before this subtree is trusted.';
    private pendingImportedDirectoryReconciliation = new Set<string>();
    private importedDirectoryResumePromise?: Promise<void>;
    private ignoreMatchers = new Map<string, Ignore>();
    private ignoreRefreshVersion = 0;
    private publishedIgnoreVersion?: number;
    private ignoreRefreshPromise: Promise<void> = Promise.resolve();
    private ignoreFingerprint?: string;
    private ignorePolicyRevision = 0;
    private scanCoverage?: string;
    private effectiveMonitoringScope: EffectiveMonitoringScope;
    // Scope preparation temporarily stages matcher/baseline state. Public
    // status and live coverage callbacks must still see the committed scope.
    private committedScopeDuringApply?: EffectiveMonitoringScope;
    private readonly canonicalTrackingPaths = new Map<string, string>();
    private readonly workspaceRootCaseSensitivityCache = new Map<string, boolean>();
    private readonly rootIdentityUnavailableReason = 'Workspace root identity is unverified; prior review is preserved until identity and current state can be reconciled';
    private pendingMonitoringScope?: CanonicalMonitoringScope;
    private pendingScopeSuspendedPaths = new Set<string>();
    private retainedReviewPaths = new Set<string>();
    private coverageGaps = new Map<string, CoverageGapRecord>();
    // Resource-scoped legacy watchExclude policy that was actually committed
    // before a structured S3 request started replacing Workspace settings.
    // This is policy evidence, not user consent: it protects the old effective
    // scope until configured publication succeeds atomically.
    private committedLegacyWatchExcludeByRoot = new Map<string, string[]>();
    private coverageGeneration = 0;
    // Lightweight invalidation token for files.watcherExclude. Scope Apply
    // performs the expensive filesystem-aware coverage qualification once;
    // later transaction checks compare this token instead of re-running
    // identity discovery and consuming the operation budget repeatedly.
    private watcherCoverageRevision = 0;
    private ignoreResultCache = new Map<string, boolean>();
    private readonly ignoreResultCacheMaxEntries = 5000;
    private externalWatcherEnabled = false;
    private snapshotInitialized = false;
    private baselineBuilding = false;
    // Stop clears baselineBuilding even when no file has been captured yet.
    private baselineStarted = false;
    private pendingExternalChanges = new Set<string>();
    private externalChangeTimers = new Map<string, NodeJS.Timeout>();
    private readonly pendingSnapshotReads = new Map<string, symbol>();
    private documentChangeTimers = new Map<string, NodeJS.Timeout>();
    private scopeApplyPreflight = false;
    private watcherSuppressionTimers = new Map<string, NodeJS.Timeout>();
    private automationSessions = new Map<string, AutomationSession>();
    private automationFileRefCounts = new Map<string, number>();
    private automationGlobalRefCount = 0;
    private nextAutomationSessionId = 1;
    private persistTimer: NodeJS.Timeout | undefined;
    private persistStateWriteQueue: Promise<boolean> = Promise.resolve(true);
    private readonly persistDebounceMs = 300;
    private readonly persistedStateFileName = 'session-state.json';
    private readonly persistedStateTempFileName = 'session-state.tmp.json';
    private readonly persistedStateBackupFileName = 'session-state.last-good.json';
    private readonly persistedStateArchiveFileName = 'session-state.archive.json';
    private readonly preKeepFileName = 'session-state.pre-keep.json';
    private readonly keepIntentFileName = 'session-state.keep-in-progress.json';
    private readonly preRestoreFileName = 'session-state.pre-restore.json';
    private readonly archiveRestoreIntentFileName = 'session-state.restore-in-progress.json';
    // Nested restore discovery may request a durability barrier. During staging
    // those requests belong to the enclosing transaction's final publication.
    private archiveRestoreStaging = false;
    private archiveRestoreTask?: Promise<ArchivedGitReviewRestoreResult>;
    private archiveRestoreFrozenReview?: { epoch: number; paths: Set<string> };
    private archiveRestoreStopRequested = false;
    private archiveRestoreFinalizingEpoch?: number;
    // Only live policy events invalidate restore; replay-owned directory scans
    // also refresh matchers and must not count as external policy changes.
    private archiveRestorePolicyChanged = false;
    private readonly maxPersistedSnapshots = 10000;
    private readonly maxPersistedBytes = 50 * 1024 * 1024;
    // Preflight is advisory discovery, not a project-size rejection threshold.
    // Hitting this bound returns a truncated lower-fidelity estimate rather than
    // publishing a partial scope or silently dropping resources.
    private readonly maxScopePreflightEntries = 10000;
    // Identity proof has its own operation-wide hard bound when it is not
    // deliberately sharing a scope traversal allowance (for example repository
    // rebuild and watcher-coverage qualification).
    private readonly maxPathIdentityPreparationEntries = 10000;
    private readonly maxScopePreflightDiagnostics = 20;
    private readonly maxScopePreflightDirectorySummaries = 10;
    private readonly maxRevertHistory = 10;
    private nextRevertRecordId = 1;
    private revertHistory: PersistedRevertRecord[] = [];
    private activeKeep?: ReviewToken;
    private lastKeep?: KeptReview;
    private nextKeepUndoId = 1;
    private readonly undoKeepChanged = new vscode.EventEmitter<string | undefined>();
    public readonly onDidChangeUndoKeep = this.undoKeepChanged.event;
    private readonly preparedHistory = new Map<PersistedRevertRecord, PersistedRevertRecord[]>();
    private recoveryBlocked = false;
    private persistenceIssue: string | undefined;
    private persistenceFailed = false;
    private baselineCompletionVersion = 0;
    private readonly persistenceFailureFileName = 'session-state.unsaved';
    private baselineGitContexts = new Map<string, GitContextSnapshot>();
    private pausedGitRepositories = new Map<string, string>();
    private readonly _onDidChangeRecordingState = new vscode.EventEmitter<boolean>();
    private readonly _onDidTrackChanges = new vscode.EventEmitter<TrackChangesEvent>();
    private readonly _onDidChangeBaselineState = new vscode.EventEmitter<'idle' | 'building' | 'ready'>();

    public readonly onDidChangeRecordingState = this._onDidChangeRecordingState.event;
    public readonly onDidTrackChanges = this._onDidTrackChanges.event;
    public readonly onDidChangeBaselineState = this._onDidChangeBaselineState.event;

    constructor(private readonly storageUri?: vscode.Uri) {
        if (vscode.extensions?.onDidChange) {
            this.disposables.push(vscode.extensions.onDidChange(() => this.textEditors.invalidate()));
        }
        this.sessionWorkspaceRoots = this.getWorkspaceRoots();
        this.effectiveMonitoringScope = this.createLegacyEffectiveScopeForRoots(this.sessionWorkspaceRoots);
        this.disposables.push(
            vscode.workspace.onDidChangeTextDocument(this.onDocumentChanged, this)
        );

        this.disposables.push(
            vscode.workspace.onDidOpenTextDocument(this.onDocumentOpened, this)
        );

        this.disposables.push(
            vscode.workspace.onWillSaveTextDocument(this.onWillSaveDocument, this)
        );

        this.disposables.push(
            vscode.workspace.onDidSaveTextDocument(this.onDidSaveDocument, this)
        );

        this.disposables.push(
            vscode.workspace.onDidCreateFiles(event => {
                for (const uri of event.files) {
                    if (this.deferArchiveRestoreEvent(uri, 'create')) { continue; }
                    if (this.restoringEpoch === this.sessionEpoch && this.isRecording && this.externalWatcherEnabled) {
                        this.dispatchExternalEvent(uri,'create',this.sessionEpoch);
                    }
                    else { void this.onExternalFileCreatedEvent(uri); }
                }
            })
        );

        if (vscode.workspace.onDidChangeWorkspaceFolders) {
            this.disposables.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
                // Root membership changes invalidate all issued actions. Preserve review
                // data, but require an explicit start/reset before establishing new roots.
                this.stopRecording();
                this.workspaceContextChanged = true;
                this.notifyMonitoringIssue('Code Diff Tracker: Workspace folders changed. Review paused; establish a new baseline explicitly.');
            }));
        }

        this.disposables.push(
            vscode.workspace.onDidChangeConfiguration(e => {
                if (e.affectsConfiguration('workbench.editorAssociations') || e.affectsConfiguration('files.readonlyInclude') ||
                    e.affectsConfiguration('files.readonlyExclude')) { this.textEditors.invalidate(); }
                if (e.affectsConfiguration('diffTracker.onlyRecordReviewableText')) {
                    // Changing policy must not retroactively classify old reviews.
                    this.freshTextOnlyAdmissions.clear();
                }
                if (e.affectsConfiguration('diffTracker.enableSourceTracking')) {
                    // Presentation only: retain reviews, baselines, Undo and
                    // the sessions used by archive-restore concurrency guards.
                    this.emitTrackChangesEvent({fullRefresh:true});
                }
                const automationPolicyChanged =
                    e.affectsConfiguration('diffTracker.onlyTrackAutomatedChanges') ||
                    e.affectsConfiguration('diffTracker.onlyTrackVSCodeChanges');
                const legacyWatchPolicyChanged = e.affectsConfiguration('diffTracker.watchExclude');
                const watcherCoverageChanged = e.affectsConfiguration('files.watcherExclude');
                const ordinaryExcludeChanged =
                    e.affectsConfiguration('search.exclude') ||
                    e.affectsConfiguration('files.exclude') ||
                    (this.effectiveMonitoringScope.kind === 'configured' && this.effectiveMonitoringScope.mode === 'rules' &&
                        e.affectsConfiguration('diffTracker.ignoredCacheDirectories'));
                if (automationPolicyChanged || legacyWatchPolicyChanged ||
                    watcherCoverageChanged || ordinaryExcludeChanged) {
                    if (this.archiveRestoreTask) { this.archiveRestorePolicyChanged = true; }
                    if (watcherCoverageChanged) {
                        this.watcherCoverageRevision++;
                        this.invalidateConfiguredScopeForWatcherCoverage();
                    }
                    const coverageRelevantChange =
                        automationPolicyChanged ||
                        legacyWatchPolicyChanged ||
                        watcherCoverageChanged ||
                        (this.ordinaryIgnorePolicyAffectsCoverage() && ordinaryExcludeChanged);
                    if (coverageRelevantChange) {
                        this.scanCoverage = undefined;
                        this.schedulePersistState();
                    }
                    this.refreshIgnoreMatchersAfterLivePolicyChange();
                }
            })
        );
    }

    public async restorePersistedState(): Promise<RestoreOutcome> {
        const epoch = this.advanceEpoch();
        this.restoringEpoch = epoch;
        try {
            const keepInterrupted = await this.readBaselineAcceptanceIntent();
            const archiveInterrupted = await this.readArchiveRestoreIntent();
            if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
            if (keepInterrupted.kind !== 'absent' && archiveInterrupted.kind !== 'absent') {
                this.recoveryBlocked = true;
                this.persistenceIssue = 'Multiple interrupted baseline operations require preserving extension storage before recovery.';
                return 'blocked';
            }
            if (keepInterrupted.kind === 'absent') { this.cleanupResolvedBaselineBackup(); }
            const recoveringKeep = keepInterrupted.kind !== 'absent';
            const interrupted = recoveringKeep ? keepInterrupted : archiveInterrupted;
            if (interrupted.kind === 'invalid') {
                this.recoveryBlocked = true;
                this.persistenceIssue = interrupted.reason;
                return 'blocked';
            }
            if (interrupted.kind === 'valid') {
                const outcome = await this.reconcilePersistedState(epoch, interrupted.state);
                if ((outcome !== 'restored' && outcome !== 'incomplete') || !this.isCurrentEpoch(epoch)) { return 'blocked'; }
                const recoverySaved = await this.flushPendingPersistence();
                if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
                if (!recoverySaved) {
                    this.recoveryBlocked = true;
                    return 'blocked';
                }
                await this.deletePersistedFile(this.getPersistedStateUri(recoveringKeep ? this.keepIntentFileName : this.archiveRestoreIntentFileName)!);
                if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
                if (recoveringKeep) { this.cleanupResolvedBaselineBackup(); }
                // Intent cleanup and its preceding save can receive more real
                // notifications after the inner reconciliation completed. Drain
                // and save them before returning a projection that retry freezes.
                while (this.restoreEvents.size > 0) {
                    if (!await this.drainRestoreEvents(epoch)) { return 'blocked'; }
                    const eventsSaved = await this.flushPendingPersistence();
                    if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
                    if (!eventsSaved) {
                        this.recoveryBlocked = true;
                        return 'blocked';
                    }
                }
                if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
                this.persistenceIssue = recoveringKeep
                    ? 'An interrupted baseline acceptance was rolled back to its saved before-images; review remains pending.'
                    : 'An interrupted archived review restore was rolled back to the pre-restore session. The original archive is unchanged.';
                return outcome === 'incomplete' ? 'incomplete' : 'recovered';
            }
            return await this.restorePersistedStateForEpoch(epoch);
        } catch {
            if (this.isCurrentEpoch(epoch)) {
                this.recoveryBlocked = true;
                this.isRecording = false;
                this.disposeFileWatchers();
                this.persistenceIssue = 'Restoration reconciliation failed; persisted review is preserved.';
            }
            return 'blocked';
        } finally {
            if (epoch === this.sessionEpoch) {
                this.restoringEpoch = undefined;
                this.restoreEvents.clear();
                this.restoreDirectoryAttempts.clear();
                this.restoreDirectoryBudget = undefined;
            }
            this._onDidChangeLifecycleState.fire();
        }
    }

    private async restorePersistedStateForEpoch(epoch: number): Promise<RestoreOutcome> {
        const failureUri = this.getPersistedStateUri(this.persistenceFailureFileName);
        if (failureUri) {
            try {
                await vscode.workspace.fs.stat(failureUri);
                if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
                this.recoveryBlocked = true;
                this.isRecording = false;
                this.persistenceIssue = 'The previous session could not be saved completely; preserve it before rebuilding.';
                return 'blocked';
            } catch (error) {
                if (!this.isFileNotFound(error)) {
                    this.recoveryBlocked = true;
                    this.persistenceIssue = 'Cannot verify whether the previous session was saved completely.';
                    return 'blocked';
                }
            }
        }
        const loaded = await this.loadPersistedStateWithRecovery();
        if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
        if (loaded.kind === 'absent') {
            return 'absent';
        }
        if (loaded.kind === 'blocked') {
            this.recoveryBlocked = true;
            this.persistenceIssue = loaded.reason;
            this.isRecording = false;
            this.baselineBuilding = false;
            this.snapshotInitialized = false;
            return 'blocked';
        }
        return this.reconcilePersistedState(epoch, loaded.state, loaded.kind === 'recovered');
    }

    private async reconcilePersistedState(
        epoch: number, state: PersistedTrackerState, recovered = false, failOnActivity = false, existingReviewOnly = false
    ): Promise<RestoreOutcome> {
        if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
        this.mayAdoptLegacyGitContexts = state.migratedFromV1 === true;
        this.scanCoverage = state.scanCoverage;
        this.recoveryBlocked = false;
        this.persistenceIssue = recovered
            ? 'Recovered the last-good Code Diff Tracker session because the primary state was unreadable.'
            : undefined;

        this.clearExternalChangeTimers();
        this.clearDocumentChangeTimers();
        this.clearWatcherSuppressionTimers();
        this.clearAutomationSessions();
        this.disposeFileWatchers();

        const currentRoots = this.getWorkspaceRoots();
        const currentRootIdentities = this.currentWorkspaceRootIdentities();
        this.sessionWorkspaceRoots = [...state.workspaceRoots];
        const rootsMatch = this.sameStringSet(state.workspaceRoots, currentRoots);
        const scopeRootsMatch = this.sameWorkspaceRootIdentities(
            state.effectiveMonitoringScope.roots,
            currentRootIdentities
        );
        this.effectiveMonitoringScope = state.effectiveMonitoringScope;
        this.importedCoverageObligations = new Set(state.coverageGaps
            .filter(([, record]) => record.importedCoverageRequired === true ||
                record.subtree?.reasonCode === this.importedCoverageRestartCode)
            .map(([root]) => root));
        // Planning must see old missing-root records before reinstalling any
        // runtime owner; serialized flags remain independent of diagnostics.
        this.coverageGaps = new Map(state.coverageGaps.map(([root, record]) =>
            [root, { file: record.file, subtree: record.subtree,
                ...(record.unprovenDirectoryObservation ? {unprovenDirectoryObservation:true as const} : {}) }]));
        const configuredScopeNeedsReconciliation = state.effectiveMonitoringScope.kind === 'configured'
            ? (() => {
                const live = validateAndCanonicalizeScope({
                    mode: state.effectiveMonitoringScope.mode,
                    includes: state.effectiveMonitoringScope.includes,
                    excludes: state.effectiveMonitoringScope.excludes
                }, currentRootIdentities);
                return !live.ok || !live.scope ||
                    live.scope.scopeRevision !== state.effectiveMonitoringScope.scopeRevision;
            })()
            : false;
        const restoreSupplementalPlan = state.effectiveMonitoringScope.kind === 'configured'
            ? this.configuredSupplementalCoveragePlan(state.effectiveMonitoringScope)
            : undefined;
        const watcherCoverageNeedsS4 = restoreSupplementalPlan?.issue;
        const missingStoppedReview = !state.isRecording && state.stoppedReviews === undefined && !failOnActivity &&
            (state.fileSnapshots.length > 0 || state.opaqueBaselineFiles.length > 0 || state.unresolvedBaselineFiles.length > 0 ||
                state.largeFileReminders.some(([, reminder]) => reminder.retainedReview ||
                    !this.sameLargeObservation(reminder.observed, reminder.acknowledged)));
        const idle = this.isUnstartedConfiguredScope(state);
        const partialScan = state.baselineState === 'building' && !idle;
        const incomplete = missingStoppedReview || partialScan || !rootsMatch || !scopeRootsMatch ||
            configuredScopeNeedsReconciliation || !!watcherCoverageNeedsS4;
        // Activation installs requested exclusions before loading the session.
        // Once the validated saved scope matches, it is no longer a pending
        // change. Directory events must be replayable before activation returns.
        if (!incomplete && state.effectiveMonitoringScope.kind === 'configured' &&
            this.pendingMonitoringScope?.scopeRevision === state.effectiveMonitoringScope.scopeRevision) {
            this.pendingMonitoringScope = undefined;
        }
        // Older versions could persist an active session with no folders.
        // Restoration bypasses Start, so enforce the same idle boundary here.
        this.isRecording = !incomplete && currentRoots.length > 0 && state.isRecording;
        // An explicit archive restore promises a current-filesystem review even
        // when the saved session was stopped. Observe just this transaction;
        // never change its recording intent or emit a recording-start event.
        const observeForReconciliation = this.isRecording || (failOnActivity && !incomplete);
        this.retainedReviewPaths = new Set(state.retainedReviewPaths);
        this.restorePendingScopeSuspendedPathsFromCoverageGaps();
        this.committedLegacyWatchExcludeByRoot = new Map(
            state.legacyWatchExcludeByRoot.map(([rootUri, patterns]) => [rootUri, [...patterns]])
        );
        if (state.suppressedResourceBloom) {
            const saved = Buffer.from(state.suppressedResourceBloom, 'hex');
            for (let i = 0; i < saved.length; i++) { this.suppressedResourceBloom[i] |= saved[i]; }
        }
        this.fileSnapshots = new Map(state.fileSnapshots);
        this.fileModes = new Map(state.fileModes);
        this.baselineExistingFiles = new Set(state.baselineExistingFiles);
        this.unresolvedBaselineFiles = new UnresolvedBaselineMap(state.unresolvedBaselineFiles);
        this.opaqueBaselineFiles = new Map(state.opaqueBaselineFiles);
        this.largeFileReminders = new Map(state.largeFileReminders);
        this.canonicalTrackingPaths.clear();
        for (const filePath of new Set([
            ...this.fileSnapshots.keys(), ...this.unresolvedBaselineFiles.keys(), ...this.opaqueBaselineFiles.keys(), ...this.largeFileReminders.keys()
        ])) { this.canonicalTrackingPath(filePath, true); }
        this.revertHistory = state.revertHistory.slice(-this.maxRevertHistory);
        this.baselineGitContexts = new Map(state.gitContexts.map(context => [context.repoRoot, context]));
        this.pausedGitRepositories.clear();
        this.clearTrackedChanges();
        this.lineChanges.clear();
        this.resetChangeBlocksCaches();
        this.inlineViews.clear();
        this.pendingExternalChanges.clear();
        this.baselineStarted = !idle;
        this.snapshotInitialized = !incomplete && !idle;
        this.baselineBuilding = incomplete;
        this.workspaceContextChanged = !rootsMatch || !scopeRootsMatch;
        // Install the frozen projection before any restore-time save barrier.
        // Otherwise a policy/migration save could persist an empty pending set.
        if (!state.isRecording && !failOnActivity) { this.restoreStoppedReviews(state.stoppedReviews ?? []); }

        // Cover ignore discovery too; restore callbacks queue until reconciliation.
        if (observeForReconciliation) {
            try {
                this.activateExternalWatchers(this.createExternalWatchers(epoch));
            } catch (error) {
                this.recoveryBlocked = true;
                this.isRecording = false;
                this.persistenceIssue = 'Cannot restore watcher coverage; persisted review is preserved.';
                return 'blocked';
            }
        }
        // Persisted subtree gaps are also restart obligations. Rebuild their
        // runtime watcher entries after the general workspace watcher is live,
        // then let ignore reconciliation install/validate the direct watches.
        this.restoreImportedDirectoryCoverageObligations();
        try {
            await this.refreshIgnoreMatchers();
        } catch (error) {
            if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
            this.recoveryBlocked = true;
            this.isRecording = false;
            this.disposeFileWatchers();
            this.persistenceIssue = `Cannot restore ignore rules; persisted review is preserved. ${error instanceof Error ? error.message : String(error)}`;
            return 'blocked';
        }
        if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
        let restoredSupplemental: SupplementalCoverageInstall | undefined;
        if (observeForReconciliation && restoreSupplementalPlan) {
            restoredSupplemental = await this.installSupplementalCoverageTargets(
                restoreSupplementalPlan.targets, epoch, true
            );
            if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
            this.commitSupplementalCoverageTargets(restoreSupplementalPlan.targets);
        }
        const migratedDirectorySentinels = (state.isRecording || failOnActivity || state.stoppedReviews === undefined)
            ? this.normalizeRestoredDirectorySentinels() : false;
        if (migratedDirectorySentinels && !await this.flushPersistState()) {
            this.recoveryBlocked = true;
            this.isRecording = false;
            this.disposeFileWatchers();
            this.persistenceIssue = 'Cannot persist migrated directory coverage diagnostics; the previous saved review remains preserved.';
            return 'blocked';
        }
        if (watcherCoverageNeedsS4 && state.baselineState !== 'building') {
            // Persist the pause so removing the setting before a later restart
            // cannot silently resurrect a baseline that had an observation gap.
            if (!await this.flushPersistState()) {
                this.recoveryBlocked = true;
                this.persistenceIssue = 'Cannot persist the watcher-coverage pause; saved review is preserved.';
                return 'blocked';
            }
        }

        // Discover offline additions before rebuilding diffs. An existing empty
        // file and an absent baseline are distinct, including across reloads.
        if (observeForReconciliation) {
            try {
                await this.discoverRestoredFiles(epoch, undefined, failOnActivity);
            } catch (error) {
                if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
                this.recoveryBlocked = true;
                this.isRecording = false;
                this.disposeFileWatchers();
                this.persistenceIssue = 'Cannot reconcile restored workspace files; persisted review is preserved.';
                return 'blocked';
            }
            if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
            // Persisted direct-watch diagnostics retire only after both the
            // fresh watch and this restore scan have succeeded.
            this.reconcileImportedDirectoryCoverageAfterSuccessfulScan(epoch);
            if (restoredSupplemental) {
                this.reconcileSupplementalCoverageAfterSuccessfulScan(restoredSupplemental);
                this.schedulePersistState();
            }
        } else {
            this.externalWatcherEnabled = false;
        }
        if (state.isRecording || failOnActivity) {
            if (observeForReconciliation) { this.reconcileCacheBaselines(true); }
            await this.rebuildTrackedChangesFromSnapshots();
        }
        if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
        this.reconcilePendingScopeSuspendedPaths();
        if (observeForReconciliation && restoredSupplemental && !incomplete) {
            // Certification awaits durable storage while restore callbacks are
            // still queued. Keep it inside the reconciliation boundary so edits
            // outside the retiring subtree are drained before review can freeze.
            await this.certifyMissingDirectoryCoverage(restoredSupplemental,epoch);
            if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
        }
        if (!await this.drainRestoreEvents(epoch,failOnActivity,existingReviewOnly)) { return 'blocked'; }
        if (!this.isCurrentEpoch(epoch)) { return 'blocked'; }
        if (incomplete) {
            this.persistenceIssue = missingStoppedReview
                ? 'This older stopped session did not save its pending review snapshots. Baselines are preserved, but post-Stop edits were not imported. Start or rebuild explicitly to capture a new baseline.'
                : watcherCoverageNeedsS4
                ? `Effective monitoring scope requires supplemental coverage at ${watcherCoverageNeedsS4}; review is paused until the scope is narrowed or S4-B coverage exists, then the baseline is rebuilt.`
                : partialScan
                    ? 'Recovered a partial baseline scan in paused mode; rebuild the baseline before review actions.'
                    : !rootsMatch
                        ? 'Workspace roots differ from the persisted session; review is paused until an explicit baseline rebuild.'
                        : !scopeRootsMatch
                            ? 'Workspace root identity differs from the effective monitoring scope; review is paused until the scope is reconciled.'
                            : 'Effective monitoring scope is durably preserved, but its current filesystem identity cannot be safely verified; review is paused until the scope is reconciled or the baseline is rebuilt.';
            return 'incomplete';
        }
        return recovered ? 'recovered' : 'restored';
    }

    private async reconcileExistingReviewEvent(uri: vscode.Uri, epoch: number, budget: { remainingEntries: number }): Promise<boolean> {
        // A cancelled stopped-session restore still reconciles changes to its
        // original review, but cannot expand that review into unseen files.
        const known = new Set([...this.fileSnapshots.keys(),...this.unresolvedBaselineFiles.keys(),
            ...this.opaqueBaselineFiles.keys(),...this.largeFileReminders.keys(),...this.trackedChanges.keys()]);
        for (const target of known) {
            if (target !== uri.fsPath && !this.pathBelongsToRoot(target,uri.fsPath)) { continue; }
            if (!this.isCurrentEpoch(epoch)) { return false; }
            if (budget.remainingEntries-- <= 0) { throw new Error('Stopped review rollback exceeded its bounded reconciliation allowance'); }
            await this.readFileAndUpdate(target,vscode.Uri.file(target));
        }
        return this.isCurrentEpoch(epoch);
    }

    private async drainRestoreEvents(epoch: number, failOnActivity = false, existingReviewOnly = false): Promise<boolean> {
        let runtimeAllowance = this.restoringEpoch === epoch ? undefined : this.maxScopePreflightEntries;
        const existingBudget={remainingEntries:this.maxScopePreflightEntries};
        while (this.restoreEvents.size > 0) {
            if (!this.isCurrentEpoch(epoch)) { return false; }
            if (runtimeAllowance !== undefined) {
                if (this.restoreEvents.size > runtimeAllowance) {
                    await this.pauseRecordingForUnpersistableCoverage('Directory reconstruction exceeded its bounded file-notification replay; recording is paused with original baselines preserved.');
                    return false;
                }
                runtimeAllowance -= this.restoreEvents.size;
            }
            if (failOnActivity) { throw new Error('Workspace activity interrupted archive reconciliation; retry after writes settle'); }
            if ([...this.restoreEvents.values()].some(event => path.basename(event.uri.fsPath) === '.gitignore')) {
                await this.refreshIgnoreMatchers();
                if (!this.isCurrentEpoch(epoch)) { return false; }
                // A policy refresh must not expand a cancelled stopped review.
                // Its queued events below still reconcile the original paths.
                if (!existingReviewOnly) { await this.discoverRestoredFiles(epoch, undefined, failOnActivity); }
                if (!this.isCurrentEpoch(epoch)) { return false; }
            }
            const restoreEvents = [...this.restoreEvents.values()];
            for (const event of restoreEvents) {
                const { uri, kind } = event;
                const reconcileDirectory = this.queuedEventNeedsObservation(event);
                if (!this.isCurrentEpoch(epoch)) { return false; }
                if (this.restoreEvents.get(uri.fsPath) !== event) { continue; }
                // Keep unconsumed child notifications visible to a directory
                // scan. A later replacement supersedes the exact queued proof.
                if (existingReviewOnly) {
                    this.restoreEvents.delete(uri.fsPath);
                    if (!await this.reconcileExistingReviewEvent(uri,epoch,existingBudget)) { return false; }
                    continue;
                }
                if (this.isPathIgnored(uri)) { this.restoreEvents.delete(uri.fsPath); continue; }
                const directory = reconcileDirectory && await this.isUntrackedDirectory(uri);
                if (!this.isCurrentEpoch(epoch)) { return false; }
                if (this.restoreEvents.get(uri.fsPath) !== event) { continue; }
                this.restoreEvents.takeForReplay(event, reconcileDirectory);
                if (directory) {
                    if (this.isPathIgnored(uri,true)) { continue; }
                    if (this.restoringEpoch !== epoch && this.effectiveMonitoringScope.kind === 'configured') {
                        await this.reconcileDirectoryObservation(uri,epoch);
                        continue;
                    }
                    if (!await this.reconcileQueuedDirectory(uri,epoch,false,kind === 'create')) {
                        if (this.restoringEpoch !== epoch) {
                            this.schedulePersistState();
                            return false;
                        }
                        if (this.isCurrentEpoch(epoch)) {
                            this.recoveryBlocked = true;
                            this.isRecording = false;
                            this.externalWatcherEnabled = false;
                            this.disposeFileWatchers();
                            this.persistenceIssue = 'A reconstructed directory could not be verified during recovery. Original review is preserved; resolve its coverage issue before retrying.';
                            this._onDidChangeRecordingState.fire(false);
                            this._onDidChangeBaselineState.fire(this.getBaselineState());
                        }
                        return false;
                    }
                    continue;
                }
                if (kind === 'create' && !reconcileDirectory) { await this.replayQueuedCreation(event); }
                else if (kind === 'delete') { await this.onExternalFileDeleted(uri); }
                else { await this.readFileAndUpdate(uri.fsPath, uri); }
            }
        }
        return this.isCurrentEpoch(epoch);
    }

    private async reconcileQueuedDirectory(uri: vscode.Uri, epoch: number, observeStopped = false, created = false): Promise<boolean> {
        if (!this.isCurrentEpoch(epoch)) { return false; }
        const scope = this.effectiveMonitoringScope;
        const restoring = this.restoringEpoch;
        if (restoring !== epoch && (restoring !== undefined || scope.kind === 'configured')) { return false; }
        const folder = this.owningWorkspaceFolderForTraversal(uri.fsPath);
        if (!folder) { return false; }
        let legacyCurrent = () => true;
        if (scope.kind === 'legacyV3') {
            this.retainDirectoryPublicationUncertainty(uri.fsPath);
            const context = this.captureFileCreationContext(uri, {directory:true});
            try {
                const identity=fs.lstatSync(uri.fsPath,{bigint:true});
                legacyCurrent=()=>{
                    try { return !!context?.() && this.supplementalIdentityMatches(fs.lstatSync(uri.fsPath,{bigint:true}),identity); }
                    catch { return false; }
                };
            } catch { return false; }
        } else if (!this.coverageGaps.get(uri.fsPath)?.subtree) {
            this.setUnprovenDirectoryCoverageGap(uri.fsPath,'supplemental-watcher-directory-change-gap',
                'Directory reconstruction is being verified during saved review recovery.');
        }
        if (!this.isCurrentEpoch(epoch) || this.restoringEpoch !== restoring) { return false; }
        const attempts = restoring === epoch ? this.restoreDirectoryAttempts.get(uri.fsPath) ?? 0 : 0;
        if (restoring === epoch && (attempts >= 2 || (!attempts && this.restoreDirectoryAttempts.size >= this.maxImportedDirectoryWatchers))) { return false; }
        if (restoring === epoch) { this.restoreDirectoryAttempts.set(uri.fsPath,attempts+1); }
        const budget = restoring === epoch ? this.restoreDirectoryBudget ??= {remainingEntries:this.maxScopePreflightEntries}
            : {remainingEntries:this.maxScopePreflightEntries};
        const generation = this.coverageGeneration, policy = this.watcherCoverageRevision;
        const current = () => this.isCurrentEpoch(epoch) && this.restoringEpoch === restoring && legacyCurrent() &&
            (this.isRecording || (observeStopped && !!this.archiveRestoreTask)) &&
            this.externalWatcherEnabled && this.snapshotInitialized && !this.baselineBuilding &&
            this.effectiveMonitoringScope === scope && this.coverageGeneration === generation &&
            this.watcherCoverageRevision === policy && !this.baselineTransaction && !this.scopeApplyPreflight &&
            this.activeScopeApplications === 0 && !this.pendingMonitoringScope && !this.recoveryBlocked &&
            !this.persistenceFailed && !this.workspaceContextChanged &&
            this.owningWorkspaceFolderForTraversal(uri.fsPath)?.uri.toString() === folder.uri.toString() &&
            !vscode.workspace.textDocuments.some(document => document.uri.scheme === 'file' && document.isDirty &&
                this.pathBelongsToRoot(document.uri.fsPath,uri.fsPath));
        // This token belongs only to the queued drain. The ordinary runtime
        // directory observer keeps its restoring guard. Share the bounded
        // watch/scan/persist handoff without treating a directory signal as
        // proof that newly discovered children had an empty before-image.
        let interruptedByActivity = false;
        const observation: DirectoryObservation = {
            current, budget, created, beginProof:()=>{},
            onActivity: () => { interruptedByActivity = true; },
            settlePreparation:async()=>{
                if (!current()) { return false; }
                const publications = await Promise.allSettled([...this.runtimeBaselinePublications]);
                return publications.every(result=>result.status==='fulfilled' && result.value) && current();
            }
        };
        if (!current()) { return false; }
        await this.onExternalFileCreated(uri,false,undefined,observeStopped,observation);
        const covered = current() && (scope.kind === 'configured' ? this.canReuseSupplementalDirectoryOwner(uri.fsPath,epoch)
            : this.canReuseImportedDirectoryOwner(uri.fsPath,epoch)) &&
            !this.coverageGaps.get(uri.fsPath)?.subtree;
        // A named write can invalidate the scan after ownership was acquired.
        // Use the existing second pass and shared budget, not an unbounded retry.
        // Leave child events (including independent creation evidence) queued.
        if (!covered && interruptedByActivity && attempts === 0 && restoring === epoch && !observeStopped &&
            scope.kind === 'configured' && current() && this.canReuseSupplementalDirectoryOwner(uri.fsPath, epoch)) {
            const repeated = this.restoreEvents.get(uri.fsPath);
            if (repeated?.kind === 'change' && repeated.reconcileDirectory) {
                this.restoreEvents.takeForReplay(repeated, true);
            } else if (repeated || ![...this.restoreEvents.keys()].some(file => this.pathBelongsToRoot(file, uri.fsPath))) {
                return false;
            }
            return this.reconcileQueuedDirectory(uri, epoch);
        }
        if (!covered && scope.kind === 'legacyV3') {
            this.retainDirectoryPublicationUncertainty(uri.fsPath);
            this.schedulePersistState();
        }
        return covered;
    }

    private shouldTrackOnlyAutomatedChanges(): boolean {
        const config = vscode.workspace.getConfiguration('diffTracker');
        return (
            config.get<boolean>('onlyTrackAutomatedChanges', false) ||
            config.get<boolean>('onlyTrackVSCodeChanges', false)
        );
    }

    public recheckObservationCoverage(): Promise<ObservationCoverageRecheckResult> {
        return this.queueObservationCoverageRecheck(undefined, 'Recheck');
    }

    /**
     * Reinstall the observation owners and replay the bounded coverage proof
     * without replacing any baseline, pending review or Undo history. This is
     * intentionally separate from Recheck so the UI can make the stronger
     * watcher-rebuild intent explicit; both operations retain the same safety
     * contract and ordinary ignore policy.
     */
    public rebuildObservationCoverage(): Promise<ObservationCoverageRecheckResult> {
        return this.queueObservationCoverageRecheck(undefined, 'Rebuild');
    }

    public getObservationCoverageRecheckBlocker(): string | undefined {
        return this.getObservationCoverageOperationBlocker('Recheck');
    }

    public getObservationCoverageRebuildBlocker(): string | undefined {
        return this.getObservationCoverageOperationBlocker('Rebuild');
    }

    private getObservationCoverageOperationBlocker(operation: 'Recheck' | 'Rebuild'): string | undefined {
        if (this.coverageRecheckEpoch !== undefined) {
            const participle = operation === 'Rebuild' ? 'rebuilt' : 'rechecked';
            return `Observation coverage is already being ${participle}.`;
        }
        return this.observationCoverageRecheckBlocker(this.sessionEpoch,
            () => vscode.workspace.textDocuments.some(document => document.uri.scheme === 'file' && document.isDirty),
            () => this.pausedGitRepositories.size > 0, operation);
    }

    private observationCoverageRecheckBlocker(
        epoch: number,
        dirty: () => boolean,
        gitPaused: () => boolean,
        operation: 'Recheck' | 'Rebuild' = 'Recheck'
    ): string | undefined {
        if (!this.isCurrentEpoch(epoch) || !this.isRecording || !this.snapshotInitialized || this.baselineBuilding ||
            this.recoveryBlocked || this.persistenceFailed || this.restoringEpoch !== undefined ||
            this.baselineTransaction || this.activeScopeApplications > 0 || this.gitContextPending ||
            gitPaused() || this.workspaceContextChanged ||
            this.effectiveMonitoringScope.kind !== 'configured') {
            return `${operation} requires an active, ready configured scope with no pending scope, recovery or Git operation. Existing review and recording intent are unchanged.`;
        }
        if (this.pendingMonitoringScope) {
            return 'Coverage checks are blocked by a pending scope. In Manage Monitoring Scope, choose Apply Saved Request or Restore Effective Configuration first.';
        }
        if (dirty()) { return `Save or discard unsaved editor changes before ${operation.toLowerCase()}ing observation coverage.`; }
        return undefined;
    }

    public recheckScopeOperationCoverage(targets: readonly ScopeCoverageTarget[], revision: string): Promise<ObservationCoverageRecheckResult> {
        if (this.getEffectiveMonitoringScope().scopeRevision !== revision || targets.length === 0 ||
            targets.some(target => this.coverageGaps.get(target.path)?.[target.kind]?.scopeOperationRevision !== revision)) {
            return Promise.resolve({status:'conflict',reason:'The operation recovery scope changed before verification.'});
        }
        return this.queueObservationCoverageRecheck(targets.map(target => ({...target})), 'Recheck');
    }

    private queueObservationCoverageRecheck(
        targets?: readonly ScopeCoverageTarget[],
        operation: 'Recheck' | 'Rebuild' = 'Recheck'
    ): Promise<ObservationCoverageRecheckResult> {
        const epoch = this.sessionEpoch;
        if (this.coverageRecheckEpoch !== undefined) {
            const participle = operation === 'Rebuild' ? 'rebuilt' : 'rechecked';
            return Promise.resolve({ status: 'conflict', reason: `Observation coverage is already being ${participle}.` });
        }
        // Claim before queueing: a concurrent Apply must not stage another scope.
        this.coverageRecheckEpoch = epoch;
        return this.queueRecoveryAction(async () => {
            const completion: { failureReason?: string; overflow?:boolean } = {};
            try {
                const result = await this.performObservationCoverageRecheck(epoch, completion, targets, operation);
                // Our own safe pause advances epoch too. Keep its failure local
                // to this invocation rather than inspecting a newer session.
                if (completion.failureReason) { return { status: 'failed', reason: completion.failureReason }; }
                if (this.isCurrentEpoch(epoch) && this.persistenceFailed) { return { status:'failed',reason:this.persistenceIssue }; }
                if (!this.isCurrentEpoch(epoch) && (result.status==='rechecked' || result.status==='limited')) {
                    return {status:'conflict',reason:`${operation} was superseded during deferred observation replay; original baselines are preserved.`};
                }
                if (this.isCurrentEpoch(epoch) && result.status==='rechecked' &&
                    (completion.overflow || (targets ? this.getScopeOperationCoverageGaps(targets).related.length>0 : this.getCoverageGaps().length>0))) {
                    return {status:'limited',reason:`${operation} finished, but deferred activity left observation coverage unverified. See Monitoring Scope diagnostics.`};
                }
                return result;
            } catch (error) {
                return { status: 'failed', reason: `Observation coverage ${operation.toLowerCase()} did not complete: ${String(error)}` };
            }
            finally {
                if (this.coverageRecheckEpoch === epoch) { this.coverageRecheckEpoch = undefined; }
            }
        });
    }

    private async performObservationCoverageRecheck(
        epoch: number,
        completion: { failureReason?: string; overflow?:boolean },
        targets?: readonly ScopeCoverageTarget[],
        operation: 'Recheck' | 'Rebuild' = 'Recheck'
    ): Promise<ObservationCoverageRecheckResult> {
        const selected = (filePath: string) => !targets || targets.some(target => this.scopeCoverageTargetContains(target,filePath));
        const dirty = () => vscode.workspace.textDocuments.some(document => document.uri.scheme === 'file' && document.isDirty && selected(document.uri.fsPath));
        const gitPaused = () => [...this.pausedGitRepositories.keys()].some(root => !targets || targets.some(target =>
            this.pathBelongsToRoot(target.path,root) || (target.kind==='subtree' && this.pathBelongsToRoot(root,target.path))));
        const conflict = (reason: string): ObservationCoverageRecheckResult => ({ status: 'conflict', reason });
        const blocker = this.observationCoverageRecheckBlocker(epoch,dirty,gitPaused,operation);
        if (blocker) { return conflict(blocker); }
        const scope = this.effectiveMonitoringScope;
        // Keep the configured-scope type explicit after the shared UI guard.
        if (scope.kind !== 'configured') { return conflict(`${operation} requires a configured monitoring scope.`); }
        const watcherRevision = this.watcherCoverageRevision;
        const ignoreVersion = this.ignoreRefreshVersion;
        const policyRevision = this.ignorePolicyRevision;
        const current = () => this.isCurrentEpoch(epoch) && this.isRecording &&
            this.coverageRecheckEpoch === epoch && this.activeScopeApplications === 0 &&
            this.effectiveMonitoringScope === scope && !this.pendingMonitoringScope &&
            !this.workspaceContextChanged && !this.gitContextPending && !gitPaused() &&
            !dirty() &&
            this.watcherCoverageRevision === watcherRevision && this.ignoreRefreshVersion === ignoreVersion &&
            this.ignorePolicyRevision === policyRevision;
        if ((!targets && !await this.drainDeferredScopeApplyEvents(epoch)) ||
            (targets && (this.activeExternalOperations.size > 0 || this.activeCreations.size > 0)) || !current()) {
            return conflict(`Workspace activity or scope changed before ${operation} could begin; retry after it settles.`);
        }
        const identityIssue = this.getPathIdentityIssue();
        if (identityIssue) { return conflict(identityIssue); }
        // Deferred notification provenance is not the resource's current kind.
        // Keep the original evidence until certification; only an accessible,
        // same-workspace regular file/directory can select a different proof.
        const deferredTargets = new Map<string, {evidence:CoverageGapEvidence;identity:fs.BigIntStats}>();
        for (const [target,record] of this.coverageGaps) {
            const evidence=this.deferredRecheckEvidence(record);
            if (!selected(target) || !evidence || this.validateResourceTarget(target)) { continue; }
            try {
                const identity=fs.lstatSync(target,{bigint:true});
                if (!identity.isSymbolicLink() && (identity.isFile() || identity.isDirectory()) &&
                    !this.isPathIgnored(vscode.Uri.file(target),identity.isDirectory(),false,false)) {
                    // Origin survives health repair, but cannot introduce a
                    // native directory obligation for an ordinary control gap.
                    // File transitions still require the current parent proof.
                    if (identity.isDirectory() && evidence.targetKind!=='file' &&
                        !this.importedCoverageObligations.has(target) && !this.isImportedDirectoryCoverageGap(record) &&
                        !this.isSupplementalCoverageGap(record) && !this.isDeferredDirectoryCoverageGap(target,record)) { continue; }
                    deferredTargets.set(target,{evidence,identity});
                }
            } catch { /* Unknown kind retains its existing obligation. */ }
        }
        const currentKind=(target:string,kind:'file'|'subtree') => {
            const deferred=deferredTargets.get(target);
            return deferred ? deferred.identity.isFile() ? 'file' : 'subtree' : kind;
        };
        const plan = targets ? {targets:[] as string[],issue:undefined} : this.configuredSupplementalCoveragePlan(scope);
        if (plan.issue) { return conflict(`Observation coverage cannot be safely reinstalled at ${plan.issue}. Existing review is preserved.`); }
        plan.targets=plan.targets.filter(target=>!deferredTargets.get(target)?.identity.isFile());

        // Saved manual exclusions pause reads before Apply. Withdrawing them
        // retains control gaps, not a permanently broken watcher. Capture exact
        // evidence before installing owners; a new failure must not be retired
        // under the earlier control record's authority.
        const controlGaps: Array<[string, CoverageGapEvidence]> = [];
        const importedDirectoryGaps: Array<[string, CoverageGapEvidence]> = [];
        for (const [target, record] of this.coverageGaps) {
            if (!selected(target)) { continue; }
            // A deferred target needs the same independent owner repair and
            // transaction as a failed import. Workspace-root markers retain
            // their existing enclosing Recheck certification path.
            const deferredDirectory = this.isDeferredDirectoryCoverageGap(target,record) ||
                (record.unprovenDirectoryObservation && this.importedCoverageObligations.has(target));
            const deferred=deferredTargets.get(target);
            if (!deferred?.identity.isFile() && record.subtree && (this.isImportedDirectoryCoverageGap(record) || deferredDirectory) &&
                !this.scopeExplicitlyExcludesDirectory(target) &&
                !this.isPathIgnored(vscode.Uri.file(target), true, false, false)) {
                importedDirectoryGaps.push([target, record.subtree]);
            }
            for (const evidence of [record.file, record.subtree]) {
                if (evidence && (deferred?.evidence===evidence || this.isPendingScopeRecoveryEvidence(evidence) ||
                    (evidence.targetKind==='file' && evidence.reasonCode==='coverage-recheck-incomplete')) &&
                    !this.isPathIgnored(vscode.Uri.file(target), currentKind(target,evidence.targetKind) === 'subtree', false, false)) {
                    controlGaps.push([target, evidence]);
                }
            }
        }

        // Persist uncertainty first. Never replace another root-level control
        // obligation, and reserve all markers before publishing any of them.
        const importedOwnerRepairs = targets ? [] : importedDirectoryGaps;
        const markers = new Map<string, CoverageGapEvidence>();
        const budget = this.createCandidatePersistenceBudget();
        try {
            // Older failed imports can retain only the directory gap, without
            // the independent owner descriptor added by successful handoff.
            // Full Recheck must restore that required owner as well as scan.
            // Reserve every descriptor before any installation or mutation.
            if (!targets) {
                for (const [target,evidence] of importedOwnerRepairs) {
                    this.reserveCandidateCoverageGap(target,evidence,budget,true);
                }
            }
            for (const target of targets ?? []) {
                if (target.kind !== 'subtree' || !this.confirmedMissingDirectory(target.path)) { continue; }
                const evidence = this.coverageGaps.get(target.path)?.subtree;
                if (evidence) { this.reserveCandidateCoverageGap(target.path,evidence,budget,true); }
            }
            // Scoped recovery retains its exact revision-bound evidence first.
            // Only explicit full Recheck needs a new workspace-root marker.
            for (const root of targets ? [] : this.sessionWorkspaceRoots) {
                const previous = this.coverageGaps.get(root)?.subtree;
                if (previous) {
                    if (previous.reasonCode === 'coverage-recheck-incomplete') { markers.set(root, previous); }
                    continue;
                }
                const evidence: CoverageGapEvidence = { targetKind: 'subtree', reasonCode: 'coverage-recheck-incomplete',
                    reason: 'Observation coverage recheck has not completed; original baselines and pending review are preserved.' };
                this.reserveCandidateCoverageGap(root, evidence, budget);
                markers.set(root, evidence);
            }
        } catch (error) {
            return { status: 'failed', reason: `${operation} cannot reserve durable coverage evidence: ${String(error)}` };
        }
        if (!targets) {
            for (const [target] of importedOwnerRepairs) { this.importedCoverageObligations.add(target); }
            const deferredDirectories=[...deferredTargets].filter(([target,entry])=>entry.identity.isDirectory() &&
                (entry.evidence.targetKind==='file' || this.importedCoverageObligations.has(target) ||
                    this.isDeferredDirectoryCoverageGap(target,this.coverageGaps.get(target)))).map(([target])=>target);
            for (const target of deferredDirectories) { this.importedCoverageObligations.add(target); }
            plan.targets=this.normalizeSupplementalTargets([...plan.targets,...importedOwnerRepairs.map(([target])=>target),...deferredDirectories]);
        }
        for (const target of targets ?? []) {
            if (target.kind === 'subtree' && this.confirmedMissingDirectory(target.path)) { this.importedCoverageObligations.add(target.path); }
        }
        for (const [root, evidence] of markers) {
            if (!this.coverageGaps.get(root)?.[evidence.targetKind]) {
                this.setCoverageGap(root, evidence, false);
            }
        }
        this.restoringEpoch = epoch;
        const overflowTargets=new Set<ScopeCoverageTarget>();
        this.coverageRecheckOverflow = false;
        this.coverageRecheckOverflowRoots.clear();
        this.coverageRecheckSelectedOverflow=false;
        this.coverageRecheckSelection=filePath=>{
            if(!targets){return true;}
            let overlaps=false;
            for(const target of targets){
                if(this.scopeCoverageTargetContains(target,filePath) ||
                    // An outer workspace ancestor can invalidate a nested
                    // target without owning traversal inside that workspace.
                    (!!this.owningWorkspaceFolderForTraversal(filePath) && this.pathBelongsToRoot(target.path,filePath))){overflowTargets.add(target);overlaps=true;}
            }
            return overlaps;
        };
        this.emitTrackChangesEvent({ fullRefresh: true });
        const handoffs: ImportedCoverageHandoff[] = [];
        const hostParents = new Map<string, fs.BigIntStats>();
        let hostWatchers = this.fileWatchers;
        try {
            const initialSaved = await this.flushPendingPersistence();
            // False also means the writer was superseded by Stop/Start or
            // disposal. Old work must never pause the newer recording session.
            if (!this.isCurrentEpoch(epoch)) { return conflict(`Observation coverage ${operation.toLowerCase()} was cancelled by a recording lifecycle change.`); }
            if (!initialSaved) {
                await this.pauseRecordingForUnpersistableCoverage(`Observation coverage ${operation.toLowerCase()} could not save its uncertainty; recording is paused with original review preserved.`);
                return { status: 'failed', reason: this.persistenceIssue };
            }
            if (!current()) { return conflict(`Observation coverage ${operation.toLowerCase()} was superseded; coverage remains unverified.`); }
            const preparationBudget = {remainingEntries:this.maxScopePreflightEntries};
            const fileTargets=targets
                ? targets.filter(target=>currentKind(target.path,target.kind)==='file')
                : [...deferredTargets].filter(([,entry])=>entry.identity.isFile()).map(([target])=>({path:target,kind:'file' as const,
                    workspaceRoot:this.owningWorkspaceFolderForTraversal(target)?.uri.toString() ?? ''}));
            const requiredFileCoverage = fileTargets.length>0 ? targets ? this.configuredSupplementalCoveragePlan(scope) : plan : undefined;
            if(requiredFileCoverage){requiredFileCoverage.targets=requiredFileCoverage.targets.filter(target=>!deferredTargets.get(target)?.identity.isFile());}
            if (!targets) {
                // Rebuild is intentionally stronger than Check/Recheck: force
                // a clean observer handoff before installing the new host and
                // supplemental owners. The uncertainty markers above and the
                // restoring epoch retain events that arrive during this short
                // handoff; no baseline or review state is replaced.
                if (operation === 'Rebuild') {
                    this.disposeFileWatchers();
                    this.externalWatcherEnabled = false;
                }
                this.activateExternalWatchers(this.createExternalWatchers(epoch),plan.targets);
                hostWatchers=this.fileWatchers;
            }
            const generation = this.coverageGeneration;
            const install = targets
                ? {desiredRoots:[] as string[],successfulRoots:[] as string[],acquired:new Map<string,SupplementalDirectoryWatch>(),reconciliationGaps:new Map<string,CoverageGapEvidence>()}
                : await this.installSupplementalCoverageTargets(plan.targets, epoch, true, current);
            if (targets || fileTargets.length>0) {
                for (const target of targets ?? fileTargets) {
                    const kind=currentKind(target.path,target.kind);
                    if (!current() || this.owningWorkspaceFolderForTraversal(target.path)?.uri.toString() !== target.workspaceRoot ||
                        this.isPathIgnored(vscode.Uri.file(target.path),kind==='subtree',false,false)) {
                        return conflict('The operation recovery target is no longer in the authorized scope.');
                    }
                    if (kind === 'subtree' && this.confirmedMissingDirectory(target.path)) {
                        const missing = await this.installSupplementalCoverageTargets([target.path],epoch,true,current);
                        install.desiredRoots.push(...missing.desiredRoots);
                        install.successfulRoots.push(...missing.successfulRoots);
                        for (const [root,evidence] of missing.reconciliationGaps) { install.reconciliationGaps.set(root,evidence); }
                        this.supplementalCoverageRoots.add(target.path);
                    } else if (kind === 'subtree') {
                        await this.watchImportedTree(target.path,epoch,false,preparationBudget,this.owningWorkspaceFolderForTraversal(target.path),true);
                        handoffs.push(await this.prepareImportedCoverageHandoff(target.path,epoch,preparationBudget,current,false,true));
                    } else {
                        // A file proof needs its actual parent owner, never a walk
                        // of siblings. Retain that owner durably for future events.
                        const parent=path.dirname(target.path);
                        const folder=this.owningWorkspaceFolderForTraversal(target.path)!;
                        if (this.fileWatchers.length > 0 && requiredFileCoverage && !requiredFileCoverage.issue &&
                            !requiredFileCoverage.targets.some(root => this.pathBelongsToRoot(target.path,root))) {
                            // Reuse existing host coverage when this file has no
                            // supplemental obligation. No new native owner needed.
                            const identity = fs.lstatSync(parent, {bigint:true});
                            if (!identity.isDirectory() || identity.isSymbolicLink()) { return conflict('The file parent identity is unverified.'); }
                            hostParents.set(parent,identity);
                        } else {
                            if (path.resolve(parent) === path.resolve(folder.uri.fsPath)) {
                                return conflict('The required file has no verified parent observation owner. Existing review is preserved.');
                            }
                            const root = [...this.supplementalCoverageRoots].find(root =>
                                this.pathBelongsToRoot(parent,root) && this.workspaceFolderOwnsTraversalPath(folder,root)) ?? parent;
                            this.watchSupplementalDirectory(parent,root,epoch);
                            this.supplementalCoverageRoots.add(root);
                            this.importedCoverageObligations.add(root);
                        }
                    }
                }
            }
            if (!current()) { return conflict(`Observation coverage ${operation.toLowerCase()} was superseded; coverage remains unverified.`); }
            if (!targets) { this.commitSupplementalCoverageTargets(plan.targets); }
            for (const [target] of importedOwnerRepairs) {
                if (this.canReuseSupplementalDirectoryOwner(target,epoch) &&
                    [...this.importedDirectoryWatchers].some(([directory,owner]) =>
                        owner.epoch===epoch && this.pathBelongsToRoot(directory,target))) {
                    handoffs.push(await this.prepareImportedCoverageHandoff(target,epoch,preparationBudget,current,false,true));
                }
            }
            const relevantOwner=(directory:string) => selected(directory) || fileTargets.some(target => path.dirname(target.path)===directory);
            const owners = new Map([...this.supplementalDirectoryWatchers].filter(([directory])=>relevantOwner(directory)).map(([directory, owner]) =>
                [directory, { owner, revision: owner.eventRevision ?? 0 }]));
            const ownerCoverageCurrent = () => current() && this.coverageGeneration === generation &&
                (hostParents.size === 0 || (this.fileWatchers === hostWatchers && this.fileWatchers.length > 0)) &&
                [...hostParents].every(([directory,identity]) => {
                    try { return this.supplementalIdentityMatches(fs.lstatSync(directory,{bigint:true}),identity); }
                    catch { return false; }
                }) &&
                !this.coverageRecheckOverflow && ![...this.restoreEvents.keys()].some(selected) &&
                [...deferredTargets].every(([target,{identity}])=>{
                    try {
                        const live=fs.lstatSync(target,{bigint:true});
                        return !live.isSymbolicLink() && live.isFile()===identity.isFile() && live.isDirectory()===identity.isDirectory() &&
                            live.dev===identity.dev && live.ino===identity.ino && live.birthtimeNs===identity.birthtimeNs;
                    } catch { return false; }
                }) &&
                [...this.supplementalDirectoryWatchers.keys()].filter(relevantOwner).length === owners.size &&
                [...owners].every(([directory, { owner, revision }]) => {
                    if (this.supplementalDirectoryWatchers.get(directory) !== owner || owner.epoch !== epoch ||
                        (owner.eventRevision ?? 0) !== revision) { return false; }
                    try { return this.supplementalOwnerCurrent(directory, owner); }
                    catch { return false; }
                });
            if (targets) {
                const candidates=new Set<string>();
                for (const target of targets) {
                    if (currentKind(target.path,target.kind)==='file') { candidates.add(target.path); }
                    else {
                        for (const file of await this.enumerateConfiguredCandidateFiles(scope,epoch,target.path,undefined,preparationBudget,current)) { candidates.add(file); }
                    }
                }
                for (const file of candidates) {
                    if (preparationBudget.remainingEntries-- <= 0) { throw new Error('Operation coverage reconciliation budget exceeded'); }
                    await this.readFileAndUpdate(file,vscode.Uri.file(file),current);
                }
            } else { await this.discoverRestoredFiles(epoch, current); }
            if (!current()) { return conflict(`Observation coverage ${operation.toLowerCase()} was superseded; coverage remains unverified.`); }
            for (const filePath of new Set([
                ...this.fileSnapshots.keys(), ...this.opaqueBaselineFiles.keys(), ...this.largeFileReminders.keys(), ...this.unresolvedBaselineFiles.keys()
            ])) {
                if (!selected(filePath)) { continue; }
                if (targets && preparationBudget.remainingEntries-- <= 0) { throw new Error('Operation coverage reconciliation budget exceeded'); }
                if (!current()) { return conflict(`Observation coverage ${operation.toLowerCase()} was superseded; coverage remains unverified.`); }
                await this.readFileAndUpdate(filePath, vscode.Uri.file(filePath), current);
            }
            const recoverableControls: Array<[string, CoverageGapEvidence]> = [];
            for (const [target, evidence] of controlGaps) {
                if (!current()) { return conflict('Scope or editor state changed during control-gap reconciliation; original review is preserved.'); }
                if (this.coverageGaps.get(target)?.[evidence.targetKind] !== evidence || this.validateResourceTarget(target)) { continue; }
                const directory=deferredTargets.get(target)?.identity.isDirectory();
                if (directory) {
                    if(!this.canReuseSupplementalDirectoryOwner(target,epoch)){continue;}
                } else if (currentKind(target,evidence.targetKind) === 'file') {
                    const state = await this.readCurrentFileState(target);
                    if (this.stableUnknownResetIdentity(state) === undefined) { continue; }
                } else if (!this.supplementalDirectoryWatchers.get(target)?.observationDirectory) {
                    // The full bounded discovery above must actually have been
                    // able to traverse this directory. Missing/replaced targets
                    // retain their separate future-observation obligation.
                    try { if (!fs.lstatSync(target).isDirectory()) { continue; } }
                    catch { continue; }
                }
                recoverableControls.push([target, evidence]);
            }
            if (!ownerCoverageCurrent() || handoffs.some(handoff => !handoff.stillCurrent())) {
                return { status: 'limited', reason: `Files, settings or watcher ownership changed during ${operation}. Coverage remains unverified; retry after activity settles.` };
            }

            // Only retirement is transactional. Discovery must not run inside
            // this transaction: its bounded additions have their own save barrier.
            const removed = new Map<string, CoverageGapEvidence>();
            const removedFiles = new Map<string, CoverageGapEvidence>();
            const retiredFileObligations=new Set<string>();
            const transaction = this.beginBaselineTransaction(() => {
                for(const target of retiredFileObligations){this.importedCoverageObligations.add(target);}
                for (const [target, evidence] of [...removed, ...removedFiles]) {
                    if (!this.coverageGaps.get(target)?.[evidence.targetKind]) { this.setCoverageGap(target, evidence, false); }
                }
            });
            transaction.valid = ownerCoverageCurrent;
            let committed = false;
            try {
                const before = new Map([...this.coverageGaps].map(([target, record]) => [target, record.subtree]));
                this.reconcileSupplementalCoverageAfterSuccessfulScan(install,true);
                const successfulRoots = new Set(install.successfulRoots);
                for (const [target, evidence] of importedDirectoryGaps) {
                    const owner = owners.get(target)?.owner;
                    const folder = this.owningWorkspaceFolderForTraversal(target);
                    // Only this explicit, completed coverage operation proves an old import
                    // interval. Reuse its exact owner/identity/event snapshot and
                    // durable transaction, not the general supplemental predicate.
                    if (this.coverageGaps.get(target)?.subtree !== evidence || !owner || !folder ||
                        this.supplementalDirectoryWatchers.get(target) !== owner || owner.epoch !== epoch ||
                        (!targets && !successfulRoots.has(owner.coverageRoot)) ||
                        !this.workspaceFolderOwnsTraversalPath(folder, owner.coverageRoot) ||
                        !this.pathBelongsToRoot(target, owner.coverageRoot) ||
                        this.scopeExplicitlyExcludesDirectory(target) ||
                        this.isPathIgnored(vscode.Uri.file(target), true, false, false)) { continue; }
                    this.clearCoverageGap(target, 'subtree', false);
                    removed.set(target, evidence);
                }
                for (const handoff of handoffs) {
                    for (const [target,evidence] of handoff.gaps) {
                        if (!evidence || this.coverageGaps.get(target)?.subtree!==evidence ||
                            !this.isSupplementalCoverageGap({subtree:evidence}) || this.isPathIgnored(vscode.Uri.file(target),true,false,false)) { continue; }
                        this.clearCoverageGap(target,'subtree',false);removed.set(target,evidence);
                    }
                }
                const blockingSubtrees = this.getSubtreeCoverageGaps().filter(gap =>
                    !(deferredTargets.get(gap.targetPath)?.identity.isFile() &&
                        deferredTargets.get(gap.targetPath)?.evidence===this.coverageGaps.get(gap.targetPath)?.subtree) &&
                    !this.isPendingScopeRecoveryEvidence(this.coverageGaps.get(gap.targetPath)?.subtree) &&
                    this.coverageGaps.get(gap.targetPath)?.subtree !== markers.get(gap.targetPath));
                for (const [target, evidence] of recoverableControls) {
                    if (this.coverageGaps.get(target)?.[evidence.targetKind] !== evidence) { continue; }
                    const overlaps = (root: string) => this.pathBelongsToRoot(target, root) ||
                        (evidence.targetKind === 'subtree' && this.pathBelongsToRoot(root, target));
                    // A control code can coexist with (or wrap) a native error.
                    // Require every relevant requested owner, not just the
                    // successfully installed subset. Keep unrelated real gaps.
                    if (install.desiredRoots.some(root => overlaps(root) &&
                        (!successfulRoots.has(root) || !this.supplementalTargetActive(root, epoch)))) { continue; }
                    if (blockingSubtrees.some(gap => overlaps(gap.targetPath))) { continue; }
                    this.clearCoverageGap(target, evidence.targetKind, false);
                    (evidence.targetKind === 'file' ? removedFiles : removed).set(target, evidence);
                    if(deferredTargets.get(target)?.identity.isFile() && this.importedCoverageObligations.delete(target)){
                        retiredFileObligations.add(target);
                    }
                }
                // A failed installation is a valid limited result, never a
                // reason to erase its more specific diagnostic.
                for (const [target, evidence] of markers) {
                    if (this.coverageGaps.get(target)?.subtree === evidence) { this.clearCoverageGap(target, 'subtree', false); }
                }
                for (const [target, evidence] of before) {
                    if (evidence && !this.coverageGaps.get(target)?.subtree) { removed.set(target, evidence); }
                }
                committed = await this.flushPersistState(false, transaction) && ownerCoverageCurrent();
                this.endBaselineTransaction(transaction, committed);
                if (!committed) { return { status: 'failed', reason: 'Coverage certification could not be saved or became stale; original review and unverified coverage are retained.' }; }
            } finally {
                if (this.baselineTransaction === transaction) { this.endBaselineTransaction(transaction, false); }
            }
            for (const handoff of handoffs) { this.releaseImportedCoverageBridges(handoff); }
            // Certification is durable before exposing normal file reviews.
            // Re-read against the original before-image, never accept current
            // bytes as a baseline. A missing before-image remains Unknown and
            // can only be abandoned by a separate, explicit Reset.
            for (const target of new Set([...removedFiles.keys(),...[...removed.keys()].filter(target=>deferredTargets.get(target)?.identity.isFile())])) {
                if (!current()) { return conflict(`${operation} was superseded after coverage repair; original baselines are unchanged.`); }
                this.pendingScopeSuspendedPaths.delete(target);
                await this.readFileAndUpdate(target, vscode.Uri.file(target), current);
                if (!current()) { return conflict(`${operation} was superseded after coverage repair; original baselines are unchanged.`); }
            }
            for (const target of removed.keys()) { this.pendingScopeSuspendedPaths.delete(target); }
            return (targets ? this.getScopeOperationCoverageGaps(targets).related.length > 0 : this.getCoverageGaps().length > 0 || this.getSubtreeCoverageGaps().length > 0)
                ? { status: 'limited', reason: `${operation} completed against the original baselines, but some coverage remains unverified. See Monitoring Scope diagnostics.` }
                : { status: 'rechecked' };
        } catch (error) {
            return { status: 'failed', reason: `Observation coverage remains unverified: ${String(error)}` };
        } finally {
            if (this.isCurrentEpoch(epoch)) {
                completion.overflow=this.coverageRecheckSelectedOverflow;
                if (this.coverageRecheckOverflow) {
                    try {
                        const overflowBudget=this.createCandidatePersistenceBudget();
                        const uncertainty=new Map<string,{path:string;evidence:CoverageGapEvidence}>();
                        for (const root of this.coverageRecheckOverflowRoots) {
                            if (this.coverageGaps.get(root)?.subtree) { continue; }
                            const evidence:CoverageGapEvidence={targetKind:'subtree',reasonCode:'coverage-recheck-incomplete',
                                reason:`Observation notifications exceeded the bounded ${operation} replay; original baselines are preserved and this subtree remains unverified.`};
                            uncertainty.set(`subtree\0${root}`,{path:root,evidence});
                        }
                        for(const target of overflowTargets){
                            const existing=this.coverageGaps.get(target.path)?.[target.kind];
                            const evidence:CoverageGapEvidence=existing?{...existing,scopeOperationRevision:scope.scopeRevision}:
                                {targetKind:target.kind,reasonCode:'scope-recheck-incomplete',scopeOperationRevision:scope.scopeRevision,
                                    reason:'A required observation notification was lost during bounded Recheck replay; this target still needs verification against its original baseline.'};
                            uncertainty.set(`${target.kind}\0${target.path}`,{path:target.path,evidence});
                        }
                        for(const {path,evidence} of uncertainty.values()){this.reserveCandidateCoverageGap(path,evidence,overflowBudget,false,true);}
                        for(const {path,evidence} of uncertainty.values()){
                            this.setCoverageGap(path,evidence,false,true);
                            if(evidence.targetKind==='file'){this.markFileUnavailable(path,evidence.reason);}
                        }
                    } catch(error) {
                        completion.failureReason=`${operation} overflow uncertainty could not be retained: ${String(error)}`;
                        await this.pauseRecordingForUnpersistableCoverage(completion.failureReason);
                    }
                }
                this.coverageRecheckSelection=undefined;
            }
            if (this.isCurrentEpoch(epoch)) {
                this.restoringEpoch = undefined;
                // Consume replacements produced by a handler as well as the
                // initial batch, within the same fixed notification allowance.
                const deletedTargets = new Set<ScopeCoverageTarget>();
                for (let replayed=0; replayed<this.maxScopePreflightEntries && this.restoreEvents.size>0; replayed++) {
                    const event = this.restoreEvents.values().next().value!;
                    const { uri, kind } = event;
                    const reconcileDirectory = this.queuedEventNeedsObservation(event);
                    if (!this.isCurrentEpoch(epoch)) { break; }
                    if (this.restoreEvents.get(uri.fsPath) !== event) { continue; }
                    this.restoreEvents.takeForReplay(event, reconcileDirectory);
                    if (reconcileDirectory && kind !== 'delete') {
                        if (await this.isUntrackedDirectory(uri)) {
                            if (this.isCurrentEpoch(epoch)) { await this.reconcileDirectoryObservation(uri,epoch); }
                        } else if (this.isCurrentEpoch(epoch)) { await this.readFileAndUpdate(uri.fsPath,uri,()=>this.isCurrentEpoch(epoch)); }
                    }
                    else if (kind === 'create') { await this.replayQueuedCreation(event); }
                    else if (kind === 'delete') {
                        await this.onExternalFileDeleted(uri);
                        for (const target of targets ?? []) {
                            if (this.scopeCoverageTargetContains(target, uri.fsPath) || this.pathBelongsToRoot(target.path, uri.fsPath)) {
                                deletedTargets.add(target);
                            }
                        }
                    }
                    else if (await this.isUntrackedDirectory(uri)) {
                        if (this.isCurrentEpoch(epoch)) { await this.reconcileDirectoryObservation(uri,epoch); }
                    } else if (this.isCurrentEpoch(epoch)) {
                        await this.readFileAndUpdate(uri.fsPath,uri,()=>this.isCurrentEpoch(epoch));
                    }
                }
                if (this.isCurrentEpoch(epoch) && this.restoreEvents.size>0) {
                    completion.overflow ||= [...this.restoreEvents.keys()].some(selected);
                    try {
                        const budget=this.createCandidatePersistenceBudget();
                        const retained=new Map<string,CoverageGapEvidence>();
                        for (const event of this.restoreEvents.values()) {
                            const target=event.uri.fsPath;
                            let targetKind:'subtree'|'file'=this.queuedEventNeedsObservation(event) || this.hasHistoricalDirectoryProvenance(target) ? 'subtree' : 'file';
                            try {
                                const stat=fs.lstatSync(target);
                                if(stat.isDirectory()){targetKind='subtree';}
                                else if(stat.isFile()){targetKind='file';}
                            } catch { /* Missing/inaccessible kind keeps conservative provenance. */ }
                            const previous=this.coverageGaps.get(target);
                            if (previous?.[targetKind] && previous.unprovenDirectoryObservation) { continue; }
                            const evidence:CoverageGapEvidence=previous?.[targetKind] ?? {targetKind,reasonCode:'coverage-recheck-incomplete',
                                reason:DEFERRED_RECHECK_REASON,
                                ...(targets && selected(target) ? {scopeOperationRevision:scope.scopeRevision} : {})};
                            this.reserveCandidateCoverageGap(target,evidence,budget,false,true);
                            retained.set(target,evidence);
                        }
                        for (const [target,evidence] of retained) {
                            this.setCoverageGap(target,evidence,false,true);
                            if (evidence.targetKind==='file') { this.markFileUnavailable(target,evidence.reason); }
                        }
                    } catch (error) {
                        completion.failureReason=`Deferred ${operation} uncertainty could not be retained: ${String(error)}`;
                        await this.pauseRecordingForUnpersistableCoverage(completion.failureReason);
                    }
                }
                if (this.isCurrentEpoch(epoch) && deletedTargets.size > 0) {
                    try {
                        // Only uncertainty causally affected by these replayed
                        // deletions belongs to this regional recovery retry.
                        this.annotateScopeOperationRecovery([...deletedTargets], scope.scopeRevision);
                    } catch (error) {
                        completion.failureReason = `${operation} deletion uncertainty could not be retained: ${String(error)}`;
                        await this.pauseRecordingForUnpersistableCoverage(completion.failureReason);
                    }
                }
                if (this.isCurrentEpoch(epoch) && !await this.flushPendingPersistence() && this.isCurrentEpoch(epoch)) {
                    completion.failureReason = `Observation coverage ${operation.toLowerCase()} results could not be saved; recording is paused with original review preserved.`;
                    await this.pauseRecordingForUnpersistableCoverage(completion.failureReason);
                }
                if (this.isCurrentEpoch(epoch)) { this.emitTrackChangesEvent({ fullRefresh: true }); }
            }
        }
    }

    public startRecording(): boolean {
        if (this.getWorkspaceRoots().length === 0) { return false; }
        if (this.disposed || this.recoveryBlocked || this.savedSessionRetryActive || this.archiveRestoreTask ||
            (this.baselineTransaction?.baselineRecovery?.prepared && !this.baselineTransaction.durablyCommitted)) { return false; }
        const identityIssue = this.getPathIdentityIssue();
        if (identityIssue) {
            this.notifyMonitoringIssue(`Code Diff Tracker: ${identityIssue}. Recording remains paused.`);
            return false;
        }
        // A repeated Start must plan from restored ownership evidence, not
        // from a previous candidate's tentatively retired obligation set.
        const rejectReplacement = this.cancelBaselineForReplacement();
        const previousImportedObligations = new Set(this.importedCoverageObligations);
        const retiredImports = this.absentImportedCoverageTargets();
        let startupSupplementalPlan: SupplementalCoveragePlan | undefined;
        let preflightAccepted = false;
        try {
            if (this.effectiveMonitoringScope.kind === 'configured') {
                startupSupplementalPlan = this.configuredSupplementalCoveragePlan(this.effectiveMonitoringScope, undefined, true);
                if (startupSupplementalPlan.issue) {
                    this.notifyMonitoringIssue(`Code Diff Tracker: Supplemental coverage cannot be established at ${startupSupplementalPlan.issue}. Narrow the scope before rebuilding.`);
                    return false;
                }
            }
            preflightAccepted = true;
        } finally {
            if (!preflightAccepted) { rejectReplacement(); }
        }
        this.sessionWorkspaceRoots = this.getWorkspaceRoots();
        this.importedCoverageObligations = new Set(startupSupplementalPlan?.importedTargets ??
            [...this.importedCoverageObligations].filter(root => this.sessionWorkspaceRoots.some(workspaceRoot =>
                this.pathBelongsToRoot(root, workspaceRoot)) && this.importedCoverageTargetExistsForNewBaseline(root)));
        if (this.effectiveMonitoringScope.kind === 'legacyV3') {
            this.effectiveMonitoringScope = this.createLegacyEffectiveScopeForRoots(this.sessionWorkspaceRoots);
        }
        const epoch = this.advanceEpoch();
        this.workspaceContextChanged = false;
        const removedFiles = Array.from(this.trackedChanges.keys());
        this.isRecording = true;
        this.baselineStarted = true;
        this.clearAutomationSessions();
        this.clearWatcherSuppressionTimers();
        this.pendingWriteFiles.clear();
        this.fileSnapshots.clear();
        this.canonicalTrackingPaths.clear();
        this.fileModes.clear();
        this.baselineExistingFiles.clear();
        this.unresolvedBaselineFiles.clear();
        this.opaqueBaselineFiles.clear();
        this.largeFileReminders.clear();
        this.retainedReviewPaths.clear();
        this.coverageGaps.clear();
        this.pendingScopeSuspendedPaths.clear();
        this.clearTrackedChanges();
        this.lineChanges.clear();
        this.resetChangeBlocksCaches();
        this.inlineViews.clear();
        this.pendingExternalChanges.clear();
        this.revertHistory = [];
        this.baselineGitContexts.clear();
        this.pausedGitRepositories.clear();
        this.snapshotInitialized = false;
        this.scanCoverage = undefined;
        this.baselineBuilding = true;
        this._onDidChangeBaselineState.fire('building');

        try {
            // Watch immediately, but classify paths and capture documents only
            // after ignore discovery. Startup events cannot establish a before-image.
            // The wall-clock boundary is used only to reject a synthetic/late
            // create when file birth/content metadata proves it predates watcher
            // activation. Ambiguous timestamps remain conservative uncertainty.
            this.initialWatchBoundaryMs = Date.now();
            this.initialWatchBoundaryMonotonicNs = process.hrtime.bigint();
            this.initialIgnoreEpoch = epoch;
            if (startupSupplementalPlan) {
                // Start builds a fresh baseline under the current watcher policy.
                // Obsolete stopped owners must not consume its budget or regain
                // live ownership before the new plan is installed. Match roots,
                // not just contained paths, so a narrower/wider plan can reown them.
                const desiredRoots = new Set(startupSupplementalPlan.targets);
                for (const [directory, entry] of [...this.supplementalDirectoryWatchers]) {
                    if (desiredRoots.has(entry.coverageRoot)) { continue; }
                    entry.watcher.dispose();
                    this.supplementalDirectoryWatchers.delete(directory);
                }
            }
            this.activateExternalWatchers(this.createExternalWatchers(epoch));
            void (async () => {
                // Start explicitly discards the old review, but must never lose
                // the independent observation obligation on an aborted scan.
                const transaction = this.beginBaselineTransaction(() => {
                    for (const root of previousImportedObligations) { this.importedCoverageObligations.add(root); }
                    this.baselineBuilding = true;
                    this.snapshotInitialized = false;
                    for (const root of previousImportedObligations) {
                        this.setSubtreeCoverageGap(root, this.importedCoverageRestartCode,
                            'Imported observation changed during baseline preparation; rebuild after activity settles.', false);
                    }
                });
                transaction.deferReady = true;
                let completed = false;
                try {
                    let supplemental: SupplementalCoverageInstall | undefined;
                    if (startupSupplementalPlan) {
                        supplemental = await this.installSupplementalCoverageTargets(
                            startupSupplementalPlan.targets, epoch, true
                        );
                        if (!this.isCurrentEpoch(epoch) || this.baselineTransaction !== transaction) { return; }
                        this.commitSupplementalCoverageTargets(startupSupplementalPlan.targets);
                    }
                    transaction.valid = this.freshBaselineCoverageGuard(retiredImports, supplemental, epoch);
                    await this.initializeWorkspaceSnapshots(transaction);
                    if (!transaction.readyPrepared || !this.isCurrentEpoch(epoch) || this.baselineTransaction !== transaction ||
                        !transaction.valid()) { return; }
                    if (supplemental) {
                        this.reconcileSupplementalCoverageAfterSuccessfulScan(supplemental);
                        if (!await this.flushPersistState(true, transaction) || !transaction.valid()) { return; }
                    }
                    completed = true;
                    this.endBaselineTransaction(transaction, true);
                    this.baselineBuilding = false;
                    this._onDidChangeBaselineState.fire('ready');
                } finally {
                    this.endBaselineTransaction(transaction, completed);
                    if (this.isCurrentEpoch(epoch)) { this.schedulePersistState(); }
                }
            })().catch(() => {
                if (this.isCurrentEpoch(epoch) && this.baselineBuilding) {
                    this.notifyMonitoringIssue('Code Diff Tracker: Baseline scan did not complete; review remains incomplete.');
                }
            });
        } catch (error) {
            this.initialWatchBoundaryMs = undefined;
            this.initialWatchBoundaryMonotonicNs = undefined;
            this.disposeFileWatchers();
            this.externalWatcherEnabled = false;
            this.notifyMonitoringIssue('Code Diff Tracker: Cannot establish file watcher coverage; baseline remains incomplete.');
            console.warn('Failed to start baseline recording', error);
        }
        this.schedulePersistState();

        this._onDidChangeRecordingState.fire(true);
        this.emitTrackChangesEvent({
            removedFiles,
            fullRefresh: true,
            baselineChanged: true
        });
        return true;
    }

    public stopRecording() {
        // Retry already promises a paused review. As with archive recovery,
        // let the finite restore finish before freezing/persisting its projection.
        if (this.savedSessionRetryActive && this.restoringEpoch !== undefined) { return; }
        if (this.archiveRestoreTask) { this.archiveRestoreStopRequested = true; return; }
        this.advanceEpoch();
        this.isRecording = false;
        this.baselineBuilding = false;
        this._onDidChangeBaselineState.fire('idle');
        this.clearAutomationSessions();
        this.clearExternalChangeTimers();
        this.clearDocumentChangeTimers();
        this.clearWatcherSuppressionTimers();
        this.disposeFileWatchers();
        this.resetChangeBlocksCaches();
        this.schedulePersistState();
        this._onDidChangeRecordingState.fire(false);
        this.emitTrackChangesEvent({ fullRefresh: true });
    }

    public clearDiffs() {
        const removedFiles = Array.from(this.trackedChanges.keys());
        this.clearTrackedChanges();
        this.lineChanges.clear();
        this.resetChangeBlocksCaches();
        this.inlineViews.clear();
        this.emitTrackChangesEvent({
            removedFiles,
            fullRefresh: true
        });
    }

    public resetBaselineToCurrentState(): Promise<boolean> {
        const epoch = this.sessionEpoch;
        return this.queueRecoveryAction(() => this.isCurrentEpoch(epoch) && !this.gitContextPending
            ? this.performBaselineReset() : Promise.resolve(false));
    }

    private async performBaselineReset(): Promise<boolean> {
        if (this.recoveryBlocked ||
            (this.baselineTransaction?.baselineRecovery?.prepared && !this.baselineTransaction.durablyCommitted)) { return false; }
        // Reset may supersede an unfinished Start. Restore that candidate's
        // tentative retirement before deriving this replacement plan as well.
        const rejectReplacement = this.cancelBaselineForReplacement();
        const previousEpoch = this.sessionEpoch;
        const plannedImportedObligations = [...this.importedCoverageObligations];
        const retiredImports = this.absentImportedCoverageTargets();
        let supplementalPlan: SupplementalCoveragePlan | undefined;
        let watchers: vscode.FileSystemWatcher[] | undefined;
        let preflightAccepted = false;
        try {
            supplementalPlan = this.isRecording && this.effectiveMonitoringScope.kind === 'configured'
                ? this.configuredSupplementalCoveragePlan(this.effectiveMonitoringScope, undefined, true) : undefined;
            if (supplementalPlan?.issue) {
                this.notifyMonitoringIssue(`Code Diff Tracker: Supplemental coverage cannot be rebuilt at ${supplementalPlan.issue}. Prior review is preserved.`);
                return false;
            }
            if (this.isRecording) {
                try {
                    await this.refreshIgnoreMatchers();
                    if (!this.isCurrentEpoch(previousEpoch)) { return false; }
                    if (!this.sameStringSet(plannedImportedObligations, [...this.importedCoverageObligations]) ||
                        retiredImports.some(root => this.importedCoverageTargetExistsForNewBaseline(root))) {
                        this.notifyMonitoringIssue('Code Diff Tracker: Imported coverage changed during baseline preparation. Prior review is preserved; retry after file activity settles.', 'check');
                        return false;
                    }
                    watchers = this.createExternalWatchers(previousEpoch + 1);
                } catch (error) {
                    this.reportExternalWatcherFailure(error);
                    return false;
                }
            }
            preflightAccepted = true;
        } finally {
            if (!preflightAccepted) { rejectReplacement(); }
        }
        // Creation handlers carry stronger provenance than a generic path read:
        // they can establish known absence and recursively discover imported
        // directories. advanceEpoch() cancels handlers from the old epoch, so
        // retain their kind for an exact rollback replay.
        const preResetCreations = new Map(
            [...this.activeCreations].map(([filePath, creation]) => [filePath, creation.duringScan] as const)
        );
        const preResetStartupEvents = new Map(this.initialIgnoreEvents);
        const previousScanUncertainFiles = new Set(this.scanUncertainFiles);
        const preResetExternalEvents = new Map<string, StartupEvent>();
        for (const { uri, kind } of this.activeExternalOperations.values()) {
            const previous = preResetExternalEvents.get(uri.fsPath);
            preResetExternalEvents.set(uri.fsPath, { uri, firstKind: previous?.firstKind ?? kind, kind });
        }
        const preResetObservedPaths = new Set<string>([
            ...this.pendingExternalChanges,
            ...this.externalChangeTimers.keys(),
            ...this.documentChangeTimers.keys(),
            ...this.scanUncertainFiles
        ]);
        preResetExternalEvents.forEach((_event, filePath) => preResetObservedPaths.delete(filePath));
        // advanceEpoch() intentionally clears same-session provenance. Keep a
        // copy so a failed replacement baseline can restore the old session
        // exactly; otherwise a change-first addition can no longer be upgraded
        // by a later create event after rollback.
        const previousPostBaselineUnknownFiles = new Set(this.postBaselineUnknownFiles);
        const epoch = this.advanceEpoch();
        if (watchers) { this.activateExternalWatchers(watchers, supplementalPlan?.targets); }
        if (!this.isRecording) {
            return this.clearStoppedBaseline(epoch);
        }

        const previous = {
            fileSnapshots: new Map(this.fileSnapshots),
            fileModes: new Map(this.fileModes),
            baselineExistingFiles: new Set(this.baselineExistingFiles),
            unresolvedBaselineFiles: new UnresolvedBaselineMap(this.unresolvedBaselineFiles),
            opaqueBaselineFiles: new Map(this.opaqueBaselineFiles),
            largeFileReminders: new Map(this.largeFileReminders),
            trackedChanges: new Map(this.trackedChanges),
            lineChanges: new Map(this.lineChanges),
            inlineViews: new Map(this.inlineViews),
            revertHistory: this.revertHistory.map(record => ({
                ...record,
                items: record.items.map(item => ({ ...item, before: { ...item.before }, after: { ...item.after } }))
            })),
            baselineGitContexts: new Map(this.baselineGitContexts),
            pausedGitRepositories: new Map(this.pausedGitRepositories),
            sessionWorkspaceRoots: [...this.sessionWorkspaceRoots],
            snapshotInitialized: this.snapshotInitialized,
            baselineBuilding: this.baselineBuilding,
            workspaceContextChanged: this.workspaceContextChanged,
            scanCoverage: this.scanCoverage,
            retainedReviewPaths: new Set(this.retainedReviewPaths),
            coverageGaps: new Map(this.coverageGaps),
            supplementalCoverageRoots: new Set(this.supplementalCoverageRoots),
            importedCoverageObligations: new Set(this.importedCoverageObligations),
            pendingScopeSuspendedPaths: new Set(this.pendingScopeSuspendedPaths),
            pendingExternalChanges: new Set(this.pendingExternalChanges),
            postBaselineUnknownFiles: previousPostBaselineUnknownFiles,
            scanUncertainFiles: previousScanUncertainFiles
        };
        const previousReviewPaths = [...previous.trackedChanges.keys()];
        let transaction!: BaselineTransaction;
        let replacementEvents = new Map<string, StartupEvent>();
        const restoreMemory = (): void => {
            const observedPaths = new Set([
                ...this.trackedChanges.keys(),
                ...this.pendingExternalChanges
            ]);
            this.fileSnapshots = previous.fileSnapshots;
            this.fileModes = previous.fileModes;
            this.baselineExistingFiles = previous.baselineExistingFiles;
            this.unresolvedBaselineFiles = previous.unresolvedBaselineFiles;
            this.opaqueBaselineFiles = previous.opaqueBaselineFiles;
            this.largeFileReminders = previous.largeFileReminders;
            this.trackedChanges = previous.trackedChanges;
            this.lineChanges = previous.lineChanges;
            this.inlineViews = previous.inlineViews;
            this.revertHistory = previous.revertHistory;
            this.baselineGitContexts = previous.baselineGitContexts;
            this.pausedGitRepositories = previous.pausedGitRepositories;
            this.sessionWorkspaceRoots = previous.sessionWorkspaceRoots;
            this.snapshotInitialized = previous.snapshotInitialized;
            this.baselineBuilding = previous.baselineBuilding;
            this.workspaceContextChanged = previous.workspaceContextChanged;
            this.scanCoverage = previous.scanCoverage === this.ignoreFingerprint ? previous.scanCoverage : undefined;
            this.retainedReviewPaths = new Set(previous.retainedReviewPaths);
            this.restoreCoverageGapsPreservingSupplemental(previous.coverageGaps, previous.supplementalCoverageRoots);
            this.importedCoverageObligations = new Set(previous.importedCoverageObligations);
            // Native ownership is not rolled back with the baseline maps. A
            // candidate may have retired an old handle or its inode may have
            // changed; restoring a descriptor alone cannot certify coverage.
            const staleRoots = new Set<string>();
            for (const [directory, owner] of this.supplementalDirectoryWatchers) {
                let current = owner.epoch === epoch;
                if (current) {
                    try { current = this.supplementalOwnerCurrent(directory, owner); }
                    catch { current = false; }
                }
                if (!current) { staleRoots.add(owner.coverageRoot); }
            }
            for (const root of previous.importedCoverageObligations) {
                const owner = this.supplementalDirectoryWatchers.get(path.resolve(root));
                if ((!owner || staleRoots.has(owner.coverageRoot)) && !this.coverageGaps.get(root)?.subtree) {
                    this.setSubtreeCoverageGap(root, this.importedCoverageRestartCode,
                        'Baseline rebuild was cancelled after direct observation changed; restore observation coverage before trusting this subtree.', false);
                }
            }
            this.pendingScopeSuspendedPaths = new Set(previous.pendingScopeSuspendedPaths);
            this.pendingExternalChanges = new Set([
                ...previous.pendingExternalChanges,
                ...preResetObservedPaths,
                ...observedPaths
            ].filter(filePath => !preResetCreations.has(filePath) &&
                !preResetExternalEvents.has(filePath) && !replacementEvents.has(filePath)));
            this.postBaselineUnknownFiles = new Set(previous.postBaselineUnknownFiles);
            this.scanUncertainFiles = new Set(previous.scanUncertainFiles);
            this.resetChangeBlocksCaches();
            this.trackedChangesVersion++;
            this.trackedChangesCacheVersion = -1;
        };
        const rollback = async (): Promise<void> => {
            if (!this.isCurrentEpoch(epoch)) { return; }
            // Events queued while the replacement baseline is in its startup-ignore
            // phase belong to the failed transaction. Freeze them before restoring
            // memory, then end that phase so replay cannot be deferred again.
            const startupEvents = new Map<string, StartupEvent>();
            const appendStartupEvent = (event: StartupEvent): void => {
                const existing = startupEvents.get(event.uri.fsPath);
                startupEvents.set(event.uri.fsPath, {
                    uri: event.uri,
                    firstKind: existing?.firstKind ?? event.firstKind,
                    kind: event.kind
                });
            };
            preResetStartupEvents.forEach(appendStartupEvent);
            if (previous.baselineBuilding) {
                for (const [filePath] of preResetCreations) {
                    appendStartupEvent({
                        uri: vscode.Uri.file(filePath),
                        firstKind: 'create',
                        kind: 'create'
                    });
                }
                preResetExternalEvents.forEach(appendStartupEvent);
            }
            if (this.initialIgnoreEpoch === epoch) {
                this.initialIgnoreEvents.forEach(appendStartupEvent);
            }
            replacementEvents = new Map(transaction.observedEvents ?? []);
            if (previous.baselineBuilding) {
                replacementEvents.forEach(appendStartupEvent);
            }
            this.initialIgnoreEpoch = undefined;
            this.initialIgnoreEvents.clear();

            // Replacement create handlers captured scanEvent against the candidate
            // baseline. They must not resume after old memory is restored and
            // overwrite replayed post-baseline creation evidence.
            for (const creation of this.activeCreations.values()) { creation.cancelled = true; }
            this.activeCreations.clear();

            this.endBaselineTransaction(transaction, false);

            if (previous.baselineBuilding && this.isRecording) {
                // advanceEpoch() cancelled the previous scan. Restoring only its
                // flags would strand the session in "Starting..." forever, so
                // resume discovery in the current epoch from the restored partial
                // evidence. Treat all creation/startup events seen across the
                // handoff as scan-time evidence; they must not establish a fresh
                // post-baseline absence while the prior baseline was incomplete.
                this.initialIgnoreEpoch = epoch;
                this.initialIgnoreEvents = startupEvents;
                try {
                    await this.initializeWorkspaceSnapshots();
                } catch (error) {
                    if (this.isCurrentEpoch(epoch)) {
                        this.reportPersistenceIssue(
                            'Failed to resume the interrupted baseline after Clear Diffs rollback.',
                            error
                        );
                    }
                }
            } else {
                const replayEvents = new Map<string, StartupEvent>();
                const appendReplayEvent = (event: StartupEvent): void => {
                    const existing = replayEvents.get(event.uri.fsPath);
                    replayEvents.set(event.uri.fsPath, {
                        uri: event.uri,
                        firstKind: existing?.firstKind ?? event.firstKind,
                        kind: event.kind
                    });
                };
                for (const [filePath] of preResetCreations) {
                    appendReplayEvent({ uri: vscode.Uri.file(filePath), firstKind: 'create', kind: 'create' });
                }
                preResetExternalEvents.forEach(appendReplayEvent);
                startupEvents.forEach(appendReplayEvent);
                replacementEvents.forEach(appendReplayEvent);

                if ([...replayEvents.values()].some(event => path.basename(event.uri.fsPath) === '.gitignore')) {
                    await this.refreshIgnoreMatchers();
                }
                for (const event of replayEvents.values()) {
                    if (!this.isCurrentEpoch(epoch)) { return; }
                    if (event.kind === 'delete') {
                        await this.onExternalFileDeleted(event.uri);
                    } else if (event.kind === 'create' || event.firstKind === 'create') {
                        await this.onExternalFileCreated(event.uri);
                    } else {
                        this.pendingExternalChanges.add(event.uri.fsPath);
                    }
                }
                await this.processPendingExternalChanges();
            }
            await this.flushPendingPersistence();
            this._onDidChangeBaselineState.fire(this.baselineBuilding ? 'building' : 'ready');
            this.emitTrackChangesEvent({ fullRefresh: true, baselineChanged: true });
        };

        transaction = this.beginBaselineTransaction(restoreMemory);
        transaction.observedEvents = new Map();
        transaction.deferReady = true;
        transaction.valid = () => this.isRecording && !this.recoveryBlocked &&
            !this.workspaceContextChanged && !this.gitContextPending;

        this.workspaceContextChanged = false;
        this.revertHistory = [];
        this.sessionWorkspaceRoots = this.getWorkspaceRoots();
        this.importedCoverageObligations = new Set(supplementalPlan?.importedTargets ??
            [...this.importedCoverageObligations].filter(root => this.sessionWorkspaceRoots.some(workspaceRoot =>
                this.pathBelongsToRoot(root, workspaceRoot)) && this.importedCoverageTargetExistsForNewBaseline(root)));
        this.clearRetiredImportedRestartGaps(previous.importedCoverageObligations);
        this.clearExternalChangeTimers();
        this.clearDocumentChangeTimers();
        this.pendingWriteFiles.clear();
        this.fileSnapshots = new Map();
        this.fileModes = new Map();
        this.baselineExistingFiles = new Set();
        this.unresolvedBaselineFiles = new UnresolvedBaselineMap();
        this.opaqueBaselineFiles = new Map();
        this.largeFileReminders = new Map();
        this.retainedReviewPaths = new Set();
        this.coverageGaps = new Map([...this.coverageGaps].filter(([, record]) =>
            this.isSupplementalCoverageGap(record)).map(([target,record])=>[target,{file:record.file,subtree:record.subtree}]));
        this.pendingScopeSuspendedPaths = new Set();
        this.clearTrackedChanges();
        this.lineChanges = new Map();
        this.resetChangeBlocksCaches();
        this.inlineViews = new Map();
        this.pendingExternalChanges = new Set();
        this.snapshotInitialized = false;
        this.scanCoverage = undefined;
        this.baselineBuilding = true;
        this._onDidChangeBaselineState.fire('building');

        try {
            this.initialIgnoreEpoch = epoch;
            const supplemental = supplementalPlan
                ? await this.installSupplementalCoverageTargets(supplementalPlan.targets, epoch, true)
                : undefined;
            if (!this.isCurrentEpoch(epoch)) { return false; }
            const coverageCurrent = this.freshBaselineCoverageGuard(retiredImports, supplemental, epoch);
            const contextCurrent = transaction.valid!;
            transaction.valid = () => contextCurrent() && coverageCurrent();
            await this.initializeWorkspaceSnapshots(transaction);
            let committed: boolean = transaction.readyPrepared === true && this.isCurrentEpoch(epoch) && this.baselineTransaction === transaction &&
                this.snapshotInitialized && (!transaction.valid || transaction.valid());
            if (committed && this.scanCoverage === this.ignoreFingerprint &&
                this.clearIgnoredUnresolvedAfterBaselineReset()) {
                // initializeWorkspaceSnapshots already crossed the Ready write
                // barrier. Persist this final policy-race cleanup through the
                // same transaction before exposing the reset as committed.
                committed = await this.flushPersistState(true, transaction) &&
                    this.isCurrentEpoch(epoch) &&
                    this.scanCoverage === this.ignoreFingerprint &&
                    (!transaction.valid || transaction.valid());
            }
            if (!committed) {
                await rollback();
                return false;
            }
            if (supplemental) {
                this.reconcileSupplementalCoverageAfterSuccessfulScan(supplemental);
                if (!await this.flushPersistState(true, transaction) ||
                    !this.isCurrentEpoch(epoch) ||
                    this.scanCoverage !== this.ignoreFingerprint ||
                    (transaction.valid && !transaction.valid())) {
                    await rollback();
                    return false;
                }
                this.commitSupplementalCoverageTargets(supplemental.desiredRoots);
            }
            this.endBaselineTransaction(transaction, true);
            this.baselineBuilding = false;
            this._onDidChangeBaselineState.fire('ready');
            if (!this.isCurrentEpoch(epoch)) { return true; }
            this.emitTrackChangesEvent({
                removedFiles: previousReviewPaths,
                fullRefresh: true,
                baselineChanged: true
            });
            return true;
        } catch (error) {
            if (this.isCurrentEpoch(epoch)) {
                this.reportPersistenceIssue('Clear Diffs baseline rebuild failed; prior review retained.', error);
                await rollback();
            }
            return false;
        } finally {
            if (this.baselineTransaction === transaction) {
                await rollback();
            }
        }
    }

    private async clearStoppedBaseline(epoch: number): Promise<boolean> {
        const previous = {
            fileSnapshots: this.fileSnapshots, fileModes: this.fileModes,
            baselineExistingFiles: this.baselineExistingFiles, unresolvedBaselineFiles: this.unresolvedBaselineFiles,
            opaqueBaselineFiles: this.opaqueBaselineFiles,
            largeFileReminders: this.largeFileReminders,
            revertHistory: this.revertHistory, baselineGitContexts: this.baselineGitContexts,
            pausedGitRepositories: this.pausedGitRepositories, sessionWorkspaceRoots: this.sessionWorkspaceRoots,
            snapshotInitialized: this.snapshotInitialized, baselineBuilding: this.baselineBuilding,
            workspaceContextChanged: this.workspaceContextChanged,
            scanCoverage: this.scanCoverage,
            effectiveMonitoringScope: this.effectiveMonitoringScope,
            retainedReviewPaths: this.retainedReviewPaths,
            coverageGaps: this.coverageGaps,
            importedCoverageObligations: this.importedCoverageObligations,
            pendingScopeSuspendedPaths: this.pendingScopeSuspendedPaths
        };
        const transaction = this.beginBaselineTransaction(() => { Object.assign(this, previous); });
        this.fileSnapshots = new Map();
        this.fileModes = new Map();
        this.baselineExistingFiles = new Set();
        this.unresolvedBaselineFiles = new UnresolvedBaselineMap();
        this.opaqueBaselineFiles = new Map();
        this.largeFileReminders = new Map();
        this.retainedReviewPaths = new Set();
        this.coverageGaps = new Map();
        this.pendingScopeSuspendedPaths = new Set();
        this.revertHistory = [];
        this.baselineGitContexts = new Map();
        this.pausedGitRepositories = new Map();
        this.sessionWorkspaceRoots = this.getWorkspaceRoots();
        this.importedCoverageObligations = new Set([...this.importedCoverageObligations].filter(root =>
            this.sessionWorkspaceRoots.some(workspaceRoot => this.pathBelongsToRoot(root, workspaceRoot))));
        if (this.effectiveMonitoringScope.kind === 'legacyV3') {
            this.effectiveMonitoringScope = this.createLegacyEffectiveScopeForRoots(this.sessionWorkspaceRoots);
        }
        this.workspaceContextChanged = false;
        this.scanCoverage = undefined;
        this.snapshotInitialized = true;
        this.baselineBuilding = true;
        let committed = false;
        try {
            // Persist an explicit empty, stopped session through the same durable
            // writer as Keep. Deleting several state files cannot be atomic.
            committed = await this.flushPersistState(true, transaction) && this.isCurrentEpoch(epoch);
            if (!committed) { return false; }
            this.endBaselineTransaction(transaction, true);
            this.baselineBuilding = false;
            this.pendingExternalChanges.clear();
            this.clearDiffs();
            return true;
        } finally {
            this.endBaselineTransaction(transaction, committed);
            if (!committed && this.isCurrentEpoch(epoch)) { await this.flushPendingPersistence(); }
            if (this.isCurrentEpoch(epoch)) { this._onDidChangeBaselineState.fire(this.getBaselineState()); }
        }
    }

    private createExternalWatchers(epoch: number): vscode.FileSystemWatcher[] {
        const watchers: vscode.FileSystemWatcher[] = [];
        try {
            for (const folder of this.getSupportedWorkspaceFolders()) {
                const pattern = new vscode.RelativePattern(folder, '**/*');
                watchers.push(this.createPathWatcher(pattern, epoch));
            }
            return watchers;
        } catch (error) {
            watchers.forEach(watcher => watcher.dispose());
            throw error;
        }
    }

    private createPathWatcher(pattern: vscode.RelativePattern, epoch: number): vscode.FileSystemWatcher {
        const watcher = vscode.workspace.createFileSystemWatcher(pattern);
        watcher.onDidChange(uri => this.dispatchExternalEvent(uri, 'change', epoch));
        watcher.onDidCreate(uri => this.dispatchExternalEvent(uri, 'create', epoch));
        watcher.onDidDelete(uri => this.dispatchExternalEvent(uri, 'delete', epoch));
        return watcher;
    }

    private ordinaryIgnorePolicyAffectsCoverage(): boolean {
        return this.effectiveMonitoringScope.kind !== 'configured' ||
            this.effectiveMonitoringScope.mode !== 'wholeWorkspace';
    }

    private deferMissingDirectoryRetirementEvent(uri: vscode.Uri, kind: StartupEvent['kind']): boolean {
        const retirement = this.missingDirectoryRetirement;
        if (!retirement || retirement.epoch !== this.sessionEpoch || uri.scheme !== 'file') { return false; }
        let deferred = false;
        let ownedDescendant = false;
        for (const target of retirement.targets) {
            if (this.pathBelongsToRoot(uri.fsPath,target) || this.pathBelongsToRoot(target,uri.fsPath)) {
                // One record per retained target. Preserve a wider ancestor
                // notification: narrowing it would lose known sibling changes.
                // Descendant signals still reconcile the target's current state
                // without inventing child creation or before-images.
                const observed = this.pathBelongsToRoot(target,uri.fsPath) ? uri.fsPath : target;
                const previous = retirement.dirty.get(target);
                retirement.dirty.set(target,{
                    path: previous && this.pathBelongsToRoot(observed,previous.path) ? previous.path : observed,
                    deleted: previous?.deleted === true || kind === 'delete'
                });
                if (uri.fsPath !== target && this.pathBelongsToRoot(uri.fsPath,target) &&
                    this.owningWorkspaceFolderForTraversal(uri.fsPath)?.uri.toString() ===
                    this.owningWorkspaceFolderForTraversal(target)?.uri.toString()) { ownedDescendant = true; }
                deferred = true;
            }
        }
        let retain = retirement.createdFiles.has(uri.fsPath);
        if (!retain && deferred && ownedDescendant && kind === 'create' && !this.isPathIgnored(uri)) {
            try { retain = fs.lstatSync(uri.fsPath).isFile(); }
            catch { /* Unverified metadata cannot establish a file before-image. */ }
        }
        if (retain) {
            if (!retirement.createdFiles.has(uri.fsPath) && retirement.createdFiles.size >= this.maxScopePreflightEntries) {
                retirement.overflow = true;
            } else {
                retirement.createdFiles.add(uri.fsPath);
                // Preserve the exact file evidence in the same queue consumed
                // by restore and runtime replay. Coarse directory notifications
                // stay in dirty and never grant child absence.
                this.queueRestoreEvent(uri,kind);
            }
        }
        if (deferred && kind === 'delete') { this.revokeQueuedDescendantCreations(uri.fsPath); }
        return deferred;
    }

    private revokeQueuedDescendantCreations(deletedPath: string): void {
        for (const target of this.directoryUnknownCandidates.keys()) {
            if (this.pathBelongsToRoot(target, deletedPath)) { this.directoryUnknownCandidates.delete(target); }
        }
        let existingDirectory=false;
        try { const stat=fs.lstatSync(deletedPath);existingDirectory=stat.isDirectory() && !stat.isSymbolicLink(); }
        catch { /* Missing or inaccessible ancestry cannot preserve proof. */ }
        // A Host delete can arrive after reconstruction and a newer exact file
        // create. Only that proof's captured physical ancestor chain can show
        // the notification belongs to an older directory generation. Always
        // reconcile the delete; preserve no exact-file or unknown-identity proof.
        const unchangedAncestor=(current?: (ancestor?: string)=>boolean) =>
            existingDirectory && !!current?.(deletedPath);
        for(const [target,item] of this.runtimeCreationPublications){
            if(this.pathBelongsToRoot(target,deletedPath) && !unchangedAncestor(item.current)){this.rejectRuntimeCreationPublication(item,false,true);}
        }
        for (const [target,event] of this.restoreEvents) {
            if (target !== deletedPath && this.pathBelongsToRoot(target,deletedPath) && event.kind === 'create' && !unchangedAncestor(event.creationCurrent)) {
                this.restoreEvents.set(target,{uri:event.uri,kind:'change',reconcileDirectory:true});
            }
        }
        for (const event of this.activeQueuedCreations) {
            if (!event.revoked && this.pathBelongsToRoot(event.uri.fsPath,deletedPath) && !unchangedAncestor(event.creationCurrent)) {
                event.revoked = true;
                const queued = this.restoreEvents.get(event.uri.fsPath);
                if (!queued || queued.kind === 'change') {
                    this.restoreEvents.set(event.uri.fsPath,{uri:event.uri,kind:'change',reconcileDirectory:true});
                }
            }
        }
    }

    // On Linux a remove/mkdir pair in one filesystem tick can recycle both
    // the inode and birthtime. Keep the original directory allocated only
    // while a create notification can authorize an empty before-image.
    private pinCreationDirectory(directory: string, identity: fs.BigIntStats): () => void {
        const key = `${identity.dev}:${identity.ino}`;
        let entry = this.creationDirectoryPins.get(key);
        if (!entry) {
            if (this.creationDirectoryPins.size >= this.maxCreationDirectoryPins) {
                throw new Error('Directory creation proof capacity reached');
            }
            const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
            try {
                if (!this.supplementalIdentityMatches(fs.fstatSync(fd, {bigint:true}), identity)) {
                    throw new Error('Directory changed before creation proof was acquired');
                }
            } catch (error) {
                fs.closeSync(fd);
                throw error;
            }
            entry = {fd, users:0};
            this.creationDirectoryPins.set(key, entry);
        }
        entry.users++;
        let released = false;
        return () => {
            if (released) { return; }
            released = true;
            if (--entry.users === 0) {
                this.creationDirectoryPins.delete(key);
                fs.closeSync(entry.fd);
            }
        };
    }

    private captureFileCreationContext(
        uri: vscode.Uri,
        options: { allowMissing?: boolean; directory?: boolean; pinParent?: boolean; createdDirectory?: fs.BigIntStats } = {}
    ): CreationCheck | undefined {
        const directory = options.directory || !!options.createdDirectory;
        const epoch=this.sessionEpoch,scope=this.effectiveMonitoringScope,generation=this.coverageGeneration;
        const folder=this.owningWorkspaceFolderForTraversal(uri.fsPath);
        if (!folder || this.isPathIgnored(uri) || this.validateResourceTarget(uri.fsPath)) { return undefined; }
        const parent=path.dirname(uri.fsPath),owner=folder.uri.toString();
        const fileTypeCurrent=():boolean => {
            try { const stat=fs.lstatSync(uri.fsPath);return directory ? stat.isDirectory() && !stat.isSymbolicLink() : stat.isFile(); }
            catch(error) { return !!options.allowMissing && this.isFileNotFound(error); }
        };
        try {
            const identity=fs.statSync(parent,{bigint:true});
            if (!identity.isDirectory() || !fileTypeCurrent()) { return undefined; }
            const ancestors=new Map<string,fs.BigIntStats>();
            for(let directory=parent;this.pathBelongsToRoot(directory,folder.uri.fsPath);directory=path.dirname(directory)){
                if(ancestors.size>=this.maxPathIdentityPreparationEntries){return undefined;}
                const ancestor=directory===parent?identity:fs.statSync(directory,{bigint:true});
                if(!ancestor.isDirectory()){return undefined;}
                ancestors.set(path.resolve(directory),ancestor);
                if(path.resolve(directory)===path.resolve(folder.uri.fsPath)){break;}
            }
            const check: CreationCheck = (deletedAncestor?: string) => {
                if (!this.isCurrentEpoch(epoch) || this.effectiveMonitoringScope!==scope ||
                    this.coverageGeneration!==generation || (deletedAncestor && !ancestors.has(path.resolve(deletedAncestor))) || this.isPathIgnored(uri) ||
                    this.owningWorkspaceFolderForTraversal(uri.fsPath)?.uri.toString()!==owner) { return false; }
                try { return !this.validateResourceTarget(uri.fsPath) && fileTypeCurrent() &&
                    [...ancestors].every(([directory,ancestor])=>
                        this.supplementalIdentityMatches(fs.statSync(directory,{bigint:true}),ancestor)); }
                catch { return false; }
            };
            if (process.platform === 'linux') {
                if (options.createdDirectory) { check.release = this.pinCreationDirectory(uri.fsPath, options.createdDirectory); }
                else if (options.pinParent) { check.release = this.pinCreationDirectory(parent, identity); }
            }
            return check;
        } catch { return undefined; }
    }

    private queuedEventNeedsObservation(event: QueuedExternalEvent): boolean {
        if (event.reconcileDirectory || event.revoked) { return true; }
        if (event.kind === 'create') {
            return !event.creationCurrent?.();
        }
        return false;
    }

    private async replayQueuedCreation(event: QueuedExternalEvent, observeStopped = false): Promise<void> {
        const epoch = this.sessionEpoch;
        if (this.activeQueuedCreations.size >= this.maxScopePreflightEntries) {
            event.creationCurrent?.release?.();
            await this.pauseRecordingForUnpersistableCoverage('In-flight file creation proof exceeded the bounded reconstruction allowance; original baselines are preserved.');
            return;
        }
        const current = (ancestor?: string) => this.isCurrentEpoch(epoch) && !event.revoked && !this.queuedEventNeedsObservation(event) &&
            (!ancestor || !!event.creationCurrent?.(ancestor));
        this.activeQueuedCreations.add(event);
        try { await this.onExternalFileCreated(event.uri,false,undefined,observeStopped,undefined,current); }
        finally {
            this.activeQueuedCreations.delete(event);
            try {
                if (this.isCurrentEpoch(epoch) && !event.revoked && this.queuedEventNeedsObservation(event)) {
                    const queued = this.restoreEvents.get(event.uri.fsPath);
                    if (!queued || queued.kind === 'change') { this.queueRestoreEvent(event.uri,'change',true); }
                }
            } finally { event.creationCurrent?.release?.(); }
        }
    }

    private queueRestoreEvent(uri: vscode.Uri, kind: 'change' | 'create' | 'delete', reconcileDirectory = false): void {
        if (kind === 'delete') { this.revokeQueuedDescendantCreations(uri.fsPath); }
        const previous = this.restoreEvents.get(uri.fsPath);
        let creationCurrent=kind==='change' && previous?.kind==='create' ? previous.creationCurrent : undefined;
        if (kind === 'create' && !reconcileDirectory) {
            // Host watchers can also report only a populated directory's create.
            // Classify before queueing: discovery and concurrent directory scans
            // consult this queue before the event itself reaches the drain.
            creationCurrent=this.captureFileCreationContext(uri, {pinParent:true});
            reconcileDirectory=!creationCurrent;
        }
        this.restoreEvents.set(uri.fsPath,{
            uri, kind:kind==='change' && previous?.kind==='create' ? 'create' : kind,
            creationCurrent,
            // A new independent file create starts fresh proof after deletion;
            // changes alone cannot revive the revoked incarnation's evidence.
            reconcileDirectory:reconcileDirectory || (kind !== 'create' && previous?.reconcileDirectory)
        });
    }

    private dispatchExternalEvent(uri: vscode.Uri, kind: 'change' | 'create' | 'delete', epoch: number, reconcileDirectory = false): void {
        if (!this.isCurrentEpoch(epoch)) { return; }
        if (uri.scheme === 'file') { uri = vscode.Uri.file(this.canonicalTrackingPath(uri.fsPath)); }
        if (kind === 'delete') { this.revokeQueuedDescendantCreations(uri.fsPath); }
        // Both matcher implementations also read workspace-root repository
        // excludes. Treat their events as policy invalidation during restore,
        // even though .git metadata is not a tracked review resource.
        if (this.archiveRestoreTask && this.getSupportedWorkspaceFolders().some(folder =>
            this.canonicalTrackingPath(path.join(folder.uri.fsPath, '.git', 'info', 'exclude')) === uri.fsPath)) {
            this.archiveRestorePolicyChanged = true;
        }
        if (path.basename(uri.fsPath) === '.gitignore') {
            if (this.archiveRestoreTask) { this.archiveRestorePolicyChanged = true; }
            if (this.ordinaryIgnorePolicyAffectsCoverage()) {
                this.scanCoverage = undefined;
                this.schedulePersistState();
            }
            this.refreshIgnoreMatchersAfterLivePolicyChange();
        }
        if (this.deferMissingDirectoryRetirementEvent(uri,kind)) { return; }
        if (this.restoringEpoch === epoch) {
            if (this.deferCoverageRecheckEvent(uri, kind, reconcileDirectory)) { return; }
            // A change does not invalidate the evidence that a path
            // was created. Delete replaces it; a later create starts
            // a new incarnation. Directory-only notifications still need proof.
            this.queueRestoreEvent(uri,kind,reconcileDirectory);
            return;
        }
        if (kind === 'create' && !reconcileDirectory) { void this.onExternalFileCreatedEvent(uri); }
        else if (kind === 'delete') { void this.onExternalFileDeleted(uri); }
        else { void this.onExternalFileChanged(uri); }
    }

    private deferArchiveRestoreEvent(uri: vscode.Uri, kind: 'change' | 'create' | 'delete'): boolean {
        if (!this.archiveRestoreTask || this.restoringEpoch !== this.sessionEpoch ||
            !this.isCurrentEpoch(this.sessionEpoch) || uri.scheme !== 'file') { return false; }
        // Editor saves and workspace operations are independent evidence even
        // when the filesystem watcher has not delivered its notification yet.
        this.dispatchExternalEvent(uri, kind, this.sessionEpoch);
        return true;
    }

    private deferCoverageRecheckEvent(uri: vscode.Uri, kind: 'change' | 'create' | 'delete', reconcileDirectory = false): boolean {
        if (this.coverageRecheckEpoch !== this.sessionEpoch || this.restoringEpoch !== this.sessionEpoch) { return false; }
        const scope=this.committedScopeDuringApply ?? this.effectiveMonitoringScope;
        const parts=uri.fsPath.split(path.sep).map(part=>part.toLowerCase());
        if (scope.kind==='configured' && !parts.includes('.git') && parts[parts.length-1]!=='.gitignore' &&
            !this.coverageGaps.get(uri.fsPath)?.file && !this.trackedChanges.has(uri.fsPath) &&
            this.explicitlyExcludedFromBothScopes(uri,scope,scope)) { return true; }
        if (!this.restoreEvents.has(uri.fsPath) && this.restoreEvents.size >= this.maxScopePreflightEntries) {
            this.coverageRecheckOverflow = true;
            if (!this.coverageRecheckSelection || this.coverageRecheckSelection(uri.fsPath)) { this.coverageRecheckSelectedOverflow=true; }
            const folder=this.owningWorkspaceFolderForTraversal(uri.fsPath);
            if(folder){this.coverageRecheckOverflowRoots.add(folder.uri.fsPath);}
            else{for(const root of this.sessionWorkspaceRoots){this.coverageRecheckOverflowRoots.add(root);}}
            return true;
        }
        this.queueRestoreEvent(uri,kind,reconcileDirectory);
        return true;
    }

    private readonly maxImportedDirectoryWatchers = 256;

    private pruneIgnoredImportedDirectoryWatchers(): void {
        for (const [directory, entry] of this.importedDirectoryWatchers) {
            if (this.isPathIgnored(vscode.Uri.file(directory), true)) {
                entry.watcher.dispose();
                // Retain discovery/provenance, not an active OS resource.
                entry.epoch = -1;
            }
        }
    }

    private isImportedDirectoryCoverageGap(record: CoverageGapRecord | undefined): boolean {
        const reasonCode = record?.subtree?.reasonCode;
        return reasonCode === 'directory-scan-coverage-gap' ||
            reasonCode === 'directory-runtime-coverage-gap';
    }

    private restoreImportedDirectoryCoverageObligations(): void {
        for (const [targetPath, record] of this.coverageGaps) {
            if (!this.isImportedDirectoryCoverageGap(record)) { continue; }
            const directory = path.resolve(targetPath);
            const provenAbsent = record.subtree?.reasonCode === 'directory-runtime-coverage-gap';
            const existing = this.importedDirectoryWatchers.get(directory);
            if (existing) {
                existing.provenAbsent = provenAbsent;
                if (existing.epoch === this.sessionEpoch) {
                    this.pendingImportedDirectoryReconciliation.add(directory);
                }
                continue;
            }
            // Persistence stores the uncertainty, not an OS handle. A no-op
            // placeholder is enough for resumeImportedDirectoryWatchers() to
            // rebuild the direct watch before the gap can be retired.
            this.importedDirectoryWatchers.set(directory, {
                watcher: { dispose: () => undefined },
                epoch: -1,
                provenAbsent
            });
        }
    }

    private reconcileImportedDirectoryCoverageAfterSuccessfulScan(
        epoch: number,
        directories?: readonly string[]
    ): void {
        const targets = directories ?? [...this.pendingImportedDirectoryReconciliation];
        for (const targetPath of targets) {
            const directory = path.resolve(targetPath);
            const record = this.coverageGaps.get(directory);
            if (!this.isImportedDirectoryCoverageGap(record)) {
                this.pendingImportedDirectoryReconciliation.delete(targetPath);
                this.pendingImportedDirectoryReconciliation.delete(directory);
                continue;
            }
            // The legacy resume scan has no configured-scope owner handoff or
            // durable restart descriptor. Preserve old gap-only records until
            // explicit Recheck certifies their independent observation owner.
            if (this.effectiveMonitoringScope.kind === 'configured') { continue; }
            const entry = this.importedDirectoryWatchers.get(directory);
            if (entry?.epoch !== epoch || this.validateResourceTarget(directory)) {
                // Keep the obligation pending: a later refresh may restore the
                // direct watch, and only a subsequent successful scan may clear it.
                continue;
            }
            try {
                if (!fs.lstatSync(directory).isDirectory()) { continue; }
            } catch {
                continue;
            }
            this.clearCoverageGap(directory, 'subtree');
            if (this.fileSnapshots.has(directory) && !this.baselineExistingFiles.has(directory)) {
                this.clearAbsentDirectorySentinel(directory);
            }
            this.pendingImportedDirectoryReconciliation.delete(targetPath);
            this.pendingImportedDirectoryReconciliation.delete(directory);
        }
    }

    private async resumeImportedDirectoryWatchers(epoch: number, version: number): Promise<void> {
        const previous = this.importedDirectoryResumePromise;
        const operation = (async () => {
            await previous;
            if (!this.isCurrentEpoch(epoch) || version !== this.ignoreRefreshVersion) { return; }
            await this.performImportedDirectoryResume(epoch, version);
        })();
        // A newer refresh must wait until older physical installation finishes,
        // then inherit its reconciliation obligation. This queue covers only
        // watch installation, never the ignore-refresh promise that calls it.
        this.importedDirectoryResumePromise = operation.catch(() => undefined);
        await operation;
    }

    private async performImportedDirectoryResume(epoch: number, version: number): Promise<void> {
        if (!this.isRecording || !this.externalWatcherEnabled) { return; }
        const preparationBudget = { remainingEntries: this.maxScopePreflightEntries };
        for (const [directory, previous] of Array.from(this.importedDirectoryWatchers)) {
            if (!this.isCurrentEpoch(epoch) || version !== this.ignoreRefreshVersion) { return; }
            if (this.importedDirectoryWatchers.get(directory)?.epoch === epoch ||
                this.isPathIgnored(vscode.Uri.file(directory), true)) { continue; }
            try {
                if (!fs.lstatSync(directory).isDirectory()) { this.removeImportedDirectoryWatchers(directory); continue; }
                // Register before exposing active watches to overlapping refreshes.
                this.pendingImportedDirectoryReconciliation.add(directory);
                await this.watchImportedTree(directory, epoch, previous.provenAbsent, preparationBudget);
            } catch (error) {
                if (!this.isCurrentEpoch(epoch) || version !== this.ignoreRefreshVersion) { return; }
                if (this.isFileNotFound(error)) { this.removeImportedDirectoryWatchers(directory); }
                else { await this.markCreatedDirectoryUnavailable(directory, 'Imported directory watch coverage could not be restored; rebuild after resolving the watcher failure', !previous.provenAbsent, epoch, version); }
            }
        }
    }

    private activeDirectDirectoryWatcherCount(epoch: number): number {
        const imported = Array.from(this.importedDirectoryWatchers.values()).filter(entry => entry.epoch === epoch).length;
        const supplemental = Array.from(this.supplementalDirectoryWatchers.values()).filter(entry => entry.epoch === epoch).length;
        return imported + supplemental;
    }

    private isSupplementalCoverageGap(record: CoverageGapRecord | undefined): boolean {
        return record?.subtree?.reasonCode.startsWith('supplemental-watcher-') === true ||
            record?.subtree?.reasonCode === this.importedCoverageRestartCode;
    }

    private importedCoverageTargetExistsForNewBaseline(root: string): boolean {
        try { return fs.lstatSync(root).isDirectory(); }
        catch (error) {
            // Only a proven missing target is retired for a new baseline.
            // Permission or identity uncertainty must still fail visibly.
            return !this.isFileNotFound(error) && (error as NodeJS.ErrnoException)?.code !== 'ENOTDIR';
        }
    }

    private absentImportedCoverageTargets(): string[] {
        return [...this.importedCoverageObligations].filter(root =>
            !!this.owningWorkspaceFolderForTraversal(root) && !this.importedCoverageTargetExistsForNewBaseline(root));
    }

    private freshBaselineCoverageGuard(
        retiredImports: readonly string[],
        install: SupplementalCoverageInstall | undefined,
        epoch: number
    ): () => boolean {
        // An absent path is a candidate retirement, not an enduring fact.
        // Keep checking through the durable Ready barrier, not just after the
        // first await. Successful owners must still bind the physical entries
        // that were scanned; a live fs.watch handle alone is insufficient.
        const roots = new Set(install?.successfulRoots ?? []);
        const owners = new Map([...this.supplementalDirectoryWatchers]
            .filter(([, owner]) => roots.has(owner.coverageRoot))
            .map(([directory, owner]) => [directory, { owner, revision: owner.eventRevision ?? 0 }]));
        return () => this.isCurrentEpoch(epoch) &&
            retiredImports.every(root => !this.importedCoverageTargetExistsForNewBaseline(root)) &&
            [...roots].every(root => this.supplementalTargetActive(root, epoch)) &&
            [...owners].every(([directory, { owner, revision }]) => {
                if (this.supplementalDirectoryWatchers.get(directory) !== owner || owner.epoch !== epoch ||
                    (owner.eventRevision ?? 0) !== revision) { return false; }
                try { return this.supplementalOwnerCurrent(directory, owner); }
                catch { return false; }
            });
    }

    private importedCoverageTargets(
        scope: EffectiveMonitoringScope,
        identityBudget: PathIdentityWorkBudget,
        newBaseline = false
    ): string[] {
        return [...this.importedCoverageObligations].filter(root => {
            if (identityBudget.exhausted) { return false; }
            if (newBaseline && !this.importedCoverageTargetExistsForNewBaseline(root)) { return false; }
            // A deferred observation may have outlived the directory type.
            // Preserve its descriptor/evidence until Recheck's transaction,
            // but do not overwrite that evidence with an impossible install.
            if (this.deferredRecheckEvidence(this.coverageGaps.get(root)) && !this.validateResourceTarget(root)) {
                try { if(fs.lstatSync(root).isFile()){return false;} }
                catch { /* Unknown kind still requires its original owner. */ }
            }
            const folder = this.owningWorkspaceFolderForTraversal(root);
            if (!folder) { return false; }
            if (scope.kind !== 'configured') { return true; }
            const relative = this.toPosixPath(path.relative(folder.uri.fsPath, root));
            const decision = evaluateConfiguredScope(scope, this.workspaceRootIdentityForFolder(folder), relative, false, true, identityBudget);
            // Unknown identity retains the obligation; installation must fail
            // visibly. Only an intentional scope boundary retires it.
            return decision.source !== 'explicitExclude';
        });
    }

    private deferredRecheckEvidence(record: CoverageGapRecord | undefined): CoverageGapEvidence | undefined {
        if(record?.unprovenDirectoryObservation){return record.subtree ?? record.file;}
        return [record?.subtree,record?.file].find(evidence=>evidence?.reason===DEFERRED_RECHECK_REASON &&
            (evidence.reasonCode==='coverage-recheck-incomplete' || evidence.reasonCode===this.importedCoverageRestartCode));
    }

    private isDeferredDirectoryCoverageGap(target: string, record: CoverageGapRecord | undefined): boolean {
        const evidence=record?.subtree;
        // Older candidate writers wrapped imported obligations while retaining
        // this exact deferred-observation reason. Keep that narrow migration
        // distinguishable from unrelated imported/restart uncertainty.
        return !!evidence && !this.sessionWorkspaceRoots.some(root=>path.resolve(root)===path.resolve(target)) &&
            (evidence.reasonCode==='coverage-recheck-incomplete' ||
                (evidence.reasonCode===this.importedCoverageRestartCode && evidence.reason===DEFERRED_RECHECK_REASON) ||
                ((evidence.reasonCode==='directory-runtime-coverage-gap' || evidence.reasonCode===this.importedCoverageRestartCode) &&
                    evidence.reason.startsWith(DIRECTORY_PUBLICATION_REASON)));
    }

    private persistedCoverageGap(
        record: CoverageGapRecord | undefined,
        importedCoverageRequired: boolean
    ): PersistedCoverageGapRecord {
        if (!importedCoverageRequired) { return { ...record }; }
        return { ...record, importedCoverageRequired: true, subtree:
            record?.subtree?.reasonCode.startsWith('pending-scope-') ||
            record?.subtree?.reasonCode==='coverage-recheck-incomplete' ? record.subtree : {
                targetKind: 'subtree',
                reasonCode: this.importedCoverageRestartCode,
                ...(record?.subtree?.scopeOperationRevision ? {scopeOperationRevision:record.subtree.scopeOperationRevision} : {}),
                reason: record?.subtree?.reason ??
                    this.importedCoverageRestartReason
            }
        };
    }

    private persistedCoverageGaps(): Map<string, PersistedCoverageGapRecord> {
        const gaps = new Map<string, PersistedCoverageGapRecord>(this.coverageGaps);
        for (const root of this.importedCoverageObligations) {
            // A pending scope and an imported owner are independent facts. Both
            // must survive even while one diagnostic occupies the subtree slot.
            gaps.set(root, this.persistedCoverageGap(gaps.get(root), true));
        }
        return gaps;
    }

    private clearRetiredImportedRestartGaps(previous: ReadonlySet<string>): void {
        for (const root of previous) {
            if (!this.importedCoverageObligations.has(root) &&
                this.coverageGaps.get(root)?.subtree?.reasonCode === this.importedCoverageRestartCode) {
                // This diagnostic encodes only the retired owner. Keeping it
                // would let the legacy reason-code reader resurrect the owner.
                this.clearCoverageGap(root, 'subtree', false);
            }
        }
    }

    private async prepareImportedCoverageHandoff(
        root: string,
        epoch: number,
        budget: { remainingEntries: number },
        creationIsCurrent: () => boolean,
        observeStopped = false,
        reuseHealthyOwners = false
    ): Promise<ImportedCoverageHandoff> {
        const folder = this.owningWorkspaceFolderForTraversal(root);
        if (!folder) { throw new Error('Imported directory has no workspace owner'); }
        const owns = (directory: string): boolean => this.pathBelongsToRoot(directory, root) &&
            this.workspaceFolderOwnsTraversalPath(folder, directory);
        const bridges = new Map([...this.importedDirectoryWatchers].filter(([directory, entry]) =>
            owns(directory) && entry.epoch === epoch));
        if (!bridges.has(root) && !(reuseHealthyOwners && this.canReuseSupplementalDirectoryOwner(root,epoch))) {
            throw new Error('Imported bridge ownership is incomplete');
        }
        const ignoreRevision = this.ignorePolicyRevision;
        const ignoreVersion = this.ignoreRefreshVersion;
        const generation = this.coverageGeneration;
        const policyRevision = this.watcherCoverageRevision;
        const scope = this.effectiveMonitoringScope;
        const contextCurrent = (): boolean => creationIsCurrent() && (this.isRecording || observeStopped) &&
            !this.baselineBuilding && !this.baselineTransaction && !this.scopeApplyPreflight &&
            this.effectiveMonitoringScope === scope && this.ignorePolicyRevision === ignoreRevision &&
            this.ignoreRefreshVersion === ignoreVersion && this.coverageGeneration === generation &&
            this.watcherCoverageRevision === policyRevision &&
            this.owningWorkspaceFolderForTraversal(root)?.uri.toString() === folder.uri.toString();
        if (!contextCurrent()) { throw new Error('Imported coverage preparation was superseded'); }
        // The descriptor is included in the same first durable publication as
        // child baselines, including when replacement installation fails.
        this.importedCoverageObligations.add(root);
        const coverageRoot = [...this.supplementalCoverageRoots].find(target =>
            this.pathBelongsToRoot(root, target) && this.workspaceFolderOwnsTraversalPath(folder, target)) ?? root;
        const acquired = new Map<string, SupplementalDirectoryWatch>();
        const claim = Symbol();
        await this.watchSupplementalTree(root, coverageRoot, epoch, budget, acquired, claim, contextCurrent);
        if (!contextCurrent()) {
            for (const [directory, entry] of acquired) {
                if (this.supplementalDirectoryWatchers.get(directory) === entry &&
                    (entry.epoch === epoch || entry.epoch === -1) && entry.preparationClaim === claim &&
                    !this.supplementalCoverageRoots.has(entry.coverageRoot)) {
                    entry.watcher.dispose();
                    this.supplementalDirectoryWatchers.delete(directory);
                }
            }
            throw new Error('Imported coverage preparation was superseded');
        }
        this.supplementalCoverageRoots.add(coverageRoot);
        const owners = new Map([...this.supplementalDirectoryWatchers].filter(([directory, entry]) =>
            owns(directory) && entry.coverageRoot === coverageRoot));
        const revisions = new Map([...bridges.values(), ...owners.values()].map(entry => [entry, entry.eventRevision ?? 0]));
        const gaps = new Map([...this.coverageGaps].filter(([directory]) => owns(directory))
            .map(([directory, record]) => [directory, record.subtree]));
        return { bridges, owners, gaps, stillCurrent: onActivity => {
            if (!contextCurrent()) { return false; }
            let changed = false;
            for (const [directory, entry] of bridges) {
                if (this.importedDirectoryWatchers.get(directory) !== entry || entry.epoch !== epoch ||
                    !owners.has(directory)) { return false; }
                if ((entry.eventRevision ?? 0) !== revisions.get(entry)) { changed = true; }
            }
            for (const [directory, entry] of owners) {
                if (this.supplementalDirectoryWatchers.get(directory) !== entry || entry.epoch !== epoch) { return false; }
                if ((entry.eventRevision ?? 0) !== revisions.get(entry)) { changed = true; }
                try {
                    if (!this.supplementalOwnerCurrent(directory, entry)) { return false; }
                } catch { return false; }
            }
            for (const [directory, entry] of this.importedDirectoryWatchers) {
                if (owns(directory) && entry.epoch === epoch && bridges.get(directory) !== entry) { return false; }
            }
            for (const [directory, record] of this.coverageGaps) {
                if (!owns(directory) || record.subtree === gaps.get(directory)) { continue; }
                if (record.subtree?.reasonCode !== 'supplemental-watcher-directory-change-gap' ||
                    !this.restoreEvents.get(directory)?.reconcileDirectory) { return false; }
                changed = true;
            }
            if (changed) { onActivity?.(); }
            return !changed;
        } };
    }

    private releaseImportedCoverageBridges(handoff: ImportedCoverageHandoff): void {
        for (const [directory, entry] of handoff.bridges) {
            // Containment alone cannot release another nested workspace owner.
            if (this.importedDirectoryWatchers.get(directory) !== entry) { continue; }
            entry.watcher.dispose();
            this.importedDirectoryWatchers.delete(directory);
            this.pendingImportedDirectoryReconciliation.delete(directory);
        }
    }

    private classifySupplementalWatcherFailure(error: unknown): CoverageGapEvidence {
        const code = (error as NodeJS.ErrnoException)?.code;
        const message = error instanceof Error ? error.message : String(error);
        if (code === 'DT_DIRECT_WATCH_CAPACITY') {
            return {
                targetKind: 'subtree',
                reasonCode: 'supplemental-watcher-capacity-gap',
                reason: 'Supplemental watcher capacity is exhausted; narrow the monitoring scope or reduce direct watcher usage. Observation coverage remains unverified.'
            };
        }
        if (code === 'ENOSPC' || code === 'EMFILE' || code === 'ENFILE') {
            return {
                targetKind: 'subtree',
                reasonCode: 'supplemental-watcher-system-limit-gap',
                reason: `Supplemental watcher installation hit the system watcher limit (${code}); restore watcher capacity or narrow the monitoring scope. Observation coverage remains unverified.`
            };
        }
        if (code === 'DT_SUPPLEMENTAL_PREPARATION_LIMIT') {
            return {
                targetKind: 'subtree',
                reasonCode: 'supplemental-watcher-preparation-gap',
                reason: 'Supplemental watcher discovery exceeded the bounded preparation allowance; narrow the monitored subtree before retrying coverage verification.'
            };
        }
        return {
            targetKind: 'subtree',
            reasonCode: 'supplemental-watcher-installation-gap',
            reason: `Supplemental watcher coverage could not be established${message ? `: ${message}` : ''}. Narrow the scope or resolve the watcher failure before retrying coverage verification.`
        };
    }

    private supplementalIdentityMatches(current: fs.BigIntStats, identity: fs.BigIntStats): boolean {
        return current.isDirectory() && !current.isSymbolicLink() &&
            current.dev === identity.dev && current.ino === identity.ino &&
            current.birthtimeNs === identity.birthtimeNs;
    }

    private canReuseSupplementalDirectoryOwner(directory: string, epoch: number): boolean {
        const owner = this.supplementalDirectoryWatchers.get(directory);
        if (owner?.epoch !== epoch || !this.supplementalCoverageRoots.has(owner.coverageRoot)) { return false; }
        const folder = this.owningWorkspaceFolderForTraversal(directory);
        if (!folder || !this.workspaceFolderOwnsTraversalPath(folder,owner.coverageRoot)) { return false; }
        try { return this.supplementalOwnerCurrent(directory,owner); }
        catch { return false; }
    }

    private scopeOwnerFailureRevision(owner: SupplementalDirectoryWatch): string | undefined {
        const cause = owner.scopeOperation;
        return this.isCurrentEpoch(owner.epoch) && cause?.activity.active &&
            cause.revision === this.effectiveMonitoringScope.scopeRevision ? cause.revision : undefined;
    }

    private invalidateSupplementalDirectoryIdentity(directory: string, entry: SupplementalDirectoryWatch): void {
        if (!this.isCurrentEpoch(entry.epoch) || this.supplementalDirectoryWatchers.get(directory) !== entry) { return; }
        const epoch = entry.epoch;
        const scopeRevision = this.scopeOwnerFailureRevision(entry);
        const missing = this.confirmedMissingDirectory(directory);
        entry.watcher.dispose();
        this.setUnprovenDirectoryCoverageGap(
            missing || entry.observationDirectory ? directory : entry.coverageRoot,
            'supplemental-watcher-identity-gap',
            'A watched directory was removed or replaced; observation coverage is being reconciled against the original baseline.',
            true,scopeRevision
        );
        // A native handle follows the old inode. Reconcile the path even when
        // Windows omits the corresponding Host/self-rename notification.
        if (missing || entry.observationDirectory) {
            // A reconstruction witness proves a directory needs observation,
            // not that each child had an empty before-image. Retain that source
            // even after certification, while restoration awaits intent cleanup.
            this.dispatchExternalEvent(vscode.Uri.file(directory), missing ? 'delete' : 'create', epoch, !!entry.observationDirectory);
        }
    }

    private confirmedMissingDirectory(directory: string): boolean {
        try { fs.lstatSync(directory); return false; }
        catch (error) { return this.isFileNotFound(error); }
    }

    private missingDirectoryObservationParent(directory: string): string {
        const folder = this.owningWorkspaceFolderForTraversal(directory);
        if (!folder || this.validateResourceTarget(directory) || !this.confirmedMissingDirectory(directory)) {
            throw new Error('Missing directory identity or workspace boundary is unverified');
        }
        // Metadata only, bounded by the target depth. Never enumerate ancestors
        // or borrow an outer workspace owner for a missing nested workspace.
        for (let parent = path.dirname(directory); this.pathBelongsToRoot(parent, folder.uri.fsPath); parent = path.dirname(parent)) {
            if (!this.workspaceFolderOwnsTraversalPath(folder,parent) || this.scopeExplicitlyExcludesDirectory(parent)) {
                throw new Error('Missing directory has no authorized reconstruction owner');
            }
            try {
                const identity = fs.lstatSync(parent, {bigint:true});
                if (!identity.isDirectory() || identity.isSymbolicLink()) { throw new Error('Reconstruction ancestor is not a direct directory'); }
                const workspaceRoot = path.relative(folder.uri.fsPath,parent) === '' &&
                    this.supplementalIdentityMatches(identity,fs.statSync(folder.uri.fsPath,{bigint:true}));
                if (!workspaceRoot && this.validateResourceTarget(parent)) {
                    throw new Error('Reconstruction ancestor identity is unverified');
                }
                return parent;
            } catch (error) {
                if (!this.isFileNotFound(error)) { throw error; }
            }
            if (path.resolve(parent) === path.resolve(folder.uri.fsPath)) { break; }
        }
        throw new Error('The workspace root is unavailable; reconstruction cannot be observed safely');
    }

    private supplementalOwnerCurrent(directory: string, owner: SupplementalDirectoryWatch): boolean {
        try {
            const observed = owner.observationDirectory ?? directory;
            return this.supplementalIdentityMatches(fs.lstatSync(observed,{bigint:true}),owner.identity) &&
                (!owner.observationDirectory || this.missingDirectoryObservationParent(directory) === observed);
        } catch { return false; }
    }

    private startSupplementalIdentityChecks(): void {
        if (this.supplementalIdentityTimer) { return; }
        // Windows can omit native directory self-rename events. Probe only the
        // already-owned identities: at most 256 metadata reads per sweep, eight
        // in flight, no content reads, enumeration, overlapping sweep or rewatch.
        this.supplementalIdentityTimer = setInterval(() => {
            if (this.supplementalIdentitySweepRunning) { return; }
            const epoch = this.sessionEpoch;
            const owners = [...this.supplementalDirectoryWatchers].filter(([, entry]) => entry.epoch === epoch);
            this.supplementalIdentitySweepRunning = true;
            void this.runWithConcurrency(owners, 8, async ([directory, entry]) => {
                if (!this.isCurrentEpoch(epoch) || entry.epoch !== epoch ||
                    this.supplementalDirectoryWatchers.get(directory) !== entry) { return; }
                let current: fs.BigIntStats | undefined;
                try { current = await fs.promises.lstat(entry.observationDirectory ?? directory, { bigint: true }); }
                catch { /* Unverifiable ownership must remain visibly uncovered. */ }
                // Stop, handoff and scope rollback may have released this owner
                // while metadata I/O was pending. Never publish their old result.
                if (!this.isCurrentEpoch(epoch) || entry.epoch !== epoch ||
                    this.supplementalDirectoryWatchers.get(directory) !== entry) { return; }
                if (!current || !this.supplementalIdentityMatches(current, entry.identity) ||
                    (entry.observationDirectory && !this.supplementalOwnerCurrent(directory,entry))) {
                    this.invalidateSupplementalDirectoryIdentity(directory, entry);
                }
            }).finally(() => { this.supplementalIdentitySweepRunning = false; });
        }, 1000);
        this.supplementalIdentityTimer.unref();
    }

    private watchSupplementalDirectory(directory: string, coverageRoot: string, epoch: number): boolean {
        const previous = this.supplementalDirectoryWatchers.get(directory);
        if (previous?.epoch === epoch) {
            if (previous.coverageRoot === coverageRoot) {
                if (this.supplementalOwnerCurrent(directory, previous)) { return false; }
                // A parent-only notification can reveal replacement before the
                // old handle reports its own removal. Never reuse that inode.
                previous.watcher.dispose();
                if (!this.coverageGaps.get(directory)?.subtree) {
                    this.setSubtreeCoverageGap(directory, 'supplemental-watcher-identity-gap',
                        'Directory identity changed; persistent observation is being re-established and verified.');
                }
            } else if (this.supplementalOwnerCurrent(directory,previous)) {
                // A live physical owner requires the existing handoff protocol.
                throw new Error('Supplemental watcher ownership overlaps active coverage; stop and rebuild before changing the coverage root');
            } else { previous.watcher.dispose(); }
        }
        if (this.activeDirectDirectoryWatcherCount(epoch) >= this.maxImportedDirectoryWatchers) {
            throw Object.assign(new Error('Direct directory watcher capacity reached'), { code: 'DT_DIRECT_WATCH_CAPACITY' });
        }
        const targetError = this.validateResourceTarget(directory);
        if (targetError) { throw new Error(targetError); }
        const observationDirectory = this.confirmedMissingDirectory(directory)
            ? this.missingDirectoryObservationParent(directory) : undefined;
        const watchedDirectory = observationDirectory ?? directory;
        const identity = fs.lstatSync(watchedDirectory, { bigint: true });
        if (!identity.isDirectory() || identity.isSymbolicLink()) {
            throw new Error('Supplemental coverage target is not a direct directory');
        }
        const identityStillCurrent = (): boolean => {
            try {
                const current = fs.lstatSync(watchedDirectory, { bigint: true });
                return this.supplementalIdentityMatches(current, identity) &&
                    (!observationDirectory || this.missingDirectoryObservationParent(directory) === observationDirectory);
            } catch { return false; }
        };
        const native = fs.watch(watchedDirectory, { persistent: false }, (kind, filename) => {
            const current = this.supplementalDirectoryWatchers.get(directory);
            if (!this.isCurrentEpoch(epoch) || current?.epoch !== epoch ||
                current.watcher !== watcher || current.coverageRoot !== coverageRoot) { return; }
            // Native watches follow directory identity, not the path string.
            // A named self-event may arrive after deletion/replacement, when
            // joining its filename would otherwise miss the dead owner entirely.
            if (!identityStillCurrent()) {
                current.eventRevision = (current.eventRevision ?? 0) + 1;
                this.invalidateSupplementalDirectoryIdentity(directory, current);
                return;
            }
            if (observationDirectory && filename) {
                if (!this.pathBelongsToRoot(directory,path.join(watchedDirectory,filename.toString()))) { return; }
                current.eventRevision = (current.eventRevision ?? 0) + 1;
                this.invalidateSupplementalDirectoryIdentity(directory,current);
                return;
            }
            if (!filename) {
                current.eventRevision = (current.eventRevision ?? 0) + 1;
                this.setUnprovenDirectoryCoverageGap(
                    coverageRoot,
                    'supplemental-watcher-runtime-gap',
                    UNNAMED_SUPPLEMENTAL_REASON,
                    true,this.scopeOwnerFailureRevision(current)
                );
                return;
            }
            this.dispatchNamedDirectoryEvent(directory, coverageRoot, kind, filename, epoch, () => {
                current.eventRevision = (current.eventRevision ?? 0) + 1;
            });
        });
        if (!identityStillCurrent()) {
            native.close();
            throw new Error('Supplemental directory identity changed during watcher installation');
        }
        const watcher = { dispose: () => {
            native.close();
            const current = this.supplementalDirectoryWatchers.get(directory);
            if (current?.watcher === watcher) { current.epoch = -1; }
            if (![...this.supplementalDirectoryWatchers.values()].some(entry => entry.epoch === this.sessionEpoch)) {
                if (this.supplementalIdentityTimer) { clearInterval(this.supplementalIdentityTimer); }
                this.supplementalIdentityTimer = undefined;
            }
        } };
        this.supplementalDirectoryWatchers.set(directory, { watcher, epoch, coverageRoot, identity, observationDirectory });
        this.startSupplementalIdentityChecks();
        native.on('error', (error: unknown) => {
            const current = this.supplementalDirectoryWatchers.get(directory);
            const active = this.isCurrentEpoch(epoch) && current?.watcher === watcher && current.epoch === epoch;
            const scopeRevision = active ? this.scopeOwnerFailureRevision(current) : undefined;
            watcher.dispose();
            if (active) {
                const evidence = this.classifySupplementalWatcherFailure(error);
                this.setUnprovenDirectoryCoverageGap(coverageRoot, evidence.reasonCode, evidence.reason,true,scopeRevision);
            }
        });
        previous?.watcher.dispose();
        return true;
    }

    private dispatchNamedDirectoryEvent(
        directory: string, boundary: string, kind: fs.WatchEventType, filename: string | Buffer, epoch: number,
        registerEvent: () => void
    ): void {
        const filePath = path.join(directory, filename.toString());
        if (!this.pathBelongsToRoot(filePath, boundary)) { return; }
        if (this.scopeExplicitlyExcludesDirectory(path.dirname(filePath))) { return; }
        const exists = fs.existsSync(filePath);
        let observedDirectory = false;
        if (exists) {
            try { observedDirectory = fs.lstatSync(filePath).isDirectory(); }
            catch { /* The ordinary reader retains missing/unreadable evidence. */ }
        }
        const configuredDirectory = observedDirectory &&
            (this.committedScopeDuringApply ?? this.effectiveMonitoringScope).kind === 'configured';
        if (exists && !observedDirectory) { this.excludedDirectoryKinds.delete(filePath); }
        if (!exists && this.scopeExplicitlyExcludesDirectory(filePath)) {
            const known = this.excludedDirectoryKinds.get(filePath);
            const folder = this.owningWorkspaceFolderForTraversal(filePath);
            // A directory-only rule is not permission to discard a same-name
            // file's deletion. Use a prior directory observation under this
            // exact parent identity, and prefer all known file evidence.
            const canonical = known ? this.canonicalTrackingPath(filePath) : filePath;
            const fileEvidence = this.fileSnapshots.has(canonical) || this.opaqueBaselineFiles.has(canonical) ||
                this.unresolvedBaselineFiles.has(canonical) || this.largeFileReminders.has(canonical) || this.trackedChanges.has(canonical);
            if (known && known.epoch === epoch && folder?.uri.toString() === known.workspaceRoot && !fileEvidence) {
                try {
                    if (this.supplementalIdentityMatches(fs.lstatSync(directory,{bigint:true}),known.parent)) { return; }
                } catch { /* Missing or replaced parent cannot supply directory-kind evidence. */ }
            }
        }
        if (!observedDirectory && (path.basename(filePath) !== '.gitignore' || !this.ordinaryIgnorePolicyAffectsCoverage())) {
            const scope = this.committedScopeDuringApply ?? this.effectiveMonitoringScope;
            const folder = this.owningWorkspaceFolderForTraversal(filePath);
            if (scope.kind === 'configured' && folder) {
                const decision = evaluateConfiguredScope(scope, this.workspaceRootIdentityForFolder(folder),
                    this.toPosixPath(path.relative(folder.uri.fsPath, filePath)), false);
                if (decision.source === 'explicitExclude' || decision.source === 'hardBoundary') { return; }
            }
        }
        if (observedDirectory) {
            if (this.scopeExplicitlyExcludesDirectory(filePath)) {
                this.rememberExcludedDirectoryKind(filePath);
                return;
            }
            const folder = this.owningWorkspaceFolderForTraversal(filePath);
            if (folder && isHardUnmonitorableRelativePath(this.toPosixPath(path.relative(folder.uri.fsPath, filePath)),
                this.workspaceRootIdentityForFolder(folder), true)) { return; }
            // Candidate policy cannot discard events needed by Apply rollback.
            // Pending exclusions likewise retain their deferred control evidence.
            if (!this.committedScopeDuringApply &&
                this.isPathIgnored(vscode.Uri.file(filePath), true, true, false)) { return; }
            if (configuredDirectory) {
                // Configured observation cannot infer child creation from a
                // directory notification. Legacy keeps its existing import path.
                this.setUnprovenDirectoryCoverageGap(filePath, 'supplemental-watcher-directory-change-gap',
                    'Directory observation is being verified; if verification cannot complete, recheck observation coverage.');
            }
        }
        registerEvent();
        for (const job of this.directoryObservations.values()) {
            if (this.pathBelongsToRoot(filePath, job.directory)) { job.dirty = true; }
        }
        this.dispatchExternalEvent(vscode.Uri.file(filePath), configuredDirectory || kind === 'change'
            ? 'change' : exists ? 'create' : 'delete', epoch, configuredDirectory);
    }

    private rememberExcludedDirectoryKind(directory: string): void {
        const folder = this.owningWorkspaceFolderForTraversal(directory);
        const parent = path.dirname(directory);
        if (!folder || !this.workspaceFolderOwnsTraversalPath(folder,parent) ||
            !this.scopeExplicitlyExcludesDirectory(directory,this.effectiveMonitoringScope) ||
            this.scopeExplicitlyExcludesDirectory(parent,this.effectiveMonitoringScope)) { return; }
        try {
            const identity = fs.lstatSync(parent,{bigint:true});
            if (!identity.isDirectory() || identity.isSymbolicLink()) { return; }
            if (!this.excludedDirectoryKinds.has(directory) && this.excludedDirectoryKinds.size >= this.maxImportedDirectoryWatchers) {
                this.excludedDirectoryKinds.delete(this.excludedDirectoryKinds.keys().next().value!);
            }
            this.excludedDirectoryKinds.set(directory,{epoch:this.sessionEpoch,workspaceRoot:folder.uri.toString(),parent:identity});
        } catch { /* A missing or unreadable parent supplies no filtering proof. */ }
    }

    private async watchSupplementalTree(
        root: string,
        coverageRoot: string,
        epoch: number,
        preparationBudget: { remainingEntries: number },
        acquired: Map<string, SupplementalDirectoryWatch>,
        claim = Symbol(),
        preparationCurrent: () => boolean = () => true
    ): Promise<void> {
        const pending = [root];
        const installed = new Map<string, { current: SupplementalDirectoryWatch; previous?: SupplementalDirectoryWatch }>();
        try {
            while (pending.length > 0 && this.isCurrentEpoch(epoch)) {
                if (!preparationCurrent()) { throw new Error('Supplemental coverage preparation was superseded'); }
                const directory = pending.pop()!;
                if (this.scopeExplicitlyExcludesDirectory(directory, this.effectiveMonitoringScope)) { continue; }
                // Supplemental coverage exists specifically because host/ordinary
                // watcher policy can hide this path. Do not use membership ignore
                // as a reason to skip its ancestor. Explicit exclusions above and
                // hard resource boundaries remain unwatchable.
                if (this.validateResourceTarget(directory)) { continue; }
                const previous = this.supplementalDirectoryWatchers.get(directory);
                const added = this.watchSupplementalDirectory(directory, coverageRoot, epoch);
                const current = this.supplementalDirectoryWatchers.get(directory)!;
                if (added || !this.supplementalCoverageRoots.has(coverageRoot)) {
                    installed.set(directory, { current, previous: added ? previous : undefined });
                    acquired.set(directory, current);
                }
                // Reuse transfers both the claim and cleanup responsibility;
                // older work cannot revoke an owner now needed by this attempt.
                current.preparationClaim = claim;
                let handle: fs.Dir | undefined;
                try {
                    handle = await fs.promises.opendir(directory);
                    if (!this.isCurrentEpoch(epoch) || !preparationCurrent()) {
                        throw new Error('Supplemental coverage preparation was superseded');
                    }
                    while (true) {
                        const entry = handle.readSync();
                        if (!entry) { break; }
                        if (preparationBudget.remainingEntries <= 0) {
                            throw Object.assign(new Error('Supplemental watcher preparation budget exceeded'), {
                                code: 'DT_SUPPLEMENTAL_PREPARATION_LIMIT'
                            });
                        }
                        preparationBudget.remainingEntries--;
                        if (this.classifyDirectoryEntry(directory, entry) === 'directory') {
                            const child = path.join(directory, entry.name);
                            this.rememberExcludedDirectoryKind(child);
                            pending.push(child);
                        }
                    }
                } finally {
                    if (handle) {
                        try { handle.closeSync(); }
                        catch (error) { if (!this.isFileNotFound(error)) { throw error; } }
                    }
                }
            }
        } catch (error) {
            for (const [directory, entry] of installed) {
                if (this.supplementalDirectoryWatchers.get(directory) === entry.current &&
                    entry.current.preparationClaim === claim &&
                    !this.supplementalCoverageRoots.has(entry.current.coverageRoot)) {
                    entry.current.watcher.dispose();
                    acquired.delete(directory);
                    if (entry.previous) { this.supplementalDirectoryWatchers.set(directory, entry.previous); }
                    else { this.supplementalDirectoryWatchers.delete(directory); }
                }
            }
            throw error;
        }
    }

    private supplementalTargetActive(root: string, epoch: number): boolean {
        const entry = this.supplementalDirectoryWatchers.get(path.resolve(root));
        return entry?.epoch === epoch && entry.coverageRoot === path.resolve(root);
    }

    private normalizeSupplementalTargets(targets: readonly string[]): string[] {
        const ordered = [...new Set(targets.map(target => path.resolve(target)))]
            .sort((left, right) => left.length - right.length || left.localeCompare(right));
        const result: string[] = [];
        for (const target of ordered) {
            // Direct traversal stops at nested workspace roots. An ancestor
            // owned by another folder cannot cover this target's descendants.
            const owner = this.owningWorkspaceFolderForTraversal(target);
            if (owner && result.some(existing => this.pathBelongsToRoot(target, existing) &&
                this.workspaceFolderOwnsTraversalPath(owner, existing))) { continue; }
            result.push(target);
        }
        return result;
    }

    private async installSupplementalCoverageTargets(
        targets: readonly string[],
        epoch: number,
        recordFailures: boolean,
        preparationCurrent: () => boolean = () => true
    ): Promise<SupplementalCoverageInstall> {
        const desiredRoots = this.normalizeSupplementalTargets(targets);
        const acquired = new Map<string, SupplementalDirectoryWatch>();
        const successfulRoots: string[] = [];
        const reconciliationGaps = new Map<string, CoverageGapEvidence | undefined>();
        const preparationBudget = { remainingEntries: this.maxScopePreflightEntries };
        let missingBudget: CandidatePersistenceBudget | undefined;
        for (const root of desiredRoots) {
            if (!this.isCurrentEpoch(epoch) || !preparationCurrent()) { break; }
            reconciliationGaps.set(root, this.coverageGaps.get(root)?.subtree);
            const folder = this.owningWorkspaceFolderForTraversal(root);
            for (const [target, record] of this.coverageGaps) {
                if (folder && this.pathBelongsToRoot(target, root) &&
                    this.workspaceFolderOwnsTraversalPath(folder, target) && this.isSupplementalCoverageGap(record)) {
                    reconciliationGaps.set(target, record.subtree);
                }
            }
            try {
                if (this.confirmedMissingDirectory(root)) {
                    if (!this.importedCoverageObligations.has(root)) {
                        missingBudget ??= this.createCandidatePersistenceBudget();
                        this.reserveCandidateCoverageGap(root,this.coverageGaps.get(root)?.subtree ?? {
                            targetKind:'subtree',reasonCode:this.importedCoverageRestartCode,reason:this.importedCoverageRestartReason
                        },missingBudget,true);
                        this.importedCoverageObligations.add(root);
                    }
                    if (this.watchSupplementalDirectory(root,root,epoch)) {
                        acquired.set(root,this.supplementalDirectoryWatchers.get(root)!);
                    }
                    if (!reconciliationGaps.get(root)) { reconciliationGaps.set(root,this.coverageGaps.get(root)?.subtree); }
                } else {
                    if (!fs.lstatSync(root).isDirectory()) { throw new Error('Supplemental coverage target is not a directory'); }
                    // Recheck can beat the native self-delete callback. Retire
                    // dead interior handles before the bounded tree scan; that
                    // scan independently owns every existing reconstruction parent.
                    for (const [directory,owner] of [...this.supplementalDirectoryWatchers]) {
                        if (directory === root || owner.coverageRoot !== root || owner.observationDirectory ||
                            this.scopeExplicitlyExcludesDirectory(directory) || !this.confirmedMissingDirectory(directory)) { continue; }
                        owner.watcher.dispose();
                        this.supplementalDirectoryWatchers.delete(directory);
                        if (!this.coverageGaps.get(directory)?.subtree) {
                            this.setSubtreeCoverageGap(directory,'supplemental-watcher-target-missing-gap',
                                'Deleted interior directory reconstruction coverage is being verified.',false);
                        }
                        reconciliationGaps.set(directory,this.coverageGaps.get(directory)?.subtree);
                    }
                    await this.watchSupplementalTree(root, root, epoch, preparationBudget, acquired, Symbol(), preparationCurrent);
                }
                if (!this.isCurrentEpoch(epoch) || !preparationCurrent()) { break; }
                successfulRoots.push(root);
            } catch (error) {
                if (!this.isCurrentEpoch(epoch)) { break; }
                if (recordFailures) {
                    const evidence = this.classifySupplementalWatcherFailure(error);
                    this.setUnprovenDirectoryCoverageGap(root, evidence.reasonCode, evidence.reason, false);
                }
            }
        }
        return { desiredRoots, successfulRoots, acquired, reconciliationGaps };
    }

    private rollbackSupplementalCoverageInstall(install: SupplementalCoverageInstall | undefined, epoch: number): void {
        if (!install) { return; }
        for (const [directory, entry] of install.acquired) {
            // A native failure changes epoch to -1. Ownership, not liveness,
            // determines what this candidate must release on rollback.
            if (this.supplementalDirectoryWatchers.get(directory) === entry &&
                (entry.epoch === epoch || entry.epoch === -1)) {
                entry.watcher.dispose();
                this.supplementalDirectoryWatchers.delete(directory);
            }
        }
    }

    private restoreCoverageGapsPreservingSupplemental(
        previous: Map<string, CoverageGapRecord>,
        committedRoots: ReadonlySet<string>
    ): void {
        const observedSources=[...this.coverageGaps].filter(([,record])=>record.unprovenDirectoryObservation).map(([root])=>root);
        const live = [...this.coverageGaps].filter(([root, record]) =>
            (this.isSupplementalCoverageGap(record) || record.subtree?.reasonCode.startsWith('pending-scope-')) &&
            [...committedRoots].some(committed => {
                const folder = this.owningWorkspaceFolderForTraversal(committed);
                return folder && this.pathBelongsToRoot(root, committed) &&
                    this.workspaceFolderOwnsTraversalPath(folder, root);
            }));
        this.coverageGaps = new Map(previous);
        // Watcher failures and unnamed/directory events are live observations,
        // not candidate baseline state. Rollback cannot undo their uncertainty.
        for (const [root, record] of live) {
            this.coverageGaps.set(root, { ...this.coverageGaps.get(root), subtree: record.subtree });
        }
        for(const root of observedSources){
            this.coverageGaps.set(root,{...this.coverageGaps.get(root),unprovenDirectoryObservation:true});
        }
    }

    private commitSupplementalCoverageTargets(targets: readonly string[]): void {
        const desired = this.normalizeSupplementalTargets(targets);
        this.supplementalCoverageRoots = new Set(desired);
        for (const [directory, entry] of [...this.supplementalDirectoryWatchers]) {
            // Physical containment by another workspace's target does not
            // retain an owner whose own coverage obligation was removed.
            if (this.supplementalCoverageRoots.has(entry.coverageRoot) &&
                !this.scopeExplicitlyExcludesDirectory(directory, this.effectiveMonitoringScope)) { continue; }
            if (this.scopeExplicitlyExcludesDirectory(directory, this.effectiveMonitoringScope)) {
                this.rememberExcludedDirectoryKind(directory);
            }
            entry.watcher.dispose();
            this.supplementalDirectoryWatchers.delete(directory);
        }
    }

    private reconcileSupplementalCoverageAfterSuccessfulScan(install: SupplementalCoverageInstall, allowMissing = false): void {
        for (const root of install.successfulRoots) {
            if (this.supplementalDirectoryWatchers.get(root)?.observationDirectory && !allowMissing) { continue; }
            if (!this.supplementalTargetActive(root, this.sessionEpoch)) { continue; }
            if ([...this.supplementalDirectoryWatchers.values()].some(entry =>
                entry.coverageRoot === root && entry.epoch !== this.sessionEpoch)) { continue; }
            // Only a full restore/rebuild scan may retire the exact obligation
            // that preceded installation. New errors/events during that scan
            // remain visible, including failures of a non-root directory watch.
            const folder = this.owningWorkspaceFolderForTraversal(root);
            for (const [target, evidence] of install.reconciliationGaps) {
                if (!folder || !this.pathBelongsToRoot(target, root) ||
                    !this.workspaceFolderOwnsTraversalPath(folder, target)) { continue; }
                // Excluded subtrees were not scanned. Their uncertainty stays
                // durable and dormant, rather than being falsely certified.
                if (this.isPathIgnored(vscode.Uri.file(target), true)) { continue; }
                const record = this.coverageGaps.get(target);
                if (this.isSupplementalCoverageGap(record) && record?.subtree === evidence) {
                    this.clearCoverageGap(target, 'subtree', false);
                }
            }
        }
    }

    private async certifyMissingDirectoryCoverage(
        install: SupplementalCoverageInstall, epoch: number, deletedPath?: string
    ): Promise<void> {
        // Independent deletions often arrive in one Host/native batch. Each
        // proof must get its own durable barrier rather than abandon all but
        // the first directory while that barrier is in flight.
        const operation = this.missingDirectoryRetirementQueue.then(() =>
            this.performMissingDirectoryRetirement(install,epoch,deletedPath));
        this.missingDirectoryRetirementQueue = operation.catch(() => []);
        const replay = await operation;
        // Release the queue before replay: a missing reconstruction ancestor can
        // require a new proof. A nested replay must never wait on its own turn.
        for (const {path:target,deleted} of replay) {
            if (!this.isCurrentEpoch(epoch)) { break; }
            if (deleted || this.confirmedMissingDirectory(target)) { await this.onExternalFileDeleted(vscode.Uri.file(target)); }
            if (this.isCurrentEpoch(epoch) && !this.confirmedMissingDirectory(target)) {
                if (this.restoringEpoch === epoch) {
                    this.queueRestoreEvent(vscode.Uri.file(target),'change',true);
                } else { await this.onExternalFileChanged(vscode.Uri.file(target)); }
            }
        }
        if (this.isCurrentEpoch(epoch) && this.restoringEpoch !== epoch && this.restoreEvents.size > 0) {
            await this.drainRestoreEvents(epoch);
        }
    }

    private async performMissingDirectoryRetirement(
        install: SupplementalCoverageInstall, epoch: number, deletedPath?: string
    ): Promise<readonly DirectoryRetirementEvent[]> {
        if (!this.isCurrentEpoch(epoch) || this.baselineTransaction || this.scopeApplyPreflight ||
            this.pendingMonitoringScope || this.activeScopeApplications > 0) { return []; }
        const scope = this.effectiveMonitoringScope;
        const generation = this.coverageGeneration;
        const policy = this.watcherCoverageRevision;
        const ignore = this.ignorePolicyRevision;
        const ignoreVersion = this.ignoreRefreshVersion;
        const retirement = {epoch,targets:[] as string[],dirty:new Map<string,DirectoryRetirementEvent>(),
            createdFiles:new Set<string>(),overflow:false};
        const owners = new Map<string,{owner:SupplementalDirectoryWatch;revision:number}>();
        const missingProofs = new Map<string,{parent:string;workspaceRoot:string}>();
        for (const [directory,owner] of this.supplementalDirectoryWatchers) {
            if (install.successfulRoots.includes(owner.coverageRoot)) {
                owners.set(directory,{owner,revision:owner.eventRevision ?? 0});
            }
        }
        const current = () => this.isCurrentEpoch(epoch) && this.isRecording &&
            this.effectiveMonitoringScope === scope && this.coverageGeneration === generation &&
            this.watcherCoverageRevision === policy && this.ignorePolicyRevision === ignore &&
            this.ignoreRefreshVersion === ignoreVersion && !this.workspaceContextChanged && retirement.dirty.size === 0 &&
            !this.pendingMonitoringScope && !this.scopeApplyPreflight && this.activeScopeApplications === 0 &&
            [...owners].every(([directory,{owner,revision}]) =>
                this.supplementalDirectoryWatchers.get(directory) === owner && owner.epoch === epoch &&
                (owner.eventRevision ?? 0) === revision && this.supplementalOwnerCurrent(directory,owner)) &&
            (!deletedPath || this.confirmedMissingDirectory(deletedPath)) &&
            [...missingProofs].every(([target,{parent,workspaceRoot}]) => {
                try { return this.owningWorkspaceFolderForTraversal(target)?.uri.toString() === workspaceRoot &&
                    this.missingDirectoryObservationParent(target) === parent; }
                catch { return false; }
            });
        const removable = new Map<string,CoverageGapEvidence>();
        for (const [target,evidence] of install.reconciliationGaps) {
            if (!evidence || !this.isSupplementalCoverageGap({subtree:evidence}) ||
                this.coverageGaps.get(target)?.subtree !== evidence || !this.confirmedMissingDirectory(target)) { continue; }
            const folder = this.owningWorkspaceFolderForTraversal(target);
            if (!folder || this.isPathIgnored(vscode.Uri.file(target),true)) { continue; }
            let parent: string;
            try { parent = this.missingDirectoryObservationParent(target); }
            catch { continue; }
            const guarded = [...owners].some(([directory,{owner}]) =>
                this.workspaceFolderOwnsTraversalPath(folder,directory) &&
                (owner.observationDirectory === parent && this.pathBelongsToRoot(target,directory) ||
                    directory === parent && !owner.observationDirectory));
            if (guarded) { removable.set(target,evidence); missingProofs.set(target,{parent,workspaceRoot:folder.uri.toString()}); }
        }
        if (!removable.size || !current()) { return []; }
        retirement.targets = [...removable.keys()];
        this.missingDirectoryRetirement = retirement;
        const transaction = this.beginBaselineTransaction(() => {
            for (const [target,evidence] of removable) {
                if (!this.coverageGaps.get(target)?.subtree) { this.setCoverageGap(target,evidence,false); }
            }
        });
        transaction.valid = current;
        let committed = false;
        try {
            for (const [target,evidence] of removable) {
                if (this.coverageGaps.get(target)?.subtree === evidence) { this.clearCoverageGap(target,'subtree',false); }
            }
            committed = await this.flushPersistState(false,transaction) && current();
        } finally {
            this.endBaselineTransaction(transaction,committed);
            if (this.missingDirectoryRetirement === retirement) { this.missingDirectoryRetirement = undefined; }
        }
        if (retirement.overflow && this.isCurrentEpoch(epoch)) {
            const reason = 'Independent file notifications exceeded the bounded directory reconstruction allowance; original baselines are preserved and observation remains unverified.';
            for (const target of retirement.targets) {
                this.setSubtreeCoverageGap(target,'supplemental-watcher-reconstruction-overflow-gap',reason);
            }
            await this.flushPendingPersistence();
            if (this.isCurrentEpoch(epoch)) { await this.pauseRecordingForUnpersistableCoverage(reason); }
            return [];
        }
        if (!committed && this.isCurrentEpoch(epoch)) {
            if (!await this.flushPendingPersistence() && this.isCurrentEpoch(epoch)) {
                await this.pauseRecordingForUnpersistableCoverage('Deleted directory coverage could not be saved; original review is preserved.');
            }
        }
        const replay = new Map<string,DirectoryRetirementEvent>();
        for (const [target,event] of retirement.dirty) {
            replay.set(event.path,{path:event.path,deleted:event.deleted || replay.get(event.path)?.deleted === true});
            // The wider parent may be ignored or independently owned. Retain
            // the exact authorized target's discovery as a separate obligation.
            if (!replay.has(target)) { replay.set(target,{path:target,deleted:false}); }
        }
        return [...replay.values()];
    }

    private canReuseImportedDirectoryOwner(directory: string, epoch: number): boolean {
        const owner=this.importedDirectoryWatchers.get(directory);
        if (owner?.epoch !== epoch || !owner.identity) { return false; }
        try { return this.supplementalIdentityMatches(fs.lstatSync(directory,{bigint:true}),owner.identity); }
        catch { return false; }
    }

    private watchImportedDirectory(directory: string, epoch: number, inheritedAbsence = false): boolean {
        this.pruneIgnoredImportedDirectoryWatchers();
        if (this.isPathIgnored(vscode.Uri.file(directory), true)) { return false; }
        const previous = this.importedDirectoryWatchers.get(directory);
        if (this.canReuseImportedDirectoryOwner(directory,epoch)) { return false; }
        const activeCount = this.activeDirectDirectoryWatcherCount(epoch);
        if (activeCount - (previous?.epoch === epoch ? 1 : 0) >= this.maxImportedDirectoryWatchers) {
            throw Object.assign(new Error('Imported directory watcher limit reached'), { code: 'DT_DIRECT_WATCH_CAPACITY' });
        }
        // The host may reuse a recursive watcher that never adopted moved-in
        // descendants. Watch local directories directly, without that backend.
        const targetError = this.validateResourceTarget(directory);
        if (targetError) { throw new Error(targetError); }
        const identity=fs.lstatSync(directory,{bigint:true});
        if (!identity.isDirectory() || identity.isSymbolicLink()) { throw new Error('Imported watcher target is not a direct directory'); }
        const provenAbsent = previous?.provenAbsent ?? (inheritedAbsence || this.hasObservedCreation(directory));
        const reportFailure = (reason: string): void => {
            void this.markCreatedDirectoryUnavailable(directory, reason, !provenAbsent, epoch);
        };
        const native = fs.watch(directory, { persistent: false }, (kind, filename) => {
            if (!this.isCurrentEpoch(epoch) || this.importedDirectoryWatchers.get(directory)?.epoch !== epoch ||
                this.importedDirectoryWatchers.get(directory)?.watcher !== watcher || this.isPathIgnored(vscode.Uri.file(directory), true)) { return; }
            const entry = this.importedDirectoryWatchers.get(directory)!;
            if (!filename) {
                entry.eventRevision = (entry.eventRevision ?? 0) + 1;
                reportFailure(UNNAMED_IMPORTED_REASON);
                return;
            }
            this.dispatchNamedDirectoryEvent(directory, directory, kind, filename, epoch, () => {
                entry.eventRevision = (entry.eventRevision ?? 0) + 1;
            });
        });
        const watcher = { dispose: () => native.close() };
        this.importedDirectoryWatchers.set(directory, { watcher, epoch, provenAbsent, identity });
        native.on('error', () => {
            native.close();
            if (this.isCurrentEpoch(epoch) && this.importedDirectoryWatchers.get(directory)?.watcher === watcher &&
                this.importedDirectoryWatchers.get(directory)?.epoch === epoch) {
                this.importedDirectoryWatchers.get(directory)!.epoch = -1;
                reportFailure('Directory watcher failed; resolve the watcher failure and recheck observation coverage');
            }
        });
        previous?.watcher.dispose();
        return true;
    }

    private async watchImportedTree(
        root: string,
        epoch: number,
        inheritedAbsence = false,
        preparationBudget: { remainingEntries: number } = { remainingEntries: this.maxScopePreflightEntries },
        traversalOwner?: vscode.WorkspaceFolder,
        reuseHealthyOwners = false,
        renewImportedOwners = false
    ): Promise<void> {
        const pending = [root];
        const installed = new Map<string, { current: ImportedDirectoryWatch; previous?: ImportedDirectoryWatch }>();
        if (reuseHealthyOwners) { this.pruneIgnoredImportedDirectoryWatchers(); }
        try {
            while (pending.length > 0 && this.isCurrentEpoch(epoch)) {
                const directory = pending.pop()!;
                if (traversalOwner && !this.workspaceFolderOwnsTraversalPath(traversalOwner, directory)) { continue; }
                if (this.isPathIgnored(vscode.Uri.file(directory), true)) { continue; }
                // Watch before enumeration so later children cannot fall into the
                // discovery gap. Empty and ignored-file-only directories count too.
                if (renewImportedOwners) {
                    // Never restore a retired watch if tree installation fails.
                    this.importedDirectoryWatchers.get(directory)?.watcher.dispose();
                    this.importedDirectoryWatchers.delete(directory);
                }
                const previous = this.importedDirectoryWatchers.get(directory);
                if ((!reuseHealthyOwners || !this.canReuseSupplementalDirectoryOwner(directory,epoch)) &&
                    this.watchImportedDirectory(directory, epoch, inheritedAbsence)) {
                    installed.set(directory, { current: this.importedDirectoryWatchers.get(directory)!, previous });
                }
                let handle: fs.Dir | undefined;
                try {
                    handle = await fs.promises.opendir(directory);
                    if (!this.isCurrentEpoch(epoch)) { return; }
                    while (true) {
                        const entry = handle.readSync();
                        if (!entry) { break; }
                        if (preparationBudget.remainingEntries <= 0) {
                            throw new Error(
                                `Monitoring scope preparation work budget would exceed ${this.maxScopePreflightEntries} inspected directory entries while installing imported-tree watchers`
                            );
                        }
                        preparationBudget.remainingEntries--;
                        // Never follow symlink directories outside the validated tree.
                        // Some NFS/FUSE providers surface UV_DIRENT_UNKNOWN;
                        // classifyDirectoryEntry supplies the same lstat fallback
                        // used by bounded candidate enumeration.
                        const entryKind = this.classifyDirectoryEntry(directory, entry);
                        if (entryKind === 'directory') {
                            pending.push(path.join(directory, entry.name));
                        }
                    }
                } finally {
                    if (handle) {
                        try { handle.closeSync(); }
                        catch (error) { if (!this.isFileNotFound(error)) { throw error; } }
                    }
                }
            }
        } catch (error) {
            // Keep pre-existing coverage, but do not leak a partial installation
            // on OS quota, configured bound, or directory enumeration failures.
            for (const [directory, entry] of installed) {
                if (this.importedDirectoryWatchers.get(directory) === entry.current) {
                    entry.current.watcher.dispose();
                    if (entry.previous) { this.importedDirectoryWatchers.set(directory, entry.previous); }
                    else { this.importedDirectoryWatchers.delete(directory); }
                }
            }
            throw error;
        }
    }

    private removeSupplementalDirectoryWatchers(root: string): void {
        for (const [directory, entry] of [...this.supplementalDirectoryWatchers]) {
            if (this.pathBelongsToRoot(directory, root) &&
                !(entry.epoch === this.sessionEpoch && entry.observationDirectory && this.supplementalOwnerCurrent(directory,entry))) {
                entry.watcher.dispose();
                this.supplementalDirectoryWatchers.delete(directory);
            }
        }
    }

    private removeImportedDirectoryWatchers(root: string): void {
        for (const [directory, entry] of this.importedDirectoryWatchers) {
            if (this.pathBelongsToRoot(directory, root)) {
                entry.watcher.dispose();
                this.importedDirectoryWatchers.delete(directory);
            }
        }
    }

    private activateExternalWatchers(watchers: vscode.FileSystemWatcher[], desiredRoots?: readonly string[]): void {
        const previousWatchers = this.fileWatchers;
        this.coverageGeneration++;
        this.fileWatchers = watchers;
        this.externalWatcherEnabled = watchers.length > 0;
        previousWatchers.forEach(watcher => watcher.dispose());
        // Epoch changes invalidate native callbacks too. Rebind every committed
        // direct owner synchronously in the same handoff as the host watcher;
        // a successful host watcher alone cannot certify an excluded subtree.
        for (const [directory, previous] of [...this.supplementalDirectoryWatchers]) {
            if (desiredRoots && !desiredRoots.includes(previous.coverageRoot)) {
                previous.watcher.dispose();
                previous.epoch = -1;
                continue;
            }
            try {
                this.watchSupplementalDirectory(directory, previous.coverageRoot, this.sessionEpoch);
            } catch (error) {
                previous.watcher.dispose();
                if (this.supplementalDirectoryWatchers.get(directory) === previous) {
                    this.supplementalDirectoryWatchers.delete(directory);
                }
                const evidence = this.classifySupplementalWatcherFailure(error);
                this.setUnprovenDirectoryCoverageGap(previous.coverageRoot, evidence.reasonCode, evidence.reason, false);
            }
        }
        for (const [directory, previous] of this.importedDirectoryWatchers) {
            try {
                if (!fs.lstatSync(directory).isDirectory()) { this.removeImportedDirectoryWatchers(directory); continue; }
                this.watchImportedDirectory(directory, this.sessionEpoch);
            } catch (error) {
                if (this.isFileNotFound(error)) { this.removeImportedDirectoryWatchers(directory); }
                else { void this.markCreatedDirectoryUnavailable(directory, 'Imported directory watcher could not restart; rebuild after resolving the watcher failure', !previous.provenAbsent, this.sessionEpoch); }
            }
        }
    }

    private reportExternalWatcherFailure(error: any): void {
        const message = error?.code === 'ENOSPC'
            ? 'Code Diff Tracker: File watcher limit reached (ENOSPC). Falling back to open files only.'
            : 'Code Diff Tracker: File watcher failed. Falling back to open files only.';
        this.notifyMonitoringIssue(message, 'rebuild');
    }

    private async startExternalWatchers(): Promise<void> {
        const epoch = this.sessionEpoch;
        const folders = this.getSupportedWorkspaceFolders();
        if (!folders || folders.length === 0) {
            this.disposeFileWatchers();
            this.externalWatcherEnabled = false;
            return;
        }

        try {
            await this.refreshIgnoreMatchers();
        } catch (error) {
            console.warn('Failed to build ignore rules for file watcher', error);
        }
        if (!this.isCurrentEpoch(epoch) || !this.isRecording) { return; }

        try {
            this.activateExternalWatchers(this.createExternalWatchers(epoch));
        } catch (error: any) {
            this.externalWatcherEnabled = false;
            this.disposeFileWatchers();
            this.reportExternalWatcherFailure(error);
        }
    }

    private disposeFileWatchers() {
        this.fileWatchers.forEach(w => w.dispose());
        this.fileWatchers = [];
        for (const entry of this.importedDirectoryWatchers.values()) { entry.watcher.dispose(); entry.epoch = -1; }
        for (const entry of this.supplementalDirectoryWatchers.values()) { entry.watcher.dispose(); entry.epoch = -1; }
    }

    private clearExternalChangeTimers(): void {
        this.externalChangeTimers.forEach(timer => clearTimeout(timer));
        this.externalChangeTimers.clear();
    }

    private clearDocumentChangeTimers(): void {
        this.documentChangeTimers.forEach(timer => clearTimeout(timer));
        this.documentChangeTimers.clear();
    }

    private preserveDeferredScopeApplyEvent(filePath: string): void {
        if (this.pendingMonitoringScope &&
            this.explicitlyExcludedFromBothScopes(vscode.Uri.file(filePath),this.pendingMonitoringScope)) { return; }
        filePath = this.canonicalTrackingPath(filePath);
        const reason = 'File event was observed before monitoring scope application; prior review evidence is preserved until the current state is reconciled';
        if (!this.fileSnapshots.has(filePath) && !this.opaqueBaselineFiles.has(filePath) &&
            !this.unresolvedBaselineFiles.has(filePath)) {
            this.unresolvedBaselineFiles.set(filePath, reason);
        }
        this.setFileCoverageGap(filePath, 'scope-apply-event', reason);
        this.markFileUnavailable(filePath, reason);
    }

    private configuredScopeMonitorsPath(
        scope: CanonicalMonitoringScope,
        uri: vscode.Uri,
        directory = false
    ): boolean {
        if (uri.scheme !== 'file') { return false; }
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        if (!folder || folder.uri.scheme !== 'file') { return false; }
        const rootIdentity = this.workspaceRootIdentityForFolder(folder);
        if (typeof rootIdentity.caseSensitive !== 'boolean') { return false; }
        const relative = this.toPosixPath(path.relative(folder.uri.fsPath, uri.fsPath)) + (directory ? '/' : '');
        const matcher = this.ignoreMatchers.get(folder.uri.fsPath);
        const ordinaryIgnored = relative && relative !== '/' ? matcher?.ignores(relative) ?? false : false;
        return evaluateConfiguredScope(scope, rootIdentity, relative, ordinaryIgnored, directory).monitored;
    }

    private preserveRejectedScopePreparationEvent(event: StartupEvent): void {
        const filePath = this.canonicalTrackingPath(event.uri.fsPath);
        let directory = false;
        if (event.kind === 'delete') {
            directory = this.hasHistoricalDirectoryProvenance(filePath);
            if (!directory && !this.fileSnapshots.has(filePath) &&
                !this.opaqueBaselineFiles.has(filePath) && !this.unresolvedBaselineFiles.has(filePath)) {
                // The rejected candidate never committed a file/directory identity.
                // Preserve uncertainty as subtree evidence rather than recreating
                // the historical "Resource is a directory" phantom file review.
                this.setSubtreeCoverageGap(
                    filePath,
                    'scope-preparation-delete-unknown-kind',
                    'A resource disappeared during rejected monitoring-scope preparation; its prior kind and contents are unknown'
                );
                return;
            }
        } else {
            try { directory = fs.lstatSync(filePath).isDirectory(); }
            catch { directory = false; }
        }
        if (directory) {
            this.setSubtreeCoverageGap(
                filePath,
                'scope-preparation-event',
                'A directory changed during rejected monitoring-scope preparation; descendant state requires reconciliation'
            );
            return;
        }

        const reason =
            'A file changed during rejected monitoring-scope preparation before a reliable before-image was committed';
        if (!this.fileSnapshots.has(filePath) && !this.opaqueBaselineFiles.has(filePath)) {
            this.unresolvedBaselineFiles.set(filePath, reason);
        }
        this.setFileCoverageGap(filePath, 'scope-preparation-event', reason);
        this.retainedReviewPaths.add(filePath);
        this.markFileUnavailable(filePath, reason);
    }

    private async drainDeferredScopeApplyEvents(epoch: number): Promise<boolean> {
        const deadline = Date.now() + 5000;
        this.scopeApplyPreflight = true;
        try {
            while (this.isCurrentEpoch(epoch)) {
                const documentPaths = [...this.documentChangeTimers.keys()];
                const externalPaths = [...this.externalChangeTimers.keys()];
                for (const filePath of documentPaths) {
                    const timer = this.documentChangeTimers.get(filePath);
                    if (timer) { clearTimeout(timer); }
                    this.documentChangeTimers.delete(filePath);
                    const uri = vscode.Uri.file(filePath);
                    if (this.pendingScopeExplicitlyExcludes(uri)) {
                        this.preserveDeferredScopeApplyEvent(filePath);
                        continue;
                    }
                    const doc = vscode.workspace.textDocuments.find(value =>
                        value.uri.scheme === 'file' && this.canonicalTrackingPath(value.uri.fsPath) === filePath);
                    if (doc) { this.processDocumentChange(doc); }
                }
                for (const filePath of externalPaths) {
                    const timer = this.externalChangeTimers.get(filePath);
                    if (timer) { clearTimeout(timer); }
                    this.externalChangeTimers.delete(filePath);
                    const uri = vscode.Uri.file(filePath);
                    if (this.pendingScopeExplicitlyExcludes(uri)) {
                        this.preserveDeferredScopeApplyEvent(filePath);
                        continue;
                    }
                    await this.readFileAndUpdate(filePath, uri);
                    if (!this.isCurrentEpoch(epoch)) { return false; }
                }
                if (this.activeExternalOperations.size === 0 && this.activeCreations.size === 0 &&
                    this.externalChangeTimers.size === 0 && this.documentChangeTimers.size === 0) {
                    return true;
                }
                if (Date.now() >= deadline) { return false; }
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            return false;
        } finally {
            this.scopeApplyPreflight = false;
        }
    }

    private clearWatcherSuppressionTimers(): void {
        this.watcherSuppressionTimers.forEach(timer => clearTimeout(timer));
        this.watcherSuppressionTimers.clear();
    }

    private getPersistedStateUri(fileName = this.persistedStateFileName): vscode.Uri | undefined {
        if (!this.storageUri) {
            return undefined;
        }

        return vscode.Uri.joinPath(this.storageUri, fileName);
    }

    private getSupportedWorkspaceFolders(): vscode.WorkspaceFolder[] {
        // Snapshots and persisted identities currently support file URIs only.
        // Discovery must use the same scope as restoration validation.
        return (vscode.workspace.workspaceFolders ?? [])
            .filter(folder => folder.uri.scheme === 'file');
    }

    private getWorkspaceRoots(): string[] {
        return this.getSupportedWorkspaceFolders()
            .map(folder => path.resolve(folder.uri.fsPath))
            .sort((left, right) => left.localeCompare(right));
    }

    private detectWorkspaceRootCaseSensitivity(rootPath: string): boolean | undefined {
        const key = path.resolve(rootPath);
        const cached = this.workspaceRootCaseSensitivityCache.get(key);
        if (cached !== undefined) { return cached; }
        const detected = detectLocalPathCaseSensitivity(key);
        if (typeof detected === 'boolean') {
            this.workspaceRootCaseSensitivityCache.set(key, detected);
        }
        return detected;
    }

    private workspaceRootIdentitiesForPaths(roots: readonly string[]): WorkspaceRootIdentity[] {
        const current = new Map(this.getSupportedWorkspaceFolders()
            .map(folder => [path.resolve(folder.uri.fsPath), {
                name: folder.name,
                uri: folder.uri.toString(),
                caseSensitive: this.detectWorkspaceRootCaseSensitivity(folder.uri.fsPath)
            }] as const));
        return [...roots]
            .map(root => {
                const normalized = path.resolve(root);
                return current.get(normalized) ?? {
                    name: path.basename(normalized) || normalized,
                    uri: vscode.Uri.file(normalized).toString(),
                    caseSensitive: this.detectWorkspaceRootCaseSensitivity(normalized)
                };
            })
            .sort((left, right) => left.uri.localeCompare(right.uri) || left.name.localeCompare(right.name));
    }

    private workspaceRootIdentityForFolder(folder: vscode.WorkspaceFolder): WorkspaceRootIdentity {
        return {
            name: folder.name,
            uri: folder.uri.toString(),
            caseSensitive: this.detectWorkspaceRootCaseSensitivity(folder.uri.fsPath)
        };
    }

    private currentWorkspaceRootIdentities(): WorkspaceRootIdentity[] {
        return this.workspaceRootIdentitiesForPaths(this.getWorkspaceRoots());
    }

    private sameWorkspaceRootIdentities(left: readonly WorkspaceRootIdentity[], right: readonly WorkspaceRootIdentity[]): boolean {
        if (left.length !== right.length) { return false; }
        const key = (root: WorkspaceRootIdentity) => {
            const caseKey = root.caseSensitive === true ? 'cs' : root.caseSensitive === false ? 'ci' : 'unknown';
            return `${root.name}\0${root.uri}\0${caseKey}`;
        };
        const a = [...left].map(key).sort((x, y) => x.localeCompare(y));
        const b = [...right].map(key).sort((x, y) => x.localeCompare(y));
        return a.every((value, index) => value === b[index]);
    }

    private getPathIdentityIssue(): string | undefined {
        const unresolved = this.currentWorkspaceRootIdentities()
            .filter(root => typeof root.caseSensitive !== 'boolean')
            .map(root => root.name);
        return unresolved.length > 0
            ? `Cannot verify path case-sensitivity for workspace root(s): ${unresolved.join(', ')}`
            : undefined;
    }

    private workspaceRootIdentityKey(root: WorkspaceRootIdentity): string {
        const caseKey = root.caseSensitive === true ? 'cs' : root.caseSensitive === false ? 'ci' : 'unknown';
        return `${root.name}\0${root.uri}\0${caseKey}`;
    }

    private canReconcileRemovedWorkspaceRoots(scope: CanonicalMonitoringScope): boolean {
        if (!this.workspaceContextChanged || this.effectiveMonitoringScope.kind !== 'configured') { return false; }
        if (!this.sameWorkspaceRootIdentities(scope.roots, this.currentWorkspaceRootIdentities())) { return false; }
        const effectiveKeys = new Set(
            this.effectiveMonitoringScope.roots.map(root => this.workspaceRootIdentityKey(root))
        );
        const requestedKeys = scope.roots.map(root => this.workspaceRootIdentityKey(root));
        if (requestedKeys.length >= effectiveKeys.size || !requestedKeys.every(key => effectiveKeys.has(key))) {
            return false;
        }
        return !detectScopeExpansion(this.effectiveMonitoringScope, scope).expands;
    }

    private createLegacyEffectiveScopeForRoots(roots: readonly string[]): EffectiveMonitoringScope {
        return createLegacyEffectiveScope(this.workspaceRootIdentitiesForPaths(roots), this.getLegacyGlobalWatchExcludePatterns());
    }

    private sameStringSet(left: string[], right: string[]): boolean {
        if (left.length !== right.length) { return false; }
        const sortedLeft = [...left].sort((a, b) => a.localeCompare(b));
        const sortedRight = [...right].sort((a, b) => a.localeCompare(b));
        return sortedLeft.every((value, index) => value === sortedRight[index]);
    }

    private captureStoppedReviews(): StoppedReviewSnapshot[] {
        const snapshots: StoppedReviewSnapshot[] = [];
        for (const change of this.trackedChanges.values()) {
            // Clear and acceptance persist candidate baselines before updating
            // UI projections. Do not serialize reviews whose evidence retired.
            if (!this.fileSnapshots.has(change.filePath) && !this.opaqueBaselineFiles.has(change.filePath) &&
                !this.unresolvedBaselineFiles.has(change.filePath) && !this.largeFileReminders.has(change.filePath)) { continue; }
            const baseline = this.fileSnapshots.get(change.filePath);
            if (change.reviewKind === 'text' && baseline !== undefined && !change.unavailableReason) {
                const before = this.toTextLineModel(baseline).lines;
                const after = this.toTextLineModel(change.currentContent).lines;
                if (this.baselineExistingFiles.has(change.filePath) === !change.isDeleted &&
                    before.length === after.length && before.every((line, index) => line === after[index])) { continue; }
            }
            const opaque = this.opaqueBaselineFiles.get(change.filePath);
            if (change.reviewKind === 'opaque' && opaque && change.currentExists &&
                opaque.fingerprint && opaque.fingerprint === change.currentFingerprint && opaque.size === change.currentSize) { continue; }
            const { fileName: _name, originalContent: _original, changes: _changes, timestamp, ...review } = change;
            snapshots.push({ ...review,
                baselineExists: change.reviewKind === 'unknown' ? review.baselineExists
                    : opaque ? true : this.baselineExistingFiles.has(change.filePath),
                baselineSize: change.reviewKind === 'opaque' ? opaque?.size ??
                    (baseline !== undefined ? Buffer.byteLength(baseline, 'utf8') : undefined) : review.baselineSize,
                baselineFingerprint: change.reviewKind === 'opaque' ? opaque?.fingerprint ??
                    (baseline !== undefined ? createHash('sha256').update(baseline, 'utf8').digest('hex') : undefined) : review.baselineFingerprint,
                timestamp: timestamp.getTime() });
        }
        return snapshots.sort((left, right) => left.filePath.localeCompare(right.filePath));
    }

    private restoreStoppedReviews(reviews: readonly StoppedReviewSnapshot[]): void {
        for (const review of reviews) {
            const originalContent = this.fileSnapshots.get(review.filePath) ?? '';
            const normalized = (content: string): string => this.serializeTextModel(
                { ...this.toTextLineModel(content), dominantEol: '\n' }, '\n'
            );
            const change: FileDiff = {
                ...review, fileName: displayFileName(review.filePath), originalContent,
                changes: Diff.diffLines(normalized(originalContent), normalized(review.currentContent)), timestamp: new Date(review.timestamp)
            };
            this.setTrackedChange(review.filePath, change);
            if (change.reviewKind === 'text') { this.calculateLineChanges(review.filePath); }
        }
    }

    private isUnstartedConfiguredScope(state: PersistedTrackerState): boolean {
        const scope = state.effectiveMonitoringScope;
        if (state.version !== 5 || state.isRecording || state.baselineState !== 'building' ||
            state.baselineStarted === true || scope.kind !== 'configured') { return false; }
        // Older builds saved the default scope on activation, before Start. Only
        // infer idle for that exact empty shape. Never certify it as Ready.
        if (state.baselineStarted === undefined &&
            (scope.mode !== 'rules' || scope.includes.length || scope.excludes.length)) { return false; }
        return state.stoppedReviews?.length === 0 && state.scanCoverage === undefined &&
            state.suppressedResourceBloom === undefined && state.retainedReviewPaths.length === 0 &&
            state.coverageGaps.length === 0 && state.legacyWatchExcludeByRoot.length === 0 &&
            state.fileSnapshots.length === 0 && state.fileModes.length === 0 &&
            state.baselineExistingFiles.length === 0 && state.unresolvedBaselineFiles.length === 0 &&
            state.opaqueBaselineFiles.length === 0 && state.largeFileReminders.length === 0 &&
            state.revertHistory.length === 0 && state.gitContexts.length === 0;
    }

    private buildPersistedState(includeProvisional: boolean | ReadonlySet<RuntimeCreationPublication> = false): PersistedTrackerState | undefined {
        if (!this.storageUri) {
            return undefined;
        }

        const effectiveRootUris = new Set(this.effectiveMonitoringScope.roots.map(root => root.uri));
        const hasCommittedLegacyPolicyEvidence = this.effectiveMonitoringScope.kind === 'legacyV3' &&
            [...this.committedLegacyWatchExcludeByRoot.entries()].some(([rootUri, patterns]) =>
                effectiveRootUris.has(rootUri) && patterns.length > 0
            );
        const hasConfiguredScopeEvidence = this.effectiveMonitoringScope.kind === 'configured';

        if (!this.isRecording && !this.baselineBuilding && !this.snapshotInitialized && this.fileSnapshots.size === 0 &&
            this.unresolvedBaselineFiles.size === 0 && this.opaqueBaselineFiles.size === 0 && this.largeFileReminders.size === 0 &&
            !hasCommittedLegacyPolicyEvidence && !hasConfiguredScopeEvidence) {
            return undefined;
        }

        const suppressionOnCommit = this.baselineTransaction?.suppressedResourcePath;
        const suppressedResourceBloom = suppressionOnCommit
            ? Buffer.from(this.suppressedResourceBloom) : this.suppressedResourceBloom;
        if (suppressionOnCommit) {
            this.addSuppressedResourceBits(suppressionOnCommit, suppressedResourceBloom);
        }
        const state: PersistedTrackerState = {
            version: 5,
            suppressedResourceBloom: suppressedResourceBloom.some(byte => byte !== 0)
                ? suppressedResourceBloom.toString('hex') : undefined,
            stoppedReviews: this.isRecording ? undefined : this.captureStoppedReviews(),
            isRecording: this.isRecording,
            baselineState: this.baselineBuilding || !this.snapshotInitialized ? 'building' : 'ready',
            baselineStarted: !this.isRecording && !this.snapshotInitialized && hasConfiguredScopeEvidence
                ? this.baselineStarted || this.baselineBuilding : undefined,
            scanCoverage: this.scanCoverage,
            workspaceRoots: [...this.sessionWorkspaceRoots],
            effectiveMonitoringScope: this.effectiveMonitoringScope,
            retainedReviewPaths: [...this.retainedReviewPaths].sort((left, right) => left.localeCompare(right)),
            coverageGaps: [...this.persistedCoverageGaps()].sort(([left], [right]) => left.localeCompare(right)),
            legacyWatchExcludeByRoot: this.effectiveMonitoringScope.kind === 'legacyV3'
                ? [...this.committedLegacyWatchExcludeByRoot.entries()]
                    .filter(([rootUri]) => effectiveRootUris.has(rootUri))
                    .map(([rootUri, patterns]) => [rootUri, [...patterns]] as [string, string[]])
                    .sort(([left], [right]) => left.localeCompare(right))
                : [],
            fileSnapshots: Array.from(this.fileSnapshots.entries())
                .sort(([leftPath], [rightPath]) => leftPath.localeCompare(rightPath)),
            fileModes: [...this.fileModes].filter(([filePath]) => this.fileSnapshots.has(filePath)),
            baselineExistingFiles: Array.from(this.baselineExistingFiles.values())
                .sort((leftPath, rightPath) => leftPath.localeCompare(rightPath)),
            unresolvedBaselineFiles: Array.from(this.unresolvedBaselineFiles.entries())
                .sort(([leftPath], [rightPath]) => leftPath.localeCompare(rightPath)),
            opaqueBaselineFiles: Array.from(this.opaqueBaselineFiles.entries())
                .sort(([leftPath], [rightPath]) => leftPath.localeCompare(rightPath)),
            largeFileReminders: [...this.largeFileReminders].sort(([left], [right]) => left.localeCompare(right)),
            revertHistory: this.revertHistory.slice(-this.maxRevertHistory),
            gitContexts: [...this.baselineGitContexts.values()]
                .sort((left, right) => left.repoRoot.localeCompare(right.repoRoot))
        };
        if (includeProvisional !== true && this.runtimeCreationPublications.size > 0) {
            // Recovery intents and exported snapshots cannot borrow a writer's
            // ephemeral acceptance guard. Preserve these paths as Unknown there.
            const paths = new Set([...this.runtimeCreationPublications.values()]
                .filter(item => (includeProvisional === false || !includeProvisional.has(item)) && !item.committed && item.snapshots === this.fileSnapshots &&
                    this.fileSnapshots.get(item.filePath) === '' && !this.baselineExistingFiles.has(item.filePath)).map(item => item.filePath));
            const reason = 'File creation baseline has not been durably accepted; before-image is unknown';
            state.fileSnapshots = state.fileSnapshots.filter(([file]) => !paths.has(file));
            state.fileModes = state.fileModes.filter(([file]) => !paths.has(file));
            state.baselineExistingFiles = state.baselineExistingFiles.filter(file => !paths.has(file));
            const unresolved = new Map(state.unresolvedBaselineFiles);
            for (const file of paths) { unresolved.set(file,reason); }
            state.unresolvedBaselineFiles = [...unresolved].sort(([a],[b]) => a.localeCompare(b));
            state.stoppedReviews = state.stoppedReviews?.map(review => paths.has(review.filePath)
                ? {...review,reviewKind:'unknown',baselineExists:undefined,unavailableReason:reason,reviewReason:reason} : review);
        }
        return state;
    }

    private schedulePersistState(): void {
        if (!this.storageUri || this.baselineTransaction) {
            return;
        }

        if (this.persistTimer) {
            clearTimeout(this.persistTimer);
        }

        this.persistTimer = setTimeout(() => {
            this.persistTimer = undefined;
            void this.flushPersistState();
        }, this.persistDebounceMs);
    }

    public async flushPendingPersistence(extensionHostShutdown = false): Promise<boolean> {
        if (this.persistTimer) {
            clearTimeout(this.persistTimer);
            this.persistTimer = undefined;
        }
        return this.flushPersistState(false, undefined, false, true, extensionHostShutdown);
    }

    private async deletePersistedFile(uri: vscode.Uri, fileSystem: Pick<vscode.FileSystem, 'delete'> = vscode.workspace.fs): Promise<void> {
        try {
            await fileSystem.delete(uri, { recursive: false, useTrash: false });
        } catch (error) {
            if (!this.isFileNotFound(error)) { throw error; }
        }
    }

    private reportPersistenceIssue(message: string, error?: unknown): void {
        this.persistenceIssue = message;
        this.persistenceFailed = true;
        this._onDidChangeLifecycleState.fire();
        console.error(message, error);
    }

    private async retainPersistenceFailureMarker(message: string): Promise<boolean> {
        const epoch = this.sessionEpoch;
        const storageUri = this.storageUri;
        const failureUri = this.getPersistedStateUri(this.persistenceFailureFileName);
        if (!storageUri || !failureUri) { return false; }

        const task = async (): Promise<boolean> => {
            if (epoch !== this.sessionEpoch) { return false; }
            try {
                await vscode.workspace.fs.createDirectory(storageUri);
                if (epoch !== this.sessionEpoch) { return false; }
                await vscode.workspace.fs.writeFile(
                    failureUri,
                    new TextEncoder().encode(message.slice(0, 1000))
                );
                return epoch === this.sessionEpoch;
            } catch (error) {
                if (epoch === this.sessionEpoch) {
                    this.reportPersistenceIssue(
                        'Failed to retain the mandatory coverage failure marker.',
                        error
                    );
                }
                return false;
            }
        };
        this.persistStateWriteQueue = this.persistStateWriteQueue.then(task, task);
        return this.persistStateWriteQueue;
    }

    private async pauseRecordingForUnpersistableCoverage(
        message: string,
        error?: unknown
    ): Promise<void> {
        // Invalidate every operation that began under the now-untrustworthy
        // coverage generation before publishing the paused state. This also
        // rolls back any enclosing baseline transaction and prevents an older
        // async handler from scheduling a later write that could clear the
        // durable failure marker.
        this.advanceEpoch();
        this.isRecording = false;
        this.externalWatcherEnabled = false;
        this.baselineBuilding = true;
        this.snapshotInitialized = false;
        this.scanCoverage = undefined;
        this.clearAutomationSessions();
        this.clearExternalChangeTimers();
        this.clearDocumentChangeTimers();
        this.clearWatcherSuppressionTimers();
        this.disposeFileWatchers();
        if (this.persistTimer) {
            clearTimeout(this.persistTimer);
            this.persistTimer = undefined;
        }
        this._onDidChangeRecordingState.fire(false);
        this._onDidChangeBaselineState.fire('building');
        await this.retainPersistenceFailureMarker(message);
        this.reportPersistenceIssue(message, error);
        this.emitTrackChangesEvent({ fullRefresh: true, baselineChanged: true });
    }

    private async flushPersistState(
        completedBaseline = false,
        transaction?: BaselineTransaction,
        retainFailureMarker = false,
        waitForDirectoryBatches = true,
        extensionHostShutdown = false
    ): Promise<boolean> {
        const epoch = this.sessionEpoch;
        retainFailureMarker = retainFailureMarker || this.archiveRestoreFinalizingEpoch === epoch || !!transaction?.baselineRecovery;
        if (this.archiveRestoreStaging && !transaction) { return true; }
        if (waitForDirectoryBatches) {
            const batches = [...new Set([...this.runtimeCreationPublications.values()]
                .map(item=>item.batch).filter((batch): batch is DirectoryCreationBatch=>!!batch && !batch.prepared))];
            if (batches.length > 0) {
                // Capture one finite preparation set. The parent releases it
                // after its budget is sealed or after rejecting its own paths.
                await Promise.all(batches.map(batch=>batch.ready));
                if (epoch !== this.sessionEpoch) { return false; }
                return this.flushPersistState(completedBaseline,transaction,retainFailureMarker,false,extensionHostShutdown);
            }
        }
        if (transaction && (this.baselineTransaction !== transaction || !this.isCurrentEpoch(transaction.epoch))) { return false; }
        if (this.baselineTransaction && !transaction) {
            await this.baselineTransaction.done;
            if (epoch !== this.sessionEpoch) { return false; }
            return this.flushPersistState(completedBaseline, undefined, retainFailureMarker,waitForDirectoryBatches,extensionHostShutdown);
        }
        // A blocked restore must never erase the evidence during shutdown.
        if (this.recoveryBlocked) { return false; }
        const storageUri = this.storageUri;
        if (!storageUri) {
            this.invalidateRuntimeCreationPublications();
            for (const [filePath,item] of this.runtimeCreationPublications) {
                if (item.batch && !item.batch.prepared) { continue; }
                item.committed = true;
                this.runtimeCreationPublications.delete(filePath);
            }
            return true;
        }

        this.invalidateRuntimeCreationPublications();
        const creations = [...this.runtimeCreationPublications.values()].filter(item=>!item.batch || item.batch.prepared);
        const creationsCurrent = (): boolean => {
            this.invalidateRuntimeCreationPublications();
            return creations.every(item => item.committed || (!item.revoked && item.current()));
        };
        const documentRevision=this.directoryDocumentRevision;
        const state = this.buildPersistedState(new Set(creations));
        // Persist the ready candidate while actions remain blocked in memory.
        if (state && completedBaseline) { state.baselineState = 'ready'; }
        let payload: Uint8Array | undefined;
        let limitError: string | undefined;
        if (state) {
            if (state.fileSnapshots.length > this.maxPersistedSnapshots) {
                limitError = `Failed to persist Code Diff Tracker session: snapshot count exceeds ${this.maxPersistedSnapshots}.`;
            }
            if (!limitError && !this.parsePersistedState(state)) {
                limitError = 'Failed to persist Code Diff Tracker session: state does not satisfy recovery schema and limits.';
            }
            payload = new TextEncoder().encode(JSON.stringify(state));
            if (payload.byteLength > this.maxPersistedBytes) {
                limitError = `Failed to persist Code Diff Tracker session: state exceeds ${this.maxPersistedBytes} bytes.`;
            }
        }

        // The extension host can invalidate workbench RPC proxies before
        // calling deactivate. Its own file-backed storage is still local to
        // this Node process. Use the same transaction and queue, but avoid
        // workbench RPC for the final shutdown write. Normal persistence and
        // non-file providers retain their existing filesystem semantics.
        const persistenceFs: Pick<vscode.FileSystem, 'createDirectory' | 'writeFile' | 'rename' | 'copy' | 'delete'> =
            extensionHostShutdown && storageUri.scheme === 'file' ? {
                async createDirectory(uri) { await fs.promises.mkdir(uri.fsPath, { recursive: true }); },
                writeFile: (uri, content) => fs.promises.writeFile(uri.fsPath, content),
                // These two steps are always overwrite:true in this transaction.
                rename: (source, target) => fs.promises.rename(source.fsPath, target.fsPath),
                copy: (source, target) => fs.promises.copyFile(source.fsPath, target.fsPath),
                delete: uri => fs.promises.unlink(uri.fsPath)
            } : vscode.workspace.fs;

        const persistTask = async (): Promise<boolean> => {
            const transactionCurrent = (): boolean => epoch === this.sessionEpoch && documentRevision===this.directoryDocumentRevision && creationsCurrent() && (!transaction ||
                (this.baselineTransaction === transaction && this.isCurrentEpoch(transaction.epoch) && (transaction.valid?.() ?? true)));
            if (!transactionCurrent()) { return false; }
            const targetUri = this.getPersistedStateUri();
            const tempUri = this.getPersistedStateUri(this.persistedStateTempFileName);
            const backupUri = this.getPersistedStateUri(this.persistedStateBackupFileName);
            const failureUri = this.getPersistedStateUri(this.persistenceFailureFileName);
            if (!targetUri || !tempUri || !backupUri) { return true; }

            if (!payload) {
                try {
                    await this.deletePersistedFile(targetUri, persistenceFs);
                    await this.deletePersistedFile(tempUri, persistenceFs);
                    await this.deletePersistedFile(backupUri, persistenceFs);
                    if (failureUri) { await this.deletePersistedFile(failureUri, persistenceFs); }
                    if (!transactionCurrent()) { return false; }
                    this.persistenceIssue = undefined;
                    this.persistenceFailed = false;
                    this._onDidChangeLifecycleState.fire();
                    return true;
                } catch (error) {
                    if (epoch === this.sessionEpoch) { this.reportPersistenceIssue('Failed to clear Code Diff Tracker persisted session state.', error); }
                    return false;
                }
            }

            try {
                await persistenceFs.createDirectory(storageUri);
                if (!transactionCurrent()) { return false; }
                // A durable intent survives size-limit failures and interrupted writes.
                if (failureUri) { await persistenceFs.writeFile(failureUri, new TextEncoder().encode('Session write incomplete')); }
                if (!transactionCurrent()) { return false; }
                if (limitError) { this.reportPersistenceIssue(limitError); return false; }
                await persistenceFs.writeFile(tempUri, payload);
                if (!transactionCurrent()) { return false; }
                await persistenceFs.rename(tempUri, targetUri, { overwrite: true });
                if (!transactionCurrent()) { return false; } // Keep the incomplete-write marker.
                await persistenceFs.copy(targetUri, backupUri, { overwrite: true });
                if (!transactionCurrent()) { return false; }

                // A scope transaction may durably prepare primary + backup before
                // its final context validation. Keep the incomplete-write marker
                // until the caller explicitly commits that prepared publication.
                if (!retainFailureMarker && failureUri) {
                    if (creations.length > 0) {
                        // Runtime creation is still provisional. No promise
                        // boundary may separate proof validation, durable
                        // marker removal and acceptance of its absent baseline.
                        if (failureUri.scheme !== 'file') { throw new Error('Creation baseline requires local durable commit'); }
                        try { fs.unlinkSync(failureUri.fsPath); }
                        catch (error) { if (!this.isFileNotFound(error)) { throw error; } }
                    } else { await this.deletePersistedFile(failureUri, persistenceFs); }
                }
                if (!transactionCurrent()) {
                    if (!retainFailureMarker && failureUri) {
                        if (creations.length > 0 && failureUri.scheme === 'file') {
                            fs.writeFileSync(failureUri.fsPath, 'Session write interrupted');
                        } else {
                            await persistenceFs.writeFile(failureUri,new TextEncoder().encode('Session write interrupted'));
                        }
                    }
                    return false;
                }
                for (const item of creations) {
                    item.committed = true;
                    if (this.runtimeCreationPublications.get(item.filePath) === item) {
                        this.runtimeCreationPublications.delete(item.filePath);
                    }
                }
                this.persistenceIssue = undefined;
                this.persistenceFailed = false;
                this._onDidChangeLifecycleState.fire();
                return true;
            } catch (error) {
                try { await this.deletePersistedFile(tempUri, persistenceFs); } catch { /* Retain the primary failure. */ }
                if (epoch === this.sessionEpoch) { this.reportPersistenceIssue('Failed to persist Code Diff Tracker session state; the previous valid state was preserved.', error); }
                return false;
            }
        };

        this.persistStateWriteQueue = this.persistStateWriteQueue.then(persistTask, persistTask);
        return this.persistStateWriteQueue;
    }

    private async commitPreparedScopePersistence(transaction: BaselineTransaction): Promise<boolean> {
        const epoch = this.sessionEpoch;
        const storageUri = this.storageUri;
        if (!storageUri) { return transaction.commitValid?.() ?? true; }
        const failureUri = this.getPersistedStateUri(this.persistenceFailureFileName);
        if (!failureUri) { return true; }

        const commitTask = async (): Promise<boolean> => {
            const transactionCurrent = (): boolean =>
                epoch === this.sessionEpoch &&
                this.baselineTransaction === transaction &&
                this.isCurrentEpoch(transaction.epoch) &&
                (transaction.valid?.() ?? true) &&
                (transaction.commitValid?.() ?? true);
            if (!transactionCurrent()) { return false; }
            try {
                // Marker deletion is the durable commit point. All context
                // validation happens before this operation; after it succeeds,
                // later events are treated as post-commit activity/new requests.
                await this.deletePersistedFile(failureUri);
                this.persistenceIssue = undefined;
                this.persistenceFailed = false;
                return true;
            } catch (error) {
                if (epoch === this.sessionEpoch) {
                    this.reportPersistenceIssue(
                        'Failed to commit prepared monitoring-scope persistence; the uncommitted marker was retained.',
                        error
                    );
                }
                return false;
            }
        };

        this.persistStateWriteQueue = this.persistStateWriteQueue.then(commitTask, commitTask);
        return this.persistStateWriteQueue;
    }

    private async loadPersistedState(): Promise<PersistedTrackerState | undefined> {
        const loaded = await this.loadPersistedStateWithRecovery();
        return loaded.kind === 'primary' || loaded.kind === 'recovered' ? loaded.state : undefined;
    }

    private async readPersistedCandidate(uri: vscode.Uri, requireScopedState = false): Promise<
        { kind: 'absent' } | { kind: 'invalid'; reason: string } | { kind: 'valid'; state: PersistedTrackerState; digest: string }
    > {
        try {
            const payload = await vscode.workspace.fs.readFile(uri);
            if (payload.byteLength > this.maxPersistedBytes) {
                return { kind: 'invalid', reason: `state exceeds ${this.maxPersistedBytes} bytes` };
            }
            const raw = new TextDecoder('utf-8', { fatal: true }).decode(payload);
            const parsed: unknown = JSON.parse(raw);
            if (requireScopedState && (!parsed || typeof parsed !== 'object' || !([4, 5] as unknown[]).includes((parsed as { version?: unknown }).version))) {
                return { kind: 'invalid', reason: 'Archive restore requires a complete Session V4 or V5 file' };
            }
            const state = this.parsePersistedState(parsed);
            return state ? { kind: 'valid', state, digest: createHash('sha256').update(payload).digest('hex') } : { kind: 'invalid', reason: 'schema or invariant validation failed' };
        } catch (error) {
            if (this.isFileNotFound(error)) { return { kind: 'absent' }; }
            return { kind: 'invalid', reason: error instanceof Error ? error.message : 'read failed' };
        }
    }

    private async loadPersistedStateWithRecovery(): Promise<
        | { kind: 'absent' }
        | { kind: 'blocked'; reason: string }
        | { kind: 'primary'; state: PersistedTrackerState }
        | { kind: 'recovered'; state: PersistedTrackerState }
    > {
        const targetUri = this.getPersistedStateUri();
        const backupUri = this.getPersistedStateUri(this.persistedStateBackupFileName);
        if (!targetUri || !backupUri) { return { kind: 'absent' }; }
        const primary = await this.readPersistedCandidate(targetUri);
        if (primary.kind === 'valid') { return { kind: 'primary', state: primary.state }; }
        const backup = await this.readPersistedCandidate(backupUri);
        if (backup.kind === 'valid') { return { kind: 'recovered', state: backup.state }; }
        if (primary.kind === 'absent' && backup.kind === 'absent') { return { kind: 'absent' }; }
        return {
            kind: 'blocked',
            reason: `Code Diff Tracker session recovery is blocked: primary ${primary.kind === 'invalid' ? primary.reason : 'is absent'}; last-good ${backup.kind === 'invalid' ? backup.reason : 'is absent'}.`
        };
    }

    private parsePersistedState(raw: unknown): PersistedTrackerState | undefined {
        if (!raw || typeof raw !== 'object') {
            return undefined;
        }

        const candidate = raw as {
            suppressedResourceBloom?: unknown;
            version?: unknown;
            isRecording?: unknown;
            baselineState?: unknown;
            baselineStarted?: unknown;
            scanCoverage?: unknown;
            workspaceRoots?: unknown;
            effectiveMonitoringScope?: unknown;
            retainedReviewPaths?: unknown;
            coverageGaps?: unknown;
            legacyWatchExcludeByRoot?: unknown;
            fileSnapshots?: unknown;
            fileModes?: unknown;
            baselineExistingFiles?: unknown;
            unresolvedBaselineFiles?: unknown;
            opaqueBaselineFiles?: unknown;
            largeFileReminders?: unknown;
            revertHistory?: unknown;
            gitContexts?: unknown;
            stoppedReviews?: unknown;
        };

        if ((candidate.version !== 1 && candidate.version !== 2 && candidate.version !== 3 && candidate.version !== 4 && candidate.version !== 5) ||
            typeof candidate.isRecording !== 'boolean') {
            return undefined;
        }

        if (!Array.isArray(candidate.fileSnapshots) || !Array.isArray(candidate.baselineExistingFiles)) {
            return undefined;
        }
        if (candidate.fileSnapshots.length > this.maxPersistedSnapshots) { return undefined; }

        const fileSnapshots: Array<[string, string]> = [];
        const snapshotPaths = new Set<string>();
        for (const entry of candidate.fileSnapshots) {
            if (!Array.isArray(entry) || entry.length !== 2) {
                return undefined;
            }

            const [filePath, content] = entry;
            if (typeof filePath !== 'string' || typeof content !== 'string' || !path.isAbsolute(filePath) || snapshotPaths.has(filePath)) {
                return undefined;
            }

            fileSnapshots.push([filePath, content]);
            snapshotPaths.add(filePath);
        }

        const baselineExistingFiles: string[] = [];
        const existingPaths = new Set<string>();
        for (const entry of candidate.baselineExistingFiles) {
            if (typeof entry !== 'string' || existingPaths.has(entry) || !snapshotPaths.has(entry)) { return undefined; }
            baselineExistingFiles.push(entry);
            existingPaths.add(entry);
        }

        const workspaceRoots = candidate.version === 1
            ? this.getWorkspaceRoots()
            : candidate.workspaceRoots;
        if (!Array.isArray(workspaceRoots) || workspaceRoots.some(root => typeof root !== 'string' || !path.isAbsolute(root)) ||
            new Set(workspaceRoots).size !== workspaceRoots.length) {
            return undefined;
        }
        const normalizedRoots = (workspaceRoots as string[]).map(root => path.resolve(root));
        const isWithinRoot = (filePath: string): boolean => normalizedRoots.some(root => {
            const relative = path.relative(root, filePath);
            return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
        });
        if (fileSnapshots.some(([filePath]) => !isWithinRoot(filePath))) { return undefined; }

        const rawUnresolved = candidate.version === 1 ? [] : (candidate.unresolvedBaselineFiles ?? []);
        if (!Array.isArray(rawUnresolved) || rawUnresolved.length > this.maxPersistedSnapshots) { return undefined; }
        const unresolvedBaselineFiles: Array<[string, string]> = [];
        const unresolvedPaths = new Set<string>();
        for (const entry of rawUnresolved) {
            if (!Array.isArray(entry) || entry.length !== 2) { return undefined; }
            const [filePath, reason] = entry;
            if (typeof filePath !== 'string' || typeof reason !== 'string' || reason.length === 0 || reason.length > 1000 ||
                !path.isAbsolute(filePath) || !isWithinRoot(filePath) || snapshotPaths.has(filePath) || unresolvedPaths.has(filePath)) {
                return undefined;
            }
            unresolvedBaselineFiles.push([filePath, reason]);
            unresolvedPaths.add(filePath);
        }

        // V1/V2 sessions remain readable, including development V2 states that
        // already contain opaque entries. V3/V4 require the field so corruption
        // cannot silently erase the only before-image for unsupported files.
        const rawOpaque = candidate.version === 1 ? [] : candidate.version === 2
            ? (candidate.opaqueBaselineFiles ?? []) : candidate.opaqueBaselineFiles;
        if (!Array.isArray(rawOpaque) || rawOpaque.length > this.maxPersistedSnapshots) { return undefined; }
        const opaqueBaselineFiles: Array<[string, OpaqueBaselineState]> = [];
        const opaquePaths = new Set<string>();
        for (const entry of rawOpaque) {
            if (!Array.isArray(entry) || entry.length !== 2 || !entry[1] || typeof entry[1] !== 'object') { return undefined; }
            const [filePath, rawState] = entry;
            const value = rawState as Partial<OpaqueBaselineState>;
            if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !isWithinRoot(filePath) ||
                snapshotPaths.has(filePath) || unresolvedPaths.has(filePath) || opaquePaths.has(filePath) ||
                typeof value.reason !== 'string' || !this.isStableUnsupportedBaselineReason(value.reason) ||
                typeof value.size !== 'number' || !Number.isFinite(value.size) || value.size < 0 ||
                typeof value.mtime !== 'number' || !Number.isFinite(value.mtime) ||
                (value.fingerprint !== undefined && (typeof value.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(value.fingerprint)))) {
                return undefined;
            }
            opaqueBaselineFiles.push([filePath, {
                reason: value.reason,
                size: value.size,
                mtime: value.mtime,
                fingerprint: value.fingerprint
            }]);
            opaquePaths.add(filePath);
        }

        const rawReminders = candidate.largeFileReminders === undefined ? [] : candidate.largeFileReminders;
        if (!Array.isArray(rawReminders) || rawReminders.length > this.maxPersistedSnapshots) { return undefined; }
        const largeFileReminders: Array<[string, LargeFileReminderState]> = [];
        const reminderPaths = new Set<string>();
        const validObservation = (value: unknown): value is LargeFileObservation => {
            if (!value || typeof value !== 'object') { return false; }
            const observation = value as LargeFileObservation;
            return typeof observation.exists === 'boolean' && (observation.exists
                ? Number.isSafeInteger(observation.size) && observation.size! >= 0
                : observation.size === undefined);
        };
        for (const entry of rawReminders) {
            if (!Array.isArray(entry) || entry.length !== 2) { return undefined; }
            const [filePath, value] = entry;
            if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !isWithinRoot(filePath) ||
                reminderPaths.has(filePath) || !value || typeof value !== 'object' ||
                !validObservation(value.observed) || !validObservation(value.acknowledged) ||
                typeof value.retainedReview !== 'boolean') { return undefined; }
            reminderPaths.add(filePath);
            largeFileReminders.push([filePath, { observed: { ...value.observed },
                acknowledged: { ...value.acknowledged }, retainedReview: value.retainedReview }]);
        }

        if (candidate.scanCoverage !== undefined &&
            (typeof candidate.scanCoverage !== 'string' || !/^[a-f0-9]{64}$/.test(candidate.scanCoverage))) { return undefined; }
        const baselineState = candidate.version === 1 ? 'ready' : candidate.baselineState;
        if (baselineState !== 'building' && baselineState !== 'ready') { return undefined; }
        if (candidate.baselineStarted !== undefined && typeof candidate.baselineStarted !== 'boolean') { return undefined; }

        const rawHistory = candidate.version === 1 ? [] : candidate.revertHistory;
        const rawModes = candidate.fileModes ?? [];
        if (!Array.isArray(rawModes)) { return undefined; }
        const fileModes: Array<[string, number]> = [];
        const modePaths = new Set<string>();
        for (const entry of rawModes) {
            if (!Array.isArray(entry) || entry.length !== 2 || !snapshotPaths.has(entry[0]) || modePaths.has(entry[0]) ||
                !Number.isInteger(entry[1]) || entry[1] < 0 || entry[1] > 0o777) { return undefined; }
            fileModes.push([entry[0], entry[1]]); modePaths.add(entry[0]);
        }
        const revertHistory = this.parseRevertHistory(rawHistory, snapshotPaths);
        if (!revertHistory) { return undefined; }

        const gitContexts = this.parseGitContexts(candidate.version === 1 ? [] : (candidate.gitContexts ?? []), normalizedRoots);
        if (!gitContexts) { return undefined; }

        const effectiveMonitoringScope = (candidate.version === 4 || candidate.version === 5)
            ? parseEffectiveMonitoringScope(candidate.effectiveMonitoringScope)
            : this.createLegacyEffectiveScopeForRoots(normalizedRoots);
        if (!effectiveMonitoringScope) { return undefined; }

        const parsePathList = (rawList: unknown): string[] | undefined => {
            if (!Array.isArray(rawList) || rawList.length > this.maxPersistedSnapshots) { return undefined; }
            const values: string[] = [];
            const seen = new Set<string>();
            for (const value of rawList) {
                if (typeof value !== 'string' || !path.isAbsolute(value) || !isWithinRoot(value) || seen.has(value)) { return undefined; }
                seen.add(value);
                values.push(value);
            }
            return values;
        };
        const retainedReviewPaths = (candidate.version === 4 || candidate.version === 5) ? parsePathList(candidate.retainedReviewPaths) : [];
        if (!retainedReviewPaths) { return undefined; }

        const rawLegacyWatchExcludeByRoot = (candidate.version === 4 || candidate.version === 5)
            ? (candidate.legacyWatchExcludeByRoot ?? [])
            : [];
        if (!Array.isArray(rawLegacyWatchExcludeByRoot) ||
            rawLegacyWatchExcludeByRoot.length > this.maxPersistedSnapshots) {
            return undefined;
        }
        const effectiveRootUris = new Set(effectiveMonitoringScope.roots.map(root => root.uri));
        const legacyWatchExcludeByRoot: Array<[string, string[]]> = [];
        const legacyPolicyRoots = new Set<string>();
        for (const entry of rawLegacyWatchExcludeByRoot) {
            if (!Array.isArray(entry) || entry.length !== 2) { return undefined; }
            const [rootUri, rawPatterns] = entry;
            if (typeof rootUri !== 'string' || !effectiveRootUris.has(rootUri) ||
                legacyPolicyRoots.has(rootUri) || !Array.isArray(rawPatterns) ||
                rawPatterns.length > this.maxPersistedSnapshots) {
                return undefined;
            }
            const patterns: string[] = [];
            for (const pattern of rawPatterns) {
                if (typeof pattern !== 'string' || pattern.length > 1000) { return undefined; }
                patterns.push(pattern);
            }
            legacyPolicyRoots.add(rootUri);
            legacyWatchExcludeByRoot.push([rootUri, patterns]);
        }

        const rawCoverageGaps = (candidate.version === 4 || candidate.version === 5) ? candidate.coverageGaps : [];
        if (!Array.isArray(rawCoverageGaps) || rawCoverageGaps.length > this.maxPersistedSnapshots) { return undefined; }
        const parseCoverageGapEvidence = (rawEvidence: unknown, expectedKind: 'file' | 'subtree'): CoverageGapEvidence | undefined => {
            if (!rawEvidence || typeof rawEvidence !== 'object') { return undefined; }
            const value = rawEvidence as Partial<CoverageGapEvidence>;
            if (value.targetKind !== expectedKind ||
                typeof value.reasonCode !== 'string' || value.reasonCode.length === 0 || value.reasonCode.length > 100 ||
                typeof value.reason !== 'string' || value.reason.length === 0 || value.reason.length > 1000 ||
                (value.scopeOperationRevision !== undefined &&
                    (typeof value.scopeOperationRevision !== 'string' || !/^[a-f0-9]{64}$/.test(value.scopeOperationRevision)))) {
                return undefined;
            }
            return { targetKind: expectedKind, reasonCode: value.reasonCode, reason: value.reason,
                ...(typeof value.scopeOperationRevision === 'string' && /^[a-f0-9]{64}$/.test(value.scopeOperationRevision)
                    ? {scopeOperationRevision:value.scopeOperationRevision} : {}) };
        };
        const coverageGaps: Array<[string, PersistedCoverageGapRecord]> = [];
        const gapPaths = new Set<string>();
        for (const entry of rawCoverageGaps) {
            if (!Array.isArray(entry) || entry.length !== 2) { return undefined; }
            const [filePath, rawRecord] = entry;
            if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || gapPaths.has(filePath)) {
                return undefined;
            }
            let record: PersistedCoverageGapRecord | undefined;
            if (typeof rawRecord === 'string') {
                if (rawRecord.length === 0 || rawRecord.length > 1000) { return undefined; }
                record = {
                    file: { targetKind: 'file', reasonCode: 'legacy-file-gap', reason: rawRecord }
                };
            } else if (rawRecord && typeof rawRecord === 'object' &&
                ((rawRecord as { targetKind?: unknown }).targetKind === 'file' ||
                    (rawRecord as { targetKind?: unknown }).targetKind === 'subtree')) {
                const targetKind = (rawRecord as { targetKind: 'file' | 'subtree' }).targetKind;
                const evidence = parseCoverageGapEvidence(rawRecord, targetKind);
                if (!evidence) { return undefined; }
                record = targetKind === 'file' ? { file: evidence } : { subtree: evidence };
            } else if (rawRecord && typeof rawRecord === 'object') {
                const rawValue = rawRecord as { file?: unknown; subtree?: unknown };
                const fileEvidence = rawValue.file === undefined ? undefined : parseCoverageGapEvidence(rawValue.file, 'file');
                const subtreeEvidence = rawValue.subtree === undefined ? undefined : parseCoverageGapEvidence(rawValue.subtree, 'subtree');
                if ((rawValue.file !== undefined && !fileEvidence) ||
                    (rawValue.subtree !== undefined && !subtreeEvidence) ||
                    (!fileEvidence && !subtreeEvidence &&
                        (rawRecord as CoverageGapRecord).unprovenDirectoryObservation !== true)) {
                    return undefined;
                }
                record = { file: fileEvidence, subtree: subtreeEvidence };
            }
            if (!record) { return undefined; }
            const unprovenDirectoryObservation=typeof rawRecord==='object' && rawRecord!==null
                ? (rawRecord as CoverageGapRecord).unprovenDirectoryObservation : undefined;
            if(unprovenDirectoryObservation!==undefined && unprovenDirectoryObservation!==true){return undefined;}
            // Older writers encoded source only in selected diagnostics. Migrate
            // that evidence once; new discovery consults the independent fact.
            if(unprovenDirectoryObservation || this.legacyUnprovenDirectoryObservation(record)){
                record.unprovenDirectoryObservation=true;
            }
            const importedCoverageRequired = typeof rawRecord === 'object' && rawRecord !== null
                ? (rawRecord as { importedCoverageRequired?: unknown }).importedCoverageRequired : undefined;
            if (importedCoverageRequired !== undefined) {
                if (importedCoverageRequired !== true || !record.subtree) { return undefined; }
                record.importedCoverageRequired = true;
            }
            // A whole-scope Recheck sentinel describes subtree uncertainty,
            // never a root file or imported-directory ownership. Keep every
            // other persisted path subject to the strict descendant boundary.
            const rootRecheckMarker = (candidate.version === 4 || candidate.version === 5) && effectiveMonitoringScope.kind === 'configured' &&
                normalizedRoots.includes(filePath) && !record.file && !record.importedCoverageRequired &&
                record.subtree?.reasonCode === 'coverage-recheck-incomplete';
            const rootObservation=normalizedRoots.includes(filePath) && record.unprovenDirectoryObservation &&
                !record.file && !record.importedCoverageRequired;
            if (!isWithinRoot(filePath) && !rootRecheckMarker && !rootObservation) { return undefined; }
            gapPaths.add(filePath);
            coverageGaps.push([filePath, record]);
        }

        let stoppedReviews: StoppedReviewSnapshot[] | undefined;
        if (candidate.stoppedReviews !== undefined) {
            const reviewCapacity = new Set([...snapshotPaths, ...opaquePaths, ...unresolvedPaths, ...reminderPaths]).size;
            if (candidate.version !== 5 || candidate.isRecording || !Array.isArray(candidate.stoppedReviews) ||
                candidate.stoppedReviews.length > reviewCapacity) { return undefined; }
            stoppedReviews = [];
            const paths = new Set<string>();
            const reminderStates = new Map(largeFileReminders);
            for (const rawReview of candidate.stoppedReviews) {
                if (!rawReview || typeof rawReview !== 'object') { return undefined; }
                const review = rawReview as StoppedReviewSnapshot;
                if (typeof review.filePath !== 'string' || !path.isAbsolute(review.filePath) ||
                    !isWithinRoot(review.filePath) || paths.has(review.filePath) ||
                    (!snapshotPaths.has(review.filePath) && !opaquePaths.has(review.filePath) &&
                        !unresolvedPaths.has(review.filePath) && !reminderPaths.has(review.filePath)) ||
                    typeof review.currentContent !== 'string' || typeof review.isDeleted !== 'boolean' ||
                    !['text', 'opaque', 'unknown'].includes(review.reviewKind) ||
                    !Number.isFinite(review.timestamp) || !Number.isFinite(new Date(review.timestamp).getTime())) { return undefined; }
                if (review.reviewKind === 'text' && !snapshotPaths.has(review.filePath)) { return undefined; }
                if (review.reviewKind === 'opaque' && !snapshotPaths.has(review.filePath) && !opaquePaths.has(review.filePath) &&
                    (!reminderPaths.has(review.filePath) || !review.largeFileReminder)) { return undefined; }
                for (const field of ['reviewReason', 'unavailableReason', 'sourceNote'] as const) {
                    if (review[field] !== undefined && (typeof review[field] !== 'string' || review[field]!.length > 4000)) { return undefined; }
                }
                for (const field of ['baselineExists', 'currentExists'] as const) {
                    if (review[field] !== undefined && typeof review[field] !== 'boolean') { return undefined; }
                }
                for (const field of ['baselineSize', 'currentSize'] as const) {
                    if (review[field] !== undefined && (!Number.isSafeInteger(review[field]) || review[field]! < 0)) { return undefined; }
                }
                for (const field of ['baselineFingerprint', 'currentFingerprint'] as const) {
                    if (review[field] !== undefined && (typeof review[field] !== 'string' || !/^[a-f0-9]{64}$/.test(review[field]!))) { return undefined; }
                }
                if (review.currentExists !== undefined && review.currentExists === review.isDeleted) { return undefined; }
                if (review.largeFileReminder !== undefined && (!review.largeFileReminder ||
                    typeof review.largeFileReminder.pending !== 'boolean' || typeof review.largeFileReminder.retainedReview !== 'boolean' ||
                    typeof review.largeFileReminder.currentExists !== 'boolean' ||
                    (review.largeFileReminder.currentSize !== undefined &&
                        (!Number.isSafeInteger(review.largeFileReminder.currentSize) || review.largeFileReminder.currentSize < 0)))) { return undefined; }
                const reminder = reminderStates.get(review.filePath);
                if (review.largeFileReminder && (!reminder ||
                    review.largeFileReminder.pending !== !this.sameLargeObservation(reminder.observed, reminder.acknowledged) ||
                    review.largeFileReminder.retainedReview !== reminder.retainedReview ||
                    review.largeFileReminder.currentExists !== reminder.observed.exists ||
                    review.largeFileReminder.currentSize !== reminder.observed.size)) { return undefined; }
                const { filePath, currentContent, isDeleted, reviewKind, reviewReason, unavailableReason, sourceNote,
                    baselineExists, currentExists, baselineSize, currentSize, baselineFingerprint, currentFingerprint,
                    largeFileReminder, timestamp } = review;
                stoppedReviews.push({ filePath, currentContent, isDeleted, reviewKind, reviewReason, unavailableReason, sourceNote,
                    baselineExists, currentExists, baselineSize, currentSize, baselineFingerprint, currentFingerprint,
                    largeFileReminder, timestamp });
                paths.add(filePath);
            }
        } else if (candidate.version === 5 && !candidate.isRecording) { return undefined; }

        if (candidate.suppressedResourceBloom !== undefined &&
            (typeof candidate.suppressedResourceBloom !== 'string' || !/^[0-9a-f]{4096}$/.test(candidate.suppressedResourceBloom))) { return undefined; }
        return {
            suppressedResourceBloom: candidate.suppressedResourceBloom as string | undefined,
            version: candidate.version === 5 ? 5 : 4,
            stoppedReviews,
            isRecording: candidate.isRecording,
            migratedFromV1: candidate.version === 1,
            baselineState,
            baselineStarted: candidate.baselineStarted,
            scanCoverage: candidate.version !== 1 ? candidate.scanCoverage as string | undefined : undefined,
            workspaceRoots: normalizedRoots,
            effectiveMonitoringScope,
            retainedReviewPaths,
            coverageGaps,
            legacyWatchExcludeByRoot,
            fileSnapshots,
            fileModes,
            baselineExistingFiles,
            unresolvedBaselineFiles,
            opaqueBaselineFiles,
            largeFileReminders,
            revertHistory,
            gitContexts
        };
    }

    private parseGitContexts(raw: unknown, workspaceRoots: string[]): GitContextSnapshot[] | undefined {
        if (!Array.isArray(raw)) { return undefined; }
        const contexts: GitContextSnapshot[] = [];
        const seenRoots = new Set<string>();
        const overlapsWorkspace = (repoRoot: string): boolean => workspaceRoots.some(workspaceRoot => {
            const workspaceRelative = path.relative(repoRoot, workspaceRoot);
            const repoRelative = path.relative(workspaceRoot, repoRoot);
            const within = (relative: string) => relative === '' ||
                (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
            return within(workspaceRelative) || within(repoRelative);
        });
        for (const candidate of raw) {
            if (!candidate || typeof candidate !== 'object') { return undefined; }
            const value = candidate as Partial<GitContextSnapshot>;
            if (typeof value.repoRoot !== 'string' || !path.isAbsolute(value.repoRoot) || seenRoots.has(value.repoRoot) ||
                (value.kind !== 'repository' && value.kind !== 'submodule' && value.kind !== 'worktree') ||
                (value.headName !== undefined && typeof value.headName !== 'string') ||
                (value.headCommit !== undefined && typeof value.headCommit !== 'string') ||
                typeof value.detached !== 'boolean' || typeof value.inProgress !== 'boolean' || !overlapsWorkspace(value.repoRoot)) {
                return undefined;
            }
            seenRoots.add(value.repoRoot);
            contexts.push(value as GitContextSnapshot);
        }
        return contexts;
    }

    private parseRevertHistory(raw: unknown, snapshotPaths: Set<string>): PersistedRevertRecord[] | undefined {
        if (!Array.isArray(raw) || raw.length > this.maxRevertHistory) { return undefined; }
        const records: PersistedRevertRecord[] = [];
        for (const candidate of raw) {
            if (!candidate || typeof candidate !== 'object') { return undefined; }
            const value = candidate as { id?: unknown; createdAt?: unknown; items?: unknown };
            if (typeof value.id !== 'string' || typeof value.createdAt !== 'string' || !Array.isArray(value.items) || value.items.length === 0) {
                return undefined;
            }
            const items: PersistedRevertItem[] = [];
            for (const rawItem of value.items) {
                if (!rawItem || typeof rawItem !== 'object') { return undefined; }
                const item = rawItem as Partial<PersistedRevertItem>;
                const validState = (state: unknown): state is PersistedFileState => !!state && typeof state === 'object' &&
                    typeof (state as PersistedFileState).exists === 'boolean' && typeof (state as PersistedFileState).content === 'string' &&
                    ((state as PersistedFileState).mode === undefined || (Number.isInteger((state as PersistedFileState).mode) &&
                        (state as PersistedFileState).mode! >= 0 && (state as PersistedFileState).mode! <= 0o777));
                if (typeof item.filePath !== 'string' || !snapshotPaths.has(item.filePath) ||
                    typeof item.baselineRevision !== 'string' || !validState(item.before) || !validState(item.after) ||
                    (item.saveMode !== 'disk' && item.saveMode !== 'buffer')) { return undefined; }
                items.push(item as PersistedRevertItem);
            }
            records.push({ id: value.id, createdAt: value.createdAt, items });
        }
        return records;
    }

    private sameExistingFilesystemEntry(left: string, right: string): boolean {
        // An equal inode proves shared content, not the same directory entry.
        // Unknown identity must not merge a new name into an established key.
        return sameExistingDirectoryEntry(left, right) === true;
    }

    private establishedCanonicalRuntimeAlias(
        folder: vscode.WorkspaceFolder,
        relativePosix: string,
        filePath: string
    ): string | undefined {
        const rootPrefix = `${folder.uri.toString()}\0`;
        const foldedRequested = asciiCaseFold(relativePosix);
        let matched: string | undefined;
        for (const [existingKey, existingPath] of this.canonicalTrackingPaths) {
            if (!existingKey.startsWith(rootPrefix)) { continue; }
            const existingIdentity = existingKey.slice(rootPrefix.length);
            // ASCII folding is only a bounded candidate prefilter. The actual
            // alias proof below is filesystem identity, never string equality.
            if (asciiCaseFold(existingIdentity) !== foldedRequested) { continue; }
            if (!this.sameExistingFilesystemEntry(filePath, existingPath)) { continue; }
            if (matched && path.resolve(matched) !== path.resolve(existingPath)) {
                return undefined;
            }
            matched = existingPath;
        }
        return matched;
    }

    private canonicalTrackingPath(
        filePath: string,
        preserveStoredKey = false,
        identityBudget?: PathIdentityWorkBudget
    ): string {
        // Already-established keys are stable for the life of their baseline.
        if (!preserveStoredKey && (this.fileSnapshots.has(filePath) || this.opaqueBaselineFiles.has(filePath) ||
            this.unresolvedBaselineFiles.has(filePath) || this.largeFileReminders.has(filePath))) { return filePath; }
        const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
        if (!folder || folder.uri.scheme !== 'file') { return filePath; }
        const identity = this.workspaceRootIdentityForFolder(folder);
        if (typeof identity.caseSensitive !== 'boolean') { return filePath; }
        const relative = path.relative(folder.uri.fsPath, filePath);
        if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
            return filePath;
        }
        const relativePosix = this.toPosixPath(relative);
        const resolvedIdentity = resolveRelativePathIdentity(
            folder.uri.fsPath,
            relativePosix,
            identity.caseSensitive,
            identityBudget
        );
        this.assertPathIdentityBudget(identityBudget);
        if (!preserveStoredKey && resolvedIdentity.runtimeFallbackExhausted === true) {
            const established = this.establishedCanonicalRuntimeAlias(folder, relativePosix, filePath);
            if (established) { return established; }
        }
        const key = `${folder.uri.toString()}\0${resolvedIdentity.identity}`;
        const resolvedPath = vscode.Uri.file(path.join(
            folder.uri.fsPath,
            ...resolvedIdentity.resolvedRelativePath.split('/').filter(Boolean)
        )).fsPath;

        if (preserveStoredKey) {
            if (!this.canonicalTrackingPaths.has(key)) {
                this.canonicalTrackingPaths.set(key, resolvedPath);
            }
            return this.canonicalTrackingPaths.get(key)!;
        }
        const known = this.canonicalTrackingPaths.get(key);
        if (known) { return known; }

        // Filesystem entry spelling is the identity oracle. JS Unicode
        // lowercasing is intentionally not used because filesystems such as NTFS
        // can keep entries distinct even when ECMAScript folds their strings.
        const actualFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(resolvedPath));
        if (!actualFolder || actualFolder.uri.toString() !== folder.uri.toString() ||
            this.validateResourceTarget(resolvedPath)) {
            return filePath;
        }
        this.canonicalTrackingPaths.set(key, resolvedPath);
        return resolvedPath;
    }

    private releaseScopeBaselineData(filePath: string, preserveCoverage = false): void {
        this.freshTextOnlyAdmissions.delete(filePath);
        this.largeFileReminders.delete(filePath);
        this.fileSnapshots.delete(filePath);
        this.fileModes.delete(filePath);
        this.baselineExistingFiles.delete(filePath);
        this.unresolvedBaselineFiles.delete(filePath);
        this.opaqueBaselineFiles.delete(filePath);
        this.postBaselineUnknownFiles.delete(filePath);
        this.retainedReviewPaths.delete(filePath);
        if (!preserveCoverage) { this.clearCoverageGap(filePath, 'file', false); }
        this.revertHistory = this.revertHistory
            .map(record => ({ ...record, items: record.items.filter(item => item.filePath !== filePath) }))
            .filter(record => record.items.length > 0);
    }

    private releaseRetainedReviewBaseline(filePath: string): void {
        if (!this.retainedReviewPaths.has(filePath) || this.trackedChanges.has(filePath)) { return; }
        // A concurrent ignore refresh can see the candidate as clean while Keep
        // still needs its bytes for rollback or the final comparison with disk.
        if (this.activeKeep?.filePath === filePath && this.isCurrentEpoch(this.activeKeep.epoch)) { return; }
        this.releaseScopeBaselineData(filePath);
        this.schedulePersistState();
    }

    private pendingScopeExplicitlyExcludes(
        uri: vscode.Uri,
        directory = false,
        identityBudget?: PathIdentityWorkBudget
    ): boolean {
        const scope = this.pendingMonitoringScope;
        if (!scope || uri.scheme !== 'file') { return false; }
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        if (!folder || folder.uri.scheme !== 'file') { return false; }
        const relPath = this.toPosixPath(path.relative(folder.uri.fsPath, uri.fsPath)) + (directory ? '/' : '');
        const decision = evaluateConfiguredScope(
            scope,
            this.workspaceRootIdentityForFolder(folder),
            relPath,
            false,
            directory,
            identityBudget
        );
        this.assertPathIdentityBudget(identityBudget);
        return decision.source === 'explicitExclude';
    }

    private carryScopeRecoveryObligation(key: string, evidence: CoverageGapEvidence): CoverageGapEvidence {
        const revision = this.coverageGaps.get(key)?.[evidence.targetKind]?.scopeOperationRevision;
        if (!evidence.scopeOperationRevision && revision &&
            (revision === this.effectiveMonitoringScope.scopeRevision || revision === this.committedScopeDuringApply?.scopeRevision)) {
            return {...evidence, scopeOperationRevision:revision};
        }
        return evidence;
    }

    private setCoverageGap(
        targetPath: string,
        evidence: CoverageGapEvidence,
        schedule = true,
        unprovenDirectoryObservation = false
    ): void {
        const key = evidence.targetKind === 'file' ? this.canonicalTrackingPath(targetPath) : path.resolve(targetPath);
        evidence = this.carryScopeRecoveryObligation(key,evidence);
        const previous = this.coverageGaps.get(key) ?? {};
        const next: CoverageGapRecord = evidence.targetKind === 'file'
            ? { ...previous, file: evidence }
            : { ...previous, subtree: evidence };
        if(unprovenDirectoryObservation){next.unprovenDirectoryObservation=true;}
        this.coverageGaps.set(key, next);
        if (schedule) { this.schedulePersistState(); }
    }

    private clearCoverageGap(targetPath: string, targetKind: 'file' | 'subtree', schedule = true): boolean {
        const key = targetKind === 'file' ? this.canonicalTrackingPath(targetPath) : path.resolve(targetPath);
        const previous = this.coverageGaps.get(key);
        if (!previous || (targetKind === 'file' ? !previous.file : !previous.subtree)) { return false; }
        const next: CoverageGapRecord = { ...previous };
        if (targetKind === 'file') { delete next.file; } else { delete next.subtree; }
        if (!next.file && !next.subtree && !next.unprovenDirectoryObservation) { this.coverageGaps.delete(key); }
        else { this.coverageGaps.set(key, next); }
        if (schedule) { this.schedulePersistState(); }
        if (targetKind === 'subtree') {
            this.emitTrackChangesEvent({ fullRefresh: true });
        }
        return true;
    }

    private setFileCoverageGap(filePath: string, reasonCode: string, reason: string): void {
        this.setCoverageGap(filePath, { targetKind: 'file', reasonCode, reason });
    }

    private setSubtreeCoverageGap(
        directory: string,
        reasonCode: string,
        reason: string,
        schedule = true,
        scopeOperationRevision?: string,
        unprovenDirectoryObservation = false
    ): void {
        const key = path.resolve(directory);
        const previous = this.coverageGaps.get(key)?.subtree;
        if (previous?.reasonCode.startsWith('pending-scope-') && !reasonCode.startsWith('pending-scope-')) {
            // Deferred event/delete codes reconstruct directory suspension after
            // restart. A native failure must not replace that control state or
            // let a successful owner reinstall erase an unscanned pending tree.
            // Keep only the latest bounded health detail, not a growing history.
            reasonCode = previous.reasonCode;
            reason = `Pending scope reconciliation remains required. ${reason}`.slice(0, 1000);
        }
        this.setCoverageGap(directory, { targetKind:'subtree',reasonCode,reason,
            ...(scopeOperationRevision ? {scopeOperationRevision} : {}) }, schedule,unprovenDirectoryObservation);
        if (!previous || previous.reasonCode !== reasonCode || previous.reason !== reason) {
            this.emitTrackChangesEvent({ fullRefresh: true });
        }
    }

    private setUnprovenDirectoryCoverageGap(
        directory:string, reasonCode:string, reason:string, schedule=true, scopeOperationRevision?:string
    ): void {
        this.setSubtreeCoverageGap(directory,reasonCode,reason,schedule,scopeOperationRevision,true);
    }

    private legacyUnprovenDirectoryObservation(record:CoverageGapRecord): boolean {
        if(record.file?.reasonCode==='coverage-recheck-incomplete' && record.file.reason===DEFERRED_RECHECK_REASON){return true;}
        const evidence=record.subtree;
        return !!evidence && (evidence.reasonCode.startsWith('supplemental-watcher-') ||
            evidence.reasonCode==='directory-runtime-coverage-gap' || evidence.reasonCode==='directory-scan-coverage-gap' ||
            evidence.reason===DEFERRED_RECHECK_REASON || evidence.reason.startsWith(DIRECTORY_PUBLICATION_REASON) ||
            (evidence.reasonCode===this.importedCoverageRestartCode && evidence.reason!==this.importedCoverageRestartReason));
    }

    private hasCoverageDiagnostics(): boolean {
        return [...this.coverageGaps.values()].some(record=>!!record.file || !!record.subtree);
    }

    private clearSubtreeCoverageGapsUnder(root: string): void {
        let changed = false;
        for (const [targetPath, record] of [...this.coverageGaps]) {
            if (!record.subtree || !this.pathBelongsToRoot(targetPath, root)) { continue; }
            const next: CoverageGapRecord = { ...record };
            delete next.subtree;
            if (!next.file && !next.unprovenDirectoryObservation) { this.coverageGaps.delete(targetPath); }
            else { this.coverageGaps.set(targetPath, next); }
            changed = true;
        }
        if (changed) {
            this.schedulePersistState();
            this.emitTrackChangesEvent({ fullRefresh: true });
        }
    }

    private retainCoverageGapReview(filePath: string): boolean {
        const evidence = this.coverageGaps.get(filePath)?.file;
        if (!evidence) { return false; }
        this.markFileUnavailable(filePath, evidence.reason);
        return true;
    }

    private isPendingScopeRecoveryEvidence(evidence: CoverageGapEvidence | undefined): boolean {
        return !!evidence && (evidence.reasonCode === 'pending-explicit-exclusion' ||
            evidence.reasonCode === 'scope-recheck-incomplete' ||
            evidence.reasonCode === 'file-observation-unverified' ||
            evidence.reasonCode === 'pending-scope-deferred-event' ||
            evidence.reasonCode === 'pending-scope-deferred-delete' ||
            evidence.reasonCode === 'pending-scope-gap');
    }

    private pendingScopeEvidenceKind(record: CoverageGapRecord | undefined): 'file' | 'subtree' | undefined {
        if (record?.subtree?.reasonCode === 'pending-scope-deferred-event' ||
            record?.subtree?.reasonCode === 'pending-scope-deferred-delete') {
            return 'subtree';
        }
        if (record?.file?.reasonCode === 'pending-scope-deferred-event' ||
            record?.file?.reasonCode === 'pending-scope-deferred-delete' ||
            record?.file?.reasonCode === 'pending-explicit-exclusion') {
            return 'file';
        }
        return undefined;
    }

    private restorePendingScopeSuspendedPathsFromCoverageGaps(): void {
        this.pendingScopeSuspendedPaths.clear();
        for (const [targetPath, record] of this.coverageGaps) {
            if (this.pendingScopeEvidenceKind(record)) {
                this.pendingScopeSuspendedPaths.add(targetPath);
            }
        }
    }

    private reconcilePendingScopeSuspendedPaths(): void {
        for (const filePath of [...this.pendingScopeSuspendedPaths]) {
            const record = this.coverageGaps.get(filePath);
            const targetKind = this.pendingScopeEvidenceKind(record) ?? 'file';
            const directory = targetKind === 'subtree';
            const uri = vscode.Uri.file(filePath);
            if (this.pendingScopeExplicitlyExcludes(uri, directory)) { continue; }

            this.pendingScopeSuspendedPaths.delete(filePath);
            if (this.isPathIgnored(uri, directory, true, false)) { continue; }

            const reason = 'Monitoring was paused while an explicit exclusion awaited confirmation; current state requires review';
            if (directory) {
                this.setSubtreeCoverageGap(filePath, 'pending-scope-gap', reason);
                continue;
            }
            this.setFileCoverageGap(filePath, 'pending-scope-gap', reason);
            this.markFileUnavailable(filePath, reason);
        }
    }

    private deferPendingScopeEvent(uri: vscode.Uri, directory = false): boolean {
        if (this.pendingMonitoringScope && this.explicitlyExcludedFromBothScopes(uri,this.pendingMonitoringScope)) { return true; }
        let targetIsDirectory = directory;
        if (!targetIsDirectory) {
            try {
                const stat = fs.lstatSync(uri.fsPath);
                targetIsDirectory = stat.isDirectory() && !stat.isSymbolicLink();
            } catch {
                // A missing/racing non-delete path remains conservatively
                // file-level. Delete events use historical subtree provenance
                // through deferPendingScopeDeletion() below.
            }
        }
        if (!this.pendingScopeExplicitlyExcludes(uri, targetIsDirectory)) { return false; }

        this.pendingScopeSuspendedPaths.add(uri.fsPath);
        const reason = 'A resource event was observed while an explicit exclusion awaited confirmation; its baseline was intentionally not read';
        if (targetIsDirectory) {
            this.setSubtreeCoverageGap(uri.fsPath, 'pending-scope-deferred-event', reason);
        } else {
            this.setFileCoverageGap(uri.fsPath, 'pending-scope-deferred-event', reason);
        }
        return true;
    }

    private knownFileEvidenceUnder(root: string): string[] {
        const normalizedRoot = path.resolve(root);
        const values = new Set<string>([
            ...this.fileSnapshots.keys(),
            ...this.unresolvedBaselineFiles.keys(),
            ...this.opaqueBaselineFiles.keys(), ...this.largeFileReminders.keys(),
            ...this.trackedChanges.keys()
        ]);
        for (const [targetPath, record] of this.coverageGaps) {
            if (record.file) { values.add(targetPath); }
        }
        return [...values].filter(filePath =>
            path.resolve(filePath) !== normalizedRoot &&
            this.pathBelongsToRoot(filePath, normalizedRoot)
        );
    }

    private hasHistoricalDirectoryProvenance(root: string): boolean {
        const normalizedRoot = path.resolve(root);
        if (this.coverageGaps.get(normalizedRoot)?.subtree) { return true; }
        for (const directory of this.importedDirectoryWatchers.keys()) {
            if (this.pathBelongsToRoot(directory, normalizedRoot)) { return true; }
        }
        for (const directory of this.supplementalDirectoryWatchers.keys()) {
            if (this.pathBelongsToRoot(directory, normalizedRoot)) { return true; }
        }
        return this.knownFileEvidenceUnder(normalizedRoot).length > 0;
    }

    private deferPendingScopeDeletion(uri: vscode.Uri): boolean {
        if (this.pendingMonitoringScope && this.explicitlyExcludedFromBothScopes(uri,this.pendingMonitoringScope)) { return true; }
        const directory = this.hasHistoricalDirectoryProvenance(uri.fsPath);
        if (!directory) { return this.deferPendingScopeEvent(uri); }
        if (!this.pendingScopeExplicitlyExcludes(uri, true)) { return false; }

        const root = path.resolve(uri.fsPath);
        const reason =
            'A known directory subtree was deleted while an explicit exclusion awaited confirmation; descendant state requires review';
        this.pendingScopeSuspendedPaths.add(root);
        // A missing directory must never be projected as a file review merely
        // because lstat can no longer classify the deleted path.
        this.clearCoverageGap(root, 'file', false);
        this.setSubtreeCoverageGap(root, 'pending-scope-deferred-delete', reason);

        for (const filePath of this.knownFileEvidenceUnder(root)) {
            this.pendingScopeSuspendedPaths.add(filePath);
            this.setFileCoverageGap(filePath, 'pending-scope-deferred-delete', reason);
            this.markFileUnavailable(filePath, reason);
        }
        this.schedulePersistState();
        return true;
    }

    public getPendingMonitoringScope(): CanonicalMonitoringScope | undefined {
        const effective = this.committedScopeDuringApply ?? this.effectiveMonitoringScope;
        const pending = this.pendingMonitoringScope;
        if (effective.kind !== 'configured' || !pending || pending.scopeRevision === effective.scopeRevision) { return undefined; }
        return JSON.parse(JSON.stringify(pending)) as CanonicalMonitoringScope;
    }

    public setPendingMonitoringScope(scope?: CanonicalMonitoringScope): void {
        const previousRevision = this.pendingMonitoringScope?.scopeRevision;
        this.pendingMonitoringScope = scope
            ? JSON.parse(JSON.stringify(scope)) as CanonicalMonitoringScope
            : undefined;

        // Durable coverage evidence reconstructs same-session suspended paths
        // after reload, so withdrawing the request cannot silently forget events.
        for (const [targetPath, record] of this.coverageGaps) {
            if (this.pendingScopeEvidenceKind(record)) {
                this.pendingScopeSuspendedPaths.add(targetPath);
            }
        }
        this.reconcilePendingScopeSuspendedPaths();

        // An active recording pauses reads for saved manual exclusions. A
        // stopped review is already frozen: changing scope settings must not
        // convert its historical snapshot (or clean baselines) into Unknown.
        if (this.pendingMonitoringScope && this.isRecording) {
            const baselinePaths = new Set([
                ...this.fileSnapshots.keys(),
                ...this.unresolvedBaselineFiles.keys(),
                ...this.opaqueBaselineFiles.keys(), ...this.largeFileReminders.keys(),
                ...this.trackedChanges.keys()
            ]);
            for (const filePath of baselinePaths) {
                if (!this.pendingScopeExplicitlyExcludes(vscode.Uri.file(filePath))) { continue; }
                this.pendingScopeSuspendedPaths.add(filePath);
                const reason = this.coverageGaps.get(filePath)?.file?.reason ??
                    'Monitoring is paused by a pending explicit exclusion; prior baseline/review state is preserved as unverified';
                this.setFileCoverageGap(filePath, 'pending-explicit-exclusion', reason);
                this.markFileUnavailable(filePath, reason);
            }
        }
        // A saved request can block coverage checks without affecting any file.
        // Notify the tree and status bar even when no review event was emitted.
        if (previousRevision !== scope?.scopeRevision && this.coverageGaps.size > 0) {
            this.emitTrackChangesEvent({});
        }
    }

    public getExplicitlyExcludedPendingReviewPaths(
        scope: CanonicalMonitoringScope,
        identityBudget?: PathIdentityWorkBudget
    ): string[] {
        const results: string[] = [];
        if (scope.excludes.length === 0) { return results; }
        for (const filePath of this.trackedChanges.keys()) {
            const uri = vscode.Uri.file(filePath);
            const folder = vscode.workspace.getWorkspaceFolder(uri);
            if (!folder || folder.uri.scheme !== 'file' ||
                !scope.excludes.some(rule=>rule.scope==='all'||rule.folder===folder.name)) { continue; }
            const relPath = this.toPosixPath(path.relative(folder.uri.fsPath, filePath));
            const decision = evaluateConfiguredScope(
                scope,
                this.workspaceRootIdentityForFolder(folder),
                relPath,
                false,
                false,
                identityBudget
            );
            if (decision.source === 'explicitExclude') { results.push(filePath); }
        }
        return results.sort((left, right) => left.localeCompare(right));
    }

    public getExplicitlyExcludedReviewRevision(
        scope: CanonicalMonitoringScope,
        identityBudget?: PathIdentityWorkBudget
    ): string {
        const entries = this.getExplicitlyExcludedPendingReviewPaths(scope, identityBudget).map(filePath => [
            filePath,
            { ...this.trackedChanges.get(filePath), timestamp: undefined },
            this.fileSnapshots.get(filePath), this.baselineExistingFiles.has(filePath),
            this.opaqueBaselineFiles.get(filePath), this.unresolvedBaselineFiles.get(filePath),
            this.coverageGaps.get(filePath)?.file
        ]);
        return createHash('sha256').update(JSON.stringify({
            epoch: this.sessionEpoch, scopeRevision: scope.scopeRevision, entries
        })).digest('hex');
    }

    public async preflightConfiguredMonitoringScope(
        scope: CanonicalMonitoringScope,
        requestStillCurrent: () => boolean = () => true,
        identityEvidence?: PathIdentityWorkBudget,
        reportProgress?: ScopeProgressReporter
    ): Promise<MonitoringScopePreflightResult> {
        const result: MonitoringScopePreflightResult = {
            status: 'ready',
            scopeRevision: scope.scopeRevision,
            inspectedEntries: 0,
            candidateFiles: 0,
            candidateDirectories: 0,
            skippedSymlinks: 0,
            skippedHardBoundaries: 0,
            skippedExplicitExclusions: 0,
            truncated: false,
            entryLimit: this.maxScopePreflightEntries,
            unreadableDirectoryCount: 0,
            unreadableDirectories: [],
            largestDirectories: []
        };
        const conflict = (reason: string): MonitoringScopePreflightResult => ({
            ...result, status: 'conflict', reason
        });
        const failed = (reason: string): MonitoringScopePreflightResult => ({
            ...result, status: 'failed', reason
        });
        const lifecycleBlocker = this.getMonitoringLifecycleStatus().blocker;
        if (lifecycleBlocker) { return conflict(lifecycleBlocker.reason); }
        if (!requestStillCurrent()) {
            return conflict('Monitoring scope request changed before preflight started.');
        }
        const identityIssue = this.getPathIdentityIssue();
        if (identityIssue) { return conflict(identityIssue); }
        if (!this.sameWorkspaceRootIdentities(scope.roots, this.currentWorkspaceRootIdentities())) {
            return conflict('Requested scope roots do not match the current local workspace identity.');
        }

        // Configuration/controller updates can leave a committed-scope matcher
        // refresh in flight immediately before Apply starts. Drain only work that
        // already existed before taking the preflight version snapshot; a refresh
        // that begins after this barrier still invalidates candidate preparation.
        notifyScopeProgress(reportProgress,{phase:'waiting-policy'});
        let pendingRefresh = this.ignoreRefreshPromise;
        while (true) {
            try { await pendingRefresh; } catch { /* Candidate preflight rebuilds its own matcher below. */ }
            if (!requestStillCurrent()) {
                return conflict('Monitoring scope request changed while waiting for ignore-policy refresh.');
            }
            if (pendingRefresh === this.ignoreRefreshPromise) { break; }
            pendingRefresh = this.ignoreRefreshPromise;
        }
        const latestLifecycleBlocker = this.getMonitoringLifecycleStatus().blocker;
        if (latestLifecycleBlocker) { return conflict(latestLifecycleBlocker.reason); }
        const refreshedIdentityIssue = this.getPathIdentityIssue();
        if (refreshedIdentityIssue) { return conflict(refreshedIdentityIssue); }
        if (!this.sameWorkspaceRootIdentities(scope.roots, this.currentWorkspaceRootIdentities())) {
            return conflict('Requested scope roots changed while waiting for ignore-policy refresh.');
        }

        notifyScopeProgress(reportProgress,{phase:'preflight',inspected:0});
        const epoch = this.sessionEpoch;
        const ignorePolicyRevision = this.ignorePolicyRevision;
        const contextStillCurrent = (): boolean =>
            this.isCurrentEpoch(epoch) && requestStillCurrent() &&
            ignorePolicyRevision === this.ignorePolicyRevision && !this.baselineTransaction &&
            this.sameWorkspaceRootIdentities(scope.roots, this.currentWorkspaceRootIdentities());
        // Preflight must evaluate ordinary ignore policy against the
        // requested scope, not the committed matcher snapshot. Existing-root
        // matchers may have skipped nested .gitignore files inside a subtree
        // that the requested scope is now expanding back into.
        const ignoreBudget = this.createIgnoreDiscoveryBudget(contextStillCurrent, identityEvidence);
        const unreadablePolicyDirectories = new Set<string>();
        ignoreBudget.onUnreadableDirectory = (directory, error) => {
            const key = path.resolve(directory);
            if (unreadablePolicyDirectories.has(key)) { return; }
            unreadablePolicyDirectories.add(key);
            result.unreadableDirectoryCount++;
            if (result.unreadableDirectories.length >= this.maxScopePreflightDiagnostics) { return; }
            const owner = this.owningWorkspaceFolderForTraversal(directory);
            result.unreadableDirectories.push({
                root: owner?.name ?? '',
                path: owner ? this.toPosixPath(path.relative(owner.uri.fsPath, directory)) || '.' : directory,
                reason: error instanceof Error ? error.message : String(error)
            });
        };
        const preflightIgnoreMatchers = new Map<string, Ignore>();
        for (const folder of this.getSupportedWorkspaceFolders()) {
            if (configuredScopeExplicitlyExcludesSubtree(
                scope,
                this.workspaceRootIdentityForFolder(folder),
                '',
                ignoreBudget
            )) {
                this.checkIgnoreDiscovery(ignoreBudget);
                continue;
            }
            this.checkIgnoreDiscovery(ignoreBudget);
            try {
                const matcher = await this.buildIgnoreMatcher(
                    folder,
                    [],
                    undefined,
                    scope,
                    false,
                    ignoreBudget
                );
                if (!contextStillCurrent()) {
                    return conflict('Monitoring scope request, session, or workspace identity changed while loading preflight ignore policy.');
                }
                preflightIgnoreMatchers.set(folder.uri.fsPath, matcher);
            } catch (error) {
                if (error instanceof IgnoreDiscoveryError && error.limit === 'invalidated') {
                    return conflict(error.message);
                }
                if (error instanceof IgnoreDiscoveryError && error.limit === 'entries') {
                    result.inspectedEntries = this.maxScopePreflightEntries - ignoreBudget.remainingEntries;
                    result.truncated = true;
                    result.reason = error.message;
                    return result;
                }
                return failed(
                    `Monitoring scope preflight could not load ordinary ignore policy for ${folder.name}: ${error instanceof Error ? error.message : String(error)}`
                );
            }
        }
        result.inspectedEntries = this.maxScopePreflightEntries - ignoreBudget.remainingEntries;
        const pending = this.getSupportedWorkspaceFolders().map(folder => ({
            folder,
            directory: path.resolve(folder.uri.fsPath)
        }));
        const directorySummaries: MonitoringScopePreflightDirectorySummary[] = [];
        const rememberUnreadable = (folder: vscode.WorkspaceFolder, directory: string, error: unknown): void => {
            result.unreadableDirectoryCount++;
            if (result.unreadableDirectories.length >= this.maxScopePreflightDiagnostics) { return; }
            const relative = this.toPosixPath(path.relative(folder.uri.fsPath, directory)) || '.';
            result.unreadableDirectories.push({
                root: folder.name,
                path: relative,
                reason: error instanceof Error ? error.message : String(error)
            });
        };
        while (pending.length > 0) {
            if (!contextStillCurrent()) {
                return conflict('Monitoring scope request, session, or workspace identity changed during preflight.');
            }
            const { folder, directory } = pending.pop()!;
            if (unreadablePolicyDirectories.has(path.resolve(directory))) { continue; }
            if (!this.workspaceFolderOwnsTraversalPath(folder, directory)) { continue; }
            const rootIdentity = this.workspaceRootIdentityForFolder(folder);
            if (typeof rootIdentity.caseSensitive !== 'boolean') {
                return conflict('Workspace path case-sensitivity could not be verified during preflight.');
            }
            const relativeDirectory = this.toPosixPath(path.relative(folder.uri.fsPath, directory));
            if (configuredScopeExplicitlyExcludesSubtree(
                scope, rootIdentity, relativeDirectory, ignoreBudget.identityBudget
            )) {
                this.checkIgnoreDiscovery(ignoreBudget);
                result.skippedExplicitExclusions++;
                continue;
            }
            this.checkIgnoreDiscovery(ignoreBudget);
            if (relativeDirectory && isHardUnmonitorableRelativePath(
                relativeDirectory, rootIdentity, true, ignoreBudget.identityBudget
            )) {
                this.checkIgnoreDiscovery(ignoreBudget);
                result.skippedHardBoundaries++;
                continue;
            }
            this.checkIgnoreDiscovery(ignoreBudget);
            if (relativeDirectory) {
                const directoryMatcher = preflightIgnoreMatchers.get(folder.uri.fsPath);
                const ordinaryDirectoryIgnored = directoryMatcher?.ignores(relativeDirectory + '/') ?? false;
                const directoryDecision = evaluateConfiguredScope(
                    scope, rootIdentity, relativeDirectory, ordinaryDirectoryIgnored, true, ignoreBudget.identityBudget
                );
                this.checkIgnoreDiscovery(ignoreBudget);
                if (directoryDecision.source === 'explicitExclude') {
                    result.skippedExplicitExclusions++;
                    continue;
                }
                if (directoryDecision.source === 'hardBoundary' || directoryDecision.source === 'identityUnknown') {
                    result.skippedHardBoundaries++;
                    continue;
                }
                if (!directoryDecision.monitored) {
                    continue;
                }
            }

            let directoryEntries = 0;
            try {
                const handle = await fs.promises.opendir(directory);
                for await (const entry of handle) {
                    if (!contextStillCurrent()) {
                        return conflict('Monitoring scope request, session, or workspace identity changed during preflight.');
                    }
                    const child = path.join(directory, entry.name);
                    if (!ignoreBudget.seenEntries.has(path.resolve(child)) && ignoreBudget.remainingEntries <= 0) {
                        result.truncated = true;
                        result.reason ??=
                            'Monitoring scope preparation work budget exhausted while enumerating directory entries';
                        break;
                    }
                    this.consumeIgnoreDiscoveryEntry(ignoreBudget, child);
                    result.inspectedEntries = this.maxScopePreflightEntries - ignoreBudget.remainingEntries;
                    notifyScopeProgress(reportProgress,{phase:'preflight',inspected:result.inspectedEntries});
                    directoryEntries++;
                    const entryKind = this.classifyDirectoryEntry(directory, entry);
                    if (entryKind === 'missing' || entryKind === 'other') { continue; }
                    if (entryKind === 'symlink') {
                        result.skippedSymlinks++;
                        continue;
                    }
                    this.notePhysicalIdentityPath(ignoreBudget.identityBudget, child);
                    const isDirectory = entryKind === 'directory';
                    const relative = this.toPosixPath(path.relative(folder.uri.fsPath, child));
                    if (isDirectory && !this.workspaceFolderOwnsTraversalPath(folder, child)) {
                        continue;
                    }
                    if (isHardUnmonitorableRelativePath(
                        relative, rootIdentity, isDirectory, ignoreBudget.identityBudget
                    )) {
                        this.checkIgnoreDiscovery(ignoreBudget);
                        result.skippedHardBoundaries++;
                        continue;
                    }
                    this.checkIgnoreDiscovery(ignoreBudget);
                    const ordinaryMatcher = preflightIgnoreMatchers.get(folder.uri.fsPath);
                    const ordinaryIgnored = ordinaryMatcher?.ignores(relative + (isDirectory ? '/' : '')) ?? false;
                    const decision = evaluateConfiguredScope(
                        scope, rootIdentity, relative, ordinaryIgnored, isDirectory, ignoreBudget.identityBudget
                    );
                    this.checkIgnoreDiscovery(ignoreBudget);
                    if (decision.source === 'explicitExclude') {
                        result.skippedExplicitExclusions++;
                        continue;
                    }
                    if (decision.source === 'hardBoundary' || decision.source === 'identityUnknown') {
                        result.skippedHardBoundaries++;
                        continue;
                    }
                    if (!decision.monitored) {
                        continue;
                    }
                    if (isDirectory) {
                        result.candidateDirectories++;
                        pending.push({ folder, directory: child });
                    } else {
                        result.candidateFiles++;
                    }
                }
            } catch (error) {
                if (error instanceof IgnoreDiscoveryError) {
                    if (error.limit === 'invalidated') {
                        return conflict(error.message);
                    }
                    if (error.limit === 'entries') {
                        result.inspectedEntries = this.maxScopePreflightEntries - ignoreBudget.remainingEntries;
                        result.truncated = true;
                        result.reason = error.message;
                    } else {
                        return failed(error.message);
                    }
                } else if (!this.isFileNotFound(error)) {
                    rememberUnreadable(folder, directory, error);
                }
            }

            directorySummaries.push({
                root: folder.name,
                path: relativeDirectory || '.',
                entries: directoryEntries
            });
            if (result.truncated) { break; }
        }

        result.largestDirectories = directorySummaries
            .sort((left, right) => right.entries - left.entries ||
                left.root.localeCompare(right.root) || left.path.localeCompare(right.path))
            .slice(0, this.maxScopePreflightDirectorySummaries);

        // A watcher-triggered matcher refresh can overlap preflight. Wait for the
        // current refresh chain to settle before publication and reject only if
        // the effective matcher fingerprint actually changed. A no-op refresh
        // (for example a directory create with no new ignore policy) is harmless.
        let finalRefresh = this.ignoreRefreshPromise;
        while (true) {
            try { await finalRefresh; } catch { /* Candidate matcher already reports its own read failures. */ }
            if (!requestStillCurrent()) {
                return conflict('Monitoring scope request changed while finalizing ignore-policy preparation.');
            }
            if (finalRefresh === this.ignoreRefreshPromise) { break; }
            finalRefresh = this.ignoreRefreshPromise;
        }
        if (!contextStillCurrent()) {
            return conflict('Monitoring scope ignore policy changed during preparation.');
        }
        return result;
    }

    private assertPathIdentityBudget(budget?: PathIdentityWorkBudget): void {
        if (!budget?.exhausted) { return; }
        throw new Error(
            'Monitoring scope preparation path-identity work budget exceeded; ' +
            'narrow the scope or reduce oversized directory fan-out before retrying.'
        );
    }

    private notePhysicalIdentityPath(
        budget: PathIdentityWorkBudget | undefined,
        targetPath: string
    ): void {
        if (!budget) { return; }
        (budget.physicalPaths ??= new Set()).add(path.resolve(targetPath));
    }

    private async captureConfiguredIncludeBaselines(
        scope: CanonicalMonitoringScope,
        epoch: number,
        preparationStillCurrent: () => boolean,
        shared?: {
            persistence: CandidatePersistenceBudget;
            traversal: PathIdentityWorkBudget;
            missingOnly: boolean;
        },
        identityEvidence?: PathIdentityWorkBudget,
        progress?: {report:ScopeProgressReporter;inspected:number;captured:number}
    ): Promise<number> {
        let captured = 0;
        const assertCurrent = (): void => {
            if (!this.isCurrentEpoch(epoch) || !preparationStillCurrent()) {
                throw new Error('Monitoring scope preparation was invalidated by concurrent workspace activity');
            }
        };
        assertCurrent();
        const projectedScanCoverage = !this.isRecording || this.baselineBuilding ||
            !this.snapshotInitialized || this.workspaceContextChanged ? undefined : this.ignoreFingerprint;
        const persistenceBudget = shared?.persistence ?? this.createCandidatePersistenceBudget(projectedScanCoverage);
        const preparationBudget = shared?.traversal ?? identityEvidence ?? {
            remainingEntries: this.maxScopePreflightEntries
        };
        if (!shared?.traversal && !identityEvidence) {
            preparationBudget.remainingEntries = this.maxScopePreflightEntries;
            preparationBudget.exhausted = false;
        }
        const capacityGuard: CandidateCapacityGuard = {
            remaining: this.remainingCandidatePersistenceSlots(),
            exemptPaths: new Set([
                ...this.fileSnapshots.keys(), ...this.unresolvedBaselineFiles.keys(),
                ...this.opaqueBaselineFiles.keys(), ...this.largeFileReminders.keys(), ...this.trackedChanges.keys()
            ]),
            countedCandidates: new Set<string>()
        };
        const visitedDirectories = new Set<string>();
        const visitedTargets = new Set<string>();
        const rootsByName = new Map(this.getSupportedWorkspaceFolders().map(folder => [folder.name, folder] as const));
        const eligible = (filePath: string): boolean => !this.hasCapturedBaseline(filePath) && !this.largeFileReminders.has(filePath) &&
            !this.unresolvedBaselineFiles.has(filePath) && !this.trackedChanges.has(filePath) &&
            !this.isPathIgnored(vscode.Uri.file(filePath), false, false, false, preparationBudget);
        const reportCapture = (added = false): void => {
            if (!progress) { return; }
            if (added) { progress.captured++; } else { progress.inspected++; }
            notifyScopeProgress(progress.report,{phase:'capturing-baselines',inspected:progress.inspected,captured:progress.captured});
        };
        const captureFile = async (filePath: string): Promise<void> => {
            assertCurrent();
            reportCapture();
            filePath = this.canonicalTrackingPath(filePath, false, preparationBudget);
            if (!eligible(filePath) || this.validateSnapshotTarget(filePath, preparationBudget)) { return; }
            const state = await this.readCurrentFileState(filePath);
            assertCurrent();
            if (!eligible(filePath)) { return; }
            if (this.recordScannedBaseline(filePath, state, 'workspace', persistenceBudget)) { captured++;reportCapture(true); }
        };

        for (const rule of scope.includes) {
            const folders = rule.scope === 'folder'
                ? [rootsByName.get(rule.folder ?? '')].filter((value): value is vscode.WorkspaceFolder => !!value)
                : this.getSupportedWorkspaceFolders();
            for (const folder of folders) {
                assertCurrent();
                // Literal/absent targets must consume work as well; a large list
                // of missing includes cannot bypass the directory-entry bound.
                if (preparationBudget.remainingEntries <= 0) {
                    throw new Error('Monitoring scope include preparation work budget exceeded; narrow the scope before retrying.');
                }
                preparationBudget.remainingEntries--;
                const target = this.canonicalTrackingPath(
                    path.join(folder.uri.fsPath, ...rule.path.split('/')),
                    false,
                    preparationBudget
                );
                if (visitedTargets.has(target)) { continue; }
                visitedTargets.add(target);
                const uri = vscode.Uri.file(target);
                if (this.isPathIgnored(uri, false, false, false)) { continue; }
                const targetError = this.validateResourceTarget(target);
                if (targetError) { throw new Error(targetError); }
                let stat: fs.Stats | undefined;
                try { stat = fs.lstatSync(target); }
                catch (error) { if (!this.isFileNotFound(error)) { throw error; } }
                if (!stat) {
                    if (!eligible(target)) { continue; }
                    if (this.hasDirtyDocument(target)) {
                        await captureFile(target);
                        continue;
                    }
                    // Preserve S3's explicit missing-target absence provenance,
                    // but reserve its exact text/count/byte cost before retention.
                    this.consumeCandidatePersistenceBudget(target,
                        { kind: 'text', content: '', baselineExists: false }, persistenceBudget);
                    this.fileSnapshots.set(target, '');
                    this.fileModes.delete(target);
                    this.baselineExistingFiles.delete(target);
                    this.opaqueBaselineFiles.delete(target);
                    captured++;
                    reportCapture();reportCapture(true);
                    continue;
                }
                if (stat.isSymbolicLink()) { throw new Error('Explicit include resolves through a symbolic link'); }
                if (shared?.missingOnly) { continue; }
                if (stat.isFile()) { await captureFile(target); continue; }
                if (!stat.isDirectory()) { continue; }
                // There is no legacy/unbudgeted acquisition path. Even repeated
                // or contracting Rules Apply uses the shared streaming enumerator.
                const files = await this.enumerateConfiguredCandidateFiles(
                    scope, epoch, target, capacityGuard, preparationBudget, preparationStillCurrent,
                    {
                        seedOverlappingWorkspaceRoots: true,
                        visitedDirectories,
                        identityBudget: preparationBudget
                    }
                );
                assertCurrent();
                for (const filePath of files) { await captureFile(filePath); }
            }
        }
        assertCurrent();
        this.validateCandidatePersistenceProjection(persistenceBudget);
        return captured;
    }

    private workspaceFolderOwnsTraversalPath(
        folder: vscode.WorkspaceFolder,
        targetPath: string
    ): boolean {
        const resolvedTarget = path.resolve(targetPath);
        let owner: vscode.WorkspaceFolder | undefined;
        let ownerLength = -1;
        for (const candidate of this.getSupportedWorkspaceFolders()) {
            const candidateRoot = path.resolve(candidate.uri.fsPath);
            if (!this.pathBelongsToRoot(resolvedTarget, candidateRoot)) { continue; }
            if (candidateRoot.length > ownerLength) {
                owner = candidate;
                ownerLength = candidateRoot.length;
            }
        }
        return !!owner && path.resolve(owner.uri.fsPath) === path.resolve(folder.uri.fsPath);
    }

    private owningWorkspaceFolderForTraversal(targetPath: string): vscode.WorkspaceFolder | undefined {
        const resolvedTarget = path.resolve(targetPath);
        let owner: vscode.WorkspaceFolder | undefined;
        let ownerLength = -1;
        for (const candidate of this.getSupportedWorkspaceFolders()) {
            const candidateRoot = path.resolve(candidate.uri.fsPath);
            if (!this.pathBelongsToRoot(resolvedTarget, candidateRoot)) { continue; }
            if (candidateRoot.length > ownerLength) {
                owner = candidate;
                ownerLength = candidateRoot.length;
            }
        }
        return owner;
    }

    private classifyDirectoryEntry(
        directory: string,
        entry: fs.Dirent
    ): 'file' | 'directory' | 'symlink' | 'other' | 'missing' {
        if (entry.isSymbolicLink()) { return 'symlink'; }
        if (entry.isDirectory()) { return 'directory'; }
        if (entry.isFile()) { return 'file'; }
        const child = path.join(directory, entry.name);
        try {
            const stat = fs.lstatSync(child);
            if (stat.isSymbolicLink()) { return 'symlink'; }
            if (stat.isDirectory()) { return 'directory'; }
            if (stat.isFile()) { return 'file'; }
            return 'other';
        } catch (error) {
            if (this.isFileNotFound(error)) { return 'missing'; }
            throw error;
        }
    }

    // Explicit archive restoration also uses this bounded disk walk for legacy
    // scopes. Without configured exclusions, isPathIgnored applies legacy policy.
    private async enumerateConfiguredCandidateFiles(
        scope: CanonicalMonitoringScope | undefined,
        epoch: number,
        scanRoot?: string,
        capacityGuard?: CandidateCapacityGuard,
        preparationBudget: { remainingEntries: number } = { remainingEntries: this.maxScopePreflightEntries },
        preparationStillCurrent: () => boolean = () => this.isCurrentEpoch(epoch),
        traversalOptions: {
            seedOverlappingWorkspaceRoots?: boolean;
            respectPendingScope?: boolean;
            skipTraversalPath?: (targetPath: string) => boolean;
            visitedDirectories?: Set<string>;
            identityBudget?: PathIdentityWorkBudget;
        } = {}
    ): Promise<string[]> {
        const files: string[] = [];
        const identityBudget = traversalOptions.identityBudget ?? preparationBudget;
        const countedCandidates = capacityGuard?.countedCandidates ?? new Set<string>();
        const requestedRoot = scanRoot ? path.resolve(scanRoot) : undefined;
        const pending: Array<{ folder: vscode.WorkspaceFolder; directory: string }> = requestedRoot
            ? (() => {
                const seeds: Array<{ folder: vscode.WorkspaceFolder; directory: string }> = [];
                const owner = this.owningWorkspaceFolderForTraversal(requestedRoot);
                if (owner?.uri.scheme === 'file') {
                    seeds.push({ folder: owner, directory: requestedRoot });
                }

                if (traversalOptions.seedOverlappingWorkspaceRoots) {
                    // Repository scans may start above the opened workspace.
                    // Seed each overlapping workspace slice explicitly because
                    // parent traversal intentionally stops at nested ownership
                    // boundaries. Per-folder Start/restore scans leave this off.
                    for (const folder of this.getSupportedWorkspaceFolders()) {
                        const folderRoot = path.resolve(folder.uri.fsPath);
                        if (!this.pathBelongsToRoot(folderRoot, requestedRoot)) { continue; }
                        seeds.push({ folder, directory: folderRoot });
                    }
                }

                const seen = new Set<string>();
                return seeds.filter(({ folder, directory }) => {
                    const key = path.resolve(folder.uri.fsPath) + '\0' + path.resolve(directory);
                    if (seen.has(key)) { return false; }
                    seen.add(key);
                    return true;
                });
            })()
            : this.getSupportedWorkspaceFolders().map(folder => ({
                folder,
                directory: path.resolve(folder.uri.fsPath)
            }));
        while (pending.length > 0) {
            if (!this.isCurrentEpoch(epoch)) { return files; }
            if (!preparationStillCurrent()) {
                throw new Error('Monitoring scope preparation was invalidated by concurrent workspace activity');
            }
            const { folder, directory } = pending.pop()!;
            if (traversalOptions.skipTraversalPath?.(directory)) { continue; }
            if (!this.workspaceFolderOwnsTraversalPath(folder, directory)) { continue; }
            if (traversalOptions.respectPendingScope && this.pendingScopeExplicitlyExcludes(vscode.Uri.file(directory), true, identityBudget)) {
                this.assertPathIdentityBudget(identityBudget);
                continue;
            }
            const rootIdentity = this.workspaceRootIdentityForFolder(folder);
            if (typeof rootIdentity.caseSensitive !== 'boolean') {
                throw new Error('Workspace path case-sensitivity could not be verified during scope preparation');
            }
            const relativeDirectory = this.toPosixPath(path.relative(folder.uri.fsPath, directory));
            if (scope && configuredScopeExplicitlyExcludesSubtree(
                scope,
                rootIdentity,
                relativeDirectory,
                identityBudget
            )) {
                this.assertPathIdentityBudget(identityBudget);
                continue;
            }
            this.assertPathIdentityBudget(identityBudget);
            if (relativeDirectory) {
                const hardBoundary = isHardUnmonitorableRelativePath(
                    relativeDirectory,
                    rootIdentity,
                    true,
                    identityBudget
                );
                this.assertPathIdentityBudget(identityBudget);
                if (hardBoundary ||
                    this.isPathIgnored(vscode.Uri.file(directory), true, false, false, identityBudget)) {
                    continue;
                }
            }
            const visitKey = folder.uri.toString() + '\0' + path.resolve(directory);
            if (traversalOptions.visitedDirectories?.has(visitKey)) { continue; }
            traversalOptions.visitedDirectories?.add(visitKey);

            let handle: fs.Dir | undefined;
            try {
                handle = await fs.promises.opendir(directory);
                if (!this.isCurrentEpoch(epoch)) { return files; }
                if (!preparationStillCurrent()) {
                    throw new Error('Monitoring scope preparation was invalidated by concurrent workspace activity');
                }
                // Keep the traversal streaming, but do not yield between every
                // directory entry. Per-entry async iteration lets watcher events
                // interleave with startup baseline discovery and can turn a
                // pre-existing stopped-session file into scan-time uncertainty.
                // readSync() preserves the earlier readdir scheduling boundary
                // while still avoiding an unbounded Dirent[] allocation.
                while (true) {
                    const entry = handle.readSync();
                    if (!entry) { break; }
                    if (!this.isCurrentEpoch(epoch)) { return files; }
                    const child = path.join(directory, entry.name);
                    if (traversalOptions.skipTraversalPath?.(child)) { continue; }
                    if (preparationBudget.remainingEntries <= 0) {
                        throw new Error(
                            `Monitoring scope preparation work budget would exceed ${this.maxScopePreflightEntries} inspected directory entries; add explicit exclusions or narrow the scope before retrying.`
                        );
                    }
                    preparationBudget.remainingEntries--;

                    const entryKind = this.classifyDirectoryEntry(directory, entry);
                    if (entryKind === 'missing' || entryKind === 'other' || entryKind === 'symlink') { continue; }
                    this.notePhysicalIdentityPath(identityBudget, child);
                    const isDirectory = entryKind === 'directory';
                    if (traversalOptions.respectPendingScope && this.pendingScopeExplicitlyExcludes(vscode.Uri.file(child), isDirectory, identityBudget)) {
                        this.assertPathIdentityBudget(identityBudget);
                        continue;
                    }
                    if (isDirectory && !this.workspaceFolderOwnsTraversalPath(folder, child)) { continue; }
                    const relative = this.toPosixPath(path.relative(folder.uri.fsPath, child));
                    if (isHardUnmonitorableRelativePath(relative, rootIdentity, isDirectory, identityBudget)) {
                        this.assertPathIdentityBudget(identityBudget);
                        continue;
                    }
                    this.assertPathIdentityBudget(identityBudget);
                    if (this.isPathIgnored(vscode.Uri.file(child), isDirectory, false, false, identityBudget)) { continue; }
                    if (isDirectory) {
                        pending.push({ folder, directory: child });
                    } else {
                        const canonical = this.canonicalTrackingPath(child, false, identityBudget);
                        if (capacityGuard && !capacityGuard.exemptPaths.has(canonical) &&
                            !this.trackedChanges.has(canonical) && !countedCandidates.has(canonical)) {
                            if (capacityGuard.remaining <= 0) {
                                throw new Error(
                                    `Monitoring scope snapshot capacity would exceed ${this.maxPersistedSnapshots} persisted resources; add explicit exclusions before retrying.`
                                );
                            }
                            countedCandidates.add(canonical);
                            capacityGuard.remaining--;
                        }
                        // Capacity accounting uses canonical identity, but discovery
                        // keeps the raw directory-entry path. Downstream callers
                        // already canonicalize at their established boundary.
                        files.push(child);
                    }
                }
            } catch (error) {
                if (this.isFileNotFound(error)) { continue; }
                throw error;
            } finally {
                if (handle) {
                    try { handle.closeSync(); }
                    catch (error) {
                        if (!this.isFileNotFound(error)) { throw error; }
                    }
                }
            }
        }
        return files;
    }

    private remainingCandidatePersistenceSlots(): number {
        return Math.max(0, this.maxPersistedSnapshots - this.fileSnapshots.size) +
            Math.max(0, this.maxPersistedSnapshots - this.unresolvedBaselineFiles.size) +
            Math.max(0, this.maxPersistedSnapshots - this.opaqueBaselineFiles.size) +
            Math.max(0, this.maxPersistedSnapshots - this.largeFileReminders.size);
    }

    private createCandidatePersistenceBudget(projectedScanCoverage = this.scanCoverage): CandidatePersistenceBudget {
        const state = this.buildPersistedState(true);
        let remainingBytes = Number.POSITIVE_INFINITY;
        let fileModes = [...this.fileModes.keys()].filter(filePath => this.fileSnapshots.has(filePath)).length;
        let baselineExistingFiles = this.baselineExistingFiles.size;
        if (state) {
            // Scope Apply clears scanCoverage during preparation and restores the
            // ready coverage fingerprint immediately before persistence. Reserve
            // those final bytes now so candidate capture cannot fill the payload
            // right up to the limit and defer rejection to final serialization.
            state.scanCoverage = projectedScanCoverage;
            const usedBytes = Buffer.byteLength(JSON.stringify(state), 'utf8');
            if (usedBytes > this.maxPersistedBytes) {
                throw new Error(
                    'Monitoring scope persisted byte capacity already exceeds ' +
                    this.maxPersistedBytes +
                    ' bytes before candidate capture; narrow the scope before retrying.'
                );
            }
            remainingBytes = this.maxPersistedBytes - usedBytes;
            fileModes = state.fileModes.length;
            baselineExistingFiles = state.baselineExistingFiles.length;
        }
        return {
            remainingBytes,
            fileSnapshots: this.fileSnapshots.size,
            fileModes,
            baselineExistingFiles,
            unresolvedBaselineFiles: this.unresolvedBaselineFiles.size,
            opaqueBaselineFiles: this.opaqueBaselineFiles.size,
            largeFileReminders: this.largeFileReminders.size,
            coverageGaps: state?.coverageGaps.length ?? this.persistedCoverageGaps().size,
            accountedUnresolvedBaselineFiles: new Map(this.unresolvedBaselineFiles),
            observedUnresolvedBaselineFiles: new Map(this.unresolvedBaselineFiles),
            observedUnresolvedMap: this.unresolvedBaselineFiles,
            observedUnresolvedRevision: this.unresolvedBaselineFiles instanceof UnresolvedBaselineMap
                ? this.unresolvedBaselineFiles.revision : undefined
        };
    }

    private reserveCandidateCoverageGap(
        targetPath: string,
        evidence: CoverageGapEvidence,
        budget: CandidatePersistenceBudget,
        mayRequireImportedCoverage = false,
        unprovenDirectoryObservation = false
    ): void {
        const fail = (message: string): never => {
            budget.failedReason = budget.failedReason ?? message;
            throw new Error(budget.failedReason);
        };
        if (budget.failedReason) { throw new Error(budget.failedReason); }

        const key = evidence.targetKind === 'file'
            ? this.canonicalTrackingPath(targetPath)
            : path.resolve(targetPath);
        evidence = this.carryScopeRecoveryObligation(key,evidence);
        const previous = this.persistedCoverageGaps().get(key);
        const nextEvidence: CoverageGapRecord = evidence.targetKind === 'file'
            ? { ...previous, file: evidence }
            : { ...previous, subtree: evidence };
        if(unprovenDirectoryObservation){nextEvidence.unprovenDirectoryObservation=true;}
        // Reserve the actual serialized descriptor before installing an owner
        // or publishing child baselines, including its independent marker bytes.
        const next = this.persistedCoverageGap(nextEvidence,
            mayRequireImportedCoverage || this.importedCoverageObligations.has(key));
        let addedBytes: number;
        if (previous) {
            addedBytes =
                Buffer.byteLength(JSON.stringify([key, next]), 'utf8') -
                Buffer.byteLength(JSON.stringify([key, previous]), 'utf8');
        } else {
            if (budget.coverageGaps >= this.maxPersistedSnapshots) {
                fail(
                    'Monitoring scope coverage-gap capacity would exceed ' +
                    this.maxPersistedSnapshots +
                    ' entries; reconcile existing coverage gaps before retrying.'
                );
            }
            addedBytes = this.serializedArrayAppendBytes(
                budget.coverageGaps,
                [key, next]
            );
        }
        if (addedBytes > budget.remainingBytes) {
            fail(
                'Monitoring scope persisted byte capacity would exceed ' +
                this.maxPersistedBytes +
                ' bytes after reserving required coverage evidence.'
            );
        }
        budget.remainingBytes -= addedBytes;
        if (!previous) { budget.coverageGaps++; }
    }

    private validateCandidatePersistenceProjection(
        budget: CandidatePersistenceBudget
    ): string {
        const fail = (message: string): never => {
            budget.failedReason = budget.failedReason ?? message;
            throw new Error(budget.failedReason);
        };
        if (budget.failedReason) { throw new Error(budget.failedReason); }

        // First absorb live unresolved evidence into the incremental ledger, then
        // validate the exact Session V4 payload. This final projection catches
        // concurrently mutable durable evidence outside the baseline maps too,
        // including coverage gaps and retained-review metadata.
        this.synchronizeCandidateUnresolvedBudget(budget);
        const state = this.buildPersistedState(true);
        if (!state) { return ''; }
        state.baselineState = 'ready';
        if (!this.parsePersistedState(state)) {
            fail(
                'Monitoring scope final persistence projection exceeds Session V4 schema/count limits; ' +
                'narrow the scope before retrying.'
            );
        }
        const payload = JSON.stringify(state);
        if (Buffer.byteLength(payload, 'utf8') > this.maxPersistedBytes) {
            fail(
                'Monitoring scope final persistence projection exceeds ' +
                this.maxPersistedBytes +
                ' bytes; narrow the scope before retrying.'
            );
        }
        return payload;
    }

    private validateRestoreAdditionsProjection(
        additions: readonly { filePath: string; plan: CandidateBaselinePlan }[]
    ): void {
        if (additions.length === 0) { return; }
        const state = this.buildPersistedState();
        if (!state) { return; }

        const snapshots = new Map(state.fileSnapshots);
        const modes = new Map(state.fileModes);
        const existingFiles = new Set(state.baselineExistingFiles);
        const unresolved = new Map(state.unresolvedBaselineFiles);
        const opaque = new Map(state.opaqueBaselineFiles);
        const reminders = new Map(state.largeFileReminders);

        for (const { filePath, plan } of additions) {
            if (plan.kind === 'large') { reminders.set(filePath, plan.state); }
            else if (plan.kind === 'text') {
                snapshots.set(filePath, plan.content);
                unresolved.delete(filePath);
                opaque.delete(filePath);
                if (plan.mode === undefined) { modes.delete(filePath); }
                else { modes.set(filePath, plan.mode); }
                if (plan.baselineExists) { existingFiles.add(filePath); }
                else { existingFiles.delete(filePath); }
            } else if (plan.kind === 'unresolved') {
                snapshots.delete(filePath);
                modes.delete(filePath);
                existingFiles.delete(filePath);
                opaque.delete(filePath);
                unresolved.set(filePath, plan.reason);
            } else {
                opaque.set(filePath, {
                    reason: plan.state.reason,
                    size: plan.state.size,
                    mtime: plan.state.mtime,
                    fingerprint: plan.state.fingerprint
                });
                snapshots.delete(filePath);
                modes.delete(filePath);
                existingFiles.delete(filePath);
                unresolved.delete(filePath);
            }
        }

        state.largeFileReminders = [...reminders];
        state.fileSnapshots = [...snapshots].sort(([left], [right]) => left.localeCompare(right));
        state.fileModes = [...modes].filter(([filePath]) => snapshots.has(filePath));
        state.baselineExistingFiles = [...existingFiles].sort((left, right) => left.localeCompare(right));
        state.unresolvedBaselineFiles = [...unresolved].sort(([left], [right]) => left.localeCompare(right));
        state.opaqueBaselineFiles = [...opaque].sort(([left], [right]) => left.localeCompare(right));

        if (!this.parsePersistedState(state)) {
            throw new Error(
                'Restored additions would exceed Session V4 schema/count limits; rebuild or narrow the monitoring scope before retrying.'
            );
        }
        if (Buffer.byteLength(JSON.stringify(state), 'utf8') > this.maxPersistedBytes) {
            throw new Error(
                'Restored additions would exceed persisted byte capacity; rebuild or narrow the monitoring scope before retrying.'
            );
        }
    }

    private planScannedBaseline(
        filePath: string,
        state: CurrentFileState,
        scope: 'workspace' | 'repository'
    ): CandidateBaselinePlan {
        const phase = scope === 'repository' ? 'repository baseline rebuild' : 'baseline scan';
        if (this.hasScanUncertainty(filePath)) {
            return { kind: 'unresolved', reason: 'File changed during ' + phase + '; before-image is unknown' };
        }
        if (this.isLargeFileState(state)) {
            return { kind: 'large', state: this.initialLargeReminder(filePath, state.size!, true) };
        }
        if (state.kind === 'text') {
            return { kind: 'text', content: state.content, mode: state.mode, baselineExists: true };
        }
        if (this.isStableUnsupportedState(state)) {
            if (this.hasDirtyDocument(filePath)) {
                return {
                    kind: 'unresolved',
                    reason: 'Unsupported file has unsaved editor changes; save or discard them before clearing the baseline'
                };
            }
            return { kind: 'opaque', state };
        }
        return {
            kind: 'unresolved',
            reason: state.kind === 'unavailable'
                ? state.reason
                : 'File disappeared during ' + phase + '; before-image is unknown'
        };
    }

    private serializedArrayAppendBytes(entryCount: number, value: unknown): number {
        const serialized = JSON.stringify(value);
        if (serialized === undefined) {
            throw new Error('Monitoring scope candidate persistence value could not be serialized');
        }
        return Buffer.byteLength(serialized, 'utf8') + (entryCount > 0 ? 1 : 0);
    }

    private serializedArrayRemovalBytes(entryCount: number, value: unknown): number {
        const serialized = JSON.stringify(value);
        if (serialized === undefined) {
            throw new Error('Monitoring scope candidate persistence value could not be serialized');
        }
        return Buffer.byteLength(serialized, 'utf8') + (entryCount > 1 ? 1 : 0);
    }

    private synchronizeCandidateUnresolvedBudget(budget: CandidatePersistenceBudget): void {
        if (budget.failedReason) { throw new Error(budget.failedReason); }
        const source = this.unresolvedBaselineFiles;
        const revision = source instanceof UnresolvedBaselineMap ? source.revision : undefined;
        if (source === budget.observedUnresolvedMap && revision !== undefined &&
            revision === budget.observedUnresolvedRevision) { return; }
        const fail = (message: string): never => {
            budget.failedReason = message;
            throw new Error(message);
        };
        let count = budget.unresolvedBaselineFiles;
        let delta = 0;
        const updates = new Map<string, string | undefined>();
        for (const [filePath, previous] of budget.observedUnresolvedBaselineFiles) {
            const next = source.get(filePath);
            if (next === previous) { continue; }
            if (budget.accountedUnresolvedBaselineFiles.get(filePath) !== previous) {
                fail('Unresolved evidence changed while a replacement baseline was reserved; retry preparation');
            }
            if (next === undefined) {
                delta -= this.serializedArrayRemovalBytes(count, [filePath, previous]);
                count--;
            } else {
                delta += Buffer.byteLength(JSON.stringify([filePath, next]), 'utf8') -
                    Buffer.byteLength(JSON.stringify([filePath, previous]), 'utf8');
            }
            updates.set(filePath, next);
        }
        for (const [filePath, reason] of source) {
            if (budget.observedUnresolvedBaselineFiles.has(filePath)) { continue; }
            if (budget.accountedUnresolvedBaselineFiles.has(filePath)) {
                fail('New unresolved evidence conflicts with a reserved baseline; retry preparation');
            }
            delta += this.serializedArrayAppendBytes(count, [filePath, reason]);
            count++;
            updates.set(filePath, reason);
        }
        if (count > this.maxPersistedSnapshots) {
            fail('Monitoring scope unresolved snapshot capacity exceeded by concurrent evidence; narrow the scope before retrying');
        }
        if (delta > budget.remainingBytes) {
            fail('Monitoring scope persisted byte capacity exceeded by concurrent evidence; narrow the scope before retrying');
        }
        budget.remainingBytes -= delta;
        budget.unresolvedBaselineFiles = count;
        for (const [filePath, reason] of updates) {
            if (reason === undefined) { budget.accountedUnresolvedBaselineFiles.delete(filePath); }
            else { budget.accountedUnresolvedBaselineFiles.set(filePath, reason); }
        }
        budget.observedUnresolvedBaselineFiles = new Map(source);
        budget.observedUnresolvedMap = source;
        budget.observedUnresolvedRevision = revision;
    }

    private noteCandidateBudgetPublication(
        filePath: string,
        budget: CandidatePersistenceBudget,
        beforeReason: string | undefined,
        beforeRevision: number | undefined
    ): void {
        const actual = this.unresolvedBaselineFiles.get(filePath);
        if (actual !== budget.accountedUnresolvedBaselineFiles.get(filePath)) {
            budget.failedReason = 'Baseline classification changed during synchronous publication; retry preparation';
            throw new Error(budget.failedReason);
        }
        if (actual === undefined) { budget.observedUnresolvedBaselineFiles.delete(filePath); }
        else { budget.observedUnresolvedBaselineFiles.set(filePath, actual); }
        const source = this.unresolvedBaselineFiles;
        const revision = source instanceof UnresolvedBaselineMap ? source.revision : undefined;
        // Synchronous event subscribers may mutate another path. A revision
        // other than this publication's own change forces reconciliation next time.
        const ownChanges = actual === beforeReason ? 0 : 1;
        budget.observedUnresolvedMap = source;
        budget.observedUnresolvedRevision = beforeRevision !== undefined &&
            revision === beforeRevision + ownChanges ? revision : undefined;
    }

    private consumeCandidatePersistenceBudget(
        filePath: string,
        plan: CandidateBaselinePlan,
        budget: CandidatePersistenceBudget
    ): void {
        const fail = (message: string): never => {
            budget.failedReason = budget.failedReason ?? message;
            throw new Error(budget.failedReason);
        };
        if (budget.failedReason) { throw new Error(budget.failedReason); }
        this.synchronizeCandidateUnresolvedBudget(budget);
        filePath = this.canonicalTrackingPath(filePath);
        if (plan.kind === 'large') {
            if (budget.largeFileReminders >= this.maxPersistedSnapshots) { fail('Large-file reminder capacity exceeded'); }
            const bytes = this.serializedArrayAppendBytes(budget.largeFileReminders, [filePath, plan.state]);
            if (bytes > budget.remainingBytes) { fail('Large-file reminder persistence capacity exceeded'); }
            budget.largeFileReminders++; budget.remainingBytes -= bytes;
            return;
        }
        const existingUnresolvedReason = budget.accountedUnresolvedBaselineFiles.get(filePath);
        const replacingUnresolved = existingUnresolvedReason !== undefined;
        let addedBytes = 0;
        let nextMode: number | undefined;
        let addsExistingPath = false;

        if (replacingUnresolved && plan.kind !== 'unresolved') {
            addedBytes -= this.serializedArrayRemovalBytes(
                budget.unresolvedBaselineFiles,
                [filePath, existingUnresolvedReason]
            );
        }

        if (plan.kind === 'text') {
            if (budget.fileSnapshots >= this.maxPersistedSnapshots) {
                fail(
                    'Monitoring scope text snapshot capacity would exceed ' +
                    this.maxPersistedSnapshots +
                    ' entries; add explicit exclusions before retrying.'
                );
            }
            addedBytes += this.serializedArrayAppendBytes(
                budget.fileSnapshots,
                [filePath, plan.content]
            );
            nextMode = plan.mode ?? this.fileModes.get(filePath);
            if (nextMode !== undefined && !this.fileSnapshots.has(filePath)) {
                addedBytes += this.serializedArrayAppendBytes(
                    budget.fileModes,
                    [filePath, nextMode]
                );
            }
            addsExistingPath = plan.baselineExists && !this.baselineExistingFiles.has(filePath);
            if (addsExistingPath) {
                addedBytes += this.serializedArrayAppendBytes(
                    budget.baselineExistingFiles,
                    filePath
                );
            }
        } else if (plan.kind === 'opaque') {
            if (budget.opaqueBaselineFiles >= this.maxPersistedSnapshots) {
                fail(
                    'Monitoring scope opaque snapshot capacity would exceed ' +
                    this.maxPersistedSnapshots +
                    ' entries; add explicit exclusions before retrying.'
                );
            }
            addedBytes += this.serializedArrayAppendBytes(
                budget.opaqueBaselineFiles,
                [filePath, {
                    reason: plan.state.reason,
                    size: plan.state.size,
                    mtime: plan.state.mtime,
                    fingerprint: plan.state.fingerprint
                }]
            );
        } else if (replacingUnresolved) {
            const previousBytes = Buffer.byteLength(
                JSON.stringify([filePath, existingUnresolvedReason]),
                'utf8'
            );
            const nextBytes = Buffer.byteLength(
                JSON.stringify([filePath, plan.reason]),
                'utf8'
            );
            addedBytes += nextBytes - previousBytes;
        } else {
            if (budget.unresolvedBaselineFiles >= this.maxPersistedSnapshots) {
                fail(
                    'Monitoring scope unresolved snapshot capacity would exceed ' +
                    this.maxPersistedSnapshots +
                    ' entries; add explicit exclusions before retrying.'
                );
            }
            addedBytes += this.serializedArrayAppendBytes(
                budget.unresolvedBaselineFiles,
                [filePath, plan.reason]
            );
        }

        if (addedBytes > budget.remainingBytes) {
            fail(
                'Monitoring scope persisted byte capacity would exceed ' +
                this.maxPersistedBytes +
                ' bytes; add explicit exclusions before retrying.'
            );
        }

        budget.remainingBytes -= addedBytes;
        if (replacingUnresolved && plan.kind !== 'unresolved') {
            budget.unresolvedBaselineFiles--;
        }
        if (plan.kind === 'text') {
            budget.fileSnapshots++;
            if (nextMode !== undefined && !this.fileSnapshots.has(filePath)) { budget.fileModes++; }
            if (addsExistingPath) { budget.baselineExistingFiles++; }
        } else if (plan.kind === 'opaque') {
            budget.opaqueBaselineFiles++;
        } else if (!replacingUnresolved) {
            budget.unresolvedBaselineFiles++;
        }
        if (plan.kind === 'unresolved') {
            budget.accountedUnresolvedBaselineFiles.set(filePath, plan.reason);
        } else {
            budget.accountedUnresolvedBaselineFiles.delete(filePath);
        }
    }

    private async captureConfiguredExpansionBaselines(
        scope: CanonicalMonitoringScope,
        epoch: number,
        preparationStillCurrent: () => boolean,
        identityEvidence?: PathIdentityWorkBudget,
        progress?: {report:ScopeProgressReporter;inspected:number;captured:number}
    ): Promise<number> {
        let captured = 0;
        const durableResourcePaths = new Set([
            ...this.fileSnapshots.keys(),
            ...this.unresolvedBaselineFiles.keys(),
            ...this.opaqueBaselineFiles.keys(), ...this.largeFileReminders.keys()
        ]);
        const capacityExemptPaths = new Set([
            ...durableResourcePaths,
            ...this.trackedChanges.keys()
        ]);
        const projectedScanCoverage =
            !this.isRecording || this.baselineBuilding || !this.snapshotInitialized || this.workspaceContextChanged
                ? undefined
                : this.ignoreFingerprint;
        const persistenceBudget = this.createCandidatePersistenceBudget(projectedScanCoverage);
        const preparationBudget = identityEvidence ?? {
            remainingEntries: this.maxScopePreflightEntries
        };
        if (!identityEvidence) {
            preparationBudget.remainingEntries = this.maxScopePreflightEntries;
            preparationBudget.exhausted = false;
        }
        const files = await this.enumerateConfiguredCandidateFiles(
            scope,
            epoch,
            undefined,
            {
                remaining: this.remainingCandidatePersistenceSlots(),
                exemptPaths: capacityExemptPaths,
                countedCandidates: new Set<string>()
            },
            preparationBudget,
            preparationStillCurrent,
            { identityBudget: preparationBudget }
        );
        if (!this.isCurrentEpoch(epoch)) { return captured; }
        if (!preparationStillCurrent()) {
            throw new Error('Monitoring scope preparation was invalidated by concurrent workspace activity');
        }
        const candidatePaths = [...new Set(files.map(filePath =>
            this.canonicalTrackingPath(filePath, false, preparationBudget)
        ))]
            .filter(filePath =>
                !durableResourcePaths.has(filePath) &&
                !this.trackedChanges.has(filePath) &&
                !this.isPathIgnored(vscode.Uri.file(filePath), false, false, false, preparationBudget)
            );
        for (let filePath of candidatePaths) {
            if (progress) {
                progress.inspected++;
                notifyScopeProgress(progress.report,{phase:'capturing-baselines',inspected:progress.inspected,captured:progress.captured});
            }
            if (!this.isCurrentEpoch(epoch)) { return captured; }
            if (!preparationStillCurrent()) {
                throw new Error('Monitoring scope preparation was invalidated by concurrent workspace activity');
            }
            filePath = this.canonicalTrackingPath(filePath, false, preparationBudget);
            if (this.hasCapturedBaseline(filePath) || this.largeFileReminders.has(filePath) ||
                this.unresolvedBaselineFiles.has(filePath) ||
                this.trackedChanges.has(filePath) ||
                this.isPathIgnored(vscode.Uri.file(filePath), false, false, false, preparationBudget)) { continue; }
            const targetError = this.validateSnapshotTarget(filePath, preparationBudget);
            if (targetError) { continue; }
            const state = await this.readCurrentFileState(filePath);
            if (!this.isCurrentEpoch(epoch)) { return captured; }
            if (!preparationStillCurrent()) {
                throw new Error('Monitoring scope preparation was invalidated by concurrent workspace activity');
            }
            if (this.hasCapturedBaseline(filePath) || this.largeFileReminders.has(filePath) ||
                this.unresolvedBaselineFiles.has(filePath) ||
                this.trackedChanges.has(filePath) ||
                this.isPathIgnored(vscode.Uri.file(filePath), false, false, false)) { continue; }
            if (this.recordScannedBaseline(filePath, state, 'workspace', persistenceBudget)) {
                captured++;
                if (progress) { progress.captured++;notifyScopeProgress(progress.report,{phase:'capturing-baselines',inspected:progress.inspected,captured:progress.captured}); }
            }
        }
        if (scope.mode === 'rules') {
            captured += await this.captureConfiguredIncludeBaselines(
                scope,
                epoch,
                preparationStillCurrent,
                {
                    persistence: persistenceBudget,
                    traversal: preparationBudget,
                    missingOnly: true
                }, undefined, progress
            );
        }
        this.validateCandidatePersistenceProjection(persistenceBudget);
        return captured;
    }

    public async applyConfiguredMonitoringScope(
        scope: CanonicalMonitoringScope,
        discardExplicitlyExcludedReviews = false,
        requestStillCurrent: () => boolean = () => true,
        expectedAffectedReviewRevision?: string,
        scopeOperation?: ScopeOperationObservation,
        reportProgress?: ScopeProgressReporter
    ): Promise<MonitoringScopeApplyResult> {
        if (this.coverageRecheckEpoch !== undefined) {
            return { status: 'conflict', reason: 'Observation coverage is being rechecked; retry scope preparation after it finishes.',
                retainedReviews: 0, discardedReviews: 0, releasedBaselines: 0, capturedBaselines: 0 };
        }
        this.activeScopeApplications++;
        try {
            return await this.performConfiguredMonitoringScopeApply(scope, discardExplicitlyExcludedReviews,
                requestStillCurrent, expectedAffectedReviewRevision,scopeOperation,reportProgress);
        } finally {
            this.activeScopeApplications--;
            this.revalidatePausedGitContexts();
        }
    }

    private async performConfiguredMonitoringScopeApply(
        scope: CanonicalMonitoringScope,
        discardExplicitlyExcludedReviews = false,
        requestStillCurrent: () => boolean = () => true,
        expectedAffectedReviewRevision?: string,
        scopeOperation?: ScopeOperationObservation,
        reportProgress?: ScopeProgressReporter
    ): Promise<MonitoringScopeApplyResult> {
        const empty = (status: MonitoringScopeApplyResult['status'], reason?: string): MonitoringScopeApplyResult => ({
            status, reason, retainedReviews: 0, discardedReviews: 0, releasedBaselines: 0, capturedBaselines: 0
        });
        const lifecycleBlocker = this.getMonitoringLifecycleStatus().blocker;
        if (lifecycleBlocker) { return empty('conflict',lifecycleBlocker.reason); }
        if (!requestStillCurrent()) {
            return empty('conflict', 'Monitoring scope request changed before preparation started.');
        }
        const identityIssue = this.getPathIdentityIssue();
        if (identityIssue) {
            return empty('conflict', identityIssue);
        }
        if (!this.sameWorkspaceRootIdentities(scope.roots, this.currentWorkspaceRootIdentities())) {
            return empty('conflict', 'Requested scope roots do not match the current local workspace identity.');
        }
        const preparationIdentityEvidence: PathIdentityWorkBudget = {
            remainingEntries: this.maxScopePreflightEntries
        };
        const watcherCoverageRevision = this.watcherCoverageRevision;
        const expansion = this.effectiveMonitoringScope.kind === 'configured'
            ? detectScopeExpansion(this.effectiveMonitoringScope, scope)
            : undefined;
        // Migration is a scope transition too. Broad migration/expansion must
        // cross bounded preflight before any later qualification shortcut can
        // reject the request. The preflight's physical identity evidence is then
        // reused by supplemental watcher qualification and candidate capture.
        const legacyMigration = this.effectiveMonitoringScope.kind === 'legacyV3';
        const needsBroadCapture = scope.mode === 'wholeWorkspace' || expansion?.expands === true;
        const needsBroadPreparation = legacyMigration || needsBroadCapture;
        if (needsBroadPreparation) {
            const preflight = await this.preflightConfiguredMonitoringScope(
                scope,
                requestStillCurrent,
                preparationIdentityEvidence,
                reportProgress
            );
            if (preflight.status !== 'ready') {
                return empty(preflight.status === 'conflict' ? 'conflict' : 'failed',
                    preflight.reason ?? 'Monitoring scope bounded preflight failed.');
            }
            if (preflight.unreadableDirectoryCount > 0) {
                return empty('failed',
                    `Monitoring scope preflight could not enumerate ${preflight.unreadableDirectoryCount} director${preflight.unreadableDirectoryCount === 1 ? 'y' : 'ies'}; the previous effective scope remains active.`);
            }
        }
        if (this.watcherCoverageRevision !== watcherCoverageRevision) {
            return empty('conflict',
                'Watcher coverage policy changed during monitoring-scope preparation; retry the current request.');
        }
        const operationBefore = this.captureScopeOperationObservation();
        const pendingBefore = this.pendingMonitoringScope;
        // Committed target roots retain failed requirements too. Reuse that
        // evidence; requalifying the old scope repeats identity work and can
        // inspect a path that this request is explicitly excluding.
        const oldRequiredRoots = this.normalizeSupplementalTargets([
            ...this.supplementalCoverageRoots, ...this.importedCoverageObligations
        ]);
        const plannedImportedObligations = [...this.importedCoverageObligations];
        const supplementalCoveragePlan = this.configuredSupplementalCoveragePlan(
            scope,
            preparationIdentityEvidence
        );
        if (preparationIdentityEvidence.exhausted) {
            return empty('failed',
                'Monitoring scope preparation path-identity work budget exceeded before scope qualification completed.');
        }
        if (supplementalCoveragePlan.issue) {
            return empty('requiresS4',
                `Monitoring scope cannot establish bounded supplemental observation coverage at ${supplementalCoveragePlan.issue}.`);
        }
        const introducedCoverageRoots = supplementalCoveragePlan.targets.filter(root => {
            const folder = this.owningWorkspaceFolderForTraversal(root);
            return !!folder && (operationBefore.wasMonitored(root,true) === false ||
                !oldRequiredRoots.some(old => this.pathBelongsToRoot(root,old) && this.workspaceFolderOwnsTraversalPath(folder,old)));
        });
        const rootRemovalReconciliation = this.canReconcileRemovedWorkspaceRoots(scope);
        const preflightEpoch = this.sessionEpoch;
        notifyScopeProgress(reportProgress,{phase:'draining-events'});
        if (!await this.drainDeferredScopeApplyEvents(preflightEpoch) || !requestStillCurrent()) {
            return empty('conflict', 'Monitoring scope preparation could not drain file events observed under the current effective scope; retry after file activity settles.');
        }
        if (!this.sameStringSet(plannedImportedObligations, [...this.importedCoverageObligations])) {
            return empty('conflict', 'Imported coverage changed during monitoring-scope preparation; retry after file activity settles.');
        }
        const approvedDiscardRevision = discardExplicitlyExcludedReviews
            ? expectedAffectedReviewRevision ??
                this.getExplicitlyExcludedReviewRevision(scope, preparationIdentityEvidence)
            : undefined;
        let approvedReviewsDiscarded = false;
        // Explicit exclusion may never publish retained review without discard
        // consent. Draining can discover reviews after the controller precheck;
        // the same invariant must also hold at every durable transaction barrier.
        const discardApprovalStillCurrent = (): boolean =>
            (!discardExplicitlyExcludedReviews || approvedReviewsDiscarded
                ? this.getExplicitlyExcludedPendingReviewPaths(
                    scope,
                    preparationIdentityEvidence
                ).length === 0
                : this.getExplicitlyExcludedReviewRevision(
                    scope,
                    preparationIdentityEvidence
                ) === approvedDiscardRevision);
        if (!discardApprovalStillCurrent()) {
            return empty('conflict', discardExplicitlyExcludedReviews
                ? 'Affected review changed after discard approval; confirm the current review set again.'
                : 'Explicit exclusions affect pending review; confirm discard of the current review set before applying.');
        }

        const epoch = this.sessionEpoch;
        const previous = {
            effectiveMonitoringScope: this.getEffectiveMonitoringScope(),
            retainedReviewPaths: new Set(this.retainedReviewPaths),
            coverageGaps: new Map(this.coverageGaps),
            supplementalCoverageRoots: new Set(this.supplementalCoverageRoots),
            importedCoverageObligations: new Set(this.importedCoverageObligations),
            fileSnapshots: new Map(this.fileSnapshots),
            fileModes: new Map(this.fileModes),
            baselineExistingFiles: new Set(this.baselineExistingFiles),
            unresolvedBaselineFiles: new UnresolvedBaselineMap(this.unresolvedBaselineFiles),
            opaqueBaselineFiles: new Map(this.opaqueBaselineFiles),
            largeFileReminders: new Map(this.largeFileReminders),
            postBaselineUnknownFiles: new Set(this.postBaselineUnknownFiles),
            trackedChanges: new Map(this.trackedChanges),
            lineChanges: new Map([...this.lineChanges].map(([key, value]) => [key, [...value]])),
            inlineViews: new Map(this.inlineViews),
            revertHistory: this.revertHistory.map(record => ({
                ...record,
                items: record.items.map(item => ({ ...item, before: { ...item.before }, after: { ...item.after } }))
            })),
            scanCoverage: this.scanCoverage,
            committedLegacyWatchExcludeByRoot: new Map(
                [...this.committedLegacyWatchExcludeByRoot]
                    .map(([rootUri, patterns]) => [rootUri, [...patterns]] as [string, string[]])
            ),
            ignoreMatchers: new Map(this.ignoreMatchers),
            ignoreFingerprint: this.ignoreFingerprint,
            ignoreResultCache: new Map(this.ignoreResultCache)
        };
        const restore = (): void => {
            this.committedScopeDuringApply = undefined;
            this.effectiveMonitoringScope = previous.effectiveMonitoringScope;
            this.importedCoverageObligations = new Set(previous.importedCoverageObligations);
            this.retainedReviewPaths = new Set(previous.retainedReviewPaths);
            this.restoreCoverageGapsPreservingSupplemental(previous.coverageGaps, previous.supplementalCoverageRoots);
            this.fileSnapshots = new Map(previous.fileSnapshots);
            this.fileModes = new Map(previous.fileModes);
            this.baselineExistingFiles = new Set(previous.baselineExistingFiles);
            this.unresolvedBaselineFiles = new UnresolvedBaselineMap(previous.unresolvedBaselineFiles);
            this.opaqueBaselineFiles = new Map(previous.opaqueBaselineFiles);
            this.largeFileReminders = new Map(previous.largeFileReminders);
            this.postBaselineUnknownFiles = new Set(previous.postBaselineUnknownFiles);
            this.trackedChanges = new Map(previous.trackedChanges);
            this.lineChanges = new Map([...previous.lineChanges].map(([key, value]) => [key, [...value]]));
            this.inlineViews = new Map(previous.inlineViews);
            this.revertHistory = previous.revertHistory;
            this.scanCoverage = previous.scanCoverage;
            this.committedLegacyWatchExcludeByRoot = new Map(
                [...previous.committedLegacyWatchExcludeByRoot]
                    .map(([rootUri, patterns]) => [rootUri, [...patterns]] as [string, string[]])
            );
            // Candidate scope preparation publishes matcher state only inside the
            // transaction. Rollback restores the committed matcher atomically;
            // the best-effort rebuild below may refresh it, but a rebuild failure
            // must never leave candidate exclusions active under a legacy scope.
            this.ignoreMatchers = new Map(previous.ignoreMatchers);
            this.ignoreFingerprint = previous.ignoreFingerprint;
            this.ignoreResultCache = new Map(previous.ignoreResultCache);
            this.resetChangeBlocksCaches();
            this.trackedChangesVersion++;
            this.trackedChangesCacheVersion = -1;
        };

        let transaction: BaselineTransaction;
        try { transaction = this.beginBaselineTransaction(restore); }
        catch { return empty('conflict', 'Another baseline transaction is active.'); }
        transaction.observedEvents = new Map();
        transaction.settledSettingsWrite = scopeOperation && this.settledScopeSettings.get(scopeOperation);
        transaction.outsideBothScopes = (uri,kind) => {
            if (uri.scheme !== 'file' || previous.effectiveMonitoringScope.kind !== 'configured') { return false; }
            // Policy sources remain independent of their review scope. Do not
            // weaken their invalidation, including repository exclude policy.
            const parts = uri.fsPath.split(path.sep).map(part=>part.toLowerCase());
            if (parts.includes('.git') || parts[parts.length-1] === '.gitignore') { return false; }
            // Classify the parent, never inspect excluded contents or assume
            // that a directory-only excluded node is still a directory. A node
            // replacement event must retain the normal identity/type checks.
            if (this.explicitlyExcludedFromBothScopes(uri,scope,previous.effectiveMonitoringScope)) { return true; }
            // Ordinary Rules policy can also leave the settings file outside
            // both scopes. Retained/Unknown review evidence is still relevant;
            // only a policy-excluded resource with no such evidence is inert.
            if (kind==='delete' || !scopeOperation?.activity.active ||
                scopeOperation.settledSettingsPath!==path.resolve(uri.fsPath) ||
                previous.effectiveMonitoringScope.mode!=='rules' || scope.mode!=='rules' ||
                this.fileSnapshots.has(uri.fsPath) || this.opaqueBaselineFiles.has(uri.fsPath) ||
                this.trackedChanges.has(uri.fsPath) || this.retainedReviewPaths.has(uri.fsPath) ||
                this.unresolvedBaselineFiles.has(uri.fsPath) || this.largeFileReminders.has(uri.fsPath) ||
                this.coverageGaps.get(uri.fsPath)?.file) { return false; }
            try{const stat=fs.lstatSync(uri.fsPath);if(!stat.isFile()||stat.isSymbolicLink()){return false;}}
            catch{return false;}
            const parent=path.dirname(uri.fsPath);
            if (this.scopeExplicitlyExcludesDirectory(parent,previous.effectiveMonitoringScope) ||
                this.scopeExplicitlyExcludesDirectory(parent,{kind:'configured',...scope})) { return false; }
            return operationBefore.wasMonitored(uri.fsPath,false)===false &&
                !this.configuredScopeMonitorsPath(scope,uri);
        };
        transaction.commitValid = transaction.settledSettingsWrite?.verify;
        // The candidate matcher refresh below is allowed to establish one new
        // policy generation for the requested scope. Once that refresh
        // completes, every acquisition and durable barrier must stay on that
        // exact ignore-policy generation. A live Rules-policy refresh that
        // publishes during broad capture therefore invalidates the transaction.
        let preparedIgnorePolicyRevision: number | undefined;
        let checkedAffectedReviewVersion: number | undefined;
        const approvalCurrent = (force: boolean): boolean => {
            if (!force && checkedAffectedReviewVersion === this.trackedChangesVersion) { return true; }
            if (!discardApprovalStillCurrent() || preparationIdentityEvidence.exhausted) { return false; }
            checkedAffectedReviewVersion = this.trackedChangesVersion;
            return true;
        };
        // The request, filesystem event, identity budget and Git checks remain
        // live on every acquisition step. Rewalking every pending review for
        // every inspected directory entry is quadratic and performs repeated
        // physical identity lookups. Repeat the affected-review proof on any
        // review-version change, before discarding, at phase boundaries and
        // through every durable publication/commit guard.
        const contextCurrent = (): boolean =>
            this.isCurrentEpoch(epoch) &&
            requestStillCurrent() &&
            (!this.workspaceContextChanged || rootRemovalReconciliation) &&
            !this.recoveryBlocked &&
            this.watcherCoverageRevision === watcherCoverageRevision &&
            (preparedIgnorePolicyRevision === undefined ||
                this.ignorePolicyRevision === preparedIgnorePolicyRevision) &&
            !preparationIdentityEvidence.exhausted &&
            (transaction.observedEvents?.size ?? 0) === 0 &&
            (!this.isRecording || (!this.gitContextPending && this.pausedGitRepositories.size === 0));
        const scopePreparationStillCurrent = (): boolean => contextCurrent() && approvalCurrent(false);
        const scopeContextStillCurrent = (): boolean => contextCurrent() && approvalCurrent(true);
        transaction.valid = scopeContextStillCurrent;
        transaction.preparationValid = scopePreparationStillCurrent;
        if (!scopeContextStillCurrent()) {
            this.endBaselineTransaction(transaction, false);
            return empty('conflict', 'Monitoring scope preparation is blocked by the current workspace or Git context.');
        }
        const result = empty('failed');
        let committed = false;
        let supplementalInstall: SupplementalCoverageInstall | undefined;
        let requiresS4Reason: string | undefined;
        this.committedScopeDuringApply = previous.effectiveMonitoringScope;
        try {
            this.effectiveMonitoringScope = { kind: 'configured', ...(JSON.parse(JSON.stringify(scope)) as CanonicalMonitoringScope) };
            this.importedCoverageObligations = new Set(supplementalCoveragePlan.importedTargets);
            this.clearRetiredImportedRestartGaps(previous.importedCoverageObligations);
            // Protect all pending reviews from matcher pruning until each path is
            // classified against the candidate scope.
            for (const filePath of this.trackedChanges.keys()) { this.retainedReviewPaths.add(filePath); }
            this.scanCoverage = undefined;
            this.ignoreResultCache.clear();
            notifyScopeProgress(reportProgress,{phase:'preparing-rules'});
            await this.refreshIgnoreMatchers(preparationIdentityEvidence);
            // A superseding refresh that happened before candidate acquisition
            // is safe because capture has not started yet and refreshIgnoreMatchers
            // follows the newest queued refresh. From this point forward, freeze
            // the generation used by the scan.
            preparedIgnorePolicyRevision = this.ignorePolicyRevision;
            if (!scopeContextStillCurrent()) {
                throw new Error('Monitoring scope or workspace context changed during preparation');
            }
            if (this.isRecording) {
                notifyScopeProgress(reportProgress,{phase:'installing-watchers'});
                supplementalInstall = await this.installSupplementalCoverageTargets(
                    supplementalCoveragePlan.targets, epoch, true, scopePreparationStillCurrent
                );
                if (!scopeContextStillCurrent()) {
                    throw new Error('Monitoring scope or workspace context changed while supplemental coverage was prepared');
                }
                if (scopeOperation) {
                    for (const [directory,owner] of this.supplementalDirectoryWatchers) {
                        if (owner.epoch !== epoch || !supplementalCoveragePlan.targets.includes(owner.coverageRoot)) { continue; }
                        if (introducedCoverageRoots.includes(owner.coverageRoot) || operationBefore.wasMonitored(directory,true) === false) {
                            owner.scopeOperation = {revision:scope.scopeRevision,activity:scopeOperation.activity};
                        }
                    }
                }
            }

            notifyScopeProgress(reportProgress,{phase:'classifying-reviews'});
            // Rebind the exact affected set at the consuming (synchronous)
            // discard step, even if no tracked-review version change was seen.
            if (!scopeContextStillCurrent()) {
                throw new Error('Affected review changed before scope classification; confirm the current review set again.');
            }
            const explicitlyExcludedReviews = new Set(
                this.getExplicitlyExcludedPendingReviewPaths(scope, preparationIdentityEvidence)
            );
            for (const filePath of [...this.trackedChanges.keys()]) {
                const ignored = this.isPathIgnored(
                    vscode.Uri.file(filePath),
                    false,
                    false,
                    false,
                    preparationIdentityEvidence
                );
                if (!ignored) {
                    this.retainedReviewPaths.delete(filePath);
                    continue;
                }
                const explicitlyExcluded = explicitlyExcludedReviews.has(filePath);
                if (explicitlyExcluded && discardExplicitlyExcludedReviews) {
                    this.clearFileReview(filePath);
                    this.releaseScopeBaselineData(filePath);
                    result.discardedReviews++;
                } else {
                    this.retainedReviewPaths.add(filePath);
                    result.retainedReviews++;
                }
            }

            // Only this synchronous discard step may consume the approved set.
            // Later excluded reviews invalidate publication rather than sharing
            // the earlier user's approval.
            approvedReviewsDiscarded = discardExplicitlyExcludedReviews;
            checkedAffectedReviewVersion = undefined;

            const baselinePaths = new Set([
                ...this.fileSnapshots.keys(),
                ...this.unresolvedBaselineFiles.keys(),
                ...this.opaqueBaselineFiles.keys(), ...this.largeFileReminders.keys()
            ]);
            for (const filePath of baselinePaths) {
                if (this.trackedChanges.has(filePath) || this.retainedReviewPaths.has(filePath)) { continue; }
                if (this.isPathIgnored(vscode.Uri.file(filePath), false, false)) {
                    this.releaseScopeBaselineData(filePath);
                    result.releasedBaselines++;
                }
            }

            // Apply is not Start: stopped sessions must not acquire new
            // before-images or enumerate newly included resource contents.
            // A first Rules migration establishes only its explicit targets.
            // Treating every untracked ordinary file as a new baseline here
            // would silently accept unrelated post-scan creations.
            const captureProgress = reportProgress ? {report:reportProgress,inspected:0,captured:0} : undefined;
            if (this.isRecording) { notifyScopeProgress(reportProgress,{phase:'capturing-baselines',inspected:0,captured:0}); }
            result.capturedBaselines = this.isRecording
                ? needsBroadCapture
                    ? await this.captureConfiguredExpansionBaselines(
                        scope,
                        epoch,
                        scopePreparationStillCurrent,
                        preparationIdentityEvidence,
                        captureProgress
                    )
                    : await this.captureConfiguredIncludeBaselines(
                        scope,
                        epoch,
                        scopePreparationStillCurrent,
                        undefined,
                        preparationIdentityEvidence,
                        captureProgress
                    )
                : 0;
            // Scope expansion captures new baselines only. It cannot retire
            // existing supplemental gaps without rechecking existing reviews;
            // leave those obligations for an explicit full restore/rebuild.
            if (this.watcherCoverageRevision !== watcherCoverageRevision) {
                throw new Error(
                    'Watcher coverage policy changed during monitoring-scope preparation; retry the current request.'
                );
            }
            if (!scopeContextStillCurrent()) {
                throw new Error('Monitoring scope or workspace context changed during preparation');
            }
            this.scanCoverage = !this.isRecording || this.baselineBuilding || !this.snapshotInitialized || this.workspaceContextChanged ||
                (legacyMigration && scope.mode === 'rules')
                ? undefined
                : this.ignoreFingerprint;
            // Only the scope transaction can attribute new owner uncertainty to
            // this delta. Publish those obligations with the scope, before any
            // postcommit preference await or independent background import.
            const operationTargets = this.getScopeOperationRecoveryTargets(
                previous.effectiveMonitoringScope,pendingBefore,false,operationBefore,scope
            );
            for (const [target,record] of this.coverageGaps) {
                if (!record.subtree || (!this.isSupplementalCoverageGap(record) && !this.isImportedDirectoryCoverageGap(record))) { continue; }
                const folder = this.owningWorkspaceFolderForTraversal(target);
                if (folder && introducedCoverageRoots.some(root => this.pathBelongsToRoot(target,root) && this.workspaceFolderOwnsTraversalPath(folder,root))) {
                    operationTargets.push({path:target,kind:'subtree',workspaceRoot:folder.uri.toString()});
                }
            }
            this.annotateScopeOperationRecovery(operationTargets,scope.scopeRevision,scope);
            notifyScopeProgress(reportProgress,{phase:'persisting'});
            if (!await this.flushPersistState(false, transaction, true)) {
                throw new Error('Configured monitoring scope could not be prepared durably');
            }
            if (!scopeContextStillCurrent()) {
                throw new Error('Monitoring scope or workspace context changed after durable preparation');
            }
            notifyScopeProgress(reportProgress,{phase:'committing'});
            if (!await this.commitPreparedScopePersistence(transaction)) {
                throw new Error('Configured monitoring scope could not cross the durable commit barrier');
            }
            this.commitSupplementalCoverageTargets(supplementalCoveragePlan.targets);
            committed = true;
            this.committedScopeDuringApply = undefined;
            if (this.lastKeep && this.lastKeep.scopeRevision !== scope.scopeRevision) {
                this.setUndoKeep(undefined);
            }
            this.endBaselineTransaction(transaction, true);
            result.status = 'applied';
            result.reason = undefined;
            this.emitTrackChangesEvent({ fullRefresh: true, baselineChanged: true });
            return result;
        } catch (error) {
            notifyScopeProgress(reportProgress,{phase:'rolling-back'});
            if (scopeOperation) { scopeOperation.activity.active = false; }
            const observed = new Map(transaction.observedEvents ?? []);
            this.rollbackSupplementalCoverageInstall(supplementalInstall, epoch);
            this.endBaselineTransaction(transaction, false);
            try { await this.refreshIgnoreMatchers(); } catch { /* retain previous memory and report failure below */ }
            for (const event of observed.values()) {
                if (!this.isCurrentEpoch(epoch)) { break; }
                let directory = false;
                if (event.kind !== 'delete') {
                    try { directory = fs.lstatSync(event.uri.fsPath).isDirectory(); } catch { directory = false; }
                } else {
                    directory = this.hasHistoricalDirectoryProvenance(event.uri.fsPath);
                }
                const candidateMonitored = this.configuredScopeMonitorsPath(scope, event.uri, directory);
                const ignoredByRestoredScope = this.isPathIgnored(event.uri, directory, false, false);
                if (candidateMonitored && ignoredByRestoredScope) {
                    this.preserveRejectedScopePreparationEvent(event);
                    continue;
                }
                if (event.kind === 'delete') { await this.onExternalFileDeleted(event.uri); }
                else if (event.kind === 'create' || event.firstKind === 'create') { await this.onExternalFileCreated(event.uri); }
                else { this.pendingExternalChanges.add(event.uri.fsPath); }
            }
            await this.processPendingExternalChanges();
            const rollbackPersisted = await this.flushPendingPersistence();
            if (!rollbackPersisted) {
                const wasRecording = this.isRecording;
                this.recoveryBlocked = true;
                this.isRecording = false;
                this.disposeFileWatchers();
                this.persistenceFailed = true;
                this.persistenceIssue =
                    'Monitoring scope rollback could not be persisted; recovery is blocked because durable storage may still contain the rejected candidate scope.';
                if (wasRecording) { this._onDidChangeRecordingState.fire(false); }
                this.emitTrackChangesEvent({ fullRefresh: true, baselineChanged: true });
                result.status = 'failed';
                result.reason = this.persistenceIssue;
                return result;
            }
            result.status = requiresS4Reason ? 'requiresS4' : 'failed';
            result.reason = requiresS4Reason ??
                (error instanceof Error ? error.message : 'Monitoring scope preparation failed');
            return result;
        } finally {
            if (!committed && this.baselineTransaction === transaction) { this.endBaselineTransaction(transaction, false); }
        }
    }

    public getEffectiveMonitoringScope(): EffectiveMonitoringScope {
        return JSON.parse(JSON.stringify(this.committedScopeDuringApply ?? this.effectiveMonitoringScope)) as EffectiveMonitoringScope;
    }

    public getCommittedLegacyCompatibilityPolicy(): Array<[string, string[]]> {
        const effective = this.committedScopeDuringApply ?? this.effectiveMonitoringScope;
        if (effective.kind !== 'legacyV3') { return []; }
        const rootUris = new Set(effective.roots.map(root => root.uri));
        return [...this.committedLegacyWatchExcludeByRoot.entries()]
            .filter(([rootUri]) => rootUris.has(rootUri))
            .map(([rootUri, patterns]) => [rootUri, [...patterns]] as [string, string[]])
            .sort(([left], [right]) => left.localeCompare(right));
    }

    public getRetainedReviewPaths(): string[] {
        return [...this.retainedReviewPaths].sort((left, right) => left.localeCompare(right));
    }

    private isDormantPendingScopeGap(targetPath: string, evidence: CoverageGapEvidence): boolean {
        if (!evidence.reasonCode.startsWith('pending-scope-') &&
            evidence.reasonCode !== 'pending-explicit-exclusion' && evidence.reasonCode !== 'scope-recheck-incomplete' &&
            evidence.reasonCode !== 'file-observation-unverified') { return false; }
        // Retained file review is still actionable evidence even outside scope.
        if (evidence.targetKind === 'file' && this.trackedChanges.has(targetPath)) { return false; }
        const scope = this.committedScopeDuringApply ?? this.effectiveMonitoringScope;
        if (scope.kind !== 'configured') { return false; }
        if (evidence.targetKind === 'subtree') { return this.scopeExplicitlyExcludesDirectory(targetPath, scope); }
        const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(targetPath));
        if (!folder || folder.uri.scheme !== 'file') { return false; }
        const relative = this.toPosixPath(path.relative(folder.uri.fsPath, targetPath));
        return evaluateConfiguredScope(scope, this.workspaceRootIdentityForFolder(folder), relative,
            false, false).source === 'explicitExclude';
    }

    private explicitlyExcludedFromBothScopes(
        uri: vscode.Uri, candidate: CanonicalMonitoringScope,
        committed = this.committedScopeDuringApply ?? this.effectiveMonitoringScope
    ): boolean {
        if (uri.scheme !== 'file' || committed.kind !== 'configured') { return false; }
        // Strict descendants are outside both reviews, even while settings
        // publication is pending. Do not create a synthetic pending gap that a
        // later document notification could turn into an unapproved new review.
        const folder=this.owningWorkspaceFolderForTraversal(uri.fsPath);
        if (!folder) { return false; }
        // Exclusion belongs to this owner, not to independently registered
        // workspace roots below it. An ancestor event can invalidate their
        // known resources without granting traversal of the excluded parent.
        if (this.getSupportedWorkspaceFolders().some(root =>
            root.uri.toString() !== folder.uri.toString() &&
            this.pathBelongsToRoot(root.uri.fsPath, uri.fsPath))) { return false; }
        const parent=path.dirname(uri.fsPath);
        // An outer exclusion cannot suppress the independently owned nested
        // workspace root, even when its parent belongs to that outer scope.
        const sameOwner=this.owningWorkspaceFolderForTraversal(parent)?.uri.toString()===folder.uri.toString();
        const oldParent=sameOwner && this.scopeExplicitlyExcludesDirectory(parent,committed,true);
        const nextParent=sameOwner && this.scopeExplicitlyExcludesDirectory(parent,{kind:'configured',...candidate},true);
        if (oldParent && nextParent) { return true; }
        const identity=this.workspaceRootIdentityForFolder(folder);
        if (typeof identity.caseSensitive!=='boolean') { return false; }
        const relative=this.toPosixPath(path.relative(folder.uri.fsPath,uri.fsPath));
        if (!relative) { return false; }
        // An ordinal literal excludes both file and directory incarnations.
        // Prove it without looking below an already excluded parent boundary.
        const literal=(scope:CanonicalMonitoringScope)=>scope.excludes.some(rule=>
            (rule.scope==='all'||rule.folder===folder.name) && rule.pattern==='/'+relative && !/[\\*?\[\]{}]/.test(rule.pattern));
        if ((oldParent||literal(committed)) && (nextParent||literal(candidate))) { return true; }
        if (oldParent||nextParent) { return false; }
        return configuredScopeExplicitlyExcludesPath(committed,identity,relative) &&
            configuredScopeExplicitlyExcludesPath(candidate,identity,relative);
    }

    private scopeExplicitlyExcludesDirectory(
        targetPath: string, scope = this.committedScopeDuringApply ?? this.effectiveMonitoringScope, requireProof = false
    ): boolean {
        if (scope.kind !== 'configured') { return false; }
        const folder = this.owningWorkspaceFolderForTraversal(targetPath);
        if (!folder) { return false; }
        const identity = this.workspaceRootIdentityForFolder(folder);
        const segments = this.toPosixPath(path.relative(folder.uri.fsPath, targetPath)).split('/').filter(Boolean);
        // Prove the earliest excluded ancestor first. Resolving a deep gap's
        // identity must not enumerate below an already-proven privacy boundary.
        for (let length = 0; length <= segments.length; length++) {
            if (configuredScopeExplicitlyExcludesSubtree(scope, identity, segments.slice(0, length).join('/'), undefined, requireProof)) { return true; }
        }
        return false;
    }

    private isDormantExcludedDirectoryGap(targetPath: string, evidence: CoverageGapEvidence): boolean {
        if (evidence.targetKind !== 'subtree' || !dormantExcludedDirectoryGapCodes.has(evidence.reasonCode)) { return false; }
        // Keep the durable uncertainty for a later re-include: the original
        // imported or deleted supplemental owner may no longer exist, even though
        // this subtree is explicitly excluded from the committed scope today.
        if (this.scopeExplicitlyExcludesDirectory(targetPath)) { return true; }

        // An ordinary ignore can change without Apply. Only suspend directory
        // observation evidence, never a failed control operation or file proof.
        const record = {subtree:evidence};
        if (!this.isSupplementalCoverageGap(record) && !this.isImportedDirectoryCoverageGap(record)) { return false; }
        const scope = this.effectiveMonitoringScope;
        if (scope.kind !== 'configured' || scope.mode !== 'rules' || this.committedScopeDuringApply ||
            this.workspaceContextChanged || this.publishedIgnoreVersion !== this.ignoreRefreshVersion) { return false; }
        const folder = this.owningWorkspaceFolderForTraversal(targetPath);
        if (!folder || !scope.roots.some(root => root.uri === folder.uri.toString())) { return false; }
        const relative = this.toPosixPath(path.relative(folder.uri.fsPath, targetPath));
        if (!relative || !this.ignoreMatchers.get(folder.uri.fsPath)?.ignores(`${relative}/`)) { return false; }
        // A descendant Include keeps its ancestors observable. Unknown identity
        // and hard boundaries are not evidence that policy ignored this tree.
        const decision = evaluateConfiguredScope(scope, this.workspaceRootIdentityForFolder(folder), relative, true, true);
        if (decision.source !== 'ordinaryPolicy' || decision.monitored) { return false; }
        if (this.getSupportedWorkspaceFolders().some(root => this.pathBelongsToRoot(root.uri.fsPath, targetPath))) { return false; }
        for (const paths of [this.trackedChanges.keys(), this.retainedReviewPaths,
            this.unresolvedBaselineFiles.keys(), this.largeFileReminders.keys()]) {
            for (const file of paths) {
                if (this.pathBelongsToRoot(file, targetPath)) { return false; }
            }
        }
        return true;
    }

    private isDormantClearedStoppedImportRestartGap(targetPath: string, evidence: CoverageGapEvidence): boolean {
        // A completed stopped Clear has no saved review or before-image left to
        // protect. The serialised import marker is a *future Start* obligation,
        // not a current watcher failure (there are no live watchers while stopped).
        // Keep the durable obligation: configured and legacy Start still need to
        // reacquire direct owners before claiming fresh recording coverage.
        if (this.isRecording || this.baselineBuilding || !this.snapshotInitialized ||
            evidence.targetKind !== 'subtree' || evidence.reasonCode !== this.importedCoverageRestartCode ||
            evidence.reason !== this.importedCoverageRestartReason ||
            !this.importedCoverageObligations.has(targetPath)) { return false; }
        return this.fileSnapshots.size === 0 && this.baselineExistingFiles.size === 0 &&
            this.unresolvedBaselineFiles.size === 0 && this.opaqueBaselineFiles.size === 0 &&
            this.largeFileReminders.size === 0 && this.retainedReviewPaths.size === 0 &&
            this.trackedChanges.size === 0 && this.revertHistory.length === 0 &&
            this.baselineGitContexts.size === 0 && this.pendingScopeSuspendedPaths.size === 0;
    }

    private isDormantCoverageGap(targetPath: string, evidence: CoverageGapEvidence): boolean {
        return this.isDormantPendingScopeGap(targetPath, evidence) ||
            this.isDormantExcludedDirectoryGap(targetPath, evidence) ||
            this.isDormantClearedStoppedImportRestartGap(targetPath, evidence);
    }

    private coverageReasonForDisplay(reason: string): string {
        // Older sessions retain their exact diagnostic evidence. Correct known
        // obsolete recovery advice only in its presentation, including when an
        // imported restart or pending-control record wraps the native reason.
        return reason.replace(
            'Supplemental watcher returned an unnamed event; current subtree state requires a baseline rebuild.',
            UNNAMED_SUPPLEMENTAL_REASON
        ).replace(
            'Directory watcher returned an unnamed event; rebuild the baseline to reconcile',
            UNNAMED_IMPORTED_REASON
        );
    }

    public getCoverageGaps(): Array<[string, string]> {
        const result: Array<[string, string]> = [];
        for (const [targetPath, record] of this.coverageGaps) {
            if (record.file && !this.isDormantCoverageGap(targetPath, record.file)) { result.push([targetPath, this.coverageReasonForDisplay(record.file.reason)]); }
            if (record.subtree && !this.isDormantCoverageGap(targetPath, record.subtree)) { result.push([targetPath, this.coverageReasonForDisplay(record.subtree.reason)]); }
        }
        return result.sort(([leftPath, leftReason], [rightPath, rightReason]) =>
            leftPath.localeCompare(rightPath) || leftReason.localeCompare(rightReason)
        );
    }

    public async prepareOwnedScopeSettings(
        operation: ScopeOperationObservation, uri: vscode.Uri | undefined,
        scope: CanonicalMonitoringScope, requestCurrent: () => boolean
    ): Promise<void> {
        const epoch=this.sessionEpoch;
        if (!uri || uri.scheme!=='file' || !this.isRecording || !this.snapshotInitialized ||
            this.baselineBuilding || this.baselineTransaction || this.restoringEpoch!==undefined) { return; }
        if(!requestCurrent()){return;}
        // The controller identifies its one acknowledged configuration target.
        // An ignored control file needs no content receipt, but this identity
        // must never authorize ignoring another resource or directory event.
        operation.settledSettingsPath=path.resolve(uri.fsPath);
        const current=(requireActivity=true)=>this.isCurrentEpoch(epoch) && (!requireActivity || operation.activity.active) && requestCurrent() &&
            !this.hasDirtyDocument(uri.fsPath) && !this.isPathIgnored(uri) &&
            this.configuredScopeMonitorsPath(scope,uri) && !this.validateResourceTarget(uri.fsPath);
        if (!current()) { return; }
        const controlPath=this.canonicalTrackingPath(uri.fsPath);
        // This is one known control file, never a scope traversal. Bound both
        // individual proof size and total verification reads for late events.
        let reads=16,remainingBytes=4*1024*1024;
        const same=(a:fs.BigIntStats,b:fs.BigIntStats)=>a.dev===b.dev && a.ino===b.ino &&
            a.birthtimeNs===b.birthtimeNs && a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs &&
            a.mode===b.mode && a.size===b.size;
        const read=(requireActivity=true): {identity:fs.BigIntStats;hash:string} | undefined => {
            if (!current(requireActivity) || reads--<=0) { return undefined; }
            let descriptor:number|undefined;
            try {
                const before=fs.lstatSync(uri.fsPath,{bigint:true});
                if (!before.isFile() || before.isSymbolicLink() || before.size>1024n*1024n ||
                    before.size>BigInt(remainingBytes)) { return undefined; }
                remainingBytes-=Number(before.size);
                descriptor=fs.openSync(uri.fsPath,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
                const opened=fs.fstatSync(descriptor,{bigint:true});
                if (!same(before,opened)) { return undefined; }
                const hash=createHash('sha256'),buffer=Buffer.alloc(64*1024);
                for(let offset=0;offset<Number(opened.size);){
                    const size=fs.readSync(descriptor,buffer,0,Math.min(buffer.length,Number(opened.size)-offset),offset);
                    if (!size) { return undefined; }
                    hash.update(buffer.subarray(0,size));offset+=size;
                }
                const after=fs.fstatSync(descriptor,{bigint:true});
                if (!same(before,after) || !same(after,fs.lstatSync(uri.fsPath,{bigint:true}))) { return undefined; }
                return {identity:after,hash:hash.digest('hex')};
            } catch { return undefined; }
            finally { if(descriptor!==undefined){fs.closeSync(descriptor);} }
        };
        const saved=read();
        if (!saved) { return; }
        await this.readFileAndUpdate(uri.fsPath,uri,current);
        const verify=(requireActivity=true)=>{
            const latest=read(requireActivity);
            return !!latest && latest.hash===saved.hash && same(latest.identity,saved.identity);
        };
        if (!verify()) { return; }
        this.settledScopeSettings.set(operation,{
            matches:(target,kind)=>target.scheme==='file' && kind!=='delete' &&
                target.fsPath===controlPath && verify(),
            verify:()=>verify(),ownsCurrent:()=>verify(false)
        });
    }

    public ownedScopeSettingsAreCurrent(operation: ScopeOperationObservation): boolean | undefined {
        return this.settledScopeSettings.get(operation)?.ownsCurrent();
    }

    public captureScopeOperationObservation(): ScopeOperationObservation {
        // Apply replaces ignore matchers. Keep the committed legacy policy and
        // existing uncertainty targets for attribution, without reading target content.
        const scope = this.getEffectiveMonitoringScope();
        const matchers = new Map(this.ignoreMatchers);
        const evidence = new Map([...this.coverageGaps].map(([target,record]) => [target,{...record}]));
        return {
            activity:{active:true},
            wasMonitored: (target, directory) => {
                const folder = this.owningWorkspaceFolderForTraversal(target);
                if (!folder || !scope.roots.some(root => root.uri === folder.uri.toString())) { return undefined; }
                const matcher = matchers.get(folder.uri.fsPath);
                if (!matcher) { return undefined; }
                const relative = this.toPosixPath(path.relative(folder.uri.fsPath,target));
                const ignored = relative ? matcher.ignores(relative + (directory ? '/' : '')) : false;
                return scope.kind === 'configured'
                    ? evaluateConfiguredScope(scope,this.workspaceRootIdentityForFolder(folder),relative,ignored,directory).monitored
                    : !ignored;
            },
            hadGapTarget: (target, kind) => !!evidence.get(target)?.[kind]
        };
    }

    public getScopeOperationRecoveryTargets(
        previous: EffectiveMonitoringScope,
        requested?: CanonicalMonitoringScope,
        restoring = false,
        observationBefore?: ScopeOperationObservation,
        candidate?: CanonicalMonitoringScope
    ): ScopeCoverageTarget[] {
        const scope = candidate ? {kind:'configured' as const,...candidate} : this.committedScopeDuringApply ?? this.effectiveMonitoringScope;
        if (scope.kind !== 'configured') { return []; }
        const targets: ScopeCoverageTarget[] = [];
        for (const [target, record] of this.coverageGaps) {
            const folder = this.owningWorkspaceFolderForTraversal(target);
            if (!folder) { continue; }
            for (const evidence of [record.file, record.subtree]) {
                if (!evidence || (!candidate && this.isDormantCoverageGap(target, evidence))) { continue; }
                const directory = evidence.targetKind === 'subtree';
                const uri = vscode.Uri.file(target);
                if (this.scopeExplicitlyExcludesDirectory(directory ? target : path.dirname(target), scope) ||
                    !this.configuredScopeMonitorsPath(scope, uri, directory)) { continue; }
                const previouslyMonitored = observationBefore?.wasMonitored(target,directory) ??
                    (previous.kind === 'configured' ? this.configuredScopeMonitorsPath(previous,uri,directory) : undefined);
                // A newly arriving gap is not evidence that this scope action
                // introduced an obligation. Existing uncertainty must overlap an
                // actual scope/request delta; Apply persists its own new owner
                // obligations before commit below.
                const existed = observationBefore?.hadGapTarget(target,evidence.targetKind) === true;
                const exposed = existed && previouslyMonitored === false;
                const withdrawn = existed && !!requested && !this.configuredScopeMonitorsPath(requested, uri, directory);
                if (exposed || withdrawn || (existed && restoring && this.isPendingScopeRecoveryEvidence(evidence)) ||
                    evidence.scopeOperationRevision === scope.scopeRevision) {
                    targets.push({path:target, kind:evidence.targetKind, workspaceRoot:folder.uri.toString()});
                }
            }
        }
        return targets.filter((target, index) => !targets.some((other, otherIndex) => otherIndex !== index &&
            other.workspaceRoot === target.workspaceRoot && other.kind === 'subtree' &&
            this.pathBelongsToRoot(target.path, other.path) && (target.path !== other.path || target.kind !== 'subtree')));
    }

    private scopeCoverageTargetContains(target: ScopeCoverageTarget, filePath: string): boolean {
        const folder = this.owningWorkspaceFolderForTraversal(filePath);
        return folder?.uri.toString() === target.workspaceRoot && (target.kind === 'file'
            ? path.resolve(target.path) === path.resolve(filePath) : this.pathBelongsToRoot(filePath, target.path));
    }

    public getScopeOperationCoverageGaps(targets: readonly ScopeCoverageTarget[]): {
        related: Array<[string, string]>; unrelated: Array<[string, string]>;
    } {
        const related: Array<[string, string]> = [], unrelated: Array<[string, string]> = [];
        for (const gap of this.getCoverageGaps()) {
            (targets.some(target => this.scopeCoverageTargetContains(target, gap[0])) ? related : unrelated).push(gap);
        }
        return {related, unrelated};
    }

    public async retainScopeOperationRecovery(targets: readonly ScopeCoverageTarget[], revision: string): Promise<boolean> {
        if (this.getEffectiveMonitoringScope().scopeRevision !== revision) { return false; }
        this.annotateScopeOperationRecovery(targets,revision);
        return this.flushPendingPersistence();
    }

    private annotateScopeOperationRecovery(
        targets: readonly ScopeCoverageTarget[], revision: string, candidate?: CanonicalMonitoringScope
    ): void {
        if (targets.length === 0) { return; }
        const candidateScope = candidate ? {kind:'configured' as const,...candidate} : undefined;
        const budget = this.createCandidatePersistenceBudget();
        const updates: Array<[string, CoverageGapEvidence]> = [];
        for (const [target, record] of this.coverageGaps) {
            if (!targets.some(region => this.scopeCoverageTargetContains(region, target))) { continue; }
            for (const evidence of [record.file, record.subtree]) {
                if (!evidence || evidence.scopeOperationRevision === revision) { continue; }
                if (candidate) {
                    const directory = evidence.targetKind === 'subtree';
                    if (this.scopeExplicitlyExcludesDirectory(directory ? target : path.dirname(target),candidateScope) ||
                        !this.configuredScopeMonitorsPath(candidate,vscode.Uri.file(target),directory)) { continue; }
                } else if (this.isDormantCoverageGap(target,evidence)) { continue; }
                const next = {...evidence, scopeOperationRevision:revision};
                this.reserveCandidateCoverageGap(target, next, budget);
                updates.push([target, next]);
            }
        }
        for (const [target, evidence] of updates) { this.setCoverageGap(target, evidence, false); }
    }

    public getSubtreeCoverageGaps(): SubtreeCoverageDiagnostic[] {
        const result: SubtreeCoverageDiagnostic[] = [];
        for (const [targetPath, record] of this.coverageGaps) {
            if (!record.subtree || this.isDormantCoverageGap(targetPath, record.subtree)) { continue; }
            result.push({
                targetPath,
                reasonCode: record.subtree.reasonCode,
                reason: this.coverageReasonForDisplay(record.subtree.reason)
            });
        }
        return result.sort((left, right) =>
            left.targetPath.localeCompare(right.targetPath) ||
            left.reasonCode.localeCompare(right.reasonCode) ||
            left.reason.localeCompare(right.reason)
        );
    }

    public getPolicyFingerprint(): string | undefined { return this.ignoreFingerprint; }

    public getCoverageGeneration(): number { return this.coverageGeneration; }

    public getPersistenceIssue(): string | undefined { return this.persistenceIssue; }

    public isRecoveryBlocked(): boolean { return this.recoveryBlocked; }

    public retrySavedSessionRecovery(): Promise<SavedSessionRecoveryRetryResult> {
        const status = this.getMonitoringLifecycleStatus();
        if (!status.recoveryBlocked || status.disposed || status.recoveryRequiresReload || status.recoveryRetryActive ||
            status.baselineTransactionActive || this.archiveRestoreTask || this.coverageRecheckEpoch !== undefined) {
            return Promise.resolve({status:'conflict',reason:status.blocker?.reason ?? 'There is no blocked saved review to retry.'});
        }
        this.savedSessionRetryActive = true;
        this._onDidChangeLifecycleState.fire();
        const epoch = this.sessionEpoch;
        const task = this.queueRecoveryAction(async () => {
            if (!this.isCurrentEpoch(epoch) || !this.recoveryBlocked || this.baselineTransaction || this.archiveRestoreTask) {
                return {status:'conflict' as const,reason:'Saved review recovery changed before retry began. Existing review and storage are preserved.'};
            }
            const restoration = this.restorePersistedState();
            const restoreEpoch = this.sessionEpoch;
            const outcome = await restoration;
            if (!this.isCurrentEpoch(restoreEpoch)) {
                return {status:'conflict' as const,reason:'Saved review recovery was superseded by a recording lifecycle change.'};
            }
            // A successful retry restores review in paused mode. Starting a new
            // baseline still needs the current scope and replacement confirmations.
            if (this.isRecording) { this.stopRecording(); }
            if (outcome === 'blocked' || outcome === 'absent') {
                return {status:outcome,reason:this.persistenceIssue ?? 'No recoverable saved review was found. Preserve extension storage before considering a separate discard.'};
            }
            const pausedEpoch = this.sessionEpoch;
            const saved = await this.flushPendingPersistence();
            if (!this.isCurrentEpoch(pausedEpoch)) { return {status:'conflict' as const,reason:'Recording changed while the restored review was being saved.'}; }
            if (!saved) {
                this.recoveryBlocked = true;
                return {status:'blocked' as const,reason:this.persistenceIssue ?? 'The restored paused review could not be saved.'};
            }
            return {status:outcome,reason:'The saved review was restored in paused mode. Review pending changes and apply the current monitoring request before starting a new recording.'};
        }).finally(() => {
            this.savedSessionRetryActive=false;
            if (this.savedSessionRetryTask === task) { this.savedSessionRetryTask=undefined; }
            this._onDidChangeLifecycleState.fire();
        });
        this.savedSessionRetryTask=task;
        return task;
    }

    public discardRecoveryState(): Promise<boolean> {
        // Refuse an active archive restore before joining its queue.
        if (this.archiveRestoreTask) { return Promise.resolve(false); }
        // In-flight Keep intent writes must settle before an explicit discard;
        // otherwise a late marker could resurrect a session the user discarded.
        return this.queueRecoveryAction(() => this.performDiscardRecoveryState())
            .finally(() => this._onDidChangeLifecycleState.fire());
    }

    private async performDiscardRecoveryState(): Promise<boolean> {
        if (this.archiveRestoreTask) { return false; }
        if (!this.storageUri) {
            this.recoveryBlocked = false;
            this.recoveryRequiresReload = false;
            this.persistenceIssue = undefined;
            return true;
        }
        try {
            for (const name of [this.persistedStateFileName, this.persistedStateTempFileName, this.persistedStateBackupFileName, this.persistenceFailureFileName, this.archiveRestoreIntentFileName, this.keepIntentFileName, this.preKeepFileName]) {
                const uri = this.getPersistedStateUri(name);
                if (uri) { await this.deletePersistedFile(uri); }
            }
            this.recoveryBlocked = false;
            this.recoveryRequiresReload = false;
            this.persistenceFailed = false;
            this.persistenceIssue = undefined;
            return true;
        } catch (error) {
            this.reportPersistenceIssue('Failed to discard the unreadable Code Diff Tracker session.', error);
            return false;
        }
    }

    private clearAutomationSessions(): void {
        [...this.automationSessions.keys()].forEach(sessionId => this.endAutomationSession(sessionId));
    }

    private onWillSaveDocument(event: vscode.TextDocumentWillSaveEvent): void {
        // Save events do not establish authorship. No time window may hide external writes.
    }

    private onDidSaveDocument(doc: vscode.TextDocument): void {
        const uri=doc.uri.scheme==='file' ? vscode.Uri.file(this.canonicalTrackingPath(doc.uri.fsPath)) : doc.uri;
        if (uri.scheme === 'file') { this.pendingSnapshotReads.delete(uri.fsPath); }
        if (this.deferArchiveRestoreEvent(uri, 'change')) { return; }
        if (this.deferMissingDirectoryRetirementEvent(uri, 'change')) { return; }
        if (this.deferCoverageRecheckEvent(uri, 'change')) { return; }
        // A save can follow an independently observed creation before recovery
        // has replayed it. Preserve that proof rather than publishing a new
        // historical Unknown from an intentionally absent in-memory baseline.
        if (this.isRecording && uri.scheme==='file' && this.restoringEpoch===this.sessionEpoch) {
            this.queueRestoreEvent(uri,'change');
            return;
        }
        if (this.isRecording && !this.activeWriteFiles.has(this.canonicalTrackingPath(doc.uri.fsPath))) {
            this.processDocumentChange(doc);
        }
        if (!this.activeWriteFiles.has(this.canonicalTrackingPath(doc.uri.fsPath)) && this.pendingWriteFiles.delete(this.canonicalTrackingPath(doc.uri.fsPath))) {
            if (this.isRecording) { void this.readFileAndUpdate(doc.uri.fsPath, doc.uri); }
        }
    }

    private normalizeAutomationFilePath(value: unknown): string | undefined {
        if (typeof value === 'string' && value.trim().length > 0) {
            return value;
        }

        if (value instanceof vscode.Uri) {
            return value.fsPath;
        }

        if (typeof value === 'object' && value !== null) {
            const candidate = (value as { filePath?: unknown }).filePath;
            if (typeof candidate === 'string' && candidate.trim().length > 0) {
                return candidate;
            }
        }

        return undefined;
    }

    private normalizeAutomationFilePaths(values: unknown[]): string[] {
        const normalized = new Set<string>();
        values.forEach(value => {
            const filePath = this.normalizeAutomationFilePath(value);
            if (filePath) {
                normalized.add(filePath);
            }
        });
        return [...normalized];
    }

    private parseAutomationSessionTarget(target?: unknown): { filePaths: string[]; ttlMs: number; allFiles: boolean } {
        const defaultTtlMs = 30000;

        if (Array.isArray(target)) {
            const filePaths = this.normalizeAutomationFilePaths(target);
            return {
                filePaths,
                ttlMs: defaultTtlMs,
                allFiles: filePaths.length === 0
            };
        }

        const directFilePath = this.normalizeAutomationFilePath(target);
        if (directFilePath) {
            return {
                filePaths: [directFilePath],
                ttlMs: defaultTtlMs,
                allFiles: false
            };
        }

        if (typeof target === 'object' && target !== null) {
            const payload = target as {
                filePath?: unknown;
                filePaths?: unknown;
                ttlMs?: unknown;
                allFiles?: unknown;
            };
            const filePaths = this.normalizeAutomationFilePaths([
                payload.filePath,
                ...(Array.isArray(payload.filePaths) ? payload.filePaths : [])
            ]);
            const ttlMs = typeof payload.ttlMs === 'number' && Number.isFinite(payload.ttlMs)
                ? Math.max(1000, payload.ttlMs)
                : defaultTtlMs;
            const allFiles = payload.allFiles === true || filePaths.length === 0;
            return { filePaths, ttlMs, allFiles };
        }

        return {
            filePaths: [],
            ttlMs: defaultTtlMs,
            allFiles: true
        };
    }

    private incrementAutomationFileRefs(filePaths: string[]): void {
        filePaths.forEach(filePath => {
            this.automationFileRefCounts.set(filePath, (this.automationFileRefCounts.get(filePath) ?? 0) + 1);
        });
    }

    private decrementAutomationFileRefs(filePaths: string[]): void {
        filePaths.forEach(filePath => {
            const next = (this.automationFileRefCounts.get(filePath) ?? 0) - 1;
            if (next > 0) {
                this.automationFileRefCounts.set(filePath, next);
            } else {
                this.automationFileRefCounts.delete(filePath);
            }
        });
    }

    private isAutomationChangeAllowed(filePath: string): boolean {
        return this.automationGlobalRefCount > 0 || this.automationFileRefCounts.has(filePath);
    }

    public beginAutomationSession(target?: unknown): string {
        const { filePaths, ttlMs, allFiles } = this.parseAutomationSessionTarget(target);
        const sessionId = `automation-${Date.now()}-${this.nextAutomationSessionId++}`;

        if (allFiles) {
            this.automationGlobalRefCount++;
        }
        this.incrementAutomationFileRefs(filePaths);

        const timeout = setTimeout(() => {
            this.endAutomationSession(sessionId);
        }, ttlMs);

        this.automationSessions.set(sessionId, {
            id: sessionId,
            filePaths,
            allFiles,
            timeout
        });

        return sessionId;
    }

    public endAutomationSession(target?: unknown): void {
        if (typeof target === 'string' && this.automationSessions.has(target)) {
            const session = this.automationSessions.get(target);
            if (!session) {
                return;
            }

            clearTimeout(session.timeout);
            if (session.allFiles) {
                this.automationGlobalRefCount = Math.max(0, this.automationGlobalRefCount - 1);
            }
            this.decrementAutomationFileRefs(session.filePaths);
            this.automationSessions.delete(target);
            return;
        }

        if (typeof target === 'object' && target !== null) {
            const sessionId = (target as { sessionId?: unknown }).sessionId;
            if (typeof sessionId === 'string') {
                this.endAutomationSession(sessionId);
                return;
            }
        }

        if (target === undefined) {
            const sessionIds = [...this.automationSessions.keys()];
            sessionIds.forEach(sessionId => this.endAutomationSession(sessionId));
            return;
        }

        const { filePaths, allFiles } = this.parseAutomationSessionTarget(target);
        const sessionIds = [...this.automationSessions.keys()];

        sessionIds.forEach(sessionId => {
            const session = this.automationSessions.get(sessionId);
            if (!session) {
                return;
            }

            const matchesAllFiles = allFiles && session.allFiles;
            const matchesFiles =
                filePaths.length > 0 &&
                filePaths.every(filePath => session.filePaths.includes(filePath));

            if (matchesAllFiles || matchesFiles) {
                this.endAutomationSession(sessionId);
            }
        });
    }

    private refreshIgnoreMatchersAfterLivePolicyChange(): void {
        const epoch = this.sessionEpoch;
        void this.refreshIgnoreMatchers().catch(error => {
            // Invalidation means this refresh no longer owns policy publication
            // (for example, an enclosing scope transaction was superseded).
            // That path must roll back through its own transaction, not pause an
            // otherwise-valid committed recording session.
            if (error instanceof IgnoreDiscoveryError && error.limit === 'invalidated') {
                return;
            }
            // A stopped session will revalidate policy before the next Start.
            // Whole Workspace does not use ordinary ignore policy for membership.
            if (!this.isCurrentEpoch(epoch) || !this.isRecording ||
                !this.ordinaryIgnorePolicyAffectsCoverage()) {
                return;
            }
            void this.pauseRecordingForUnpersistableCoverage(
                'Monitoring policy refresh could not complete within bounded preparation; recording is paused until the baseline is rebuilt.',
                error
            );
        });
    }

    private async refreshIgnoreMatchers(identityEvidence?: PathIdentityWorkBudget): Promise<void> {
        let latest = this.loadIgnoreMatchers(++this.ignoreRefreshVersion, identityEvidence);
        this.ignoreRefreshPromise = latest;
        while (true) {
            try {
                await latest;
            } catch (error) {
                // A superseded bounded refresh must not fail a caller after a
                // newer policy refresh has become authoritative.
                if (latest !== this.ignoreRefreshPromise) {
                    latest = this.ignoreRefreshPromise;
                    continue;
                }
                throw error;
            }
            if (latest === this.ignoreRefreshPromise) { return; }
            latest = this.ignoreRefreshPromise;
        }
    }

    private async loadIgnoreMatchers(
        version: number,
        identityEvidence?: PathIdentityWorkBudget
    ): Promise<void> {
        const epoch = this.sessionEpoch;
        const matchers = new Map<string, Ignore>();
        const transaction = this.baselineTransaction;
        const preparationGuard=transaction?.preparationValid ?? transaction?.valid;
        const discoveryBudget = this.effectiveMonitoringScope.kind === 'configured'
            ? this.createIgnoreDiscoveryBudget(() => this.isCurrentEpoch(epoch) &&
                version === this.ignoreRefreshVersion && this.baselineTransaction === transaction &&
                (!preparationGuard || preparationGuard()), identityEvidence)
            : undefined;
        // Matching semantics are part of scan provenance: older implementations
        // may have excluded a different set even with identical rule text.
        const evidence: string[] = ['ignore-semantics-v2'];
        const previousMatchers = this.ignoreMatchers;
        const currentRootUris = new Set(this.getSupportedWorkspaceFolders().map(folder => folder.uri.toString()));
        const nextLegacyPolicy = this.effectiveMonitoringScope.kind === 'legacyV3'
            ? new Map([...this.committedLegacyWatchExcludeByRoot]
                .filter(([rootUri]) => currentRootUris.has(rootUri))
                .map(([rootUri, patterns]) => [rootUri, [...patterns]] as [string, string[]]))
            : new Map<string, string[]>();
        for (const folder of this.getSupportedWorkspaceFolders()) {
            let matcher: Ignore;
            try {
                matcher = await this.buildIgnoreMatcher(folder, evidence, nextLegacyPolicy,
                    undefined, true, discoveryBudget);
            } catch (error) {
                if (!this.isCurrentEpoch(epoch) || version !== this.ignoreRefreshVersion) { return; }
                throw error;
            }
            if (!this.isCurrentEpoch(epoch) || version !== this.ignoreRefreshVersion) { return; }
            matchers.set(folder.uri.fsPath, matcher);
        }
        if (!this.isCurrentEpoch(epoch) || version !== this.ignoreRefreshVersion) { return; }
        if (transaction?.preparationValid && !transaction.valid?.()) {
            throw new IgnoreDiscoveryError('invalidated','Affected review or scope context changed before candidate ignore policy publication.');
        }
        const legacyPolicyChanged = !this.sameLegacyWatchExcludePolicy(
            this.committedLegacyWatchExcludeByRoot,
            nextLegacyPolicy
        );
        this.committedLegacyWatchExcludeByRoot = nextLegacyPolicy;
        if (legacyPolicyChanged) { this.schedulePersistState(); }
        const fingerprint = createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
        const changed = fingerprint !== this.ignoreFingerprint;
        if (changed) { this.ignorePolicyRevision++; }
        this.ignoreFingerprint = fingerprint;
        if (this.scanCoverage && this.scanCoverage !== fingerprint) {
            this.scanCoverage = undefined;
            this.schedulePersistState();
        }
        this.ignoreMatchers = matchers;
        this.publishedIgnoreVersion = version;
        this.ignoreResultCache.clear();
        if (changed && !this.baselineTransaction && this.restoringEpoch === undefined && this.coverageGaps.size > 0) {
            this.emitTrackChangesEvent({fullRefresh:true});
        }
        this.pruneIgnoredImportedDirectoryWatchers();
        await this.resumeImportedDirectoryWatchers(epoch, version);
        if (!this.isCurrentEpoch(epoch) || version !== this.ignoreRefreshVersion) { return; }
        // Ordinary policy refreshes update future capture/action validation,
        // but cannot discard or rewrite a stopped session's frozen review.
        // Explicit scope Apply classifies retained/discarded reviews itself.
        if (this.isRecording || this.archiveRestoreTask) { this.pruneIgnoredTrackedChanges(); }
        // Identity can recover without any rule text/fingerprint changing.
        // Reconcile only already-retained review resources, never discover new
        // paths or bypass pending explicit exclusions and hard boundaries.
        if (this.isRecording && !this.baselineTransaction && this.restoringEpoch === undefined &&
            !this.baselineBuilding && this.snapshotInitialized) {
            for (const change of [...this.trackedChanges.values()]) {
                if (change.unavailableReason !== this.rootIdentityUnavailableReason) { continue; }
                const uri = vscode.Uri.file(change.filePath);
                if (this.isPathIgnored(uri)) { continue; }
                await this.readFileAndUpdate(change.filePath, uri);
                if (!this.isCurrentEpoch(epoch) || version !== this.ignoreRefreshVersion) { return; }
            }
        }
        // A scope/baseline transaction owns discovery and durable publication.
        // Recursive restore discovery here can await the enclosing transaction's
        // persistence barrier and deadlock Apply before its capture phase.
        if (this.baselineTransaction || !this.isRecording || (!changed && this.pendingImportedDirectoryReconciliation.size === 0) || previousMatchers.size === 0 ||
            this.restoringEpoch !== undefined || this.baselineBuilding || !this.snapshotInitialized) { return; }
        if (changed) { this.reconcileCacheBaselines(false); }
        const restored = [...this.pendingImportedDirectoryReconciliation];
        const restoredMarkers = new Set(restored.filter(directory =>
            this.isImportedDirectoryCoverageGap(this.coverageGaps.get(path.resolve(directory)))
        ));
        try {
            // A same-fingerprint retry must reconcile the gap too. Retain this
            // obligation if discovery fails, even though OS watches now exist.
            await this.discoverRestoredFiles(epoch);
            for (const filePath of [...this.fileSnapshots.keys(), ...this.unresolvedBaselineFiles.keys(), ...this.opaqueBaselineFiles.keys(), ...this.largeFileReminders.keys()]) {
                if (!this.isCurrentEpoch(epoch) || version !== this.ignoreRefreshVersion) { return; }
                if (restoredMarkers.has(filePath)) { continue; }
                const uri = vscode.Uri.file(filePath);
                if (!this.isPathIgnored(uri)) { await this.readFileAndUpdate(filePath, uri); }
            }
        } catch (error) {
            if (!this.isCurrentEpoch(epoch) || version !== this.ignoreRefreshVersion) { return; }
            for (const directory of restored) {
                if (!this.isCurrentEpoch(epoch) || version !== this.ignoreRefreshVersion) { return; }
                const entry = this.importedDirectoryWatchers.get(directory);
                await this.markCreatedDirectoryUnavailable(directory, 'Restored directory coverage could not be reconciled; refresh or rebuild after resolving the scan failure', !entry?.provenAbsent, epoch, version);
            }
            if (this.isCurrentEpoch(epoch) && version === this.ignoreRefreshVersion) { throw error; }
            return;
        }
        if (!this.isCurrentEpoch(epoch) || version !== this.ignoreRefreshVersion) { return; }
        this.reconcileImportedDirectoryCoverageAfterSuccessfulScan(epoch, restored);
    }

    private getDefaultExcludePatterns(): string[] {
        return [
            '**/.git/**',
            '**/node_modules/**',
            '**/out/**',
            '**/dist/**',
            '**/build/**',
            '**/coverage/**',
            '**/tmp/**'
        ];
    }

    private async findScopeFilesUnderDirectory(
        rootPath: string,
        wholeWorkspacePreparationBudget?: { remainingEntries: number },
        wholeWorkspaceCapacityGuard?: CandidateCapacityGuard,
        traversalOptions: {
            seedOverlappingWorkspaceRoots?: boolean;
            respectPendingScope?: boolean;
            skipTraversalPath?: (targetPath: string) => boolean;
            identityBudget?: PathIdentityWorkBudget;
        } = {}
    ): Promise<vscode.Uri[]> {
        const candidates = new Map<string, vscode.Uri>();
        const normalizedRootPath = path.resolve(rootPath);
        const workspaceRoot = this.getSupportedWorkspaceFolders()
            .find(folder => path.resolve(folder.uri.fsPath) === normalizedRootPath);
        const patternBase: vscode.WorkspaceFolder | string = workspaceRoot ?? rootPath;
        const add = (uris: readonly vscode.Uri[]): void => {
            for (const uri of uris) {
                if (uri.scheme !== 'file' || !this.pathBelongsToRoot(uri.fsPath, rootPath)) { continue; }
                const folder = vscode.workspace.getWorkspaceFolder(uri);
                if (!folder || folder.uri.scheme !== 'file') { continue; }
                const relative = this.toPosixPath(path.relative(folder.uri.fsPath, uri.fsPath));
                const identity = this.workspaceRootIdentityForFolder(folder);
                if (typeof identity.caseSensitive !== 'boolean') { continue; }
                if (!isHardUnmonitorableRelativePath(relative, identity)) { const canonical = this.canonicalTrackingPath(uri.fsPath); candidates.set(canonical, vscode.Uri.file(canonical)); }
            }
        };

        const wholeWorkspaceDiscovery = this.effectiveMonitoringScope.kind === 'configured' &&
            this.effectiveMonitoringScope.mode === 'wholeWorkspace';
        if (wholeWorkspaceDiscovery) {
            // VS Code findFiles/search indexing can lag resources created while
            // recording is stopped and can inherit host search exclusions. Whole
            // Workspace rebuilds therefore use the same direct filesystem scope
            // enumeration as transactional expansion preparation.
            const localCapacityGuard = wholeWorkspaceCapacityGuard ?? (() => {
                const durableResourcePaths = new Set([
                    ...this.fileSnapshots.keys(),
                    ...this.unresolvedBaselineFiles.keys(),
                    ...this.opaqueBaselineFiles.keys(), ...this.largeFileReminders.keys()
                ]);
                return {
                    remaining: this.remainingCandidatePersistenceSlots(),
                    exemptPaths: new Set([
                        ...durableResourcePaths,
                        ...this.trackedChanges.keys()
                    ]),
                    countedCandidates: new Set<string>()
                } satisfies CandidateCapacityGuard;
            })();
            const files = await this.enumerateConfiguredCandidateFiles(
                this.effectiveMonitoringScope as CanonicalMonitoringScope,
                this.sessionEpoch,
                rootPath,
                localCapacityGuard,
                wholeWorkspacePreparationBudget ?? { remainingEntries: this.maxScopePreflightEntries },
                undefined,
                traversalOptions
            );
            add(files.map(filePath => vscode.Uri.file(filePath)));
            return [...candidates.values()];
        } else {
            add(await vscode.workspace.findFiles(
                new vscode.RelativePattern(patternBase, '**/*'),
                new vscode.RelativePattern(patternBase,
                    '**/{node_modules,.git,out,dist,build,coverage,tmp,.difftracker-restore-*}/**')
            ));
        }

        if (this.effectiveMonitoringScope.kind === 'configured') {
            const foldersByName = new Map(this.getSupportedWorkspaceFolders().map(folder => [folder.name, folder] as const));
            for (const rule of this.effectiveMonitoringScope.includes) {
                const folders = rule.scope === 'folder'
                    ? [foldersByName.get(rule.folder ?? '')].filter((value): value is vscode.WorkspaceFolder => !!value)
                    : this.getSupportedWorkspaceFolders();
                for (const folder of folders) {
                    const target = this.canonicalTrackingPath(path.join(folder.uri.fsPath, ...rule.path.split('/')));
                    const rootInsideTarget = this.pathBelongsToRoot(rootPath, target);
                    const targetInsideRoot = this.pathBelongsToRoot(target, rootPath);
                    if (!rootInsideTarget && !targetInsideRoot) { continue; }
                    const scanRoot = rootInsideTarget ? rootPath : target;
                    let stat: fs.Stats | undefined;
                    try { stat = fs.lstatSync(scanRoot); }
                    catch (error) { if (!this.isFileNotFound(error)) { throw error; } }
                    if (!stat) { continue; }
                    if (stat.isSymbolicLink()) { continue; }
                    if (stat.isFile()) {
                        add([vscode.Uri.file(scanRoot)]);
                        continue;
                    }
                    if (!stat.isDirectory()) { continue; }
                    add(await vscode.workspace.findFiles(
                        new vscode.RelativePattern(scanRoot, '**/*'),
                        new vscode.RelativePattern(scanRoot, '**/{.git,.difftracker-restore-*}/**')
                    ));
                }
            }
        }
        return [...candidates.values()];
    }

    private getVsCodeWatcherExcludePatterns(resource: vscode.Uri): string[] {
        const config = vscode.workspace.getConfiguration(undefined, resource);
        const raw = config.get<Record<string, boolean>>('files.watcherExclude', {});
        return Object.entries(raw)
            .filter(([, enabled]) => enabled)
            .map(([pattern]) => pattern);
    }

    private readonly maxWatcherExcludeVariants = 256;

    private expandSimpleBraceGlob(pattern: string, limit = this.maxWatcherExcludeVariants): string[] | undefined {
        const completed: string[] = [];
        const pending = [pattern];
        while (pending.length > 0) {
            const current = pending.pop()!;
            const match = current.match(/\{([^{}]+)\}/);
            if (!match) {
                if (completed.length >= limit) { return undefined; }
                completed.push(current);
                continue;
            }
            // Glob alternatives are literal text: whitespace and empty branches
            // affect the watched resource set and must not be normalized away.
            const alternatives = match[1].split(',');
            if (alternatives.length === 0) {
                if (completed.length >= limit) { return undefined; }
                completed.push(current);
                continue;
            }
            // Every pending branch produces at least one completed variant.
            // Refuse the Cartesian product before it can exceed the retained cap.
            if (completed.length + pending.length + alternatives.length > limit) {
                return undefined;
            }
            for (const value of alternatives) {
                pending.push(
                    current.slice(0, match.index!) + value + current.slice(match.index! + match[0].length)
                );
            }
        }
        return completed;
    }

    private getExpandedVsCodeWatcherExcludePatterns(resource: vscode.Uri): string[] | undefined {
        const expanded: string[] = [];
        for (const pattern of this.getVsCodeWatcherExcludePatterns(resource)) {
            const variants = this.expandSimpleBraceGlob(
                pattern,
                this.maxWatcherExcludeVariants - expanded.length
            );
            if (!variants) { return undefined; }
            expanded.push(...variants);
            if (expanded.length > this.maxWatcherExcludeVariants) { return undefined; }
        }
        return expanded;
    }

    private watcherPatternOnlyTargetsHardBoundary(
        pattern: string,
        identity: WorkspaceRootIdentity,
        identityBudget?: PathIdentityWorkBudget
    ): boolean {
        const segments = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
            .split('/').filter(Boolean);
        return segments.some((segment, index) => {
            // Only ancestor segments are known directories. A leaf with the
            // restore prefix can still be an ordinary, monitorable file.
            const directory = index < segments.length - 1;
            if (isHardUnmonitorableRelativePath(segment, true, directory)) { return true; }
            if (!isHardUnmonitorableRelativePath(segment, false, directory)) { return false; }
            if (typeof identity.caseSensitive !== 'boolean') { return false; }

            const parents = segments.slice(0, index);
            // A root's case flag cannot prove lookup semantics under every
            // wildcard-selected parent (a child may be a sensitive directory or
            // mount). Keep that unproved blind spot for supplemental coverage.
            if (parents.some(part => /[*?\[\]{}]/.test(part))) { return false; }
            try {
                const root = new URL(identity.uri);
                if (root.protocol !== 'file:') { return false; }
                const rootPath = fileURLToPath(root);
                const parentIdentity = resolveRelativePathIdentity(
                    rootPath,
                    parents.join('/'),
                    identity.caseSensitive,
                    identityBudget
                );
                if (parentIdentity.unavailable || parentIdentity.verifiedPrefixLength !== parents.length) {
                    return false;
                }
                if (!/[*?\[\]{}]/.test(segment)) {
                    const prefix = [...parents, segment].join('/');
                    const target = resolveRelativePathIdentity(
                        rootPath,
                        prefix,
                        identity.caseSensitive,
                        identityBudget
                    );
                    if (!target.unavailable && target.verifiedPrefixLength === parents.length + 1) {
                        return isHardUnmonitorableRelativePath(prefix, identity, directory, identityBudget);
                    }
                }
                // For a missing name or restore-prefix glob, prove ASCII case
                // behavior at this exact existing parent. Never infer it from
                // the root flag or Unicode string folding.
                const parent = path.join(rootPath, ...parentIdentity.resolvedRelativePath.split('/').filter(Boolean));
                return cachedExclusionDirectoryCaseSensitivity(parent, identityBudget) === false;
            } catch {
                return false;
            }
        });
    }

    private watcherGlobSegmentMatches(patternSegment: string, value: string, caseSensitive: boolean): boolean {
        let source = '^';
        for (let index = 0; index < patternSegment.length; index++) {
            const char = patternSegment[index];
            if (char === '*') {
                source += '.*';
            } else if (char === '?') {
                source += '.';
            } else if (char === '[') {
                const close = patternSegment.indexOf(']', index + 1);
                if (close > index + 1) {
                    // One-character wildcard is conservative for intersection
                    // proof and avoids trusting arbitrary character-class syntax.
                    source += '.';
                    index = close;
                } else {
                    source += '\\[';
                }
            } else {
                source += '\\^$.*+?(){}|[]'.includes(char) ? `\\${char}` : char;
            }
        }
        try {
            return new RegExp(source + '$', caseSensitive ? '' : 'i').test(value);
        } catch {
            return true;
        }
    }

    private watcherTargetParentCaseSensitivity(
        identity: WorkspaceRootIdentity,
        targetSegments: readonly string[],
        targetIndex: number,
        identityBudget?: PathIdentityWorkBudget
    ): boolean | undefined {
        if (targetIndex === 0) { return identity.caseSensitive; }
        try {
            const root = new URL(identity.uri);
            if (root.protocol !== 'file:') { return undefined; }
            return cachedExclusionDirectoryCaseSensitivity(
                path.join(fileURLToPath(root), ...targetSegments.slice(0, targetIndex)),
                identityBudget
            );
        } catch {
            return undefined;
        }
    }

    private watcherPatternMatchesPath(
        pattern: string,
        relativePath: string,
        identity: WorkspaceRootIdentity,
        identityBudget?: PathIdentityWorkBudget
    ): boolean {
        const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/$/, '');
        const target = relativePath.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/$/, '');
        const patternSegments = normalized.split('/').filter(Boolean);
        const targetSegments = target.split('/').filter(Boolean);
        if (patternSegments.length === 0) { return false; }

        const memo = new Map<string, boolean>();
        const visit = (patternIndex: number, targetIndex: number): boolean => {
            const key = `${patternIndex}:${targetIndex}`;
            const cached = memo.get(key);
            if (cached !== undefined) { return cached; }

            let result: boolean;
            if (patternIndex === patternSegments.length) {
                result = targetIndex === targetSegments.length;
            } else if (patternSegments[patternIndex] === '**') {
                result = patternIndex === patternSegments.length - 1
                    ? targetIndex < targetSegments.length
                    : visit(patternIndex + 1, targetIndex) ||
                        (targetIndex < targetSegments.length && visit(patternIndex, targetIndex + 1));
            } else if (targetIndex === targetSegments.length) {
                result = false;
            } else {
                const parentSensitive = this.watcherTargetParentCaseSensitivity(
                    identity, targetSegments, targetIndex, identityBudget
                );
                // Unknown parent semantics cannot prove disjointness. Case-
                // insensitive matching is the conservative superset.
                result = this.watcherGlobSegmentMatches(
                    patternSegments[patternIndex],
                    targetSegments[targetIndex],
                    parentSensitive === true
                ) && visit(patternIndex + 1, targetIndex + 1);
            }
            memo.set(key, result);
            return result;
        };
        return visit(0, 0);
    }

    private watcherPatternMayMatchWithinInclude(
        pattern: string,
        includePath: string,
        identity: WorkspaceRootIdentity,
        identityBudget?: PathIdentityWorkBudget
    ): boolean {
        const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/$/, '');
        const include = includePath.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/$/, '');
        const patternSegments = normalized.split('/').filter(Boolean);
        const includeSegments = include.split('/').filter(Boolean);
        if (patternSegments.length === 0) { return false; }

        const memo = new Map<string, boolean>();
        const visit = (patternIndex: number, includeIndex: number): boolean => {
            const key = `${patternIndex}:${includeIndex}`;
            const cached = memo.get(key);
            if (cached !== undefined) { return cached; }

            let result: boolean;
            if (includeIndex === includeSegments.length) {
                // The fixed include prefix is consumed. Any remaining valid glob
                // can choose a descendant witness, so disjointness is unproven.
                result = true;
            } else if (patternIndex === patternSegments.length) {
                result = false;
            } else if (patternSegments[patternIndex] === '**') {
                result = visit(patternIndex + 1, includeIndex) || visit(patternIndex, includeIndex + 1);
            } else {
                const parentSensitive = this.watcherTargetParentCaseSensitivity(
                    identity, includeSegments, includeIndex, identityBudget
                );
                result = this.watcherGlobSegmentMatches(
                    patternSegments[patternIndex],
                    includeSegments[includeIndex],
                    parentSensitive === true
                ) && visit(patternIndex + 1, includeIndex + 1);
            }
            memo.set(key, result);
            return result;
        };
        return visit(0, 0);
    }

    private watcherPatternIntersectsConfiguredInclude(
        scope: CanonicalMonitoringScope,
        rule: { scope: 'all' | 'folder'; folder?: string; path: string },
        folder: vscode.WorkspaceFolder,
        identity: WorkspaceRootIdentity,
        pattern: string,
        identityBudget: PathIdentityWorkBudget
    ): boolean {
        const rel = rule.path.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/$/, '');
        const directDisposition = evaluateConfiguredScope(
            scope, identity, rel, false, false, identityBudget
        );
        if (directDisposition.source === 'explicitExclude') { return false; }
        const descendantsExplicitlyExcluded =
            configuredScopeExplicitlyExcludesSubtree(scope, identity, rel, identityBudget);
        if (identityBudget.exhausted) { return true; }
        if (this.watcherPatternMatchesPath(pattern, rel, identity, identityBudget)) { return true; }
        const includeSegments = rel.split('/').filter(Boolean);
        const includeAncestors = includeSegments.slice(0, -1)
            .map((_segment, index) => includeSegments.slice(0, index + 1).join('/'));
        if (includeAncestors.some(ancestor =>
            this.watcherPatternMatchesPath(pattern, ancestor, identity, identityBudget))) {
            return true;
        }
        if (descendantsExplicitlyExcluded) { return false; }

        let mayHaveDescendants = true;
        try {
            mayHaveDescendants = !fs.lstatSync(path.join(folder.uri.fsPath, ...rel.split('/'))).isFile();
        } catch (error) {
            if (!this.isFileNotFound(error)) { return true; }
        }
        if (!mayHaveDescendants) { return false; }
        const matcher = ignore({ ignorecase: !identity.caseSensitive }).add(pattern);
        return matcher.ignores(`${rel}/__difftracker_probe__`) ||
            matcher.ignores(`${rel}/__difftracker_probe__/file.txt`) ||
            this.watcherPatternMayMatchWithinInclude(pattern, rel, identity, identityBudget);
    }

    private canPlanMissingSupplementalTarget(target: string): boolean {
        return (this.supplementalCoverageRoots.has(target) || this.importedCoverageObligations.has(target) ||
            this.hasHistoricalDirectoryProvenance(target)) && !this.validateResourceTarget(target);
    }

    private supplementalTargetForWatcherPattern(
        folder: vscode.WorkspaceFolder,
        pattern: string
    ): string | undefined {
        const segments = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/$/, '')
            .split('/').filter(Boolean);
        const literalPrefix: string[] = [];
        for (const segment of segments) {
            if (segment === '**' || /[*?\[\]{}]/.test(segment)) { break; }
            literalPrefix.push(segment);
        }
        // A new request needs a concrete existing blind subtree. A historical
        // missing requirement may instead prove a bounded reconstruction owner.
        if (literalPrefix.length === 0) { return undefined; }
        const target = path.join(folder.uri.fsPath, ...literalPrefix);
        try { return fs.lstatSync(target).isDirectory() ? path.resolve(target) : undefined; }
        catch (error) { return this.isFileNotFound(error) && this.canPlanMissingSupplementalTarget(target) ? path.resolve(target) : undefined; }
    }

    private supplementalTargetForConfiguredInclude(
        folder: vscode.WorkspaceFolder,
        includePath: string
    ): string | undefined {
        const included = path.resolve(folder.uri.fsPath, ...includePath.split('/'));
        try {
            // A directory include supplies its own bounded subtree. A file
            // include does not authorize promoting its parent/siblings here.
            return fs.lstatSync(included).isDirectory() && !this.validateResourceTarget(included)
                ? included : undefined;
        } catch (error) { return this.isFileNotFound(error) && this.canPlanMissingSupplementalTarget(included) ? included : undefined; }
    }

    private configuredSupplementalCoveragePlan(
        scope: CanonicalMonitoringScope,
        providedIdentityBudget?: PathIdentityWorkBudget,
        newBaseline = false
    ): SupplementalCoveragePlan {
        const identityBudget = providedIdentityBudget ?? { remainingEntries: this.maxPathIdentityPreparationEntries };
        const targets: string[] = [];
        const folders = this.getSupportedWorkspaceFolders();
        const foldersByName = new Map(folders.map(folder => [folder.name, folder] as const));

        const addPattern = (
            folder: vscode.WorkspaceFolder,
            identity: WorkspaceRootIdentity,
            pattern: string,
            context: string,
            includePath?: string
        ): string | undefined => {
            if (identityBudget.exhausted) { return `${folder.name}:path-identity preparation budget exceeded`; }
            let target = this.supplementalTargetForWatcherPattern(folder, pattern);
            if (includePath !== undefined) {
                const included = this.supplementalTargetForConfiguredInclude(folder, includePath);
                // Rules coverage stays within its directory include. A missing
                // historical include guards only its reconstruction chain;
                // files and new absent includes cannot borrow a parent witness.
                target = included && target && this.pathBelongsToRoot(target, included) ? target : included;
            }
            if (!target) {
                return `${context}:unsupported files.watcherExclude supplemental pattern (${pattern}); narrow the monitored scope or use a concrete existing blind subtree`;
            }
            targets.push(target);
            return undefined;
        };

        if (scope.mode === 'rules') {
            for (const rule of scope.includes) {
                const ruleFolders = rule.scope === 'folder'
                    ? [foldersByName.get(rule.folder ?? '')].filter((value): value is vscode.WorkspaceFolder => !!value)
                    : folders;
                for (const folder of ruleFolders) {
                    const identity = this.workspaceRootIdentityForFolder(folder);
                    if (typeof identity.caseSensitive !== 'boolean') {
                        return { targets: [], issue: `${folder.name}:unverified-path-identity` };
                    }
                    // Include identity work shares Apply's traversal allowance
                    // even when no watcher exclusion intersects the request.
                    const direct = evaluateConfiguredScope(
                        scope, identity, rule.path, false, false, identityBudget
                    );
                    configuredScopeExplicitlyExcludesSubtree(scope, identity, rule.path, identityBudget);
                    if (identityBudget.exhausted) {
                        return { targets: [], issue: `${folder.name}:path-identity preparation budget exceeded` };
                    }
                    if (direct.source === 'explicitExclude') { continue; }
                    const expanded = this.getExpandedVsCodeWatcherExcludePatterns(folder.uri);
                    if (!expanded) {
                        return { targets: [], issue: `${folder.name}:${rule.path}:files.watcherExclude expansion exceeds safe bound` };
                    }
                    for (const pattern of expanded) {
                        if (this.watcherPatternOnlyTargetsHardBoundary(pattern, identity, identityBudget)) { continue; }
                        if (!this.watcherPatternIntersectsConfiguredInclude(
                            scope, rule, folder, identity, pattern, identityBudget
                        )) { continue; }
                        if (identityBudget.exhausted) {
                            return { targets: [], issue: `${folder.name}:path-identity preparation budget exceeded` };
                        }
                        const issue = addPattern(folder, identity, pattern, `${folder.name}:${rule.path}`, rule.path);
                        if (issue) { return { targets: [], issue }; }
                    }
                }
            }
        } else {
            for (const folder of folders) {
                const identity = this.workspaceRootIdentityForFolder(folder);
                if (typeof identity.caseSensitive !== 'boolean') {
                    return { targets: [], issue: `${folder.name}:unverified-path-identity` };
                }
                const expanded = this.getExpandedVsCodeWatcherExcludePatterns(folder.uri);
                if (!expanded) {
                    return { targets: [], issue: `${folder.name}:files.watcherExclude expansion exceeds safe bound` };
                }
                for (const pattern of expanded) {
                    if (this.watcherPatternOnlyTargetsHardBoundary(pattern, identity, identityBudget) ||
                        this.watcherPatternCoveredByExplicitScopeExclusion(scope, identity, pattern, identityBudget)) {
                        continue;
                    }
                    if (identityBudget.exhausted) {
                        return { targets: [], issue: `${folder.name}:path-identity preparation budget exceeded` };
                    }
                    const issue = addPattern(folder, identity, pattern, `${folder.name}:Whole Workspace`);
                    if (issue) { return { targets: [], issue }; }
                }
            }
        }
        const importedTargets = this.importedCoverageTargets({ kind: 'configured', ...scope }, identityBudget, newBaseline);
        if (identityBudget.exhausted) {
            return { targets: [], issue: 'imported coverage path-identity preparation budget exceeded' };
        }
        return { targets: this.normalizeSupplementalTargets([...targets, ...importedTargets]), importedTargets };
    }

    private watcherPatternCoveredByExplicitScopeExclusion(
        scope: CanonicalMonitoringScope,
        identity: WorkspaceRootIdentity,
        pattern: string,
        identityBudget?: PathIdentityWorkBudget
    ): boolean {
        const normalized = pattern.replace(/\\/g, '/')
            .replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/$/, '');

        // A universal configured exclusion is sufficient regardless of whether
        // the host watcher blind spot has any literal prefix.
        if (configuredScopeExplicitlyExcludesSubtree(scope, identity, '', identityBudget)) {
            return true;
        }

        // Wildcard-prefixed watcher patterns cannot be reduced to a literal
        // subtree witness. An identical supported structured exclusion is still
        // a direct proof: both sides use the same segment/globstar vocabulary,
        // and explicit exclusions have higher precedence than Whole Workspace.
        // Do not equate directory-only structured rules (trailing slash) with
        // watcher patterns, whose coverage helper strips that marker.
        const comparable = (value: string): string =>
            value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/$/, '');
        // Only identical glob syntax is a global coverage proof. Neither
        // Unicode nor ASCII folding proves that every literal component resolves
        // equivalently beneath wildcard-selected parents. Non-identical patterns
        // fall through to the concrete filesystem-aware subtree proof below.
        const watcherKey = normalized;
        const identicalExplicitExclusion = scope.excludes.some(rule => {
            if (rule.scope === 'folder' && rule.folder !== identity.name) { return false; }
            if (rule.pattern.endsWith('/')) { return false; }
            const ruleKey = comparable(rule.pattern);
            return ruleKey === watcherKey;
        });
        if (identicalExplicitExclusion) {
            return true;
        }

        const segments = normalized.split('/').filter(Boolean);
        const literalPrefix: string[] = [];
        for (const segment of segments) {
            if (segment === '**' || /[*?\[\]{}]/.test(segment)) { break; }
            literalPrefix.push(segment);
        }
        if (literalPrefix.length === 0) { return false; }
        const prefix = literalPrefix.join('/');
        if (!configuredScopeExplicitlyExcludesSubtree(scope, identity, prefix, identityBudget)) {
            return false;
        }
        if (literalPrefix.length === segments.length) {
            const directTarget = evaluateConfiguredScope(
                scope, identity, prefix, false, false, identityBudget
            );
            if (directTarget.source !== 'explicitExclude') {
                return false;
            }
        }
        return true;
    }

    private configuredScopeNeedsSupplementalCoverage(
        scope: CanonicalMonitoringScope,
        providedIdentityBudget?: PathIdentityWorkBudget
    ): string | undefined {
        return this.configuredSupplementalCoveragePlan(scope, providedIdentityBudget).issue;
    }

    private invalidateConfiguredScopeForWatcherCoverage(): void {
        const committedScope = this.getEffectiveMonitoringScope();
        if (committedScope.kind !== 'configured') { return; }
        const plan = this.configuredSupplementalCoveragePlan(committedScope);
        const desired = this.normalizeSupplementalTargets(plan.targets);
        if (!plan.issue && desired.every(root => this.supplementalTargetActive(root, this.sessionEpoch))) {
            // Coverage only stayed the same or improved. Extra direct watchers can
            // be released without pausing recording.
            // Removing a watcher exclusion restores future host observation,
            // but cannot prove what changed during an earlier coverage gap.
            // Preserve that obligation until a full restore/rebuild verifies it.
            this.commitSupplementalCoverageTargets(desired);
            this.schedulePersistState();
            return;
        }

        const issue = plan.issue ?? 'watcher policy introduced supplemental coverage that is not active in the current generation';
        for (const root of desired) {
            if (!this.supplementalTargetActive(root, this.sessionEpoch)) {
                this.setUnprovenDirectoryCoverageGap(
                    root,
                    'supplemental-watcher-policy-change-gap',
                    'files.watcherExclude changed while recording; supplemental coverage must be rebuilt before this subtree is trusted.'
                );
            }
        }
        const alreadyPaused = !this.isRecording && this.baselineBuilding && !this.snapshotInitialized;
        if (this.isRecording) {
            this.stopRecording();
        } else {
            this.disposeFileWatchers();
        }
        this.snapshotInitialized = false;
        this.baselineBuilding = true;
        this.scanCoverage = undefined;
        this.schedulePersistState();
        this._onDidChangeBaselineState.fire('building');
        this.emitTrackChangesEvent({ fullRefresh: true, baselineChanged: true });

        if (!alreadyPaused) {
            this.notifyMonitoringIssue(`Code Diff Tracker: Watcher coverage changed at ${issue}. Review is paused; rebuild the baseline to establish the new supplemental coverage.`);
        }
    }

    private getVsCodeExcludePatterns(resource: vscode.Uri): string[] {
        const config = vscode.workspace.getConfiguration(undefined, resource);
        const watcherExclude = config.get<Record<string, boolean>>('files.watcherExclude', {});
        const searchExclude = config.get<Record<string, boolean>>('search.exclude', {});
        const filesExclude = config.get<Record<string, boolean>>('files.exclude', {});
        const patterns = new Set<string>();

        const addPatterns = (obj: Record<string, boolean>) => {
            Object.entries(obj).forEach(([pattern, enabled]) => {
                if (enabled) {
                    patterns.add(pattern);
                }
            });
        };

        addPatterns(watcherExclude);
        addPatterns(searchExclude);
        addPatterns(filesExclude);

        return Array.from(patterns);
    }

    private getLegacyGlobalWatchExcludePatterns(): string[] {
        const config = vscode.workspace.getConfiguration('diffTracker');
        const inspected = typeof config.inspect === 'function'
            ? config.inspect<unknown[]>('watchExclude')
            : undefined;
        const raw = inspected?.globalValue ?? config.get<unknown[]>('watchExclude', []) ?? [];
        if (!Array.isArray(raw)) { return []; }
        const ignoreRules: string[] = [];
        raw.forEach(line => {
            if (typeof line !== 'string') { return; }
            const trimmed = line.trim();
            if (trimmed) { ignoreRules.push(trimmed); }
        });
        return ignoreRules;
    }

    private hasStructuredWorkspaceScopeRequest(): boolean {
        const config = vscode.workspace.getConfiguration('diffTracker');
        const inspect = <T>(key: string): T | undefined =>
            typeof config.inspect === 'function' ? config.inspect<T>(key)?.workspaceValue : undefined;
        const mode = inspect<unknown>('monitoringScope');
        const include = inspect<unknown>('watchInclude');
        const exclude = inspect<unknown>('watchExclude');
        if (mode !== undefined || include !== undefined) { return true; }
        if (exclude === undefined) { return false; }
        if (Array.isArray(exclude) && (exclude.length === 0 || exclude.every(value => typeof value === 'string'))) {
            // An isolated empty/string array is still a valid pre-S3 legacy
            // setting. Once mode/include exist, the branch above identifies S3.
            return false;
        }
        return true;
    }

    private sameLegacyWatchExcludePolicy(
        left: ReadonlyMap<string, readonly string[]>,
        right: ReadonlyMap<string, readonly string[]>
    ): boolean {
        if (left.size !== right.size) { return false; }
        for (const [rootUri, patterns] of left) {
            const other = right.get(rootUri);
            if (!other || patterns.length !== other.length ||
                patterns.some((pattern, index) => pattern !== other[index])) {
                return false;
            }
        }
        return true;
    }

    private getWatchExcludePatterns(
        resource: vscode.Uri,
        legacyPolicyCandidate?: Map<string, string[]>
    ): string[] {
        if (this.effectiveMonitoringScope.kind !== 'legacyV3') { return []; }
        // 0.7.2 used resource-scoped VS Code precedence: Folder overrides
        // Workspace, which overrides Global. Arrays replace, not concatenate.
        const config = vscode.workspace.getConfiguration('diffTracker', resource);
        const raw = config.get<unknown>('watchExclude', []);
        const structuredRequest = this.hasStructuredWorkspaceScopeRequest();
        const folder = vscode.workspace.getWorkspaceFolder(resource);
        const rootUri = folder?.uri.toString();

        if (Array.isArray(raw) && raw.every(value => typeof value === 'string') &&
            (raw.length > 0 || !structuredRequest)) {
            const patterns = (raw as string[]).map(value => value.trim()).filter(Boolean);
            if (rootUri && legacyPolicyCandidate) {
                legacyPolicyCandidate.set(rootUri, [...patterns]);
            }
            return patterns;
        }

        if (structuredRequest) {
            const committed = rootUri ? this.committedLegacyWatchExcludeByRoot.get(rootUri) : undefined;
            if (committed) { return [...committed]; }
            throw new Error(
                'Committed resource-scoped legacy watchExclude policy is unavailable while a structured scope request is pending'
            );
        }

        if (Array.isArray(raw) && raw.every(value => typeof value === 'string')) {
            const patterns = (raw as string[]).map(value => value.trim()).filter(Boolean);
            if (rootUri && legacyPolicyCandidate) {
                legacyPolicyCandidate.set(rootUri, [...patterns]);
            }
            return patterns;
        }
        throw new Error('Invalid legacy watchExclude configuration; compatibility discovery is blocked');
    }

    public async prepareLegacyCompatibilityPolicySnapshot(): Promise<boolean> {
        if (this.effectiveMonitoringScope.kind !== 'legacyV3') { return true; }
        const previous = new Map(
            [...this.committedLegacyWatchExcludeByRoot]
                .map(([rootUri, patterns]) => [rootUri, [...patterns]] as [string, string[]])
        );
        const captured = new Map(previous);
        try {
            for (const folder of this.getSupportedWorkspaceFolders()) {
                const config = vscode.workspace.getConfiguration('diffTracker', folder.uri);
                const raw = config.get<unknown>('watchExclude', []);
                if (Array.isArray(raw) && raw.every(value => typeof value === 'string')) {
                    captured.set(
                        folder.uri.toString(),
                        (raw as string[]).map(value => value.trim()).filter(Boolean)
                    );
                    continue;
                }
                const committed = previous.get(folder.uri.toString());
                if (!committed) {
                    throw new Error('Resource-scoped legacy policy is no longer available for a safe migration snapshot');
                }
                captured.set(folder.uri.toString(), [...committed]);
            }
            this.committedLegacyWatchExcludeByRoot = captured;
            if (await this.flushPendingPersistence()) { return true; }
        } catch {
            // The caller will keep Workspace settings unchanged.
        }
        this.committedLegacyWatchExcludeByRoot = previous;
        return false;
    }

    private async buildIgnoreMatcher(
        folder: vscode.WorkspaceFolder,
        evidence: string[],
        legacyPolicyCandidate?: Map<string, string[]>,
        scopeOverride?: CanonicalMonitoringScope,
        includeLegacyWatchExclude = true,
        discoveryBudget?: IgnoreDiscoveryBudget
    ): Promise<Ignore> {
        const epoch = this.sessionEpoch;
        for (let attempt = 0; ; attempt++) {
            const candidateEvidence: string[] = [];
            try {
                const matcher = await this.readIgnoreMatcher(
                    folder,
                    candidateEvidence,
                    legacyPolicyCandidate,
                    scopeOverride,
                    includeLegacyWatchExclude,
                    discoveryBudget
                );
                evidence.push(...candidateEvidence);
                return matcher;
            } catch (error) {
                if (error instanceof IgnoreDiscoveryError) { throw error; }
                // Atomic replacement/deletion and transient provider errors can
                // race discovery. Retry the whole candidate, never skip a rule
                // or publish evidence from a partially read set of files.
                if (attempt >= 2 || !this.isCurrentEpoch(epoch)) { throw error; }
                await new Promise(resolve => setTimeout(resolve, 25));
                if (!this.isCurrentEpoch(epoch)) { throw error; }
            }
        }
    }

    private async readIgnoreMatcher(
        folder: vscode.WorkspaceFolder,
        evidence: string[],
        legacyPolicyCandidate?: Map<string, string[]>,
        scopeOverride?: CanonicalMonitoringScope,
        includeLegacyWatchExclude = true,
        discoveryBudget?: IgnoreDiscoveryBudget
    ): Promise<Ignore> {
        const ig = ignore();
        const configured = scopeOverride ?? (this.effectiveMonitoringScope.kind === 'configured'
            ? this.effectiveMonitoringScope as CanonicalMonitoringScope : undefined);
        const watchExcludes = includeLegacyWatchExclude
            ? this.getWatchExcludePatterns(folder.uri, legacyPolicyCandidate)
            : [];
        const basePatterns = [
            ...this.getDefaultExcludePatterns(),
            ...(configured?.mode === 'rules' ? ignoredCacheDirectories().map(name => `${name}/`) : []),
            ...this.getVsCodeExcludePatterns(folder.uri),
            ...watchExcludes
        ];
        ig.add(basePatterns);
        const scoped = vscode.workspace.getConfiguration(undefined, folder.uri);
        if (configured?.mode === 'wholeWorkspace') {
            // Whole Workspace membership ignores ordinary files.exclude and
            // search.exclude policy. Keep only watcher coverage policy in the
            // scan fingerprint so unrelated UI/search settings cannot retire a
            // still-valid coverage proof.
            evidence.push(folder.uri.fsPath, JSON.stringify({
                wholeWorkspace: true,
                watcherExclude: scoped.get('files.watcherExclude', {})
            }));
        } else {
            evidence.push(folder.uri.fsPath, JSON.stringify(basePatterns));
            // Include resource-scoped settings that may influence discovery.
            evidence.push(JSON.stringify(['files.exclude', 'files.watcherExclude', 'search.exclude']
                .map(key => scoped.get(key, {}))));
        }

        if (configured) {
            const epoch = this.sessionEpoch;
            return this.readConfiguredIgnoreMatcher(folder, ig, evidence, configured,
                discoveryBudget ?? this.createIgnoreDiscoveryBudget(() => this.isCurrentEpoch(epoch)));
        }

        // Repository-local excludes have lower priority than .gitignore files.
        const infoExcludePath = path.join(folder.uri.fsPath, '.git', 'info', 'exclude');
        if (fs.existsSync(infoExcludePath)) {
            if (fs.statSync(infoExcludePath).size > this.maxFullContentBytes) { throw new Error('Git exclude policy exceeds the content limit'); }
            const text = fs.readFileSync(infoExcludePath, 'utf8');
            this.addGitignorePatterns(ig, text, '');
            evidence.push('.git/info/exclude', text);
        }

        const gitignoreFiles = await this.getGitignoreFiles(folder);

        for (const uri of gitignoreFiles.sort((a, b) => a.fsPath.localeCompare(b.fsPath))) {
            // Explicit scope exclusions are a read boundary, including while a
            // candidate scope is being applied. A nested .gitignore can only be
            // skipped when its whole containing subtree is also excluded; if
            // only the metadata file is excluded, treating its policy as empty
            // could expose files that its rules would otherwise protect.
            const disposition = this.excludedIgnoreFileDisposition(uri, scopeOverride);
            if (disposition === 'skip') { continue; }
            if (disposition === 'block') {
                throw new Error(
                    'Explicitly excluded .gitignore cannot be ignored while its parent subtree remains monitored; nested ignore policy is unavailable'
                );
            }
            if ((await vscode.workspace.fs.stat(uri)).size > this.maxFullContentBytes) { throw new Error('Ignore policy exceeds the content limit'); }
            const content = await vscode.workspace.fs.readFile(uri);
            const text = new TextDecoder('utf-8').decode(content);
            const relPath = this.toPosixPath(path.relative(folder.uri.fsPath, uri.fsPath));
            const relDir = path.posix.dirname(relPath);
            const prefix = relDir === '.' ? '' : `${relDir}/`;
            this.addGitignorePatterns(ig, text, prefix);
            evidence.push(relPath, text);
        }

        return ig;
    }

    private excludedIgnoreFileDisposition(
        uri: vscode.Uri,
        scopeOverride?: CanonicalMonitoringScope,
        identityBudget?: PathIdentityWorkBudget
    ): 'read' | 'skip' | 'block' {
        if (uri.scheme !== 'file') { return 'block'; }
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        if (!folder || folder.uri.scheme !== 'file') { return 'block'; }
        const scope = scopeOverride ?? this.pendingMonitoringScope ??
            (this.effectiveMonitoringScope.kind === 'configured'
                ? this.effectiveMonitoringScope as CanonicalMonitoringScope
                : undefined);
        if (!scope) { return 'read'; }

        const rootIdentity = this.workspaceRootIdentityForFolder(folder);
        const relative = this.toPosixPath(path.relative(folder.uri.fsPath, uri.fsPath));
        const fileDecision = evaluateConfiguredScope(
            scope, rootIdentity, relative, false, false, identityBudget
        );
        if (fileDecision.source !== 'explicitExclude') { return 'read'; }
        if (scope.mode === 'wholeWorkspace') {
            // Whole Workspace membership ignores ordinary .gitignore policy.
            // An explicitly excluded policy file can therefore be skipped
            // without creating a coverage hole in its monitored parent.
            return 'skip';
        }

        const relativeDir = path.posix.dirname(relative);
        return configuredScopeExplicitlyExcludesSubtree(
            scope,
            rootIdentity,
            relativeDir === '.' ? '' : relativeDir,
            identityBudget
        ) ? 'skip' : 'block';
    }

    private createIgnoreDiscoveryBudget(
        stillCurrent: () => boolean,
        identityEvidence?: PathIdentityWorkBudget
    ): IgnoreDiscoveryBudget {
        return {
            remainingEntries: this.maxScopePreflightEntries,
            identityBudget: identityEvidence ?? {
                remainingEntries: this.maxScopePreflightEntries
            },
            remainingBytes: this.maxPersistedBytes,
            seenEntries: new Set<string>(),
            policyBytes: new Map<string, number>(),
            stillCurrent
        };
    }

    private checkIgnoreDiscovery(budget: IgnoreDiscoveryBudget): void {
        if (budget.identityBudget.exhausted) {
            throw new IgnoreDiscoveryError(
                'entries',
                'Monitoring scope preparation path-identity work budget exceeded'
            );
        }
        if (!budget.stillCurrent()) {
            throw new IgnoreDiscoveryError('invalidated', 'Monitoring scope ignore-policy preparation was invalidated');
        }
    }

    private consumeIgnoreDiscoveryEntry(budget: IgnoreDiscoveryBudget, targetPath: string): void {
        this.checkIgnoreDiscovery(budget);
        const key = path.resolve(targetPath);
        if (budget.seenEntries.has(key)) { return; }
        if (budget.remainingEntries <= 0) {
            throw new IgnoreDiscoveryError('entries',
                'Monitoring scope preparation work budget would exceed ' +
                this.maxScopePreflightEntries + ' inspected directory entries during ignore-policy discovery');
        }
        budget.remainingEntries--;
        budget.seenEntries.add(key);
    }

    private async readBudgetedIgnoreFile(
        uri: vscode.Uri,
        rootPath: string,
        budget: IgnoreDiscoveryBudget
    ): Promise<string> {
        this.checkIgnoreDiscovery(budget);
        // Local file scope only. Do not follow an internal metadata symlink.
        for (let current = uri.fsPath; path.resolve(current) !== path.resolve(rootPath); current = path.dirname(current)) {
            if (fs.lstatSync(current).isSymbolicLink()) { throw new Error('Symbolic link ignore policy cannot establish scope coverage'); }
            if (path.dirname(current) === current) { throw new Error('Ignore policy escaped its workspace root'); }
        }
        const key = path.resolve(uri.fsPath);
        const previousBytes = budget.policyBytes.get(key) ?? 0;
        const allowance = Math.min(5 * 1024 * 1024, budget.remainingBytes + previousBytes);
        const handle = await fs.promises.open(uri.fsPath, 'r');
        try {
            this.checkIgnoreDiscovery(budget);
            const before = await handle.stat();
            if (!before.isFile() || before.size > allowance) {
                throw new IgnoreDiscoveryError('bytes', 'Monitoring scope ignore-policy byte budget exceeded before reading ' + uri.fsPath);
            }
            const chunks: Buffer[] = [];
            let length = 0;
            while (true) {
                this.checkIgnoreDiscovery(budget);
                const chunk = Buffer.alloc(Math.min(64 * 1024, allowance - length + 1));
                const read = await handle.read(chunk, 0, chunk.length, null);
                this.checkIgnoreDiscovery(budget);
                if (read.bytesRead === 0) { break; }
                length += read.bytesRead;
                if (length > allowance) {
                    throw new IgnoreDiscoveryError('bytes', 'Monitoring scope ignore-policy byte budget exceeded while reading ' + uri.fsPath);
                }
                chunks.push(chunk.subarray(0, read.bytesRead));
            }
            const after = await handle.stat();
            const current = fs.lstatSync(uri.fsPath);
            if (before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
                current.isSymbolicLink() || current.ino !== after.ino || current.dev !== after.dev ||
                current.size !== after.size || current.mtimeMs !== after.mtimeMs) {
                throw new Error('Ignore policy changed during bounded read; retry discovery');
            }
            budget.remainingBytes += previousBytes - length;
            budget.policyBytes.set(key, length);
            return new TextDecoder('utf-8').decode(Buffer.concat(chunks, length));
        } finally { await handle.close(); }
    }

    private async readConfiguredIgnoreMatcher(
        folder: vscode.WorkspaceFolder,
        matcher: Ignore,
        evidence: string[],
        scope: CanonicalMonitoringScope,
        budget: IgnoreDiscoveryBudget
    ): Promise<Ignore> {
        const rootPath = path.resolve(folder.uri.fsPath);
        const identity = this.workspaceRootIdentityForFolder(folder);
        this.checkIgnoreDiscovery(budget);
        if (configuredScopeExplicitlyExcludesSubtree(
            scope, identity, '', budget.identityBudget
        )) {
            this.checkIgnoreDiscovery(budget);
            return matcher;
        }
        this.checkIgnoreDiscovery(budget);
        if (scope.mode === 'wholeWorkspace') {
            // Whole Workspace membership is defined by explicit DiffTracker
            // exclusions plus hard boundaries, not ordinary Git ignore policy.
            // Skip both .gitignore and .git/info/exclude discovery entirely so
            // irrelevant policy metadata cannot narrow or block preparation.
            return matcher;
        }
        const info = path.join(rootPath, '.git', 'info', 'exclude');
        let infoStat: fs.Stats | undefined;
        try { infoStat = fs.lstatSync(info); }
        catch (error) {
            if (!this.isFileNotFound(error)) { throw error; }
        }
        if (infoStat) {
            const text = await this.readBudgetedIgnoreFile(vscode.Uri.file(info), rootPath, budget);
            this.addGitignorePatterns(matcher, text, '');
            evidence.push('.git/info/exclude', text);
        }
        const policies: Array<[string, string]> = [];
        const pending = [rootPath];
        while (pending.length > 0) {
            this.checkIgnoreDiscovery(budget);
            const directory = pending.pop()!;
            if (!this.workspaceFolderOwnsTraversalPath(folder, directory)) { continue; }
            const relative = this.toPosixPath(path.relative(rootPath, directory));
            if (configuredScopeExplicitlyExcludesSubtree(
                scope, identity, relative, budget.identityBudget
            ) || relative && isHardUnmonitorableRelativePath(
                relative, identity, true, budget.identityBudget
            )) {
                this.checkIgnoreDiscovery(budget);
                continue;
            }
            this.checkIgnoreDiscovery(budget);
            if (relative && !evaluateConfiguredScope(
                scope,
                identity,
                relative,
                matcher.ignores(relative + '/'),
                true,
                budget.identityBudget
            ).monitored) {
                this.checkIgnoreDiscovery(budget);
                continue;
            }
            this.checkIgnoreDiscovery(budget);

            const policyPath = path.join(directory, '.gitignore');
            let policyStat: fs.Stats | undefined;
            try { policyStat = fs.lstatSync(policyPath); }
            catch (error) { if (!this.isFileNotFound(error)) { throw error; } }
            if (policyStat?.isFile() || policyStat?.isSymbolicLink()) {
                const uri = vscode.Uri.file(policyPath);
                const disposition = this.excludedIgnoreFileDisposition(
                    uri, scope, budget.identityBudget
                );
                this.checkIgnoreDiscovery(budget);
                if (disposition === 'block') {
                    throw new Error('Explicitly excluded .gitignore cannot be ignored while its parent subtree remains monitored; nested ignore policy is unavailable');
                }
                if (disposition === 'read') {
                    this.consumeIgnoreDiscoveryEntry(budget, policyPath);
                    const text = await this.readBudgetedIgnoreFile(uri, rootPath, budget);
                    this.addGitignorePatterns(matcher, text, relative ? relative + '/' : '');
                    policies.push([this.toPosixPath(path.relative(rootPath, policyPath)), text]);
                }
            }
            let handle: fs.Dir | undefined;
            try {
                handle = await fs.promises.opendir(directory);
                this.checkIgnoreDiscovery(budget);
                while (true) {
                    const entry = handle.readSync();
                    if (!entry) { break; }
                    const child = path.join(directory, entry.name);
                    this.consumeIgnoreDiscoveryEntry(budget, child);
                    const kind = this.classifyDirectoryEntry(directory, entry);
                    if (kind !== 'directory' || !this.workspaceFolderOwnsTraversalPath(folder, child)) { continue; }
                    this.notePhysicalIdentityPath(budget.identityBudget, child);
                    const childRelative = this.toPosixPath(path.relative(rootPath, child));
                    if (isHardUnmonitorableRelativePath(
                        childRelative, identity, true, budget.identityBudget
                    ) || configuredScopeExplicitlyExcludesSubtree(
                        scope, identity, childRelative, budget.identityBudget
                    )) {
                        this.checkIgnoreDiscovery(budget);
                        continue;
                    }
                    this.checkIgnoreDiscovery(budget);
                    if (evaluateConfiguredScope(
                        scope,
                        identity,
                        childRelative,
                        matcher.ignores(childRelative + '/'),
                        true,
                        budget.identityBudget
                    ).monitored) {
                        this.checkIgnoreDiscovery(budget);
                        pending.push(child);
                    } else {
                        this.checkIgnoreDiscovery(budget);
                    }
                }
            } catch (error) {
                if (error instanceof IgnoreDiscoveryError) { throw error; }
                if (this.isFileNotFound(error)) { continue; }
                if (!budget.onUnreadableDirectory) { throw error; }
                budget.onUnreadableDirectory(directory, error);
            } finally { if (handle) { handle.closeSync(); } }
        }
        policies.sort(([left], [right]) => left.localeCompare(right));
        for (const [relative, text] of policies) { evidence.push(relative, text); }
        return matcher;
    }

    private async getGitignoreFiles(folder: vscode.WorkspaceFolder): Promise<vscode.Uri[]> {
        // Rediscover additions as well as modifications/deletions on each refresh.
        return vscode.workspace.findFiles(
            new vscode.RelativePattern(folder, '**/.gitignore'),
            new vscode.RelativePattern(folder, '**/.git/**')
        ).then(files => files.filter(uri => uri.scheme === 'file'));
    }

    private addGitignorePatterns(ig: Ignore, content: string, prefix: string) {
        // Directory names are literal, even when they contain glob characters.
        const literalPrefix = prefix.replace(/([\\*?\[\]!#])/g, '\\$1');
        for (const line of content.split(/\r?\n/)) {
            if (!line.trim() || line.startsWith('#') || line === '!') { continue; }
            if (!prefix) { ig.add(line); continue; }
            const negated = line.startsWith('!');
            const pattern = negated ? line.slice(1) : line;
            // A slashless rule (including directory-only foo/) applies at every
            // depth below its .gitignore. Leading/inner slashes anchor it there.
            const recursive = !pattern.replace(/ +$/, '').replace(/\/$/, '').includes('/');
            const scoped = `${literalPrefix}${recursive ? '**/' : ''}${pattern.replace(/^\//, '')}`;
            ig.add(`${negated ? '!' : ''}${scoped}`);
        }
    }

    private toPosixPath(value: string): string {
        return value.split(path.sep).join(path.posix.sep);
    }

    public testIgnorePath(inputPath?: string): { ignored: boolean; reason: string } {
        if (!inputPath || inputPath.trim().length === 0) {
            return { ignored: false, reason: 'No path provided' };
        }

        const normalizedInput = inputPath.trim();
        const folders = this.getSupportedWorkspaceFolders();
        if (!folders || folders.length === 0) {
            return { ignored: false, reason: 'No workspace folders' };
        }

        let targetFolder: vscode.WorkspaceFolder | undefined;
        let relPath = normalizedInput;

        if (path.isAbsolute(normalizedInput)) {
            const uri = vscode.Uri.file(normalizedInput);
            targetFolder = vscode.workspace.getWorkspaceFolder(uri);
            if (!targetFolder) {
                return { ignored: false, reason: 'Path is outside workspace' };
            }
            relPath = this.toPosixPath(path.relative(targetFolder.uri.fsPath, normalizedInput));
        } else {
            targetFolder = folders[0];
            relPath = this.toPosixPath(relPath);
        }

        let matcher = this.ignoreMatchers.get(targetFolder.uri.fsPath);
        if (!matcher) {
            return { ignored: false, reason: 'Ignore rules not initialized yet' };
        }

        const ordinaryIgnored = matcher.ignores(relPath);
        if (this.effectiveMonitoringScope.kind === 'configured') {
            const decision = evaluateConfiguredScope(
                this.effectiveMonitoringScope as CanonicalMonitoringScope,
                this.workspaceRootIdentityForFolder(targetFolder),
                relPath,
                ordinaryIgnored,
                false
            );
            const reason = decision.source === 'identityUnknown'
                ? 'Workspace path case-sensitivity could not be verified'
                : decision.source === 'hardBoundary'
                ? 'Matched an unmonitorable DiffTracker hard boundary'
                : decision.source === 'explicitExclude'
                ? 'Matched explicit DiffTracker exclusion'
                : decision.source === 'explicitInclude'
                    ? 'Explicit DiffTracker inclusion overrides ordinary ignore policy'
                    : decision.source === 'wholeWorkspace'
                        ? 'Whole Workspace target scope'
                        : decision.monitored ? 'Not ignored'
                        : isInCacheDirectory(relPath, ignoredCacheDirectories()) ? 'Matched a Rules cache directory'
                        : 'Matched ordinary ignore policy';
            return { ignored: !decision.monitored, reason };
        }
        return { ignored: ordinaryIgnored, reason: ordinaryIgnored ? 'Matched legacy ignore rules' : 'Not ignored' };
    }

    private isPathIgnored(
        uri: vscode.Uri,
        directory = false,
        respectRetainedReview = true,
        respectPendingScope = true,
        identityBudget?: PathIdentityWorkBudget
    ): boolean {
        if (uri.scheme !== 'file') { return true; }
        // Lookup cost depends on path depth, not the number of recent recoveries.
        for (let current = uri.fsPath; ; current = path.dirname(current)) {
            if (this.creationTempRoots.has(this.creationTempKey(current))) { return true; }
            if (path.dirname(current) === current) { break; }
        }
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        if (!folder || folder.uri.scheme !== 'file') {
            return true;
        }
        const hardBoundaryPath = this.toPosixPath(path.relative(folder.uri.fsPath, uri.fsPath));
        const rootIdentity = this.workspaceRootIdentityForFolder(folder);
        if (typeof rootIdentity.caseSensitive !== 'boolean') { return true; }
        let hardBoundaryDirectory = directory;
        if (!hardBoundaryDirectory &&
            !isHardUnmonitorableRelativePath(hardBoundaryPath, rootIdentity, false, identityBudget) &&
            isHardUnmonitorableRelativePath(hardBoundaryPath, rootIdentity, true, identityBudget)) {
            try { hardBoundaryDirectory = fs.lstatSync(uri.fsPath).isDirectory(); }
            catch (error) { if (!this.isFileNotFound(error)) { return true; } }
        }
        if (isHardUnmonitorableRelativePath(
            hardBoundaryPath,
            rootIdentity,
            hardBoundaryDirectory,
            identityBudget
        )) {
            this.assertPathIdentityBudget(identityBudget);
            return true;
        }
        this.assertPathIdentityBudget(identityBudget);
        if (respectPendingScope && this.pendingScopeExplicitlyExcludes(uri, directory, identityBudget)) { return true; }

        // Retained Review is outside the current target scope but remains
        // minimally observable until its pending review is resolved.
        if (respectRetainedReview && this.retainedReviewPaths.has(uri.fsPath)) { return false; }

        const matcher = this.ignoreMatchers.get(folder.uri.fsPath);
        if (!matcher) {
            return false;
        }

        const relPath = this.toPosixPath(path.relative(folder.uri.fsPath, uri.fsPath)) + (directory ? '/' : '');
        const scopeKey = this.effectiveMonitoringScope.kind === 'configured'
            ? this.effectiveMonitoringScope.scopeRevision
            : this.effectiveMonitoringScope.scopeRevision;
        const cacheKey = `${scopeKey}::${folder.uri.fsPath}::${relPath}`;
        const cached = this.ignoreResultCache.get(cacheKey);
        if (cached !== undefined) {
            return cached;
        }

        const ordinaryIgnored = matcher.ignores(relPath);
        const ignored = this.effectiveMonitoringScope.kind === 'configured'
            ? !evaluateConfiguredScope(
                this.effectiveMonitoringScope as CanonicalMonitoringScope,
                this.workspaceRootIdentityForFolder(folder),
                relPath,
                ordinaryIgnored,
                directory,
                identityBudget
            ).monitored
            : ordinaryIgnored;
        this.assertPathIdentityBudget(identityBudget);
        this.setIgnoreResultCache(cacheKey, ignored);
        return ignored;
    }

    private preserveUnverifiedRootReview(filePath: string): boolean {
        const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
        if (!folder || folder.uri.scheme !== 'file' ||
            typeof this.workspaceRootIdentityForFolder(folder).caseSensitive === 'boolean' ||
            (!this.trackedChanges.has(filePath) && !this.retainedReviewPaths.has(filePath))) { return false; }
        // Unproven identity blocks resource I/O, not preservation of evidence.
        // Retained paths plus their existing baselines are durable in Session V4.
        this.retainedReviewPaths.add(filePath);
        this.markFileUnavailable(filePath, this.rootIdentityUnavailableReason);
        return true;
    }

    private reconcileCacheBaselines(restoring: boolean): void {
        const scope = this.effectiveMonitoringScope;
        if (scope.kind !== 'configured' || scope.mode !== 'rules') { return; }
        const names = ignoredCacheDirectories();
        if (!names.length) { return; }
        // Reload has only before-images until it reconstructs the reviews. A
        // live policy change already knows which paths are pending. Retaining
        // a clean snapshot here would import ignored writes on the next reload.
        let released = false;
        for (const paths of [this.fileSnapshots.keys(), this.opaqueBaselineFiles.keys(),
            this.unresolvedBaselineFiles.keys(), this.largeFileReminders.keys()]) {
            for (const filePath of paths) {
                if (this.retainedReviewPaths.has(filePath)) { continue; }
                const uri = vscode.Uri.file(filePath);
                const folder = vscode.workspace.getWorkspaceFolder(uri);
                if (!folder || folder.uri.scheme !== 'file') { continue; }
                const relative = this.toPosixPath(path.relative(folder.uri.fsPath, filePath));
                if (!isInCacheDirectory(relative, names) || this.pendingScopeExplicitlyExcludes(uri) ||
                    !this.isPathIgnored(uri, false, false, false)) { continue; }
                const decision = evaluateConfiguredScope(scope, this.workspaceRootIdentityForFolder(folder), relative, false);
                if (decision.source !== 'ordinaryPolicy') { continue; }
                if (restoring || this.trackedChanges.has(filePath) || this.hasDirtyDocument(filePath) ||
                    this.pendingExternalChanges.has(filePath) || this.pendingWriteFiles.has(filePath) ||
                    this.coverageGaps.get(filePath)?.file || this.unresolvedBaselineFiles.has(filePath)) {
                    this.retainedReviewPaths.add(filePath);
                } else {
                    this.releaseScopeBaselineData(filePath);
                    if (this.lastKeep?.review.filePath === filePath) { this.setUndoKeep(undefined); }
                    released = true;
                }
            }
        }
        if (released) { this.schedulePersistState(); }
    }

    private pruneIgnoredTrackedChanges(): void {
        const removedFiles: string[] = [];
        const retainedFiles: string[] = [];
        const frozen=this.archiveRestoreTask && this.archiveRestoreFrozenReview?.epoch===this.sessionEpoch
            ? this.archiveRestoreFrozenReview.paths : undefined;
        for (const filePath of new Set([...this.trackedChanges.keys(),...(frozen??[])])) {
            const uri = vscode.Uri.file(filePath);
            const folder = vscode.workspace.getWorkspaceFolder(uri);
            if (this.workspaceContextChanged && (!folder || folder.uri.scheme !== 'file')) { continue; }
            if (this.preserveUnverifiedRootReview(filePath)) {
                retainedFiles.push(filePath);
                continue;
            }
            if (this.retainedReviewPaths.has(filePath) && !this.isPathIgnored(uri, false, false, false)) {
                this.retainedReviewPaths.delete(filePath);
                retainedFiles.push(filePath);
            }
            if (!this.isPathIgnored(uri, false, true, false)) { continue; }
            if ((this.effectiveMonitoringScope.kind === 'configured' || frozen?.has(filePath)) && folder?.uri.scheme === 'file') {
                const identity = this.workspaceRootIdentityForFolder(folder);
                const relative = this.toPosixPath(path.relative(folder.uri.fsPath, filePath));
                if (typeof identity.caseSensitive === 'boolean' &&
                    !isHardUnmonitorableRelativePath(relative, identity)) {
                    // Ordinary policy does not acknowledge or discard review.
                    // Retention permits only this resource's verification, not
                    // discovery throughout its newly excluded parent directory.
                    this.retainedReviewPaths.add(filePath);
                    retainedFiles.push(filePath);
                    continue;
                }
            }
            this.deleteTrackedChange(filePath);
            this.lineChanges.delete(filePath);
            this.markLineChangesUpdated(filePath);
            this.inlineViews.delete(filePath);
            removedFiles.push(filePath);
        }
        if (retainedFiles.length > 0) {
            this.schedulePersistState();
            this.emitTrackChangesEvent({ changedFiles: retainedFiles, fullRefresh: true });
        }
        if (removedFiles.length > 0) { this.emitTrackChangesEvent({ removedFiles }); }
    }

    /**
     * A replacement baseline can make a path ignored after its prior scan
     * recorded an unresolved before-image. Once the replacement scan and its
     * policy fingerprint are durable, that stale unknown evidence is no longer
     * actionable and must be retired. Policy contraction outside a reset keeps
     * the existing conservative unknown behavior.
     */
    private clearIgnoredUnresolvedAfterBaselineReset(): boolean {
        const removedFiles: string[] = [];
        let changed = false;
        for (const [filePath] of [...this.unresolvedBaselineFiles]) {
            const uri = vscode.Uri.file(filePath);
            if (!this.isPathIgnored(uri, false, false, false)) { continue; }

            this.unresolvedBaselineFiles.delete(filePath);
            changed = true;
            this.postBaselineUnknownFiles.delete(filePath);
            this.retainedReviewPaths.delete(filePath);
            this.clearCoverageGap(filePath, 'file', false);

            const change = this.trackedChanges.get(filePath);
            if (change?.reviewKind === 'unknown') {
                this.deleteTrackedChange(filePath);
                this.lineChanges.delete(filePath);
                this.markLineChangesUpdated(filePath);
                this.inlineViews.delete(filePath);
                removedFiles.push(filePath);
            }
        }
        if (removedFiles.length > 0) {
            this.emitTrackChangesEvent({ removedFiles, baselineChanged: true });
        }
        return changed;
    }

    private startupCreatePredatesWatchBoundary(
        event: StartupEvent,
        boundaryMs: number | undefined,
        boundaryMonotonicNs: bigint | undefined
    ): boolean {
        if (boundaryMs === undefined || boundaryMonotonicNs === undefined ||
            event.firstKind !== 'create' || event.kind !== 'create' ||
            event.uri.scheme !== 'file') { return false; }

        const nowWallMs = Date.now();
        const elapsedMonotonicMs = Number(process.hrtime.bigint() - boundaryMonotonicNs) / 1_000_000;
        const elapsedWallMs = nowWallMs - boundaryMs;
        if (!Number.isFinite(elapsedMonotonicMs) || !Number.isFinite(elapsedWallMs) ||
            elapsedMonotonicMs < 0 || elapsedWallMs < 0 ||
            Math.abs(elapsedWallMs - elapsedMonotonicMs) > this.startupTimestampSafetyMarginMs) {
            // Wall-clock jumps make file timestamps incomparable with the
            // activation boundary. Preserve uncertainty instead of guessing.
            return false;
        }

        try {
            const stat = fs.statSync(event.uri.fsPath);
            const latestSafeTimestamp = boundaryMs - this.startupTimestampSafetyMarginMs;
            const timestamps = [stat.birthtimeMs, stat.mtimeMs, stat.ctimeMs];
            return timestamps.every(value =>
                Number.isFinite(value) && value > 0 && value < latestSafeTimestamp
            );
        } catch {
            return false;
        }
    }

    private async initializeWorkspaceSnapshots(transaction?: BaselineTransaction): Promise<void> {
        const epoch = this.sessionEpoch;
        const folders = this.getSupportedWorkspaceFolders();
        const initialDocuments = new Set(vscode.workspace.textDocuments.filter(doc => doc.uri.scheme === 'file').map(doc => doc.uri.fsPath));
        const transientPaths = new Set<string>();
        await this.refreshIgnoreMatchers();
        if (!this.isCurrentEpoch(epoch)) { return; }

        const scanFingerprint = this.ignoreFingerprint;
        const scanIgnoreVersion = this.ignoreRefreshVersion;
        const wholeWorkspacePreparationBudget =
            this.effectiveMonitoringScope.kind === 'configured' &&
            this.effectiveMonitoringScope.mode === 'wholeWorkspace'
                ? { remainingEntries: this.maxScopePreflightEntries }
                : undefined;
        let wholeWorkspacePersistenceBudget: CandidatePersistenceBudget | undefined;
        if (this.initialIgnoreEpoch === epoch) {
            const classified = new Map<string, { event: StartupEvent; state: 'ignored' | 'directory' | 'missing' | 'other' }>();
            // Keep each path's first event across I/O rounds. An event arriving
            // during stat invalidates that classification, not its earlier history.
            while (true) {
                const events = [...this.initialIgnoreEvents.values()].filter(event => classified.get(event.uri.fsPath)?.event !== event);
                if (events.length === 0) { break; }
                for (const event of events) {
                    if (!this.isCurrentEpoch(epoch)) { return; }
                    const uri = event.uri;
                    let state: 'ignored' | 'directory' | 'missing' | 'other' = 'other';
                    if (this.isPathIgnored(uri)) { state = 'ignored'; }
                    else {
                        try {
                            const stat = await vscode.workspace.fs.stat(uri);
                            if (stat.type & vscode.FileType.Directory) { state = 'directory'; }
                        } catch (error) {
                            if (this.isFileNotFound(error)) { state = 'missing'; }
                        }
                    }
                    if (!this.isCurrentEpoch(epoch)) { return; }
                    classified.set(uri.fsPath, { event, state });
                }
            }
            const initialWatchBoundaryMs = this.initialWatchBoundaryMs;
            const initialWatchBoundaryMonotonicNs = this.initialWatchBoundaryMonotonicNs;
            this.initialIgnoreEpoch = undefined;
            this.initialWatchBoundaryMs = undefined;
            this.initialWatchBoundaryMonotonicNs = undefined;
            this.initialIgnoreEvents.clear();
            for (const [filePath, { event, state }] of classified) {
                if (state === 'ignored') { continue; }
                if ((state === 'other' || state === 'directory') &&
                    this.startupCreatePredatesWatchBoundary(
                        event,
                        initialWatchBoundaryMs,
                        initialWatchBoundaryMonotonicNs
                    )) {
                    // Some watcher backends report an existing path as "create"
                    // when a new watcher starts. Only a single create whose
                    // birth/content metadata is strictly older than the watcher
                    // activation boundary can be discarded as stale.
                    continue;
                }
                // Even a transient parent must not cause surviving children or
                // pre-existing open documents to be accepted as a fresh baseline.
                this.scanUncertainFiles.add(filePath);
                if (state === 'directory') { continue; }
                const dirty = vscode.workspace.textDocuments.some(doc => doc.uri.scheme === 'file' && this.canonicalTrackingPath(doc.uri.fsPath) === filePath && doc.isDirty);
                if (state === 'missing' && event.firstKind === 'create' && event.kind === 'delete' && !initialDocuments.has(filePath) && !dirty) {
                    transientPaths.add(filePath);
                    continue;
                }
                this.recordUnresolvedBaseline(filePath, 'File changed during ignore discovery; before-image is unknown');
                this.pendingExternalChanges.add(filePath);
            }
            // Unchanged editors may be ahead of disk. Changed paths stay unknown.
            // Whole Workspace must create the durable budget before copying any
            // editor contents into the baseline so open documents cannot bypass
            // the same incremental byte/category limits as filesystem candidates.
            if (wholeWorkspacePreparationBudget) {
                wholeWorkspacePersistenceBudget =
                    this.createCandidatePersistenceBudget(scanFingerprint);
            }
            for (const doc of vscode.workspace.textDocuments) {
                if (!transientPaths.has(doc.uri.fsPath)) {
                    this.ensureSnapshotForDocument(doc, true, wholeWorkspacePersistenceBudget);
                }
            }
            if (wholeWorkspacePersistenceBudget) {
                // Unsupported/uncertain document handling can add unresolved
                // evidence without going through the text capture branch.
                this.synchronizeCandidateUnresolvedBudget(wholeWorkspacePersistenceBudget);
            }
        }

        const wholeWorkspaceCapacityGuard: CandidateCapacityGuard | undefined =
            wholeWorkspacePreparationBudget
                ? {
                    remaining: this.remainingCandidatePersistenceSlots(),
                    exemptPaths: new Set([
                        ...this.fileSnapshots.keys(),
                        ...this.unresolvedBaselineFiles.keys(),
                        ...this.opaqueBaselineFiles.keys(), ...this.largeFileReminders.keys(),
                        ...this.trackedChanges.keys()
                    ]),
                    countedCandidates: new Set<string>()
                }
                : undefined;
        if (wholeWorkspacePreparationBudget && !wholeWorkspacePersistenceBudget) {
            wholeWorkspacePersistenceBudget =
                this.createCandidatePersistenceBudget(scanFingerprint);
        }

        for (const folder of folders) {
            if (!this.isRecording || !this.isCurrentEpoch(epoch)) {
                return;
            }

            const files = await this.findScopeFilesUnderDirectory(
                folder.uri.fsPath,
                wholeWorkspacePreparationBudget,
                wholeWorkspaceCapacityGuard
            );
            if (!this.isCurrentEpoch(epoch)) { return; }

            const candidates = files.filter(uri => {
                const filePath = this.canonicalTrackingPath(uri.fsPath);
                if (this.isPathIgnored(uri) || this.pendingScopeExplicitlyExcludes(uri)) {
                    return false;
                }
                return !this.fileSnapshots.has(filePath) &&
                    !this.opaqueBaselineFiles.has(filePath);
            });

            const batchSize = 50;
            const readConcurrency = 8;

            for (let i = 0; i < candidates.length; i += batchSize) {
                if (!this.isRecording || !this.isCurrentEpoch(epoch)) {
                    return;
                }

                const batch = candidates.slice(i, i + batchSize);
                await this.runWithConcurrency(batch, readConcurrency, async (uri) => {
                    if (!this.isRecording || !this.isCurrentEpoch(epoch)) {
                        return;
                    }
                    const filePath = this.canonicalTrackingPath(uri.fsPath);
                    if (this.fileSnapshots.has(filePath) ||
                        this.opaqueBaselineFiles.has(filePath)) {
                        return;
                    }
                    const state = await this.readFileSnapshot(uri);
                    if (!this.isCurrentEpoch(epoch)) { return; }
                    if (state.kind === 'missing' && transientPaths.has(uri.fsPath)) { return; }

                    // Eligibility can change while readFileSnapshot awaits:
                    // startup evidence may become durable or a pending/effective
                    // exclusion may remove the path. Charge only a baseline that
                    // recordScannedBaseline can actually publish synchronously.
                    if (this.pendingScopeExplicitlyExcludes(uri) ||
                        this.isPathIgnored(uri) ||
                        this.fileSnapshots.has(filePath) ||
                        this.opaqueBaselineFiles.has(filePath)) {
                        return;
                    }
                    this.recordScannedBaseline(filePath, state, 'workspace', wholeWorkspacePersistenceBudget);
                });

                if (!this.isRecording || !this.isCurrentEpoch(epoch)) {
                    return;
                }

                await this.yieldToEventLoop();
                if (!this.isCurrentEpoch(epoch)) { return; }
            }
        }

        if (wholeWorkspacePersistenceBudget) {
            // One final event-loop yield follows the last candidate batch. Any
            // watcher/editor evidence that arrived in that window must join the
            // same durable budget before the baseline can cross the Ready barrier.
            this.synchronizeCandidateUnresolvedBudget(wholeWorkspacePersistenceBudget);
        }
        this.scanCoverage = scanIgnoreVersion === this.ignoreRefreshVersion ? scanFingerprint : undefined;
        await this.completeBaseline(epoch, transaction, wholeWorkspacePersistenceBudget);
    }

    private completeRuntimeBaseline(epoch: number, observeStopped = false): Promise<boolean> {
        const task = this.completeBaseline(epoch, undefined, undefined, observeStopped);
        this.runtimeBaselinePublications.add(task);
        const finished = () => { this.runtimeBaselinePublications.delete(task); };
        void task.then(finished, finished);
        return task;
    }

    private invalidateRuntimeCreationPublications(root?: string, force = false): void {
        for (const [filePath, item] of this.runtimeCreationPublications) {
            if ((root && !this.pathBelongsToRoot(filePath,root)) || (!force && item.current())) { continue; }
            this.rejectRuntimeCreationPublication(item, false, !force);
        }
    }

    private rejectRuntimeCreationPublication(item: RuntimeCreationPublication, restoreMissing = false, retireTransient = false): void {
        if (item.committed) { return; }
        const filePath=item.filePath,owner=this.runtimeCreationPublications.get(filePath);
        item.revoked = true;
        if (owner && owner !== item) { return; }
        if (item.batch) { this.retainDirectoryPublicationUncertainty(item.batch.root); }
        if (owner === item) { this.runtimeCreationPublications.delete(filePath); }
        if (this.fileSnapshots === item.snapshots) {
            const provisional = owner === item && this.fileSnapshots.get(filePath) === '' && !this.baselineExistingFiles.has(filePath);
            const missing = restoreMissing && !this.fileSnapshots.has(filePath) && !this.unresolvedBaselineFiles.has(filePath) &&
                !this.opaqueBaselineFiles.has(filePath) && !this.largeFileReminders.has(filePath);
            if (provisional || missing) {
                const admission = item.textAdmission;
                // A fresh text-only creation disappearing under its unchanged
                // owner is not an actionable review. Retain the skipped-path
                // marker (not absence proof) so later text cannot be silently
                // accepted. Never use this when a batch/older Unknown, scope
                // change, forced cancellation or storage failure revoked proof.
                const fresh = provisional && retireTransient && !restoreMissing && !item.batch &&
                    !item.preserveUnresolved && admission?.exactCreation &&
                    this.canRetireFreshAdmission(filePath, admission, true) &&
                    !admission.unknown && !this.trackedChanges.has(filePath) &&
                    !this.unresolvedBaselineFiles.has(filePath);
                this.fileSnapshots.delete(filePath);
                this.fileModes.delete(filePath);
                if (fresh && !this.baselineTransaction && this.confirmFreshAdmissionMissing(filePath, admission)) {
                    this.finishFreshAdmissionSuppression(filePath);
                } else {
                    this.recordUnresolvedBaseline(filePath,'File creation changed before its baseline was durably accepted; before-image is unknown');
                    // This is a rejected provisional baseline, not historical
                    // Unknown. A genuinely new exact creation can establish proof.
                    if (!item.preserveUnresolved) { this.postBaselineUnknownFiles.add(filePath); }
                    if (fresh) {
                        this.bindFreshAdmissionUnknown(filePath, admission);
                        if (this.baselineTransaction) {
                            this.deferFreshAdmissionRecheck(filePath, admission, this.baselineTransaction);
                        }
                    } else { this.freshTextOnlyAdmissions.delete(filePath); }
                }
                ++this.baselineCompletionVersion;
            }
        }
    }

    private retainDirectoryPublicationUncertainty(root: string): void {
        if (this.isPathIgnored(vscode.Uri.file(root),true)) { return; }
        const previous=this.coverageGaps.get(root)?.subtree;
        if (previous?.reasonCode==='coverage-recheck-incomplete' || previous?.reason.startsWith(DIRECTORY_PUBLICATION_REASON)) {
            this.setCoverageGap(root,previous,false,true);return;
        }
        this.setUnprovenDirectoryCoverageGap(root,'directory-runtime-coverage-gap',
            (DIRECTORY_PUBLICATION_REASON+(previous?.reason ? ` ${previous.reason}` : '')).slice(0,1000),false);
    }

    private async completeRuntimeCreationPublication(
        item: RuntimeCreationPublication, epoch: number, observeStopped: boolean
    ): Promise<boolean> {
        let saved = false;
        // One correction pass persists revoked proof as Unknown. Continuous
        // invalidation or a storage/budget failure keeps the failure marker.
        for (let attempt=0; attempt<2 && this.isCurrentEpoch(epoch); attempt++) {
            saved = await this.completeRuntimeBaseline(epoch,observeStopped);
            if (saved) { return item.committed || this.archiveRestoreStaging; }
            if (this.persistenceFailed) { break; }
        }
        if (this.runtimeCreationPublications.get(item.filePath) === item) {
            this.invalidateRuntimeCreationPublications(item.filePath,true);
        }
        if (!saved && this.isCurrentEpoch(epoch)) {
            await this.pauseRecordingForUnpersistableCoverage(
                this.persistenceIssue ?? 'File creation baseline could not be durably accepted; original before-images are preserved.'
            );
        }
        return false;
    }

    private async completeBaseline(
        epoch: number,
        transaction?: BaselineTransaction,
        persistenceBudget?: CandidatePersistenceBudget,
        observeStopped = false
    ): Promise<boolean> {
        ++this.baselineCompletionVersion;
        if (transaction?.deferReady) { transaction.readyPrepared = false; }
        this.baselineBuilding = true;
        this.snapshotInitialized = true;
        await this.processPendingExternalChanges(observeStopped);
        if (!this.isCurrentEpoch(epoch)) { return false; }
        if (this.persistTimer) {
            clearTimeout(this.persistTimer);
            this.persistTimer = undefined;
        }
        let version: number;
        let evidenceChangedDuringFlush: boolean;
        do {
            version = this.baselineCompletionVersion;
            // Pending-event processing can mutate several persisted evidence
            // categories. Validate the exact Ready payload immediately before
            // writing, then compare the whole projection after the awaited write.
            const projectionBefore = persistenceBudget
                ? this.validateCandidatePersistenceProjection(persistenceBudget)
                : undefined;
            if (!await this.flushPersistState(true, transaction) || !this.isCurrentEpoch(epoch)) { return false; }
            const projectionAfter = persistenceBudget
                ? this.validateCandidatePersistenceProjection(persistenceBudget)
                : undefined;
            evidenceChangedDuringFlush = projectionBefore !== projectionAfter;
        } while (version !== this.baselineCompletionVersion || evidenceChangedDuringFlush);
        if (transaction?.valid && !transaction.valid()) { return false; }
        if (transaction?.baselineRecovery) {
            if (!this.commitPreparedBaselineAcceptancePersistence(transaction)) { return false; }
        } else if (transaction?.commitValid &&
            (!transaction.commitValid() || (transaction.valid && !transaction.valid()))) { return false; }
        // Start/Reset still have coverage reconciliation and its save barrier
        // to finish. Their caller publishes Ready only after ending the owning
        // transaction, so Ready listeners can immediately perform normal work.
        if (transaction?.deferReady) { transaction.readyPrepared = true; }
        else {
            this.baselineBuilding = false;
            this._onDidChangeBaselineState.fire('ready');
        }
        return true;
    }

    private isFileNotFound(error: unknown): boolean {
        const code = (error as { code?: string } | undefined)?.code;
        return code === 'FileNotFound' || code === 'ENOENT';
    }

    private largeFileState(size: number): CurrentFileState {
        return { kind: 'unavailable', reasonCode: 'large-file-reminder-only', targetKind: 'file', size,
            reason: 'File exceeds 64 MiB; only path, existence and size are observed. Content is not read or verified.' };
    }

    private isLargeFileState(state: CurrentFileState): state is Extract<CurrentFileState, { kind: 'unavailable' }> & { size: number } {
        return state.kind === 'unavailable' && state.reasonCode === 'large-file-reminder-only' &&
            Number.isSafeInteger(state.size) && state.size! > this.maxFullContentBytes;
    }

    private sameLargeObservation(left: LargeFileObservation, right: LargeFileObservation): boolean {
        return left.exists === right.exists && left.size === right.size;
    }

    private initialLargeReminder(filePath: string, size: number, quiet = false): LargeFileReminderState {
        const observed = { exists: true, size };
        const previous = this.trackedChanges.get(filePath);
        const opaque = this.opaqueBaselineFiles.get(filePath);
        const existingText = this.fileSnapshots.has(filePath) && this.baselineExistingFiles.has(filePath);
        const acknowledged = quiet ? observed : opaque ? { exists: true, size: opaque.size }
            : existingText ? { exists: true, size: Buffer.byteLength(this.fileSnapshots.get(filePath)!, 'utf8') }
                : { exists: false };
        return { observed, acknowledged, retainedReview: !!previous?.largeFileReminder?.retainedReview ||
            !!(previous && !previous.largeFileReminder) || this.unresolvedBaselineFiles.has(filePath) ||
            (!quiet && (existingText || !!(opaque && opaque.size !== size))) };
    }

    private publishLargeFileReminder(filePath: string): void {
        const entry = this.largeFileReminders.get(filePath);
        if (!entry) { return; }
        const pending = !this.sameLargeObservation(entry.observed, entry.acknowledged);
        const previous = this.trackedChanges.get(filePath);
        this.lineChanges.delete(filePath);
        this.markLineChangesUpdated(filePath);
        this.inlineViews.delete(filePath);
        if (!pending && !entry.retainedReview) {
            // Dismissing metadata never releases a retained baseline or Undo.
            this.deleteTrackedChange(filePath);
            this.emitTrackChangesEvent({ removedFiles: [filePath] });
            return;
        }
        const unknown = this.unresolvedBaselineFiles.get(filePath);
        const reason = pending
            ? 'Large-file path, existence or size changed. Acknowledge marks only this reminder as read; content is not verified.'
            : 'Large-file reminder acknowledged. Earlier review evidence is retained; no file content or baseline was accepted.';
        this.setTrackedChange(filePath, {
            filePath, fileName: displayFileName(filePath), originalContent: this.fileSnapshots.get(filePath) ?? '',
            currentContent: previous?.currentContent ?? '', changes: [], timestamp: new Date(),
            isDeleted: !entry.observed.exists, reviewKind: unknown ? 'unknown' : 'opaque',
            unavailableReason: unknown, reviewReason: unknown ? `${unknown}. ${reason}` : reason,
            baselineExists: this.baselineExistingFiles.has(filePath) || this.opaqueBaselineFiles.has(filePath),
            currentExists: entry.observed.exists, currentSize: entry.observed.size,
            largeFileReminder: { pending, retainedReview: entry.retainedReview,
                currentExists: entry.observed.exists, currentSize: entry.observed.size }
        });
        this.emitTrackChangesEvent({ changedFiles: [filePath] });
    }

    private reconcileLargeFileReminder(filePath: string, state: CurrentFileState): boolean {
        if (this.suppressUnsupportedResource(filePath, state)) { return true; }
        const previous = this.largeFileReminders.get(filePath);
        if (this.isLargeFileState(state) || (previous && state.kind === 'missing')) {
            const observed = state.kind === 'missing' ? { exists: false } : { exists: true, size: state.size };
            if (!previous) {
                if (this.largeFileReminders.size >= this.maxPersistedSnapshots) {
                    this.markFileUnavailable(filePath, 'Large-file reminder capacity exceeded; narrow the monitoring scope');
                    return true;
                }
                this.largeFileReminders.set(filePath, this.initialLargeReminder(filePath, state.kind === 'missing' ? 0 : state.size!));
                this.schedulePersistState();
            } else if (!this.sameLargeObservation(previous.observed, observed)) {
                this.largeFileReminders.set(filePath, { ...previous, observed });
                this.schedulePersistState();
            }
            this.publishLargeFileReminder(filePath);
            return true;
        }
        if (!previous) { return false; }
        if (state.kind === 'unavailable' && !this.isStableUnsupportedState(state)) {
            // An unreadable resource is not a deletion and cannot be acknowledged.
            this.publishLargeFileReminder(filePath);
            return true;
        }
        // A supported-size resource re-enters ordinary verification. Metadata
        // observation is never proof that this was a newly created empty file.
        this.largeFileReminders.delete(filePath);
        this.deleteTrackedChange(filePath);
        if (!this.fileSnapshots.has(filePath) && !this.opaqueBaselineFiles.has(filePath) &&
            !this.unresolvedBaselineFiles.has(filePath)) {
            this.recordUnresolvedBaseline(filePath, 'Only oversized-file metadata was recorded; the earlier content is unknown');
        }
        this.schedulePersistState();
        return false;
    }

    private observeLargeDocument(filePath: string, initialScan = false, budget?: CandidatePersistenceBudget): boolean {
        const targetError = this.validateResourceTarget(filePath);
        if (targetError) {
            this.markFileUnavailable(filePath, targetError);
            // Handled: callers must not fall through to editor text or disk reads.
            return true;
        }
        try {
            const stat = fs.statSync(filePath);
            if (stat.isFile() && stat.size > this.maxFullContentBytes) {
                if (initialScan && !this.snapshotInitialized) {
                    this.recordScannedBaseline(filePath, this.largeFileState(stat.size), 'workspace', budget);
                } else { this.reconcileLargeFileReminder(filePath, this.largeFileState(stat.size)); }
                return true;
            }
        } catch (error) {
            if (this.isFileNotFound(error) && this.largeFileReminders.has(filePath)) {
                this.reconcileLargeFileReminder(filePath, { kind: 'missing' });
                return true;
            }
        }
        return false;
    }

    public getLargeFileReminderToken(filePath: string): LargeFileReminderToken | undefined {
        filePath = this.canonicalTrackingPath(filePath);
        if (this.runtimeCreationPublications.has(filePath)) { return undefined; }
        const entry = this.largeFileReminders.get(filePath);
        if (!entry || this.disposed || this.sameLargeObservation(entry.observed, entry.acknowledged)) { return undefined; }
        let instance = this.largeReminderInstances.get(entry);
        if (instance === undefined) { instance = this.nextLargeReminderInstance++; this.largeReminderInstances.set(entry, instance); }
        return { filePath, epoch: this.sessionEpoch, reviewRevision: String(instance) };
    }

    public acknowledgeLargeFileReminder(filePath: string, token = this.getLargeFileReminderToken(filePath)): Promise<ActionResult> {
        filePath = this.canonicalTrackingPath(filePath);
        return this.queueRecoveryAction(async () => {
            const validTarget = (): boolean => !this.workspaceContextChanged &&
                !this.validateResourceTarget(filePath) && !this.hasDirtyDocument(filePath);
            const currentToken = this.getLargeFileReminderToken(filePath);
            if (!token || token.filePath !== filePath || !this.isCurrentEpoch(token.epoch) ||
                token.reviewRevision !== currentToken?.reviewRevision || this.validateActionReadiness() || !validTarget()) {
                return this.actionResult(filePath, 'conflict', 'Reminder or editor changed; refresh before marking it as read');
            }
            const previous = this.largeFileReminders.get(filePath)!;
            const approvedChange = this.trackedChanges.get(filePath);
            const stopped = !this.isRecording;
            const matchesDisk = (): boolean => {
                try {
                    const stat = fs.statSync(filePath);
                    return stat.isFile() && previous.observed.exists && stat.size === previous.observed.size;
                } catch (error) { return this.isFileNotFound(error) && !previous.observed.exists; }
            };
            if (!matchesDisk()) {
                if (this.isRecording) { await this.readFileAndUpdate(filePath, vscode.Uri.file(filePath)); }
                return this.actionResult(filePath, 'conflict', 'File existence or size changed; review the newer reminder');
            }
            const recovery = this.captureBaselineAcceptanceRecovery(!!this.storageUri);
            const building = this.baselineBuilding, initialized = this.snapshotInitialized;
            const candidate = { ...previous, acknowledged: { ...previous.observed } };
            const transaction = this.beginBaselineTransaction(() => {
                const latest = this.largeFileReminders.get(filePath) ?? previous;
                this.largeFileReminders.set(filePath, { ...latest, acknowledged: previous.acknowledged });
                this.baselineBuilding = building; this.snapshotInitialized = initialized;
                if (stopped) { this.restoreFrozenActionReview(filePath, approvedChange); }
                else { this.publishLargeFileReminder(filePath); }
            });
            transaction.baselineRecovery = recovery;
            transaction.valid = () => this.isCurrentEpoch(token.epoch) && validTarget() &&
                this.largeFileReminders.get(filePath) === candidate;
            transaction.commitValid = matchesDisk;
            this.largeFileReminders.set(filePath, candidate);
            if (stopped) { this.publishLargeFileReminder(filePath); }
            if (!await this.commitAcknowledgeTransaction(filePath, token.epoch, transaction)) {
                return this.actionResult(filePath, 'failed', 'Reminder could not be saved; the earlier reminder and review evidence are preserved');
            }
            if (this.isCurrentEpoch(token.epoch)) { this.publishLargeFileReminder(filePath); }
            return this.actionResult(filePath, 'success');
        });
    }

    private async fingerprintLocalFile(filePath: string): Promise<string> {
        return new Promise<string>((resolve, reject) => {
            const hash = createHash('sha256');
            const size = fs.statSync(filePath).size;
            if (size > this.maxFullContentBytes) { reject(Object.assign(new Error('Large file requires metadata-only observation'), { largeFileSize: size })); return; }
            const stream = fs.createReadStream(filePath, { end: this.maxFullContentBytes - 1 });
            stream.on('data', chunk => hash.update(chunk));
            stream.once('error', reject);
            stream.once('end', () => resolve(hash.digest('hex')));
        });
    }

    private async readLocalFileBytesBounded(uri: vscode.Uri, maxBytes: number): Promise<Uint8Array> {
        const descriptor = await fs.promises.open(uri.fsPath, 'r');
        try {
            const stat = await descriptor.stat();
            if (stat.size > this.maxFullContentBytes) {
                throw Object.assign(new Error('Large file requires metadata-only observation'), { largeFileSize: stat.size });
            }
            // Size can change after either stat. A fixed window prevents an
            // append/download from turning a small read into an unbounded one.
            const bytes = Buffer.alloc(maxBytes);
            let offset = 0;
            while (offset < bytes.length) {
                const result = await descriptor.read(bytes, offset, Math.min(64 * 1024, bytes.length - offset), offset);
                if (!result.bytesRead) { break; }
                offset += result.bytesRead;
            }
            return bytes.subarray(0, offset);
        } finally { await descriptor.close(); }
    }

    private recheckLargeFileMetadata(filePath: string, observedSize: number): CurrentFileState {
        try {
            // The first stat or descriptor close may have yielded. Recheck
            // existence/type/size without another await before publishing a
            // quiet metadata observation. mtime-only changes are intentional.
            const current = fs.lstatSync(filePath);
            if (!current.isFile() || current.size !== observedSize) {
                return { kind: 'unavailable', reason: 'File changed while being observed; refresh before review' };
            }
            return this.largeFileState(current.size);
        } catch (error) {
            return this.isFileNotFound(error) ? { kind: 'missing' }
                : { kind: 'unavailable', reason: 'File cannot be read (access or provider error)' };
        }
    }

    private async readFileSnapshot(uri: vscode.Uri): Promise<CurrentFileState> {
        const targetError = this.validateResourceTarget(uri.fsPath);
        if (uri.scheme !== 'file' || targetError) {
            return { kind: 'unavailable', reason: targetError ?? 'Only local file resources are supported' };
        }
        try {
            const stat = await vscode.workspace.fs.stat(uri);
            if (stat.type & vscode.FileType.Directory) {
                return {
                    kind: 'unavailable',
                    targetKind: 'directory',
                    reasonCode: 'resource-directory',
                    reason: 'Resource is a directory'
                };
            }
            if (stat.size > this.maxFullContentBytes) { return this.recheckLargeFileMetadata(uri.fsPath, stat.size); }
            if (stat.size > 5 * 1024 * 1024) {
                const fingerprint = await this.fingerprintLocalFile(uri.fsPath);
                const afterStat = await vscode.workspace.fs.stat(uri);
                if (afterStat.size > this.maxFullContentBytes) { return this.largeFileState(afterStat.size); }
                if (stat.size !== afterStat.size || stat.mtime !== afterStat.mtime || stat.type !== afterStat.type) {
                    return { kind: 'unavailable', reason: readRaceReason };
                }
                return {
                    kind: 'unavailable',
                    reason: 'File exceeds the 5 MiB limit',
                    size: stat.size,
                    mtime: stat.mtime,
                    fingerprint
                };
            }
            const content = await this.readLocalFileBytesBounded(uri, Math.min(stat.size + 1, 5 * 1024 * 1024 + 1));
            const afterStat = await vscode.workspace.fs.stat(uri);
            if (afterStat.size > this.maxFullContentBytes || content.byteLength > this.maxFullContentBytes) {
                return this.largeFileState(afterStat.size);
            }
            if (content.byteLength !== afterStat.size || stat.size !== afterStat.size || stat.mtime !== afterStat.mtime || stat.type !== afterStat.type) {
                return { kind: 'unavailable', reason: readRaceReason };
            }
            if (content.length > 5 * 1024 * 1024) {
                return { kind: 'unavailable', reason: 'File exceeds the 5 MiB limit', size: stat.size, mtime: stat.mtime, fingerprint: createHash('sha256').update(content).digest('hex') };
            }
            if (content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf) {
                return { kind: 'unavailable', reason: 'UTF-8 BOM files require encoding preservation and are read-only in this version', size: stat.size, mtime: stat.mtime, fingerprint: createHash('sha256').update(content).digest('hex') };
            }
            if (this.isLikelyBinaryContent(content)) {
                return { kind: 'unavailable', reason: 'Binary content is unsupported', size: stat.size, mtime: stat.mtime, fingerprint: createHash('sha256').update(content).digest('hex') };
            }
            try {
                return { kind: 'text', content: new TextDecoder('utf-8', { fatal: true }).decode(content),
                    mode: fs.statSync(uri.fsPath).mode & 0o777,
                    ...(afterStat.permissions && (afterStat.permissions & vscode.FilePermission.Readonly) ? { readOnly: true } : {}) };
            } catch {
                return { kind: 'unavailable', reason: 'Unsupported text encoding (expected UTF-8)', size: stat.size, mtime: stat.mtime, fingerprint: createHash('sha256').update(content).digest('hex') };
            }
        } catch (error) {
            const largeSize = (error as { largeFileSize?: number })?.largeFileSize;
            if (largeSize !== undefined) { return this.recheckLargeFileMetadata(uri.fsPath, largeSize); }
            return this.isFileNotFound(error)
                ? { kind: 'missing' }
                : { kind: 'unavailable', reason: 'File cannot be read (access or provider error)' };
        }
    }

    private async readCurrentFileState(filePath: string): Promise<CurrentFileState> {
        // Existence and read errors come from the resource, never a stale clean editor.
        const state = await this.readFileSnapshot(vscode.Uri.file(filePath));
        const doc = vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && this.canonicalTrackingPath(d.uri.fsPath) === filePath);
        if (this.isLargeFileState(state)) { return state; }
        if (doc?.isDirty) {
            return { kind: 'unavailable', reason: 'Unsaved editor changes require review before file actions' };
        }
        return state;
    }

    private isBinaryUnavailableReason(reason: string): boolean {
        return reason === 'Binary content is unsupported' || reason === 'Binary baseline content is unsupported';
    }

    private markFileUnavailable(filePath: string, reason: string): void {
        filePath = this.canonicalTrackingPath(filePath);
        if (reason === readRaceReason && this.onlyRecordReviewableText() &&
            !this.hasCapturedBaseline(filePath) && !this.trackedChanges.has(filePath) &&
            !this.largeFileReminders.has(filePath) && !this.hasDirtyDocument(filePath) &&
            !this.hasScanUncertainty(filePath) && this.isRecording && this.snapshotInitialized &&
            !this.baselineBuilding && this.restoringEpoch === undefined) {
            reason = textFilterReadRaceReason;
        }
        const existingUnresolvedReason = this.unresolvedBaselineFiles.get(filePath);
        const preservedUncertaintyReason = existingUnresolvedReason &&
            (existingUnresolvedReason !== textFilterReadRaceReason || reason === readRaceReason || reason === textFilterReadRaceReason) &&
            !this.isStableUnsupportedBaselineReason(existingUnresolvedReason) &&
            !this.isBinaryUnavailableReason(existingUnresolvedReason)
            ? existingUnresolvedReason
            : undefined;
        // Unknown paths must survive restart too. A later create notification may
        // establish an absent baseline, but unavailable bytes are never accepted.
        if (!this.fileSnapshots.has(filePath) && !this.opaqueBaselineFiles.has(filePath)) {
            if (!existingUnresolvedReason && this.snapshotInitialized && !this.baselineBuilding && this.restoringEpoch === undefined) {
                this.postBaselineUnknownFiles.add(filePath);
            }
            if (!preservedUncertaintyReason) {
                this.unresolvedBaselineFiles.set(filePath, reason.slice(0, 1000));
                this.schedulePersistState();
            }
        }
        const reminder = this.largeFileReminders.get(filePath);
        if (reminder && !reminder.retainedReview) {
            this.largeFileReminders.set(filePath, { ...reminder, retainedReview: true });
            this.schedulePersistState();
        }
        const effectiveReason = preservedUncertaintyReason ?? reason;
        const previous = this.trackedChanges.get(filePath);
        this.setTrackedChange(filePath, {
            filePath, fileName: displayFileName(filePath),
            originalContent: this.fileSnapshots.get(filePath) ?? '',
            currentContent: previous?.currentContent ?? '',
            isDeleted: previous?.isDeleted ?? false,
            reviewKind: 'unknown',
            largeFileReminder: reminder ? {
                pending: !this.sameLargeObservation(reminder.observed, reminder.acknowledged),
                retainedReview: true, currentExists: reminder.observed.exists, currentSize: reminder.observed.size
            } : undefined,
            reviewReason: effectiveReason,
            changes: previous?.changes ?? [], timestamp: new Date(), unavailableReason: effectiveReason
        });
        this.emitTrackChangesEvent({ changedFiles: [filePath] });
    }

    private suppressedResourcePositions(filePath: string): number[] {
        const hash = createHash('sha256').update(this.canonicalTrackingPath(filePath)).digest();
        return [0, 4, 8].map(offset => hash.readUInt32BE(offset) % (this.suppressedResourceBloom.length * 8));
    }

    private mayHaveSuppressedResource(filePath: string): boolean {
        return this.baselineTransaction?.suppressedResourcePath === filePath ||
            this.suppressedResourcePositions(filePath).every(bit =>
                (this.suppressedResourceBloom[bit >>> 3] & (1 << (bit & 7))) !== 0);
    }

    private onlyRecordReviewableText(): boolean {
        return vscode.workspace.getConfiguration('diffTracker').get<boolean>('onlyRecordReviewableText', true);
    }

    private canEvaluateTextOnlyResource(filePath: string): boolean {
        return this.onlyRecordReviewableText() && !this.fileSnapshots.has(filePath) && !this.opaqueBaselineFiles.has(filePath) &&
            !this.largeFileReminders.has(filePath) && !this.hasDirtyDocument(filePath) &&
            !this.hasScanUncertainty(filePath);
    }

    private rememberFreshTextOnlyAdmission(
        filePath: string, uri: vscode.Uri, state: CurrentFileState, exactCreation: boolean
    ): FreshTextOnlyAdmission | undefined {
        if (state.kind !== 'text' || !this.snapshotInitialized || !this.isRecording ||
            this.restoringEpoch !== undefined || this.baselineTransaction ||
            !this.canEvaluateTextOnlyResource(filePath) || this.trackedChanges.has(filePath) ||
            this.unresolvedBaselineFiles.has(filePath) || this.retainedReviewPaths.has(filePath) ||
            this.hasOpenAdmissionDocument(filePath) ||
            this.freshTextOnlyAdmissions.size >= this.maxPersistedSnapshots) { return undefined; }
        return this.captureFreshTextOnlyAdmission(filePath, uri, exactCreation);
    }

    private captureFreshTextOnlyAdmission(
        filePath: string, uri: vscode.Uri, exactCreation: boolean
    ): FreshTextOnlyAdmission | undefined {
        // Capture the physical ancestor chain, not a guessed filename or a
        // timer. Only a verified exact creation can later retire a missing leaf.
        const context = this.captureFileCreationContext(uri, { allowMissing: exactCreation });
        if (!context?.()) { return undefined; }
        const snapshots = this.fileSnapshots;
        const ledger = this.unresolvedBaselineFiles;
        const admission: FreshTextOnlyAdmission = {
            exactCreation,
            current: () => this.isRecording && this.snapshotInitialized && this.restoringEpoch === undefined &&
                this.onlyRecordReviewableText() && this.fileSnapshots === snapshots &&
                this.unresolvedBaselineFiles === ledger && context()
        };
        this.freshTextOnlyAdmissions.set(filePath, admission);
        return admission;
    }

    private hasOpenAdmissionDocument(filePath: string): boolean {
        return vscode.workspace.textDocuments.some(document =>
            document.uri.scheme === 'file' && this.canonicalTrackingPath(document.uri.fsPath) === filePath);
    }

    private bindFreshAdmissionUnknown(filePath: string, admission: FreshTextOnlyAdmission | undefined): void {
        if (!admission || this.freshTextOnlyAdmissions.get(filePath) !== admission) { return; }
        admission.unknown = this.getUnknownReviewToken(filePath);
        if (!admission.unknown) { this.freshTextOnlyAdmissions.delete(filePath); }
    }

    private canRetireFreshAdmission(filePath: string, admission: FreshTextOnlyAdmission, allowDeferred = false): boolean {
        // A real historical/captured baseline, interactive document, retained
        // review, pending recovery, operation, or ownership/coverage problem
        // must remain visible, however non-text the current bytes may look.
        return this.freshTextOnlyAdmissions.get(filePath) === admission && admission.current() &&
            (allowDeferred || !this.baselineTransaction) && !this.persistenceFailed && !this.recoveryBlocked &&
            !this.baselineExistingFiles.has(filePath) && !this.opaqueBaselineFiles.has(filePath) &&
            !this.largeFileReminders.has(filePath) && !this.retainedReviewPaths.has(filePath) &&
            !this.hasScanUncertainty(filePath) && !this.hasOpenAdmissionDocument(filePath) &&
            !this.activeWriteFiles.has(filePath) && !this.pendingWriteFiles.has(filePath) &&
            this.activeKeep?.filePath !== filePath && !this.revertHistory.some(record => record.items.some(item => item.filePath === filePath)) &&
            !this.validateLiveGitTarget(filePath) && !this.validateSnapshotTarget(filePath);
    }

    private currentFreshUnknownAdmission(filePath: string): FreshTextOnlyAdmission | undefined {
        const admission = this.freshTextOnlyAdmissions.get(filePath);
        return admission?.unknown && !this.hasCapturedBaseline(filePath) &&
            this.matchesUnknownReview(admission.unknown) && this.canRetireFreshAdmission(filePath, admission, true)
            ? admission : undefined;
    }

    private confirmFreshAdmissionMissing(filePath: string, admission: FreshTextOnlyAdmission): boolean {
        if (!admission.exactCreation || !admission.current()) { return false; }
        try { fs.lstatSync(filePath); return false; }
        catch (error) { return this.isFileNotFound(error) && admission.current(); }
    }

    private finishFreshAdmissionSuppression(filePath: string): void {
        this.freshTextOnlyAdmissions.delete(filePath);
        this.fileSnapshots.delete(filePath);
        this.fileModes.delete(filePath);
        this.unresolvedBaselineFiles.delete(filePath);
        this.postBaselineUnknownFiles.delete(filePath);
        this.directoryUnknownCandidates.delete(filePath);
        this.noteSuppressedResource(filePath);
        this.clearFileReview(filePath, true);
        this.schedulePersistState();
    }

    private deferFreshAdmissionRecheck(
        filePath: string, admission: FreshTextOnlyAdmission, transaction: BaselineTransaction
    ): void {
        if (admission.deferredAfter === transaction) { return; }
        admission.deferredAfter = transaction;
        const epoch = this.sessionEpoch;
        const current = () => this.isCurrentEpoch(epoch) && this.isRecording;
        // One fresh disk observation after this transaction; do not retain a
        // stale binary snapshot or repeatedly poll. If policy/scope/review
        // changed, the ordinary reader applies its current guards instead.
        void transaction.done.then(async () => {
            if (admission.deferredAfter !== transaction) { return; }
            admission.deferredAfter = undefined;
            if (current()) { await this.readFileAndUpdate(filePath, vscode.Uri.file(filePath), current); }
        }).catch(error => console.warn('Could not recheck a deferred text-only resource observation.', error));
    }

    private retireFreshTextOnlyAdmission(
        filePath: string, state: CurrentFileState, identity?: fs.BigIntStats
    ): boolean {
        const admission = this.freshTextOnlyAdmissions.get(filePath);
        if (!admission || (!this.isLargeFileState(state) && !this.isStableUnsupportedState(state) &&
            state.kind !== 'missing')) { return false; }
        if (this.runtimeCreationPublications.has(filePath) || !this.canRetireFreshAdmission(filePath, admission, true)) { return false; }
        // Never classify from a stale read, including same-size/same-mtime
        // replacements. Missing is eligible only for a fresh exact Unknown,
        // not for a normal durably accepted absent-file sentinel.
        if (state.kind === 'missing') {
            if (!admission.unknown || !this.confirmFreshAdmissionMissing(filePath, admission)) { return false; }
        } else if (!identity || !this.sameStableObservedFileIdentity(filePath, identity)) { return false; }
        const review = this.trackedChanges.get(filePath);
        if (admission.unknown) {
            if (this.hasCapturedBaseline(filePath) || !this.matchesUnknownReview(admission.unknown)) { return false; }
        } else if (this.fileSnapshots.get(filePath) !== '' || this.unresolvedBaselineFiles.has(filePath) ||
            (review && (review.reviewKind !== 'text' || review.baselineExists !== false || review.originalContent !== ''))) {
            return false;
        }
        if (this.baselineTransaction) {
            // Never mutate a different user's in-flight baseline transaction.
            // Handle this event after it settles instead of converting the
            // current candidate into opaque/large/Unknown prematurely.
            this.deferFreshAdmissionRecheck(filePath, admission, this.baselineTransaction);
            return true;
        }
        this.finishFreshAdmissionSuppression(filePath);
        // Concurrent runtime baseline publications must observe the removal.
        ++this.baselineCompletionVersion;
        return true;
    }

    private suppressUnsupportedResource(filePath: string, state: CurrentFileState): boolean {
        // Never reclassify an existing baseline, a pending review or unresolved
        // evidence just because the default or a file association changed.
        if (!this.canEvaluateTextOnlyResource(filePath)) { return false; }
        if (state.kind === 'text') {
            if (!state.readOnly && (state.mode === undefined || (state.mode & 0o222) !== 0) &&
                this.textEditors.allows(vscode.Uri.file(filePath))) { return false; }
        } else if (!this.isLargeFileState(state) && !this.isStableUnsupportedState(state)) { return false; }
        const transient = this.isRecording && !this.baselineBuilding && this.restoringEpoch === undefined &&
            !this.baselineTransaction && !this.retainedReviewPaths.has(filePath) &&
            this.unresolvedBaselineFiles.get(filePath) === textFilterReadRaceReason &&
            (!this.trackedChanges.has(filePath) || this.trackedChanges.get(filePath)?.unavailableReason === textFilterReadRaceReason);
        if (!transient && (this.unresolvedBaselineFiles.has(filePath) || this.trackedChanges.has(filePath))) { return false; }
        this.noteSuppressedResource(filePath);
        if (transient) {
            this.unresolvedBaselineFiles.delete(filePath);
            this.postBaselineUnknownFiles.delete(filePath);
            this.clearFileReview(filePath);
            this.schedulePersistState();
        }
        return true;
    }

    private addSuppressedResourceBits(filePath: string, bloom: Buffer): void {
        for (const bit of this.suppressedResourcePositions(filePath)) {
            bloom[bit >>> 3] |= 1 << (bit & 7);
        }
    }

    private noteSuppressedResource(filePath: string): void {
        if (!this.mayHaveSuppressedResource(filePath)) {
            this.addSuppressedResourceBits(filePath, this.suppressedResourceBloom);
            this.schedulePersistState();
        }
    }

    private canRetireUnsupportedReview(filePath: string): boolean {
        return !this.validateLiveGitTarget(filePath) && !this.validateSnapshotTarget(filePath) &&
            !this.hasDirtyDocument(filePath) && !this.hasScanUncertainty(filePath) &&
            !this.isPathIgnored(vscode.Uri.file(filePath));
    }

    /** Preview only; no review or workspace state is changed here. */
    public async previewUnsupportedReviewCleanup(): Promise<{
        candidates: UnsupportedReviewCandidate[]; unverified: number;
    }> {
        const candidates: UnsupportedReviewCandidate[] = [];
        const epoch = this.sessionEpoch;
        let unverified = 0;
        let inspected = 0;
        let remainingBytes = 128 * 1024 * 1024;
        for (const [filePath, review] of this.trackedChanges) {
            if (review.reviewKind === 'text') { continue; }
            if (++inspected > 100 || this.validateActionReadiness() || this.baselineTransaction ||
                !this.isCurrentEpoch(epoch) || !this.canRetireUnsupportedReview(filePath)) {
                unverified++;
                continue;
            }
            // Use an aggregate read budget as well as an entry limit. Very
            // large files already use the existing metadata-only classifier.
            let identity: fs.BigIntStats;
            try { identity = fs.statSync(filePath, { bigint: true }); }
            catch { unverified++; continue; }
            const size = Number(identity.size);
            const cost = size > this.maxFullContentBytes ? 0 : size;
            if (cost > remainingBytes) { unverified++; continue; }
            remainingBytes -= cost;
            const state = await this.readCurrentFileState(filePath);
            if (!this.isCurrentEpoch(epoch) || this.trackedChanges.get(filePath) !== review) {
                unverified++;
                continue;
            }
            if (this.isLargeFileState(state) || (this.isStableUnsupportedState(state) && state.fingerprint)) {
                if (!this.unsupportedReviewStatMatches(filePath, identity)) { unverified++; continue; }
                candidates.push({ filePath, review, state, identity, epoch });
            } else if (state.kind === 'unavailable') { unverified++; }
        }
        return { candidates, unverified };
    }

    private unsupportedReviewStatMatches(filePath: string, expected: fs.BigIntStats): boolean {
        try {
            const stat = fs.statSync(filePath, { bigint: true });
            return stat.isFile() && stat.dev === expected.dev && stat.ino === expected.ino &&
                stat.mtimeNs === expected.mtimeNs && stat.ctimeNs === expected.ctimeNs && stat.size === expected.size;
        } catch { return false; }
    }

    public async retireUnsupportedReviews(candidates: UnsupportedReviewCandidate[]): Promise<BatchActionResult> {
        const results: ActionResult[] = [];
        for (const candidate of candidates) {
            try {
                results.push(await this.queueRecoveryAction(() => this.retireUnsupportedReview(candidate)));
            } catch {
                results.push(this.actionResult(candidate.filePath, 'failed', 'Could not save review cleanup'));
            }
        }
        const succeeded = results.filter(result => result.status === 'success').length;
        return { results, succeeded, failed: results.length - succeeded };
    }

    private async retireUnsupportedReview({ filePath, review, state, identity, epoch }: UnsupportedReviewCandidate): Promise<ActionResult> {
        const targetCurrent = () => this.isCurrentEpoch(epoch) && this.onlyRecordReviewableText() &&
            this.canRetireUnsupportedReview(filePath);
        const identityCurrent = () => this.unsupportedReviewStatMatches(filePath, identity) &&
            (this.isLargeFileState(state) || this.acknowledgedIdentityStillCurrent(filePath, state));
        if (this.baselineTransaction || this.validateActionReadiness() || !targetCurrent() ||
            this.trackedChanges.get(filePath) !== review || !identityCurrent() || !targetCurrent()) {
            return this.actionResult(filePath, 'conflict', 'Review or file changed; the prior review was preserved');
        }
        const recovery = this.captureBaselineAcceptanceRecovery(!!this.storageUri);
        const snapshot = this.fileSnapshots.get(filePath);
        const mode = this.fileModes.get(filePath);
        const existed = this.baselineExistingFiles.has(filePath);
        const opaque = this.opaqueBaselineFiles.get(filePath);
        const unknown = this.unresolvedBaselineFiles.get(filePath);
        const reminder = this.largeFileReminders.get(filePath);
        const runtimeUnknown = this.postBaselineUnknownFiles.has(filePath);
        const retained = this.retainedReviewPaths.has(filePath);
        const history = this.revertHistory;
        const building = this.baselineBuilding;
        const initialized = this.snapshotInitialized;
        const transaction = this.beginBaselineTransaction(() => {
            if (snapshot !== undefined) { this.fileSnapshots.set(filePath, snapshot); }
            if (mode !== undefined) { this.fileModes.set(filePath, mode); }
            if (existed) { this.baselineExistingFiles.add(filePath); }
            if (opaque) { this.opaqueBaselineFiles.set(filePath, opaque); }
            if (unknown !== undefined) { this.unresolvedBaselineFiles.set(filePath, unknown); }
            if (reminder) { this.largeFileReminders.set(filePath, reminder); }
            if (runtimeUnknown) { this.postBaselineUnknownFiles.add(filePath); }
            if (retained) { this.retainedReviewPaths.add(filePath); }
            this.revertHistory = history;
            this.baselineBuilding = building;
            this.snapshotInitialized = initialized;
            this.restoreFrozenActionReview(filePath, review);
        });
        transaction.baselineRecovery = recovery;
        transaction.valid = () => targetCurrent() && !this.trackedChanges.has(filePath) &&
            !this.unresolvedBaselineFiles.has(filePath) && !this.hasCapturedBaseline(filePath) && !this.largeFileReminders.has(filePath);
        transaction.commitValid = identityCurrent;
        // Do not retire observation diagnostics or alter the workspace. A
        // bounded persisted marker protects against inventing an empty baseline
        // if the skipped file later becomes text (or the setting is disabled).
        transaction.suppressedResourcePath = filePath;
        this.releaseScopeBaselineData(filePath, true);
        this.restoreFrozenActionReview(filePath, undefined);
        let committed = false;
        try {
            if (await this.prepareBaselineAcceptancePersistence(transaction)) {
                committed = await this.completeBaseline(epoch, transaction) || !!transaction.durablyCommitted;
            }
        } catch (error) {
            if (this.isCurrentEpoch(epoch)) { this.reportPersistenceIssue('Non-reviewable review cleanup failed.', error); }
        } finally {
            const invalidTarget = !committed && this.isCurrentEpoch(epoch) && !transaction.valid();
            if (committed) { this.addSuppressedResourceBits(filePath, this.suppressedResourceBloom); }
            this.endBaselineTransaction(transaction, committed);
            if (!committed) { await this.rollbackBaselineAcceptancePersistence(transaction, epoch, invalidTarget); }
        }
        return this.actionResult(filePath, committed ? 'success' : 'failed',
            committed ? undefined : 'Cleanup was not saved; the prior review was preserved');
    }

    private isStableUnsupportedBaselineReason(reason: string): boolean {
        return reason === 'File exceeds the 5 MiB limit' ||
            reason === 'UTF-8 BOM files require encoding preservation and are read-only in this version' ||
            reason === 'Binary content is unsupported' ||
            reason === 'Unsupported text encoding (expected UTF-8)';
    }

    private isStableUnsupportedState(state: CurrentFileState): state is Extract<CurrentFileState, { kind: 'unavailable' }> & { size: number; mtime: number } {
        return state.kind === 'unavailable' && this.isStableUnsupportedBaselineReason(state.reason) &&
            typeof state.size === 'number' && Number.isFinite(state.size) &&
            typeof state.mtime === 'number' && Number.isFinite(state.mtime);
    }

    private getCurrentStateSize(state: CurrentFileState): number | undefined {
        if (this.isStableUnsupportedState(state)) { return state.size; }
        if (state.kind === 'text') { return Buffer.byteLength(state.content, 'utf8'); }
        return undefined;
    }

    private markOpaqueReview(filePath: string, state: CurrentFileState, reason: string): void {
        filePath = this.canonicalTrackingPath(filePath);
        const opaqueBaseline = this.opaqueBaselineFiles.get(filePath);
        const textBaseline = this.fileSnapshots.get(filePath);
        const baselineExists = opaqueBaseline ? true : this.baselineExistingFiles.has(filePath);
        const currentExists = state.kind !== 'missing';
        const previous = this.trackedChanges.get(filePath);
        const hadLineChanges = this.lineChanges.has(filePath);

        this.setTrackedChange(filePath, {
            filePath,
            fileName: displayFileName(filePath),
            originalContent: textBaseline ?? '',
            currentContent: state.kind === 'text' ? state.content : '',
            isDeleted: !currentExists,
            reviewKind: 'opaque',
            reviewReason: reason,
            sourceNote: previous?.sourceNote,
            baselineExists,
            currentExists,
            baselineSize: opaqueBaseline?.size ??
                (baselineExists && textBaseline !== undefined ? Buffer.byteLength(textBaseline, 'utf8') : undefined),
            currentSize: this.getCurrentStateSize(state),
            baselineFingerprint: opaqueBaseline?.fingerprint ??
                (baselineExists && textBaseline !== undefined
                    ? createHash('sha256').update(textBaseline, 'utf8').digest('hex')
                    : undefined),
            currentFingerprint: this.isStableUnsupportedState(state)
                ? state.fingerprint
                : state.kind === 'text'
                    ? createHash('sha256').update(state.content, 'utf8').digest('hex')
                    : undefined,
            changes: [],
            timestamp: new Date()
        });
        this.lineChanges.delete(filePath);
        this.inlineViews.delete(filePath);
        this.invalidateChangeBlocksCache(filePath);
        if (hadLineChanges) { this.markLineChangesUpdated(filePath); }
        this.emitTrackChangesEvent({ changedFiles: [filePath] });
    }

    private hasCapturedBaseline(filePath: string): boolean {
        filePath = this.canonicalTrackingPath(filePath);
        return this.fileSnapshots.has(filePath) || this.opaqueBaselineFiles.has(filePath);
    }

    private hasDirtyDocument(filePath: string): boolean {
        filePath = this.canonicalTrackingPath(filePath);
        return vscode.workspace.textDocuments.some(document =>
            document.uri.scheme === 'file' && this.canonicalTrackingPath(document.uri.fsPath) === filePath && document.isDirty);
    }

    private recordScannedBaseline(
        filePath: string,
        state: CurrentFileState,
        scope: 'workspace' | 'repository',
        budget?: CandidatePersistenceBudget
    ): boolean {
        filePath = this.canonicalTrackingPath(filePath);
        const uri = vscode.Uri.file(filePath);
        if (this.pendingScopeExplicitlyExcludes(uri) || this.hasCapturedBaseline(filePath) ||
            this.largeFileReminders.has(filePath) || this.isPathIgnored(uri)) { return false; }
        if (this.suppressUnsupportedResource(filePath, state)) { return false; }
        const plan = this.planScannedBaseline(filePath, state, scope);
        if (budget) { this.consumeCandidatePersistenceBudget(filePath, plan, budget); }
        const beforeReason = this.unresolvedBaselineFiles.get(filePath);
        const beforeRevision = this.unresolvedBaselineFiles instanceof UnresolvedBaselineMap
            ? this.unresolvedBaselineFiles.revision : undefined;
        if (plan.kind === 'large') {
            this.largeFileReminders.set(filePath, plan.state);
            this.publishLargeFileReminder(filePath);
        } else if (plan.kind === 'text') {
            this.unresolvedBaselineFiles.delete(filePath);
            this.fileSnapshots.set(filePath, plan.content);
            if (plan.mode !== undefined) { this.fileModes.set(filePath, plan.mode); }
            this.baselineExistingFiles.add(filePath);
        } else if (plan.kind === 'opaque') {
            this.recordOpaqueBaseline(filePath, plan.state);
        } else {
            this.recordUnresolvedBaseline(filePath, plan.reason);
        }
        if (budget) { this.noteCandidateBudgetPublication(filePath, budget, beforeReason, beforeRevision); }
        return true;
    }

    private recordOpaqueBaseline(filePath: string, state: Extract<CurrentFileState, { kind: 'unavailable' }>): void {
        filePath = this.canonicalTrackingPath(filePath);
        // Acceptance is synchronous and owns its safety checks: new callers must
        // not be able to erase dirty buffers or historical scan evidence.
        if (this.hasCapturedBaseline(filePath)) { return; }
        if (this.hasScanUncertainty(filePath)) {
            this.recordUnresolvedBaseline(filePath, 'File changed during baseline scan; before-image is unknown');
            return;
        }
        if (this.hasDirtyDocument(filePath)) {
            this.recordUnresolvedBaseline(filePath, 'Unsupported file has unsaved editor changes; save or discard them before clearing the baseline');
            return;
        }
        if (!this.isStableUnsupportedState(state)) {
            this.recordUnresolvedBaseline(filePath, state.reason);
            return;
        }
        this.postBaselineUnknownFiles.delete(filePath);
        this.unresolvedBaselineFiles.delete(filePath);
        this.fileSnapshots.delete(filePath);
        this.fileModes.delete(filePath);
        this.baselineExistingFiles.delete(filePath);
        this.opaqueBaselineFiles.set(filePath, {
            reason: state.reason,
            size: state.size,
            mtime: state.mtime,
            fingerprint: state.fingerprint
        });
        this.deleteTrackedChange(filePath);
        this.lineChanges.delete(filePath);
        this.markLineChangesUpdated(filePath);
        this.inlineViews.delete(filePath);
        this.schedulePersistState();
    }

    private opaqueBaselineMatches(baseline: OpaqueBaselineState, state: CurrentFileState): boolean {
        if (!this.isStableUnsupportedState(state) || baseline.reason !== state.reason) { return false; }
        return baseline.fingerprint !== undefined && state.fingerprint !== undefined &&
            baseline.size === state.size && baseline.fingerprint === state.fingerprint;
    }

    private reconcileOpaqueBaseline(filePath: string, state: CurrentFileState): boolean {
        const baseline = this.opaqueBaselineFiles.get(filePath);
        if (!baseline) { return false; }
        if (this.hasDirtyDocument(filePath)) {
            this.markFileUnavailable(filePath, 'Disk notification while editor has unsaved content; reconcile disk and buffer before review');
            return true;
        }
        if (this.opaqueBaselineMatches(baseline, state)) {
            if (this.trackedChanges.has(filePath) || this.lineChanges.has(filePath) || this.inlineViews.has(filePath)) {
                this.clearFileReview(filePath);
            }
            return true;
        }
        const reason = state.kind === 'missing'
            ? 'File was deleted after an unsupported baseline was accepted; original content is unavailable'
            : state.kind === 'text'
                ? 'File changed from an unsupported baseline; original content is unavailable'
                : this.isStableUnsupportedState(state)
                    ? 'Unsupported file changed since the baseline; content is available only as a file identity'
                    : state.reason;
        if (state.kind === 'missing' || state.kind === 'text' || this.isStableUnsupportedState(state)) {
            this.markOpaqueReview(filePath, state, reason);
        } else {
            this.markFileUnavailable(filePath, reason);
        }
        return true;
    }

    private recordUnresolvedBaseline(filePath: string, reason: string): void {
        filePath = this.canonicalTrackingPath(filePath);
        this.opaqueBaselineFiles.delete(filePath);
        this.postBaselineUnknownFiles.delete(filePath);
        this.directoryUnknownCandidates.delete(filePath);
        this.unresolvedBaselineFiles.set(filePath, reason);
        this.markFileUnavailable(filePath, reason);
        this.schedulePersistState();
    }

    private captureStableObservedFileIdentity(filePath: string): fs.BigIntStats | undefined {
        try {
            const identity = fs.lstatSync(filePath, { bigint: true });
            return identity.isFile() ? identity : undefined;
        } catch { return undefined; }
    }

    private sameStableObservedFileIdentity(filePath: string, identity: fs.BigIntStats): boolean {
        try {
            const current = fs.lstatSync(filePath, {bigint:true});
            return current.isFile() && identity.isFile() && identity.ino !== 0n && identity.birthtimeNs > 0n &&
                current.dev === identity.dev && current.ino === identity.ino &&
                current.birthtimeNs === identity.birthtimeNs && current.ctimeNs === identity.ctimeNs &&
                current.mtimeNs === identity.mtimeNs && current.size === identity.size;
        } catch { return false; }
    }

    private hasObservedCreation(filePath: string): boolean {
        for (let current = filePath; ; current = path.dirname(current)) {
            const restored = this.restoreEvents.get(current);
            const active = this.activeCreations.get(current);
            if ((active?.duringScan === false && !active.cancelled &&
                (current===filePath || !active.evidenceCurrent) && (!active.evidenceCurrent || active.evidenceCurrent())) ||
                (restored?.kind === 'create' && current===filePath &&
                    !this.queuedEventNeedsObservation(restored))) { return true; }
            for (const job of this.directoryObservations.values()) {
                if (!job.current()) { continue; }
                const creation = job.creations.get(current);
                if (!creation?.current?.()) { continue; }
                try {
                    if (this.supplementalIdentityMatches(fs.lstatSync(current, {bigint:true}), creation.identity)) { return true; }
                } catch { /* A missing/replaced creation cannot prove absence. */ }
            }
            if (path.dirname(current) === current) { return false; }
        }
    }

    private hasUnprovenDirectoryObservation(filePath: string): boolean {
        const owner=this.owningWorkspaceFolderForTraversal(filePath)?.uri.toString();
        for (let current = filePath; ; current = path.dirname(current)) {
            const event = this.restoreEvents.get(current);
            if (event && this.queuedEventNeedsObservation(event)) { return true; }
            if (owner && this.owningWorkspaceFolderForTraversal(current)?.uri.toString()===owner &&
                this.coverageGaps.get(current)?.unprovenDirectoryObservation) { return true; }
            const parent = path.dirname(current);
            if (parent === current) { return false; }
        }
    }

    private planRestoredAddition(filePath: string, scanContextCurrent: boolean): CandidateBaselinePlan {
        if (this.mayHaveSuppressedResource(filePath)) {
            return {kind:'unresolved',reason:'Earlier content was not recorded; explicitly reset the baseline to current disk state before text review'};
        }
        // A file notification is its own proof. The old scan can establish
        // absence only while this candidate's incarnation remains unchanged.
        return this.hasObservedCreation(filePath) || (scanContextCurrent && this.scanCoverage &&
            this.scanCoverage===this.ignoreFingerprint && !this.hasUnprovenDirectoryObservation(filePath))
            ? {kind:'text',content:'',baselineExists:false}
            : {kind:'unresolved',reason:'Prior scan coverage is unknown or ignore rules changed; before-image is unknown'};
    }

    private async discoverRestoredFiles(
        epoch: number, recheckCurrent?: () => boolean, archiveDiscovery = false
    ): Promise<void> {
        const scope=this.effectiveMonitoringScope,generation=this.coverageGeneration;
        const discoveryCurrent=() => this.isCurrentEpoch(epoch) && this.effectiveMonitoringScope===scope &&
            this.coverageGeneration===generation && !this.workspaceContextChanged && (!recheckCurrent || recheckCurrent());
        const candidates = new Map<string, vscode.Uri>();
        const wholeWorkspace = this.effectiveMonitoringScope.kind === 'configured' &&
            this.effectiveMonitoringScope.mode === 'wholeWorkspace';
        const wholeWorkspacePreparationBudget = wholeWorkspace || recheckCurrent || archiveDiscovery
            ? { remainingEntries: this.maxScopePreflightEntries }
            : undefined;
        const durableResourcePaths = wholeWorkspace || recheckCurrent || archiveDiscovery ? new Set([
            ...this.fileSnapshots.keys(),
            ...this.unresolvedBaselineFiles.keys(),
            ...this.opaqueBaselineFiles.keys(), ...this.largeFileReminders.keys()
        ]) : undefined;
        const persistenceBudget = wholeWorkspace || recheckCurrent || archiveDiscovery
            ? this.createCandidatePersistenceBudget()
            : undefined;
        const wholeWorkspaceCapacityGuard: CandidateCapacityGuard | undefined =
            (wholeWorkspace || recheckCurrent || archiveDiscovery) && durableResourcePaths
                ? {
                    remaining: this.remainingCandidatePersistenceSlots(),
                    exemptPaths: new Set([
                        ...durableResourcePaths,
                        ...this.trackedChanges.keys()
                    ]),
                    countedCandidates: new Set<string>()
                }
                : undefined;
        for (const folder of this.getSupportedWorkspaceFolders()) {
            const files = recheckCurrent || archiveDiscovery
                ? (await this.enumerateConfiguredCandidateFiles(
                    this.effectiveMonitoringScope.kind === 'configured' ? this.effectiveMonitoringScope : undefined,
                    epoch, folder.uri.fsPath,
                    wholeWorkspaceCapacityGuard, wholeWorkspacePreparationBudget, recheckCurrent
                )).map(filePath => vscode.Uri.file(this.canonicalTrackingPath(filePath)))
                : await this.findScopeFilesUnderDirectory(
                folder.uri.fsPath,
                wholeWorkspacePreparationBudget,
                wholeWorkspaceCapacityGuard,
                {respectPendingScope:true}
            );
            if (!this.isCurrentEpoch(epoch) || (recheckCurrent && !recheckCurrent())) { return; }
            for (const uri of files) { candidates.set(uri.fsPath, uri); }
        }
        for (const doc of vscode.workspace.textDocuments) {
            if (doc.uri.scheme !== 'file' || this.isPathIgnored(doc.uri)) { continue; }
            const canonical = this.canonicalTrackingPath(doc.uri.fsPath);
            const canonicalUri = vscode.Uri.file(canonical);
            if (this.isPathIgnored(canonicalUri)) { continue; }
            if (wholeWorkspaceCapacityGuard &&
                !wholeWorkspaceCapacityGuard.exemptPaths.has(canonical) &&
                !this.trackedChanges.has(canonical) &&
                !wholeWorkspaceCapacityGuard.countedCandidates.has(canonical)) {
                if (wholeWorkspaceCapacityGuard.remaining <= 0) {
                    throw new Error(
                        'Monitoring scope snapshot capacity would exceed the remaining per-category persistence slots; add explicit exclusions before retrying.'
                    );
                }
                wholeWorkspaceCapacityGuard.countedCandidates.add(canonical);
                wholeWorkspaceCapacityGuard.remaining--;
            }
            candidates.set(canonical, canonicalUri);
        }

        const plannedAdditions: Array<{ filePath: string; plan: CandidateBaselinePlan; contextCurrent?: () => boolean }> = [];
        for (const uri of candidates.values()) {
            if (!this.isCurrentEpoch(epoch)) { return; }
            const filePath = uri.fsPath;
            if (uri.scheme !== 'file' || this.isPathIgnored(uri) ||
                this.fileSnapshots.has(filePath) || this.unresolvedBaselineFiles.has(filePath) || this.opaqueBaselineFiles.has(filePath) || this.largeFileReminders.has(filePath)) { continue; }
            const contextCurrent=this.captureFileCreationContext(uri, {allowMissing:true});
            if (await this.isUntrackedDirectory(uri)) { continue; }
            if (!this.isCurrentEpoch(epoch)) { return; }
            if (this.isPathIgnored(uri) || this.fileSnapshots.has(filePath) || this.unresolvedBaselineFiles.has(filePath) || this.opaqueBaselineFiles.has(filePath) || this.largeFileReminders.has(filePath)) { continue; }
            if (this.onlyRecordReviewableText()) {
                const state = await this.readFileSnapshot(uri);
                if (!this.isCurrentEpoch(epoch) || (recheckCurrent && !recheckCurrent())) { return; }
                if (this.suppressUnsupportedResource(filePath, state)) { continue; }
            }
            const plan=this.planRestoredAddition(filePath,contextCurrent?.() ?? false);
            if (persistenceBudget) {
                this.consumeCandidatePersistenceBudget(filePath, plan, persistenceBudget);
            }
            plannedAdditions.push({ filePath, plan, contextCurrent });
        }

        if (!this.isCurrentEpoch(epoch)) { return; }
        if (!discoveryCurrent()) { throw new Error('Observation ownership changed during restored discovery; original before-images are preserved'); }
        // Planning yielded between candidates. Reclassify at the synchronous
        // publication boundary: old proof may be revoked or valid proof may
        // have arrived. Existing historical Unknown is never upgraded here.
        const publicationBudget=persistenceBudget ? this.createCandidatePersistenceBudget() : undefined;
        const publishableAdditions = plannedAdditions.flatMap(({ filePath, contextCurrent }) => {
            const uri = vscode.Uri.file(filePath);
            if (this.isPathIgnored(uri) || this.fileSnapshots.has(filePath) ||
                this.unresolvedBaselineFiles.has(filePath) || this.opaqueBaselineFiles.has(filePath) ||
                this.largeFileReminders.has(filePath)) { return []; }
            try { if (!fs.lstatSync(filePath).isFile()) { this.queueRestoreEvent(uri,'change',true);return []; } }
            catch(error) { if (!this.isFileNotFound(error)) { this.queueRestoreEvent(uri,'change',true);return []; } }
            const plan=this.planRestoredAddition(filePath,contextCurrent?.() ?? false);
            if (publicationBudget) { this.consumeCandidatePersistenceBudget(filePath,plan,publicationBudget); }
            return [{filePath,plan}];
        });
        if (!discoveryCurrent()) { return; }
        if (publicationBudget) {
            this.validateCandidatePersistenceProjection(publicationBudget);
        }
        this.validateRestoreAdditionsProjection(publishableAdditions);

        const unresolvedReviews: Array<{ filePath: string; reason: string }> = [];
        for (const { filePath, plan } of publishableAdditions) {
            const beforeReason = this.unresolvedBaselineFiles.get(filePath);
            const beforeRevision = this.unresolvedBaselineFiles instanceof UnresolvedBaselineMap
                ? this.unresolvedBaselineFiles.revision : undefined;
            if (plan.kind === 'text') {
                this.fileSnapshots.set(filePath, plan.content);
                this.fileModes.delete(filePath);
                this.baselineExistingFiles.delete(filePath);
            } else if (plan.kind === 'unresolved') {
                this.opaqueBaselineFiles.delete(filePath);
                this.postBaselineUnknownFiles.delete(filePath);
                this.unresolvedBaselineFiles.set(filePath, plan.reason);
                unresolvedReviews.push({ filePath, reason: plan.reason });
            } else {
                throw new Error('Unexpected opaque restore candidate');
            }
            if (publicationBudget) {
                this.noteCandidateBudgetPublication(
                    filePath,
                    publicationBudget,
                    beforeReason,
                    beforeRevision
                );
            }
        }
        if (publicationBudget) {
            this.validateCandidatePersistenceProjection(publicationBudget);
        }
        if (publishableAdditions.length > 0 && !await this.flushPendingPersistence()) {
            throw new Error('Restored additions could not be persisted');
        }
        if (!discoveryCurrent()) { return; }
        for (const { filePath, reason } of unresolvedReviews) {
            this.markFileUnavailable(filePath, reason);
        }
    }

    private normalizeRestoredDirectorySentinels(): boolean {
        let changed = false;
        for (const [filePath, baseline] of [...this.fileSnapshots]) {
            if (baseline !== '' || this.baselineExistingFiles.has(filePath) ||
                this.pendingScopeExplicitlyExcludes(vscode.Uri.file(filePath), true) ||
                this.validateResourceTarget(filePath)) {
                continue;
            }
            let stat: fs.Stats;
            try { stat = fs.lstatSync(filePath); }
            catch { continue; }
            if (!stat.isDirectory() || stat.isSymbolicLink()) { continue; }

            const priorReason = this.coverageGaps.get(filePath)?.file?.reason;
            this.fileSnapshots.delete(filePath);
            this.fileModes.delete(filePath);
            this.unresolvedBaselineFiles.delete(filePath);
            this.postBaselineUnknownFiles.delete(filePath);
            this.clearFileReview(filePath, true);
            this.clearCoverageGap(filePath, 'file', false);
            this.setSubtreeCoverageGap(
                filePath,
                'legacy-directory-sentinel',
                priorReason ?? 'Restored directory coverage requires subtree reconciliation'
            );
            changed = true;
        }
        return changed;
    }

    private async rebuildTrackedChangesFromSnapshots(): Promise<void> {
        const epoch = this.sessionEpoch;
        this.clearTrackedChanges();
        this.lineChanges.clear();
        this.resetChangeBlocksCaches();
        this.inlineViews.clear();

        const restoredGapReviewPaths = new Set<string>();
        for (const filePath of this.retainedReviewPaths) {
            if (this.preserveUnverifiedRootReview(filePath)) { restoredGapReviewPaths.add(filePath); }
        }
        for (const [filePath, record] of this.coverageGaps) {
            const evidence = record.file;
            if (!evidence || restoredGapReviewPaths.has(filePath)) { continue; }
            const hasBaselineEvidence = this.fileSnapshots.has(filePath) ||
                this.opaqueBaselineFiles.has(filePath) ||
                this.unresolvedBaselineFiles.has(filePath);
            if (!hasBaselineEvidence) { continue; }
            const uri = vscode.Uri.file(filePath);
            if (this.isPathIgnored(uri, false, true, false)) { continue; }
            this.markFileUnavailable(filePath, evidence.reason);
            restoredGapReviewPaths.add(filePath);
        }

        for (const filePath of [...this.largeFileReminders.keys()]) {
            if (this.isPathIgnored(vscode.Uri.file(filePath))) { continue; }
            await this.readFileAndUpdate(filePath, vscode.Uri.file(filePath));
        }
        const snapshotPaths = Array.from(this.fileSnapshots.keys());

        await this.runWithConcurrency(snapshotPaths, 8, async (filePath) => {
            if (restoredGapReviewPaths.has(filePath) || this.largeFileReminders.has(filePath)) { return; }
            const uri = vscode.Uri.file(filePath);
            if (this.isPathIgnored(uri)) {
                return;
            }

            const currentState = await this.readCurrentFileState(filePath);
            if (!this.isCurrentEpoch(epoch)) { return; }
            if (this.reconcileLargeFileReminder(filePath, currentState)) { return; }
            if (currentState.kind === 'text') {
                this.updateTrackedDiff(filePath, currentState.content);
                return;
            }

            if (currentState.kind === 'missing' && this.baselineExistingFiles.has(filePath)) {
                this.updateTrackedDiff(filePath, '', { currentExists: false });
            } else if (currentState.kind === 'unavailable') {
                if (currentState.targetKind === 'directory') {
                    if (this.baselineExistingFiles.has(filePath)) {
                        this.markFileUnavailable(
                            filePath,
                            'A baseline file is now a directory; file actions are disabled while the replacement directory is preserved'
                        );
                    } else {
                        this.clearAbsentDirectorySentinel(filePath);
                    }
                } else if (this.isStableUnsupportedState(currentState)) {
                    this.markOpaqueReview(
                        filePath,
                        currentState,
                        this.baselineExistingFiles.has(filePath)
                            ? 'Text baseline changed to a read-only unsupported file'
                            : 'Read-only unsupported file was created after the baseline'
                    );
                } else {
                    this.markFileUnavailable(filePath, currentState.reason);
                }
            }
        });
        if (!this.isCurrentEpoch(epoch)) { return; }
        const opaquePaths = Array.from(this.opaqueBaselineFiles.keys());
        await this.runWithConcurrency(opaquePaths, 8, async (filePath) => {
            if (restoredGapReviewPaths.has(filePath) || this.largeFileReminders.has(filePath)) { return; }
            const uri = vscode.Uri.file(filePath);
            if (this.isPathIgnored(uri)) { return; }
            const currentState = await this.readCurrentFileState(filePath);
            if (!this.isCurrentEpoch(epoch)) { return; }
            if (!this.reconcileLargeFileReminder(filePath, currentState)) { this.reconcileOpaqueBaseline(filePath, currentState); }
        });
        if (!this.isCurrentEpoch(epoch)) { return; }
        for (const [filePath, reason] of this.unresolvedBaselineFiles) {
            if (restoredGapReviewPaths.has(filePath) || this.largeFileReminders.has(filePath)) { continue; }
            if (!this.isPathIgnored(vscode.Uri.file(filePath))) {
                this.markFileUnavailable(filePath, reason);
            }
        }
    }

    private isLikelyBinaryContent(content: Uint8Array): boolean {
        if (content.length === 0) {
            return false;
        }

        // A textual header does not make a binary payload safe to edit.
        if (content.includes(0)) { return true; }
        const sampleSize = Math.min(content.length, 8192);
        let nonPrintableCount = 0;

        for (let i = 0; i < sampleSize; i++) {
            const byte = content[i];


            const isAsciiControl = byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d;
            const isDel = byte === 0x7f;
            if (isAsciiControl || isDel) {
                nonPrintableCount++;
            }
        }

        return nonPrintableCount / sampleSize > 0.3;
    }

    private async runWithConcurrency<T>(
        items: T[],
        limit: number,
        worker: (item: T) => Promise<void>
    ): Promise<void> {
        let index = 0;
        let failed = false;
        let failure: unknown;
        const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (!failed && index < items.length) {
                const current = items[index++];
                try { await worker(current); }
                catch (error) {
                    if (!failed) { failure = error; }
                    failed = true;
                }
            }
        });
        await Promise.all(workers);
        if (failed) { throw failure; }
    }

    private async yieldToEventLoop(): Promise<void> {
        await new Promise(resolve => setTimeout(resolve, 0));
    }

    private async processPendingExternalChanges(observeStopped = false): Promise<void> {
        const epoch = this.sessionEpoch;
        if (this.pendingExternalChanges.size === 0) {
            return;
        }

        const pending = Array.from(this.pendingExternalChanges);
        this.pendingExternalChanges.clear();

        for (const filePath of pending) {
            if ((!this.isRecording && !observeStopped) || !this.isCurrentEpoch(epoch)) {
                return;
            }

            const uri = vscode.Uri.file(filePath);
            if (this.isPathIgnored(uri)) {
                continue;
            }

            await this.readFileAndUpdate(filePath, uri);
        }
    }

    private markScanEvent(filePath: string): boolean {
        if (this.snapshotInitialized || this.hasCapturedBaseline(filePath) || this.largeFileReminders.has(filePath)) { return false; }
        // Register before any await so scanners and editor opens cannot adopt
        // these bytes. Keep directory markers too, to protect their children.
        this.scanUncertainFiles.add(filePath);
        return true;
    }

    private async isUntrackedDirectory(uri: vscode.Uri): Promise<boolean> {
        // A tracked file replaced with a directory must still report a conflict.
        if (this.baselineExistingFiles.has(uri.fsPath) || this.opaqueBaselineFiles.has(uri.fsPath)) { return false; }
        try {
            return !!((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory);
        } catch (error) {
            // A local native event can arrive before the workspace provider sees
            // the new directory. Classify metadata only; coverage still needs
            // the existing watch/scan/persistence proof. Permission failures
            // continue through the normal unavailable-file reader.
            if (this.isFileNotFound(error)) {
                try { return fs.lstatSync(uri.fsPath).isDirectory(); }
                catch { /* The normal reader retains the actual failure. */ }
            }
            // Let the normal reader report missing/unreadable files.
            return false;
        }
    }

    private async reconcileDirectoryObservation(
        uri: vscode.Uri, epoch: number, creationIdentity?: fs.BigIntStats, trigger?: 'live-change'
    ): Promise<void> {
        const folder = this.owningWorkspaceFolderForTraversal(uri.fsPath);
        const scope = this.effectiveMonitoringScope;
        if (!folder || scope.kind !== 'configured' || this.persistenceFailed) { return; }
        // Callers have proved this is a directory. A file-policy probe misses
        // directory-only ignores; configured includes still override them here.
        if (this.isPathIgnored(uri, true)) { return; }
        if (!this.coverageGaps.get(uri.fsPath)?.subtree) {
            this.setUnprovenDirectoryCoverageGap(uri.fsPath, 'supplemental-watcher-directory-change-gap',
                'Directory observation is being verified; if verification cannot complete, recheck observation coverage.');
        }
        const overlapping = [...this.directoryObservations].find(([, job]) => job.active() &&
            job.workspaceRoot === folder.uri.toString() &&
            (this.pathBelongsToRoot(uri.fsPath, job.directory) || this.pathBelongsToRoot(job.directory, uri.fsPath)));
        const root = overlapping?.[0] ?? [...this.supplementalCoverageRoots].find(target =>
            this.pathBelongsToRoot(uri.fsPath, target) && this.workspaceFolderOwnsTraversalPath(folder, target)) ?? uri.fsPath;
        const previous = this.directoryObservations.get(root);
        if (previous?.active()) {
            previous.settleSignal?.(trigger === 'live-change' && previous.directory === uri.fsPath &&
                this.canReuseSupplementalDirectoryOwner(uri.fsPath, epoch));
            if (creationIdentity && (previous.creations.has(uri.fsPath) || previous.creations.size < this.maxImportedDirectoryWatchers)) {
                const current = this.captureFileCreationContext(uri, {createdDirectory:creationIdentity});
                previous.creations.get(uri.fsPath)?.current?.release?.();
                previous.creations.set(uri.fsPath, {identity:creationIdentity,current});
            }
            // Coalesce affected siblings at their common owned ancestor. Never
            // extend this bounded job across a nested workspace boundary.
            while (!this.pathBelongsToRoot(uri.fsPath, previous.directory)) {
                previous.directory = path.dirname(previous.directory);
            }
            previous.dirty = true;
            return previous.done;
        }
        if (this.directoryObservations.size >= this.maxImportedDirectoryWatchers) { return; }
        const generation = this.coverageGeneration;
        const policy = this.watcherCoverageRevision;
        const job = { directory: uri.fsPath, workspaceRoot: folder.uri.toString(), dirty: false, done: Promise.resolve(),
            settleSignal: undefined as ((repeat: boolean) => void) | undefined,
            creations: new Map<string, {identity:fs.BigIntStats;current?:CreationCheck}>(creationIdentity
                ? [[uri.fsPath, {identity:creationIdentity,current:this.captureFileCreationContext(uri, {createdDirectory:creationIdentity})}]] : []),
            active: () => false, current: () => false };
        const active = (): boolean => this.isCurrentEpoch(epoch) && this.isRecording && this.externalWatcherEnabled &&
            this.directoryObservations.get(root) === job && this.effectiveMonitoringScope === scope &&
            this.coverageGeneration === generation && this.watcherCoverageRevision === policy &&
            this.snapshotInitialized && this.restoringEpoch === undefined &&
            !this.baselineTransaction && !this.scopeApplyPreflight && this.activeScopeApplications === 0 &&
            !this.pendingMonitoringScope && !this.recoveryBlocked &&
            !this.gitContextPending && this.pausedGitRepositories.size === 0 && !this.workspaceContextChanged &&
            !vscode.workspace.textDocuments.some(document => document.uri.scheme === 'file' && document.isDirty &&
                this.pathBelongsToRoot(document.uri.fsPath, job.directory)) &&
            this.owningWorkspaceFolderForTraversal(uri.fsPath)?.uri.toString() === folder.uri.toString();
        const current = (): boolean => active() && !this.baselineBuilding && this.runtimeBaselinePublications.size === 0;
        job.active = active;
        job.current = current;
        this.directoryObservations.set(root, job);
        job.done = (async () => {
            // The gap is already visible. For an existing live owner, batch
            // repeated directory notifications before spending a proof pass.
            // New ownership, explicit creations and recovery must not wait.
            const quietMs = 180;
            const waitForBurst = () => new Promise<boolean>(resolve => {
                const finish = (deadlineReached: boolean) => {
                    clearTimeout(quiet);
                    clearTimeout(deadline);
                    job.settleSignal = undefined;
                    resolve(deadlineReached);
                };
                const deadline = setTimeout(() => finish(true), 1500);
                let quiet = setTimeout(() => finish(false), quietMs);
                job.settleSignal = repeat => {
                    if (!repeat) { finish(false); return; }
                    clearTimeout(quiet);
                    quiet = setTimeout(() => finish(false), quietMs);
                };
            });
            const canBatch = () => trigger === 'live-change' && job.directory === uri.fsPath &&
                job.creations.size === 0 && active() && this.canReuseSupplementalDirectoryOwner(uri.fsPath, epoch);
            let deadlineReached = canBatch() && await waitForBurst();
            const budget = { remainingEntries: this.maxScopePreflightEntries };
            const settlePreparation = async (directory?: string): Promise<boolean> => {
                if (!active() || (directory !== undefined && job.directory !== directory) || this.persistenceFailed) { return false; }
                // Await only the current finite set, without collecting more
                // batches here. Later writes must still pass the ordinary
                // guard; waiting never grants another proof pass.
                const publications = await Promise.allSettled([...this.runtimeBaselinePublications]);
                return publications.every(result => result.status === 'fulfilled' && result.value) &&
                    current() && (directory === undefined || job.directory === directory) && !this.persistenceFailed;
            };
            // Keep two actual proof passes and two preparation interruptions
            // without progress. Pre-proof coalescing moves strictly upward
            // within this workspace, so path depth bounds that progress without
            // consuming proof passes. All passes share the traversal budget.
            // A save failure must stop further passes without invalidating the
            // current pass's rollback/coverage-failure publication.
            let preparationProgress=this.maxScopePreflightEntries;
            let preparations=0;
            const interruptedPreparation=(directory:string,version:number):void=>{
                // Upward coalescing is bounded by path depth. Completed Ready
                // publications are progress too, but consume their own finite
                // allowance without spending entries from the actual scan.
                if(job.directory!==directory){return;}
                const progress=this.baselineCompletionVersion-version;
                if(progress>0 && progress<=preparationProgress){
                    preparationProgress-=progress;preparations=0;
                }else{preparations++;}
            };
            for (let proofs=0; proofs<2 && preparations<2 && active() && !this.persistenceFailed;) {
                // An independent file creation briefly holds the same Ready
                // publication guard. Wait for that exact finite set of writes;
                // no proof may run while it is held. Other lifecycle guards
                // still cancel the job, and new activity cannot add passes.
                const beforePreparation=job.directory;
                const beforeVersion=this.baselineCompletionVersion;
                if (!await settlePreparation()) {
                    interruptedPreparation(beforePreparation,beforeVersion);
                    continue;
                }
                job.dirty = false;
                const directory = job.directory;
                // A normal delete can finish while this observation awaits
                // ignore discovery. Its new reconstruction owner supersedes
                // the old incarnation, including any delayed scan failure.
                let identity: fs.BigIntStats;
                try {
                    identity=fs.lstatSync(directory,{bigint:true});
                    if(!identity.isDirectory() || identity.isSymbolicLink()){break;}
                } catch {
                    if(this.confirmedMissingDirectory(directory)){
                        await this.onExternalFileDeleted(vscode.Uri.file(directory));
                    }
                    break;
                }
                const observationCurrent=():boolean=>{
                    if(!current() || job.directory!==directory){return false;}
                    try{return this.supplementalIdentityMatches(fs.lstatSync(directory,{bigint:true}),identity);}
                    catch{return false;}
                };
                let publicationVersion = this.baselineCompletionVersion;
                const preparationVersion=publicationVersion;
                let proofBegan=false;
                const observation: DirectoryObservation = { current: observationCurrent,
                    settlePreparation: () => settlePreparation(directory), budget,
                    confirmQuiet: deadlineReached ? () => new Promise(resolve => setTimeout(resolve, quietMs)) : undefined,
                    beginProof: target => {
                        if (target === directory) {
                            proofBegan=true;
                            // The proof covers notifications and publications
                            // already settled during preparation. Only later
                            // activity can require the bounded follow-up.
                            publicationVersion = this.baselineCompletionVersion;
                            job.dirty = false;
                        }
                    } };
                await this.onExternalFileCreated(vscode.Uri.file(directory), false, undefined, false, observation);
                // A parent can take over while the child is still acquiring
                // watchers. No child scan began in that case. The root moves
                // strictly upward and the shared traversal budget is not reset.
                const supersededHandoff = observation.interruptedHandoffPath === directory && job.directory !== directory;
                if (proofBegan && !supersededHandoff) { proofs++; }
                else { interruptedPreparation(directory, preparationVersion); }
                if (!job.dirty && publicationVersion === this.baselineCompletionVersion) { break; }
                // If activity interrupted a forced proof, batch the remaining
                // burst before using the one follow-up. Never add proof passes.
                if (proofBegan && !supersededHandoff && proofs === 1 && deadlineReached && canBatch()) {
                    deadlineReached = await waitForBurst();
                }
            }
        })().finally(() => {
            for (const creation of job.creations.values()) { creation.current?.release?.(); }
            if (this.directoryObservations.get(root) === job) { this.directoryObservations.delete(root); }
        });
        return job.done;
    }

    private async onExternalFileChanged(uri: vscode.Uri): Promise<void> {
        if (uri.scheme === 'file') { uri = vscode.Uri.file(this.canonicalTrackingPath(uri.fsPath)); }
        const epoch = this.sessionEpoch;
        if (!this.isRecording || !this.externalWatcherEnabled) {
            return;
        }

        if (uri.scheme !== 'file') {
            return;
        }

        if (this.deferMissingDirectoryRetirementEvent(uri,'change') || this.deferCoverageRecheckEvent(uri, 'change')) { return; }
        if (this.deferInitialIgnoreEvent(uri)) { return; }
        const filePath = uri.fsPath;
        this.recordBaselineTransactionEvent(uri, 'change');
        if (this.scopeApplyPreflight && this.pendingScopeExplicitlyExcludes(uri)) {
            this.preserveDeferredScopeApplyEvent(filePath);
            return;
        }
        if (this.deferPendingScopeEvent(uri)) { return; }
        if (this.isPathIgnored(uri)) {
            return;
        }

        if (this.retainCoverageGapReview(filePath)) { return; }
        const operationId = this.beginExternalOperation(uri, 'change');
        try {
            const scanEvent = this.markScanEvent(filePath);
            const directory = await this.isUntrackedDirectory(uri);
            if (!this.isCurrentEpoch(epoch)) { return; }
            if (directory) {
                if (!scanEvent) { await this.reconcileDirectoryObservation(uri, epoch, undefined, 'live-change'); }
                return;
            }
            if (scanEvent) {
                this.pendingExternalChanges.add(filePath);
                this.recordUnresolvedBaseline(filePath, 'File changed during baseline scan; before-image is unknown');
                return;
            }

            const doc = vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && this.canonicalTrackingPath(d.uri.fsPath) === filePath);
            if (doc && doc.isDirty) {
                // A watcher can publish the save before VS Code clears isDirty.
                // Accept only exact before/after bytes of this serialized edit.
                // A third identity invalidates it even if the file changes back.
                const edit = this.activeReviewedEdit;
                if (edit && edit.review.filePath === filePath && edit.document === doc && !doc.isClosed &&
                    edit.version + 1 === doc.version && edit.next === doc.getText() && this.matchesReview(edit.review) &&
                    (this.diskIdentityStillCurrent(filePath, { kind: 'text', content: edit.next }) ||
                        this.diskIdentityStillCurrent(filePath, { kind: 'text', content: edit.content }))) { return; }
                this.markFileUnavailable(filePath, 'External change while editor has unsaved content; reconcile disk and buffer before review');
                return;
            }

            if (this.scopeApplyPreflight) {
                await this.readFileAndUpdate(filePath, uri);
                return;
            }

            const existingTimer = this.externalChangeTimers.get(filePath);
            if (existingTimer) {
                clearTimeout(existingTimer);
            }

            const timer = setTimeout(() => {
                this.externalChangeTimers.delete(filePath);
                const readOperationId = this.beginExternalOperation(uri, 'change');
                void (async () => {
                    try {
                        if (!this.isRecording || !this.externalWatcherEnabled || !this.isCurrentEpoch(epoch)) {
                            return;
                        }
                        if (this.isPathIgnored(uri)) {
                            return;
                        }
                        await this.readFileAndUpdate(filePath, uri);
                    } finally {
                        this.endExternalOperation(readOperationId);
                    }
                })().catch(() => undefined);
            }, 120);

            this.externalChangeTimers.set(filePath, timer);
        } finally {
            this.endExternalOperation(operationId);
        }
    }

    private onDocumentOpened(doc: vscode.TextDocument): void {
        if (doc.uri.scheme === 'file') { this.freshTextOnlyAdmissions.delete(this.canonicalTrackingPath(doc.uri.fsPath)); }
        this.ensureSnapshotForDocument(doc);
    }

    private async markCreatedDirectoryUnavailable(
        filePath: string,
        reason: string,
        duringScan: boolean,
        epoch: number,
        refreshVersion?: number,
        schedule = true
    ): Promise<void> {
        const isCurrent = () => this.isCurrentEpoch(epoch) && (refreshVersion === undefined || refreshVersion === this.ignoreRefreshVersion);
        if (!isCurrent()) { return; }
        const historicalFileEvidence = this.baselineExistingFiles.has(filePath) || this.opaqueBaselineFiles.has(filePath);
        if (!historicalFileEvidence) {
            // A directory coverage obligation is not an absent text-file baseline.
            // Remove only synthetic/unverified file projections; real file
            // before-images remain protected by the branch below.
            if (this.fileSnapshots.has(filePath) && !this.baselineExistingFiles.has(filePath)) {
                this.clearAbsentDirectorySentinel(filePath);
            }
            this.unresolvedBaselineFiles.delete(filePath);
            this.postBaselineUnknownFiles.delete(filePath);
            this.clearCoverageGap(filePath, 'file', false);
            this.clearFileReview(filePath, true);
        } else {
            this.markFileUnavailable(
                filePath,
                'A baseline file is now a directory; file actions are disabled while the replacement directory is preserved'
            );
        }
        if (!isCurrent()) { return; }
        const deferred=this.coverageGaps.get(filePath)?.subtree;
        const preserveDeferred=deferred?.reasonCode==='coverage-recheck-incomplete' ||
            (deferred?.reasonCode==='directory-runtime-coverage-gap' && deferred.reason.startsWith(DIRECTORY_PUBLICATION_REASON));
        this.setUnprovenDirectoryCoverageGap(
            filePath,
            preserveDeferred ? deferred!.reasonCode : duringScan ? 'directory-scan-coverage-gap' : 'directory-runtime-coverage-gap',
            preserveDeferred ? (deferred.reason.includes(reason) ? deferred.reason : `${deferred.reason} ${reason}`).slice(0,1000) : reason,
            schedule
        );
    }

    private captureImportedDirectoryRollbackState(root: string): ImportedDirectoryRollbackState {
        const resolvedRoot = path.resolve(root);
        const ownsPath = (targetPath: string): boolean =>
            path.resolve(targetPath) === resolvedRoot || this.pathBelongsToRoot(targetPath, resolvedRoot);
        const scopedMap = <T>(source: Map<string, T>, clone: (value: T) => T = value => value): Map<string, T> =>
            new Map([...source].filter(([targetPath]) => ownsPath(targetPath))
                .map(([targetPath, value]) => [targetPath, clone(value)]));
        const scopedSet = (source: Set<string>): Set<string> =>
            new Set([...source].filter(targetPath => ownsPath(targetPath)));

        return {
            fileSnapshots: scopedMap(this.fileSnapshots),
            fileModes: scopedMap(this.fileModes),
            baselineExistingFiles: scopedSet(this.baselineExistingFiles),
            unresolvedBaselineFiles: scopedMap(this.unresolvedBaselineFiles),
            opaqueBaselineFiles: scopedMap(this.opaqueBaselineFiles, value => ({ ...value })),
            largeFileReminders: scopedMap(this.largeFileReminders),
            trackedChanges: scopedMap(this.trackedChanges, value => ({
                ...value,
                changes: value.changes.map(change => ({ ...change })),
                timestamp: new Date(value.timestamp)
            })),
            lineChanges: scopedMap(this.lineChanges, value => value.map(change => ({ ...change }))),
            inlineViews: scopedMap(this.inlineViews, value => ({
                ...value,
                lineTypes: [...value.lineTypes]
            })),
            postBaselineUnknownFiles: scopedSet(this.postBaselineUnknownFiles),
            retainedReviewPaths: scopedSet(this.retainedReviewPaths),
            coverageGaps: scopedMap(this.coverageGaps, value => ({
                ...value,
                file: value.file ? { ...value.file } : undefined,
                subtree: value.subtree ? { ...value.subtree } : undefined
            })),
            pendingReconciliation: scopedSet(this.pendingImportedDirectoryReconciliation),
            // releaseScopeBaselineData() can remove an absence sentinel's Undo
            // item. Preserve only records that touch this subtree so unrelated
            // concurrent history remains outside this local rollback.
            revertHistory: this.revertHistory
                .map(record => ({
                    ...record,
                    items: record.items.filter(item => ownsPath(item.filePath)).map(item => ({
                        ...item,
                        before: { ...item.before },
                        after: { ...item.after }
                    }))
                }))
                .filter(record => record.items.length > 0)
        };
    }

    private restoreImportedDirectoryRollbackState(
        root: string,
        previous: ImportedDirectoryRollbackState,
        preservedPaths?: ReadonlySet<string>
    ): void {
        const resolvedRoot = path.resolve(root);
        const ownsPath = (targetPath: string): boolean =>
            (path.resolve(targetPath) === resolvedRoot || this.pathBelongsToRoot(targetPath, resolvedRoot)) && !preservedPaths?.has(targetPath);
        const observedSources=[...this.coverageGaps].filter(([target,record])=>ownsPath(target) && record.unprovenDirectoryObservation)
            .map(([target])=>target);
        const restoreMap = <T>(target: Map<string, T>, snapshot: Map<string, T>): void => {
            for (const targetPath of [...target.keys()]) {
                if (ownsPath(targetPath)) { target.delete(targetPath); }
            }
            for (const [targetPath, value] of snapshot) { if (ownsPath(targetPath)) { target.set(targetPath, value); } }
        };
        const restoreSet = (target: Set<string>, snapshot: Set<string>): void => {
            for (const targetPath of [...target]) {
                if (ownsPath(targetPath)) { target.delete(targetPath); }
            }
            for (const targetPath of snapshot) { if (ownsPath(targetPath)) { target.add(targetPath); } }
        };

        restoreMap(this.fileSnapshots, previous.fileSnapshots);
        restoreMap(this.fileModes, previous.fileModes);
        restoreSet(this.baselineExistingFiles, previous.baselineExistingFiles);
        restoreMap(this.unresolvedBaselineFiles, previous.unresolvedBaselineFiles);
        restoreMap(this.opaqueBaselineFiles, previous.opaqueBaselineFiles);
        restoreMap(this.largeFileReminders, previous.largeFileReminders);
        restoreMap(this.trackedChanges, previous.trackedChanges);
        restoreMap(this.lineChanges, previous.lineChanges);
        restoreMap(this.inlineViews, previous.inlineViews);
        restoreSet(this.postBaselineUnknownFiles, previous.postBaselineUnknownFiles);
        restoreSet(this.retainedReviewPaths, previous.retainedReviewPaths);
        restoreMap(this.coverageGaps, previous.coverageGaps);
        for(const target of observedSources){
            this.coverageGaps.set(target,{...this.coverageGaps.get(target),unprovenDirectoryObservation:true});
        }
        restoreSet(this.pendingImportedDirectoryReconciliation, previous.pendingReconciliation);

        const retainedHistory = this.revertHistory
            .map(record => ({ ...record, items: record.items.filter(item => !ownsPath(item.filePath)) }))
            .filter(record => record.items.length > 0);
        const byId = new Map(retainedHistory.map(record => [record.id, record]));
        for (const record of previous.revertHistory) {
            const items=record.items.filter(item => ownsPath(item.filePath));
            if (items.length === 0) { continue; }
            const current = byId.get(record.id);
            if (current) {
                current.items.push(...items.map(item => ({
                    ...item,
                    before: { ...item.before },
                    after: { ...item.after }
                })));
            } else {
                const restored = {
                    ...record,
                    items: items.map(item => ({
                        ...item,
                        before: { ...item.before },
                        after: { ...item.after }
                    }))
                };
                retainedHistory.push(restored);
                byId.set(restored.id, restored);
            }
        }
        this.revertHistory = retainedHistory;
        this.resetChangeBlocksCaches();
        this.trackedChangesVersion++;
        this.trackedChangesCacheVersion = -1;
        this.emitTrackChangesEvent({ fullRefresh: true, baselineChanged: true });
    }

    private clearAbsentDirectorySentinel(filePath: string): boolean {
        if (!this.fileSnapshots.has(filePath) || this.baselineExistingFiles.has(filePath)) {
            return false;
        }
        const hadTrackedChange = this.trackedChanges.has(filePath);
        const hadLineChanges = this.lineChanges.has(filePath);
        const hadInlineView = this.inlineViews.has(filePath);
        this.releaseScopeBaselineData(filePath);
        this.deleteTrackedChange(filePath);
        this.lineChanges.delete(filePath);
        if (hadLineChanges) { this.markLineChangesUpdated(filePath); }
        this.inlineViews.delete(filePath);
        this.invalidateChangeBlocksCache(filePath);
        if (hadTrackedChange || hadLineChanges || hadInlineView) {
            this.emitTrackChangesEvent({ removedFiles: [filePath], baselineChanged: true });
        }
        return true;
    }

    private async onExternalFileCreatedEvent(uri: vscode.Uri): Promise<void> {
        if (uri.scheme === 'file') { uri = vscode.Uri.file(this.canonicalTrackingPath(uri.fsPath)); }
        if (this.deferMissingDirectoryRetirementEvent(uri,'create')) { return; }
        const filePath = uri.fsPath;
        const epoch=this.sessionEpoch;
        if (uri.scheme==='file' && this.isRecording && this.externalWatcherEnabled && !this.isPathIgnored(uri)) {
            let regularFile=false;
            try { regularFile=fs.lstatSync(filePath).isFile(); } catch { /* The ordinary reader handles missing paths. */ }
            if (regularFile) {
                // Direct and queued file notifications share revocation, owner
                // identity and type checks across every asynchronous boundary.
                await this.replayQueuedCreation({uri,kind:'create',creationCurrent:this.captureFileCreationContext(uri, {pinParent:true}) ?? (()=>false)});
                if (this.isCurrentEpoch(epoch) && this.pendingMonitoringScope && this.deferPendingScopeEvent(uri)) { return; }
                if (this.isCurrentEpoch(epoch) && this.restoringEpoch===undefined && this.coverageRecheckEpoch===undefined &&
                    this.restoreEvents.has(filePath)) { await this.drainRestoreEvents(epoch); }
                return;
            }
        }
        if (uri.scheme === 'file' && this.isRecording && this.externalWatcherEnabled &&
            this.effectiveMonitoringScope.kind === 'configured' && this.snapshotInitialized &&
            (!this.baselineBuilding || this.runtimeBaselinePublications.size > 0) && !this.baselineTransaction && !this.scopeApplyPreflight &&
            !this.pendingMonitoringScope && this.initialIgnoreEpoch !== this.sessionEpoch &&
            this.restoringEpoch === undefined && !this.isPathIgnored(uri, true) &&
            !this.baselineExistingFiles.has(filePath) && !this.opaqueBaselineFiles.has(filePath)) {
            // Runtime events coalesce before any await. Explicit create retains
            // its identity-bound provenance; the low-level import primitive is
            // also used by serial scan/restore and ownership-handoff recovery.
            try {
                const identity = fs.lstatSync(filePath, {bigint:true});
                if (identity.isDirectory() && !identity.isSymbolicLink()) {
                    return this.reconcileDirectoryObservation(uri, this.sessionEpoch, identity);
                }
            } catch { /* The ordinary reader handles missing/unreadable paths. */ }
        }
        return this.onExternalFileCreated(uri);
    }

    private async onExternalFileCreated(
        uri: vscode.Uri,
        duringScan = false,
        persistenceBudget?: CandidatePersistenceBudget,
        observeStopped = false,
        directoryObservation?: DirectoryObservation,
        creationEvidenceCurrent?: (ancestor?: string) => boolean
    ): Promise<void> {
        if (uri.scheme === 'file') { uri = vscode.Uri.file(this.canonicalTrackingPath(uri.fsPath)); }
        const epoch = this.sessionEpoch;
        if ((!this.isRecording || !this.externalWatcherEnabled) && !observeStopped) {
            return;
        }

        if (uri.scheme !== 'file') {
            return;
        }

        if (this.deferMissingDirectoryRetirementEvent(uri,'create') || this.deferCoverageRecheckEvent(uri, 'create')) { return; }

        if (this.deferInitialIgnoreEvent(uri, 'create')) { return; }
        const filePath = uri.fsPath;
        this.recordBaselineTransactionEvent(uri, 'create');
        if (this.scopeApplyPreflight && this.pendingScopeExplicitlyExcludes(uri)) {
            this.preserveDeferredScopeApplyEvent(filePath);
            return;
        }
        if (this.deferPendingScopeEvent(uri)) { return; }
        if (this.isPathIgnored(uri)) {
            return;
        }

        if (this.retainCoverageGapReview(filePath)) { return; }
        const scanEvent = this.markScanEvent(filePath) || (duringScan && !this.hasCapturedBaseline(filePath) && !this.largeFileReminders.has(filePath));
        // Capture creation evidence before stat/ignore discovery can yield. A
        // concurrent refresh must not classify this directory's children as old.
        // A directory notification proves neither creation nor child absence.
        // Share the watch/scan/persist handoff, but keep its provenance distinct.
        const creation = { duringScan: scanEvent || !!directoryObservation, cancelled: false, evidenceCurrent:creationEvidenceCurrent };
        // A newer import of the same directory owns its preparation. Release
        // an older unfinished batch before it can block that replacement's save.
        for (const batch of [...this.directoryCreationBatches]) {
            if (batch.root === filePath && !batch.prepared) {
                for(const item of [...this.runtimeCreationPublications.values()]){
                    if(item.batch===batch){this.rejectRuntimeCreationPublication(item);}
                }
                this.directoryCreationBatches.delete(batch);
                batch.release();
            }
        }
        this.activeCreations.set(filePath, creation);
        // Observation ownership starts before type classification can yield.
        // Budgeted children share their parent's owner; an exact file operation
        // releases its own short-lived owner without blocking its normal writer.
        let releaseObservation!:()=>void;
        const ownsObservation=!persistenceBudget?.creationBatch;
        const observationBatch=persistenceBudget?.creationBatch ?? {root:filePath,epoch,documents:new Set<string>(),prepared:false,
            ready:new Promise<void>(resolve=>{releaseObservation=resolve;}),release:()=>releaseObservation()};
        if(ownsObservation && !scanEvent){this.directoryCreationBatches.add(observationBatch);}
        const budgetFileContext = persistenceBudget ? this.captureFileCreationContext(uri) : undefined;
        const creationIsCurrent = () => this.isCurrentEpoch(epoch) && !creation.cancelled &&
            this.activeCreations.get(filePath) === creation && (!directoryObservation || directoryObservation.current()) &&
            (!creationEvidenceCurrent || creationEvidenceCurrent());
        try {
            const directory = await this.isUntrackedDirectory(uri);
            if (persistenceBudget && (directory || (budgetFileContext && !budgetFileContext()))) {
                throw new Error('A directory child changed during creation classification');
            }
            if (directory && directoryObservation && !await directoryObservation.settlePreparation()) { return; }
            if (!creationIsCurrent()) { return; }
            if (directory) {
                const watcherFailureReason =
                    'Imported directory watch coverage is incomplete; current files were scanned. Reduce watched directories or resolve the system watcher limit before rechecking observation coverage';
                const scanFailureReason =
                    'Created directory could not be scanned; resolve the read failure before rechecking observation coverage';
                let childPersistenceBudget!: CandidatePersistenceBudget;
                try {
                    childPersistenceBudget = this.createCandidatePersistenceBudget();
                    childPersistenceBudget.creationBatch=observationBatch;
                    const identity=fs.lstatSync(filePath,{bigint:true});
                    childPersistenceBudget.creationCurrent=()=>{
                        try { return this.isCurrentEpoch(epoch) && identity.isDirectory() &&
                            this.supplementalIdentityMatches(fs.lstatSync(filePath,{bigint:true}),identity); }
                        catch { return false; }
                    };
                    // A failed populated-directory import must always leave a
                    // durable subtree obligation. Reserve the worst-case watcher
                    // failure evidence before mutating any child baseline so a
                    // later capacity rejection cannot strand partial children
                    // without a persistable warning.
                    this.reserveCandidateCoverageGap(
                        filePath,
                        {
                            targetKind: 'subtree',
                            reasonCode: scanEvent
                                ? 'directory-scan-coverage-gap'
                                : 'directory-runtime-coverage-gap',
                            reason: watcherFailureReason
                        },
                        childPersistenceBudget,
                        !scanEvent && this.effectiveMonitoringScope.kind === 'configured',
                        true
                    );
                } catch (error) {
                    if(!creationIsCurrent()){return;}
                    await this.pauseRecordingForUnpersistableCoverage(
                        'Created directory could not reserve durable coverage evidence; recording is paused until the baseline is rebuilt.',
                        error
                    );
                    return;
                }
                // Initial baseline construction already has its enclosing
                // baseline transaction. Runtime populated-directory imports need
                // their own subtree-scoped rollback so durable failure cannot
                // strand newly accepted child baselines in memory.
                const importRollback = scanEvent
                    ? undefined
                    : this.captureImportedDirectoryRollbackState(filePath);

                // A missing explicit include is represented by an absent-file
                // sentinel. Once that path is known to be a directory the
                // sentinel must not survive persistence: directories are not
                // file review targets, and each discovered child receives its
                // own absence provenance below.
                const removedAbsentSentinel = this.clearAbsentDirectorySentinel(filePath);
                if (!removedAbsentSentinel && this.fileSnapshots.has(filePath) && this.baselineExistingFiles.has(filePath)) {
                    this.markFileUnavailable(
                        filePath,
                        'A baseline file is now a directory; file actions are disabled while the replacement directory is preserved'
                    );
                }
                // Native watchers may report only the parent when a populated
                // directory appears; its nested .gitignore events are not guaranteed.
                let failureReason = scanFailureReason;
                let stagedPublication = false;
                let publicationFailed = false;
                try {
                    await this.refreshIgnoreMatchers();
                    if (directoryObservation && !await directoryObservation.settlePreparation()) { return; }
                    if (!creationIsCurrent()) { return; }
                    const importedPreparationBudget = directoryObservation?.budget ?? { remainingEntries: this.maxScopePreflightEntries };
                    let watchFailed = false;
                    let handoff: ImportedCoverageHandoff | undefined;
                    try {
                        // A create can refer to a recycled Linux inode. Holding a
                        // directory fd for the life of a watch would delay its
                        // self-delete notification, so rebind on a fresh create.
                        const renew = process.platform === 'linux' && this.effectiveMonitoringScope.kind === 'legacyV3' &&
                            (directoryObservation ? !!directoryObservation.created : !scanEvent);
                        await this.watchImportedTree(filePath, epoch, false, importedPreparationBudget, undefined,
                            !!directoryObservation, renew);
                    }
                    catch {
                        watchFailed = true;
                        failureReason = watcherFailureReason;
                    }
                    if (directoryObservation && !await directoryObservation.settlePreparation()) { return; }
                    if (!creationIsCurrent()) { return; }
                    if (!watchFailed && !scanEvent && this.effectiveMonitoringScope.kind === 'configured' &&
                        !this.baselineBuilding && !this.baselineTransaction) {
                        try {
                            directoryObservation?.beginProof(filePath);
                            handoff = await this.prepareImportedCoverageHandoff(
                                filePath, epoch, importedPreparationBudget, creationIsCurrent, observeStopped,!!directoryObservation
                            );
                        } catch (error) {
                            if (directoryObservation && !creationIsCurrent()) {
                                directoryObservation.interruptedHandoffPath = filePath;
                                return;
                            }
                            watchFailed = true;
                            failureReason = error instanceof Error && error.message.includes('ownership overlaps')
                                ? 'Imported directory watch coverage is incomplete; review pending changes, then Stop and Start recording to rebuild overlapping ownership.'
                                : watcherFailureReason;
                        }
                    }
                    if (!creationIsCurrent()) { return; }
                    const durablePaths = new Set([
                        ...this.fileSnapshots.keys(),
                        ...this.unresolvedBaselineFiles.keys(),
                        ...this.opaqueBaselineFiles.keys(), ...this.largeFileReminders.keys(),
                        ...this.trackedChanges.keys()
                    ]);
                    const childCapacityGuard: CandidateCapacityGuard = {
                        remaining: Math.max(
                            0,
                            this.maxPersistedSnapshots -
                                (scanEvent ? this.unresolvedBaselineFiles.size : this.fileSnapshots.size)
                        ),
                        exemptPaths: durablePaths,
                        countedCandidates: new Set<string>()
                    };
                    const children = handoff && this.effectiveMonitoringScope.kind === 'configured'
                        ? (await this.enumerateConfiguredCandidateFiles(
                            this.effectiveMonitoringScope, epoch, filePath,
                            childCapacityGuard, importedPreparationBudget, creationIsCurrent
                        )).map(child => vscode.Uri.file(child))
                        : await this.findScopeFilesUnderDirectory(
                            filePath, importedPreparationBudget, childCapacityGuard
                        );
                    if (!creationIsCurrent()) { return; }
                    for (const child of children) {
                        if (!creationIsCurrent()) { return; }
                        if (child.fsPath !== filePath && this.pathBelongsToRoot(child.fsPath, filePath)) {
                            await this.onExternalFileCreated(child, scanEvent, childPersistenceBudget, observeStopped, directoryObservation);
                        }
                    }
                    if (handoff || (!scanEvent && this.effectiveMonitoringScope.kind === 'legacyV3')) {
                        const discovered = new Set(children.map(child => child.fsPath));
                        const folder = this.owningWorkspaceFolderForTraversal(filePath)!;
                        for (const known of durablePaths) {
                            if (!this.pathBelongsToRoot(known, filePath) ||
                                !this.workspaceFolderOwnsTraversalPath(folder, known) || discovered.has(known) ||
                                known === filePath || this.isPathIgnored(vscode.Uri.file(known))) { continue; }
                            if (!creationIsCurrent()) { return; }
                            if (importedPreparationBudget.remainingEntries-- <= 0) {
                                throw new Error('Imported coverage reconciliation budget exceeded');
                            }
                            await this.readFileAndUpdate(known, vscode.Uri.file(known), creationIsCurrent);
                        }
                        if (handoff && !handoff.stillCurrent(directoryObservation?.onActivity)) {
                            watchFailed = true;
                            failureReason = watcherFailureReason;
                        }
                    }
                    let watcherFailureProjected = false;
                    if (watchFailed && !scanEvent && creationIsCurrent()) {
                        // Runtime child baselines and their missing-watcher
                        // obligation are one durable publication. Normalize any
                        // stale file-level uncertainty into subtree evidence now,
                        // but suppress a separate persistence schedule: the final
                        // projection/flush below owns the whole publication.
                        await this.markCreatedDirectoryUnavailable(
                            filePath,
                            failureReason,
                            false,
                            epoch,
                            undefined,
                            false
                        );
                        watcherFailureProjected = true;
                    }
                    if (!scanEvent && creationIsCurrent()) {
                        // Child publications share one incremental budget. Persist
                        // once after the bounded parent scan so both child baselines
                        // and any required watcher-failure gap cross the same
                        // projection and durable write barrier.
                        this.validateCandidatePersistenceProjection(childPersistenceBudget);
                        childPersistenceBudget.creationBatch!.prepared=true;
                        childPersistenceBudget.creationBatch!.release();
                        if (!await this.flushPendingPersistence()) {
                            throw new Error('Created directory baseline changes could not be persisted');
                        }
                        stagedPublication=this.archiveRestoreStaging;
                    }
                    if (watchFailed && creationIsCurrent()) {
                        if (!watcherFailureProjected) {
                            await this.markCreatedDirectoryUnavailable(
                                filePath,
                                failureReason,
                                scanEvent,
                                epoch
                            );
                        }
                    } else if (creationIsCurrent()) {
                        // A forced scan can finish between two notifications. It
                        // is not a quiet boundary: require the same live handoff
                        // to survive a quiet interval before retiring the gap.
                        if (directoryObservation?.confirmQuiet && handoff?.stillCurrent()) {
                            await directoryObservation.confirmQuiet();
                            if (!creationIsCurrent()) { return; }
                        }
                        // Persistence can yield to native failures or lifecycle
                        // changes. Validate again at the actual release boundary.
                        if (handoff && !handoff.stillCurrent(directoryObservation?.onActivity)) {
                            await this.markCreatedDirectoryUnavailable(filePath, watcherFailureReason, scanEvent, epoch);
                            return;
                        }
                        if (!handoff && this.isSupplementalCoverageGap(this.coverageGaps.get(filePath))) {
                            // Legacy/scan-time bridge discovery is still useful,
                            // but cannot retire a persistent-owner obligation.
                            return;
                        }
                        // A successful watch plus the completed bounded scan above
                        // satisfies an existing diagnostic; watcher installation
                        // alone never clears the obligation.
                        if (directoryObservation && handoff) {
                            for (const [directory, evidence] of handoff.gaps) {
                                // Excluded children were deliberately not scanned.
                                // Their earlier uncertainty is not this proof's
                                // to retire, even while the parent is healthy.
                                if (this.isPathIgnored(vscode.Uri.file(directory), true)) { continue; }
                                // An interrupted earlier pass may have projected
                                // its uncertainty as an import gap. The enclosing
                                // proof now covers that exact subtree too.
                                if ((evidence?.reasonCode === 'supplemental-watcher-directory-change-gap' ||
                                    evidence?.reasonCode === 'supplemental-watcher-identity-gap' ||
                                    evidence?.reasonCode === 'supplemental-watcher-target-missing-gap' ||
                                    evidence?.reasonCode === this.importedCoverageRestartCode ||
                                    (evidence?.reasonCode === 'coverage-recheck-incomplete' && evidence.reason.startsWith(DIRECTORY_PUBLICATION_REASON)) ||
                                    evidence?.reasonCode === 'directory-runtime-coverage-gap' ||
                                    evidence?.reasonCode === 'directory-scan-coverage-gap') &&
                                    this.coverageGaps.get(directory)?.subtree === evidence) {
                                    this.clearCoverageGap(directory, 'subtree');
                                }
                            }
                        } else { this.clearCoverageGap(filePath, 'subtree'); }
                        if (handoff) { this.releaseImportedCoverageBridges(handoff); }
                        if (removedAbsentSentinel) { this.schedulePersistState(); }
                    }
                } catch {
                    stagedPublication=false;
                    publicationFailed=true;
                    if (creationIsCurrent()) {
                        if (importRollback) {
                            const owned=childPersistenceBudget.creationPublications ?? new Set<RuntimeCreationPublication>();
                            const previous=new Set([...importRollback.fileSnapshots.keys(),...importRollback.unresolvedBaselineFiles.keys(),
                                ...importRollback.opaqueBaselineFiles.keys(),...importRollback.largeFileReminders.keys(),...importRollback.trackedChanges.keys()]);
                            const preserved=new Set([...owned].filter(item=>item.committed ||
                                (item.revoked && this.unresolvedBaselineFiles.has(item.filePath))).map(item=>item.filePath));
                            for(const target of [...this.fileSnapshots.keys(),
                                ...this.opaqueBaselineFiles.keys(),...this.largeFileReminders.keys()]){
                                const pending=this.runtimeCreationPublications.get(target);
                                // A prior transient Unknown can be replaced by
                                // a later independent creation. The old snapshot
                                // does not own that newer publication or commit.
                                if((!previous.has(target) || importRollback.postBaselineUnknownFiles.has(target)) &&
                                    (!pending || !owned.has(pending))){preserved.add(target);}
                            }
                            for(const document of childPersistenceBudget.creationBatch!.documents){
                                if(this.unresolvedBaselineFiles.has(document)){preserved.add(document);}
                            }
                            this.restoreImportedDirectoryRollbackState(filePath, importRollback,preserved);
                            for(const item of owned){this.rejectRuntimeCreationPublication(item,this.persistenceFailed);}
                        }
                        childPersistenceBudget.creationBatch!.release();
                        await this.markCreatedDirectoryUnavailable(filePath, failureReason, scanEvent, epoch);
                        if (importRollback) {
                            // A failed flush can occur after the target file was
                            // replaced but before the backup/commit barrier. Push
                            // the rolled-back state plus its coverage obligation
                            // through the durable writer immediately. If storage
                            // is still unavailable, the existing failure marker /
                            // backup recovery path remains authoritative.
                            await this.flushPendingPersistence();
                        }
                    }
                } finally {
                    if (this.isCurrentEpoch(epoch) && !stagedPublication) {
                        const publications=childPersistenceBudget.creationPublications ?? new Set<RuntimeCreationPublication>();
                        const incomplete=!scanEvent && (publications.size>0 || childPersistenceBudget.creationBatch!.documents.size>0) && (publicationFailed || !childPersistenceBudget.creationBatch!.prepared ||
                            [...publications].some(item=>!item.committed));
                        for (const item of childPersistenceBudget.creationPublications ?? []) {
                            if (this.runtimeCreationPublications.get(item.filePath)===item) { this.rejectRuntimeCreationPublication(item); }
                        }
                        if(incomplete && this.activeCreations.get(filePath)===creation){this.retainDirectoryPublicationUncertainty(filePath);}
                    }
                    childPersistenceBudget.creationBatch!.release();
                }
                return;
            }
            const creationIsUnproven = () => scanEvent || (directoryObservation && !this.hasObservedCreation(filePath) &&
                !this.hasCapturedBaseline(filePath) && !this.largeFileReminders.has(filePath));
            const retainUnprovenCreation = () => {
                if (directoryObservation && this.unresolvedBaselineFiles.has(filePath)) { return; }
                const reason = directoryObservation
                    ? 'Directory observation discovered a file without proven creation; before-image is unknown'
                    : 'File appeared during baseline scan; before-image is unknown';
                const beforeReason = this.unresolvedBaselineFiles.get(filePath);
                const beforeRevision = this.unresolvedBaselineFiles instanceof UnresolvedBaselineMap
                    ? this.unresolvedBaselineFiles.revision : undefined;
                if (persistenceBudget) {
                    this.consumeCandidatePersistenceBudget(
                        filePath,
                        { kind: 'unresolved', reason },
                        persistenceBudget
                    );
                }
                const context = directoryObservation && !scanEvent && !observeStopped && !this.hasDirtyDocument(filePath)
                    ? this.captureFileCreationContext(uri) : undefined;
                let identity: fs.BigIntStats | undefined;
                if (context?.()) {
                    try { identity = fs.lstatSync(filePath, {bigint:true}); } catch { /* No usable identity. */ }
                }
                this.recordUnresolvedBaseline(filePath, reason);
                const token = this.getUnknownReviewToken(filePath);
                if (identity && token && context?.() && this.sameStableObservedFileIdentity(filePath,identity) &&
                    this.directoryUnknownCandidates.size < this.maxPersistedSnapshots) {
                    this.directoryUnknownCandidates.set(filePath,{identity,current:context,token,ledger:this.unresolvedBaselineFiles});
                }
                if (persistenceBudget) {
                    this.noteCandidateBudgetPublication(filePath, persistenceBudget, beforeReason, beforeRevision);
                }
            };
            // A coarse directory event does not prove an absent before-image,
            // but it may prove the *current* new resource is outside text-only
            // review. Classify fresh candidates before publishing any Unknown.
            // Preserve prior Unknown, captured content, dirty buffers and scan
            // uncertainty verbatim; do not use classification to invent absence.
            const canClassifyFreshObservation = () => this.canEvaluateTextOnlyResource(filePath) &&
                ((!this.unresolvedBaselineFiles.has(filePath) && !this.trackedChanges.has(filePath)) ||
                    !!this.currentFreshUnknownAdmission(filePath));
            const preserveExistingUncertainty = () => {
                if (!creationIsUnproven() || canClassifyFreshObservation()) { return false; }
                retainUnprovenCreation();
                return true;
            };
            if (preserveExistingUncertainty()) { return; }
            let unprovenProbe = !!creationIsUnproven();
            let probedIdentity = unprovenProbe || this.freshTextOnlyAdmissions.has(filePath)
                ? this.captureStableObservedFileIdentity(filePath) : undefined;
            let state = await this.readFileSnapshot(uri);
            if (!creationIsCurrent() || preserveExistingUncertainty()) { return; }
            if (this.onlyRecordReviewableText() && !this.hasCapturedBaseline(filePath) &&
                state.kind === 'unavailable' && state.reason === readRaceReason) {
                // A second bounded read handles a generated file still being
                // written without replacing directory provenance or accepting
                // any unverified absence baseline.
                unprovenProbe = !!creationIsUnproven();
                probedIdentity = unprovenProbe || this.freshTextOnlyAdmissions.has(filePath)
                    ? this.captureStableObservedFileIdentity(filePath) : undefined;
                state = await this.readFileSnapshot(uri);
                if (!creationIsCurrent() || preserveExistingUncertainty()) { return; }
                if (state.kind === 'unavailable' && state.reason === readRaceReason) {
                    if (creationIsUnproven()) { retainUnprovenCreation(); }
                    else { this.markFileUnavailable(filePath, state.reason); }
                    return;
                }
            }
            // Size/mtime alone can miss a same-sized replacement between the
            // original read and its publication. The coarse path has no exact
            // creation witness; suppress only against the same physical
            // resource and unchanged metadata observed during this probe.
            if ((unprovenProbe || creationIsUnproven()) &&
                (!probedIdentity || !this.sameStableObservedFileIdentity(filePath, probedIdentity))) {
                retainUnprovenCreation();
                return;
            }
            if (this.retireFreshTextOnlyAdmission(filePath, state, probedIdentity) ||
                this.suppressUnsupportedResource(filePath, state)) { return; }
            const freshAdmission = !scanEvent && !observeStopped
                ? this.rememberFreshTextOnlyAdmission(filePath, uri, state,
                    !directoryObservation && !!creationEvidenceCurrent?.())
                : undefined;
            const continuingAdmission = freshAdmission ?? this.currentFreshUnknownAdmission(filePath);
            if (creationIsUnproven()) {
                retainUnprovenCreation();
                this.bindFreshAdmissionUnknown(filePath, continuingAdmission);
                return;
            }
            if (!this.hasCapturedBaseline(filePath) && this.mayHaveSuppressedResource(filePath)) {
                this.recordUnresolvedBaseline(filePath, 'Earlier content was not recorded; explicitly reset the baseline to current disk state before text review');
                this.bindFreshAdmissionUnknown(filePath, continuingAdmission);
                return;
            }
            const delayed = !directoryObservation && !scanEvent && !observeStopped && creationEvidenceCurrent?.() && state.kind === 'text'
                ? this.directoryUnknownCandidates.get(filePath) : undefined;
            const stableDelayedIdentity = () => !!delayed && this.directoryUnknownCandidates.get(filePath) === delayed &&
                delayed.current() && !this.hasDirtyDocument(filePath) &&
                this.sameStableObservedFileIdentity(filePath,delayed.identity);
            const canPromoteDirectoryUnknown = stableDelayedIdentity() && delayed!.ledger === this.unresolvedBaselineFiles &&
                this.matchesUnknownReview(delayed!.token);
            if (!this.largeFileReminders.has(filePath) && !this.fileSnapshots.has(filePath) && !this.opaqueBaselineFiles.has(filePath) &&
                (!this.unresolvedBaselineFiles.has(filePath) || this.postBaselineUnknownFiles.has(filePath) || canPromoteDirectoryUnknown)) {
                const beforeReason = this.unresolvedBaselineFiles.get(filePath);
                const beforeRevision = this.unresolvedBaselineFiles instanceof UnresolvedBaselineMap
                    ? this.unresolvedBaselineFiles.revision : undefined;
                if (persistenceBudget) {
                    this.consumeCandidatePersistenceBudget(
                        filePath,
                        { kind: 'text', content: '', baselineExists: false },
                        persistenceBudget
                    );
                }
                if (persistenceBudget && !budgetFileContext?.()) { throw new Error('A directory child creation proof changed before publication'); }
                // Retain the actual exact-file witness across queue consumption.
                // Later deletes revoke the provisional publication itself; a
                // coarse observation cannot replace this evidence after a read.
                const fileProof = directoryObservation
                    ? [this.restoreEvents.get(filePath),...this.activeQueuedCreations].find(event=>event?.uri.fsPath===filePath &&
                        event.kind==='create' && !this.queuedEventNeedsObservation(event)) : undefined;
                const observedCreationCurrent = !directoryObservation ? undefined : fileProof?.creationCurrent
                    ? (ancestor?:string)=>!fileProof.revoked && !!fileProof.creationCurrent?.(ancestor)
                    : ()=>this.hasObservedCreation(filePath);
                // A later exact create can upgrade this same fresh text-only
                // observation, but never prior/reloaded Unknown just because
                // their diagnostic strings match. Transfer only the live token
                // to its newly provisional absence sentinel.
                let textAdmission = continuingAdmission;
                if (textAdmission?.unknown) {
                    if (state.kind === 'text') {
                        if (!directoryObservation && creationEvidenceCurrent?.()) {
                            textAdmission = this.captureFreshTextOnlyAdmission(filePath, uri, true) ?? textAdmission;
                        }
                        textAdmission.unknown = undefined;
                    } else {
                        this.freshTextOnlyAdmissions.delete(filePath);
                        textAdmission = undefined;
                    }
                }
                const publication: RuntimeCreationPublication | undefined = creationEvidenceCurrent || persistenceBudget
                    ? {filePath,snapshots:this.fileSnapshots,
                        current:(ancestor?: string) => this.isCurrentEpoch(epoch) && !creation.cancelled && (creationEvidenceCurrent?.(ancestor) ?? true) &&
                            (!observedCreationCurrent || observedCreationCurrent(ancestor)) &&
                            (!canPromoteDirectoryUnknown || stableDelayedIdentity()) &&
                            (!persistenceBudget || (!!budgetFileContext?.(ancestor) && !!persistenceBudget.creationCurrent?.())),
                        revoked:false,committed:false,batch:persistenceBudget?.creationBatch,preserveUnresolved:canPromoteDirectoryUnknown,
                        textAdmission} : undefined;
                if (publication) {
                    this.runtimeCreationPublications.set(filePath,publication);
                    if(persistenceBudget){(persistenceBudget.creationPublications ??= new Set()).add(publication);}
                }
                this.unresolvedBaselineFiles.delete(filePath);
                this.postBaselineUnknownFiles.delete(filePath);
                this.fileSnapshots.set(filePath, '');
                if (persistenceBudget) {
                    this.noteCandidateBudgetPublication(filePath, persistenceBudget, beforeReason, beforeRevision);
                } else if (!(publication
                    ? await this.completeRuntimeCreationPublication(publication,epoch,observeStopped)
                    : await this.completeRuntimeBaseline(epoch, observeStopped))) {
                    return;
                } else if (state.kind === 'unavailable' &&
                    state.reason === readRaceReason) {
                    // Creation proved the absent before-image, but its first
                    // snapshot raced the writer. Reconcile once at the durable
                    // release boundary, as for a stable text snapshot below.
                    // A second native callback is not guaranteed. The normal
                    // reader retains policy, identity, editor and epoch guards;
                    // another unstable read remains Unknown without a loop.
                    if (creationIsCurrent()) { await this.readFileAndUpdate(filePath, uri, creationIsCurrent); }
                    return;
                }
                if (canPromoteDirectoryUnknown && !this.runtimeCreationPublications.has(filePath)) {
                    this.directoryUnknownCandidates.delete(filePath);
                }
            }
            if (this.reconcileLargeFileReminder(filePath, state)) { return; }
            if (this.reconcileOpaqueBaseline(filePath, state)) {
                return;
            }
            if (state.kind === 'unavailable') {
                if (state.targetKind === 'directory') {
                    if (this.fileSnapshots.has(filePath) && this.baselineExistingFiles.has(filePath)) {
                        this.markFileUnavailable(
                            filePath,
                            'A baseline file is now a directory; file actions are disabled while the replacement directory is preserved'
                        );
                    } else if (this.fileSnapshots.has(filePath) && !this.baselineExistingFiles.has(filePath)) {
                        this.clearAbsentDirectorySentinel(filePath);
                    }
                    return;
                }
                if (this.isStableUnsupportedState(state) && this.fileSnapshots.has(filePath)) {
                    this.markOpaqueReview(
                        filePath,
                        state,
                        this.baselineExistingFiles.has(filePath)
                            ? 'Text baseline changed to a read-only unsupported file'
                            : 'Read-only unsupported file was created after the baseline'
                    );
                } else {
                    this.markFileUnavailable(filePath, state.reason);
                }
                return;
            }
            await this.readFileAndUpdate(filePath, uri, creationIsCurrent);
        } finally {
            if (this.activeCreations.get(filePath) === creation) { this.activeCreations.delete(filePath); }
            if(ownsObservation){this.directoryCreationBatches.delete(observationBatch);observationBatch.release();}
        }
    }

    private async onExternalFileDeleted(uri: vscode.Uri, observeStopped = false): Promise<void> {
        if (uri.scheme === 'file') { uri = vscode.Uri.file(this.canonicalTrackingPath(uri.fsPath)); }
        const epoch = this.sessionEpoch;
        if (uri.scheme === 'file') {
            for (const target of this.directoryUnknownCandidates.keys()) {
                if (this.pathBelongsToRoot(target,uri.fsPath)) { this.directoryUnknownCandidates.delete(target); }
            }
        }
        if (((!this.isRecording || !this.externalWatcherEnabled) && !observeStopped) || uri.scheme !== 'file' ||
            this.deferMissingDirectoryRetirementEvent(uri,'delete') || this.deferCoverageRecheckEvent(uri, 'delete') || this.deferInitialIgnoreEvent(uri, 'delete')) {
            return;
        }
        this.recordBaselineTransactionEvent(uri, 'delete');
        if (this.scopeApplyPreflight) {
            // A parent-only delete can arrive after the subtree has already
            // disappeared, so file-system stat cannot recover its type. Route
            // historically proven directories through the same subtree-aware
            // pending-scope deletion path before the file-level preflight
            // fallback preserves the event.
            if (this.hasHistoricalDirectoryProvenance(uri.fsPath) &&
                this.deferPendingScopeDeletion(uri)) {
                return;
            }
            if (this.pendingScopeExplicitlyExcludes(uri)) {
                this.preserveDeferredScopeApplyEvent(uri.fsPath);
                return;
            }
        }
        if (this.deferPendingScopeDeletion(uri)) { return; }
        const operationId = this.beginExternalOperation(uri, 'delete');
        try {
            // Remove watches only for a confirmed missing subtree.
            const confirmedMissing = this.confirmedMissingDirectory(uri.fsPath);
            const removedSupplementalRoots = confirmedMissing
                ? this.normalizeSupplementalTargets([...this.supplementalCoverageRoots, ...this.importedCoverageObligations])
                    .filter(root => this.pathBelongsToRoot(root, uri.fsPath))
                : [];
            if (!confirmedMissing) {
                for (const [directory,owner] of this.supplementalDirectoryWatchers) {
                    if (this.pathBelongsToRoot(directory,uri.fsPath) && owner.epoch === epoch &&
                        !this.supplementalOwnerCurrent(directory,owner)) { this.invalidateSupplementalDirectoryIdentity(directory,owner); }
                }
            }
            const deletedDirectory = confirmedMissing && (removedSupplementalRoots.length > 0 ||
                [...this.supplementalDirectoryWatchers.keys(), ...this.importedDirectoryWatchers.keys(),
                    ...this.importedCoverageObligations].some(root => this.pathBelongsToRoot(root,uri.fsPath)));
            if (confirmedMissing) {
                this.removeImportedDirectoryWatchers(uri.fsPath);
                this.removeSupplementalDirectoryWatchers(uri.fsPath);
                for (const root of removedSupplementalRoots) {
                    this.setSubtreeCoverageGap(root,'supplemental-watcher-target-missing-gap',
                        'Deleted directory reconstruction coverage is being verified.');
                }
            }

            // A root deletion has known descendants but no workspace-relative
            // path to pass to ordinary ignore matchers. Its registered owner
            // still defines where evidence may be preserved, even while absent.
            const parentIgnored = this.getSupportedWorkspaceFolders().some(folder =>
                path.resolve(folder.uri.fsPath) === path.resolve(uri.fsPath)) || this.isPathIgnored(uri);
            if (parentIgnored) {
                // Ordinary policy may ignore the parent while an already-pending
                // child review is deliberately retained outside target scope.
                // Independently owned nested roots also retain their own known
                // resources. Neither case authorizes discovery in this subtree.
                const root = path.resolve(uri.fsPath);
                const independent = new Set(this.knownFileEvidenceUnder(root).filter(filePath => {
                    const folder = this.owningWorkspaceFolderForTraversal(filePath);
                    return !!folder && this.pathBelongsToRoot(folder.uri.fsPath, root);
                }));
                const descendants = new Set([...independent, ...[...this.retainedReviewPaths]
                    .filter(filePath => path.resolve(filePath) !== root && this.pathBelongsToRoot(filePath, root))]);
                for (const filePath of descendants) {
                    if (!this.isCurrentEpoch(epoch)) { return; }
                    const target = vscode.Uri.file(filePath);
                    if (independent.has(filePath) && this.isPathIgnored(target)) {
                        // The ancestor may have removed/replaced the nested
                        // root itself. Refusing unsafe I/O must not leave its
                        // previously read review looking current and verified.
                        const evidence = this.coverageGaps.get(filePath)?.file ?? {
                            targetKind: 'file' as const, reasonCode: 'file-observation-unverified',
                            reason: 'An ancestor deletion affected this independently owned workspace resource; its current state could not be safely verified.'
                        };
                        this.setCoverageGap(filePath, evidence);
                        this.markFileUnavailable(filePath, evidence.reason);
                    } else {
                        await this.readFileAndUpdate(filePath, target);
                    }
                }
                return;
            }

            if (this.retainCoverageGapReview(uri.fsPath)) { return; }
            // A delete notification may race an atomic replacement; confirm actual state.
            const baselinePaths = new Set([...this.fileSnapshots.keys(), ...this.opaqueBaselineFiles.keys(), ...this.largeFileReminders.keys()]);
            const targets = new Set([uri.fsPath, ...[...baselinePaths].filter(filePath => {
                const relative = path.relative(uri.fsPath, filePath);
                return !!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
            })]);
            for (const filePath of targets) {
                if (!this.isCurrentEpoch(epoch)) { return; }
                await this.readFileAndUpdate(filePath, vscode.Uri.file(filePath));
            }
            if (confirmedMissing && this.isCurrentEpoch(epoch)) {
                // Reconcile deletion against the old baseline before retiring
                // diagnostics. An absent target keeps logical observation scope.
                if (this.effectiveMonitoringScope.kind === 'configured' && deletedDirectory) {
                    const install = await this.installSupplementalCoverageTargets(removedSupplementalRoots,epoch,true);
                    for (const root of removedSupplementalRoots) { this.supplementalCoverageRoots.add(root); }
                    // A deleted interior subtree already has a direct parent
                    // owner. Reuse that identity without enumerating siblings.
                    for (const root of this.supplementalCoverageRoots) {
                        if (path.resolve(root) === path.resolve(uri.fsPath) || !this.pathBelongsToRoot(uri.fsPath,root) ||
                            !this.supplementalTargetActive(root,epoch)) { continue; }
                        if (!install.successfulRoots.includes(root)) { install.successfulRoots.push(root); }
                        for (const [target,record] of this.coverageGaps) {
                            if (this.pathBelongsToRoot(target,uri.fsPath) && this.isSupplementalCoverageGap(record)) {
                                install.reconciliationGaps.set(target,record.subtree);
                            }
                        }
                    }
                    await this.certifyMissingDirectoryCoverage(install,epoch,uri.fsPath);
                } else if (this.effectiveMonitoringScope.kind !== 'configured') { this.clearSubtreeCoverageGapsUnder(uri.fsPath); }
            }
        } finally {
            this.endExternalOperation(operationId);
        }
    }

    private async readFileAndUpdate(filePath: string, uri: vscode.Uri, operationCurrent?: () => boolean,
        unprovenBeforeImage?: string): Promise<void> {
        filePath = this.canonicalTrackingPath(filePath);
        if (uri.scheme === 'file') { uri = vscode.Uri.file(filePath); }
        const epoch = this.sessionEpoch;
        if (this.deferPendingScopeEvent(uri)) { return; }
        if (this.retainCoverageGapReview(filePath)) { return; }
        if (this.pendingWriteFiles.has(filePath) && !this.activeWriteFiles.has(filePath)) {
            const doc = vscode.workspace.textDocuments.find(value => value.uri.scheme === 'file' && this.canonicalTrackingPath(value.uri.fsPath) === filePath);
            if (!doc?.isDirty) { this.pendingWriteFiles.delete(filePath); }
        }
        if (this.isPathIgnored(uri)) { return; }
        // An obsolete creation must not supersede a valid in-flight read just
        // by starting later. Keep the post-I/O guard for changes during reading.
        if(operationCurrent && !operationCurrent()){return;}
        // Read-start order alone does not order newer editor observations or
        // accepted/reverted review state. Capture primitive semantic values:
        // rebuilding a cache/view with the same values must not discard a
        // genuinely newer read, and no per-resource generation is retained.
        const observation = () => {
            const change = this.trackedChanges.get(filePath);
            return [this.fileSnapshots.get(filePath), this.baselineExistingFiles.has(filePath),
                this.opaqueBaselineFiles.get(filePath), this.unresolvedBaselineFiles.get(filePath),
                !!change, change?.currentContent, change?.isDeleted, change?.currentExists,
                change?.reviewKind, change?.unavailableReason];
        };
        const beforeRead = observation();
        const mayObserveFreshText = this.canEvaluateTextOnlyResource(filePath) &&
            !this.unresolvedBaselineFiles.has(filePath) && !this.trackedChanges.has(filePath);
        const previousFreshUnknown = this.currentFreshUnknownAdmission(filePath);
        const probedIdentity = unprovenBeforeImage || mayObserveFreshText || this.freshTextOnlyAdmissions.has(filePath)
            ? this.captureStableObservedFileIdentity(filePath) : undefined;
        // A stable snapshot can still arrive out of order: its final stat may
        // have completed before a later mutation while its promise is delayed.
        // Only the newest read for this path may publish into the review.
        const readIdentity = Symbol();
        this.pendingSnapshotReads.set(filePath, readIdentity);
        let state: CurrentFileState;
        let latestRead = false;
        try {
            state = await this.readFileSnapshot(uri);
            latestRead = this.pendingSnapshotReads.get(filePath) === readIdentity;
        } finally {
            if (this.pendingSnapshotReads.get(filePath) === readIdentity) {
                this.pendingSnapshotReads.delete(filePath);
            }
        }
        if (!latestRead || !this.isCurrentEpoch(epoch) || (operationCurrent && !operationCurrent()) || this.isPathIgnored(uri)) { return; }
        const afterRead = observation();
        if (!beforeRead.every((value, index) => value === afterRead[index])) { return; }
        if (this.retireFreshTextOnlyAdmission(filePath, state, probedIdentity) ||
            ((!unprovenBeforeImage || (probedIdentity &&
                this.sameStableObservedFileIdentity(filePath, probedIdentity))) &&
                this.suppressUnsupportedResource(filePath, state))) { return; }
        // Change-first and coarse observations may be the first glimpse of a
        // generator's temporary text-looking file. Keep their real Unknown
        // while it remains text, but remember just this observation for a
        // subsequent verified non-text classification. Never establish absence.
        const freshUnknown = state.kind === 'text' && probedIdentity &&
            this.sameStableObservedFileIdentity(filePath, probedIdentity)
            ? (previousFreshUnknown === this.currentFreshUnknownAdmission(filePath) && previousFreshUnknown) ||
                (mayObserveFreshText ? this.rememberFreshTextOnlyAdmission(filePath, uri, state, false) : undefined)
            : undefined;
        if (unprovenBeforeImage && !this.hasCapturedBaseline(filePath) && !this.largeFileReminders.has(filePath)) {
            // A clean document opened on an uncovered path is not a creation
            // event. If the bounded read cannot suppress it, retain the
            // original before-image uncertainty instead of adopting content.
            if (!this.unresolvedBaselineFiles.has(filePath)) {
                this.recordUnresolvedBaseline(filePath, unprovenBeforeImage);
                this.bindFreshAdmissionUnknown(filePath, freshUnknown);
            }
            return;
        }
        if (this.reconcileLargeFileReminder(filePath, state)) { return; }
        // A watcher read can finish after native Undo or another buffer edit.
        // Its disk snapshot must not erase the newer unsaved review.
        const document = vscode.workspace.textDocuments.find(doc => doc.uri.scheme === 'file' && this.canonicalTrackingPath(doc.uri.fsPath) === filePath);
        if (document?.isDirty && !this.activeWriteFiles.has(filePath)) {
            this.markFileUnavailable(filePath, 'Disk notification while editor has unsaved content; reconcile disk and buffer before review');
            return;
        }
        if (this.reconcileOpaqueBaseline(filePath, state)) {
            return;
        }
        if (state.kind === 'unavailable') {
            if (state.targetKind === 'directory') {
                if (this.fileSnapshots.has(filePath) && this.baselineExistingFiles.has(filePath)) {
                    this.markFileUnavailable(
                        filePath,
                        'A baseline file is now a directory; file actions are disabled while the replacement directory is preserved'
                    );
                } else if (this.fileSnapshots.has(filePath) && !this.baselineExistingFiles.has(filePath)) {
                    this.clearAbsentDirectorySentinel(filePath);
                } else if (this.opaqueBaselineFiles.has(filePath)) {
                    this.markFileUnavailable(
                        filePath,
                        'A baseline file is now a directory; file actions are disabled while the replacement directory is preserved'
                    );
                }
                return;
            }
            if (this.isStableUnsupportedState(state) && this.fileSnapshots.has(filePath)) {
                this.markOpaqueReview(
                    filePath,
                    state,
                    this.baselineExistingFiles.has(filePath)
                        ? 'Text baseline changed to a read-only unsupported file'
                        : 'Read-only unsupported file changed after creation'
                );
            } else {
                this.markFileUnavailable(filePath, state.reason);
            }
        } else if (state.kind === 'text') {
            this.updateTrackedDiff(filePath, state.content);
            this.bindFreshAdmissionUnknown(filePath, freshUnknown);
        } else if (this.fileSnapshots.has(filePath)) {
            this.updateTrackedDiff(filePath, '', { currentExists: false });
        }
    }

    private updateTrackedDiff(
        filePath: string,
        currentContent: string,
        options?: { baselineChanged?: boolean; currentExists?: boolean }
    ): void {
        filePath = this.canonicalTrackingPath(filePath);
        if (this.pendingWriteFiles.has(filePath)) { return; }
        const currentExists = options?.currentExists !== false;
        const hadTrackedChange = this.trackedChanges.has(filePath);
        const hadLineChanges = this.lineChanges.has(filePath);
        const hadInlineView = this.inlineViews.has(filePath);
        let originalContent = this.fileSnapshots.get(filePath);
        if (originalContent === undefined) {
            // No before-image: do not silently accept an unknown baseline.
            this.markFileUnavailable(filePath, 'Baseline is unknown; start a new baseline explicitly');
            return;
        }

        const originalModel = this.toTextLineModel(originalContent);
        const currentModel = this.toTextLineModel(currentContent);
        const sameLogicalLines =
            originalModel.lines.length === currentModel.lines.length &&
            originalModel.lines.every((line, index) => line === currentModel.lines[index]);

        // Ignore pure EOL-style / final-EOL toggles and track only logical line changes.
        if (sameLogicalLines && this.baselineExistingFiles.has(filePath) === currentExists) {
            this.deleteTrackedChange(filePath);
            this.releaseRetainedReviewBaseline(filePath);
            this.lineChanges.delete(filePath);
            this.markLineChangesUpdated(filePath);
            this.inlineViews.delete(filePath);
            const shouldNotify = hadTrackedChange || hadLineChanges || hadInlineView;
            if (shouldNotify) {
                this.emitTrackChangesEvent({
                    removedFiles: [filePath],
                    baselineChanged: options?.baselineChanged ?? false
                });
            }
            return;
        }

        const normalizedOriginal = this.serializeTextModel(
            { ...originalModel, dominantEol: '\n' },
            '\n'
        );
        const normalizedCurrent = this.serializeTextModel(
            { ...currentModel, dominantEol: '\n' },
            '\n'
        );
        const changes = Diff.diffLines(normalizedOriginal, normalizedCurrent);
        const fileName = displayFileName(filePath);
        const isDeleted = !currentExists;

        this.setTrackedChange(filePath, {
            filePath,
            fileName,
            sourceNote: vscode.workspace.getConfiguration('diffTracker').get<boolean>('enableSourceTracking',false) &&
                this.shouldTrackOnlyAutomatedChanges() && !this.isAutomationChangeAllowed(filePath)
                ? 'Change source is uncertain; manual, formatter, reload and external edits remain pending until reviewed.'
                : undefined,
            originalContent,
            currentContent,
            isDeleted,
            reviewKind: 'text',
            baselineExists: this.baselineExistingFiles.has(filePath),
            currentExists,
            changes,
            timestamp: new Date()
        });

        this.calculateLineChanges(filePath);
        this.emitTrackChangesEvent({
            changedFiles: [filePath],
            baselineChanged: options?.baselineChanged ?? false
        });
    }

    private restoreFrozenActionReview(filePath: string, change: FileDiff | undefined): void {
        if (change) { this.setTrackedChange(filePath, change); }
        else { this.deleteTrackedChange(filePath); }
        this.lineChanges.delete(filePath);
        this.markLineChangesUpdated(filePath);
        this.inlineViews.delete(filePath);
        if (change?.reviewKind === 'text' && !change.unavailableReason && !change.largeFileReminder) {
            this.calculateLineChanges(filePath);
        }
        this.emitTrackChangesEvent({
            changedFiles: change ? [filePath] : [],
            removedFiles: change ? [] : [filePath],
            baselineChanged: true
        });
    }

    private validateActionReadiness(): string | undefined {
        if (this.archiveRestoreTask) { return 'An archived review restore is in progress; review actions are paused'; }
        if (this.restoringEpoch !== undefined) { return 'Session restoration is still reconciling changes; review is paused'; }
        if (this.persistenceFailed) { return 'Session persistence failed; review actions are paused until it can be saved'; }
        if (this.recoveryBlocked) { return 'Session recovery is blocked; preserve or discard the damaged state before review actions'; }
        if (this.baselineBuilding || !this.snapshotInitialized) { return 'Baseline is incomplete; rebuild it before review actions'; }
        return undefined;
    }

    private validateActionTarget(filePath: string): string | undefined {
        return this.validateActionReadiness() ?? this.validateLiveGitTarget(filePath) ?? this.validateSnapshotTarget(filePath);
    }

    private validateRevertTarget(filePath: string): string | undefined {
        const error = this.validateActionTarget(filePath);
        return error?.startsWith('Git branch changed from ')
            ? `Revert blocked because the branch differs from the recorded baseline. ${error.split(';')[0]}. Verified text Keep may still be available.`
            : error;
    }

    /** Workspace writes require live strict identity, even when stopped events are silent. */
    private validateLiveGitTarget(filePath: string): string | undefined {
        if (!this.gitContextProvider) { return undefined; }
        let contexts: GitContextSnapshot[] | undefined;
        try { contexts = this.gitContextProvider(); } catch { /* Fail closed. */ }
        const owner = this.getRepositoryOwner(filePath);
        if (!contexts) { return owner ? 'Git context cannot be verified; retry when Git is ready' : undefined; }
        const current = contexts.filter(context => this.pathBelongsToRoot(filePath, context.repoRoot))
            .sort((a, b) => b.repoRoot.length - a.repoRoot.length)[0];
        if (!owner && !current) { return undefined; }
        const baseline = owner ? this.baselineGitContexts.get(owner) : undefined;
        if (!baseline || !current || current.repoRoot !== owner) {
            return 'Git repository/worktree ownership is missing or changed';
        }
        if (!this.isRecording) { this.latestGitContexts.set(owner!, { ...current }); }
        const comparison = compareGitContexts(baseline, current);
        return comparison.compatible ? undefined : comparison.reason ?? 'Git context changed';
    }

    private gitContextProvider: (() => GitContextSnapshot[] | undefined) | undefined;

    public setGitContextProvider(provider: () => GitContextSnapshot[] | undefined): void {
        this.gitContextProvider = provider;
    }

    private observedKeepGitSignature(filePath: string): string {
        const owner = this.getRepositoryOwner(filePath);
        // Rendering a row/block must not synchronously rescan every repository.
        // This pins review context only; actions always verify live Git metadata.
        return JSON.stringify({ owner, current: owner ? this.latestGitContexts.get(owner) : undefined, available: true });
    }

    private captureKeepGitContext(filePath: string, verified?: { contexts: GitContextSnapshot[] | undefined }): { signature: string; error?: string; crossBranch: boolean } {
        const owner = this.getRepositoryOwner(filePath);
        let contexts = verified?.contexts;
        if (!verified) {
            try { contexts = this.gitContextProvider?.(); } catch { /* Unknown is not permission. */ }
        }
        const current = contexts?.filter(context => this.pathBelongsToRoot(filePath, context.repoRoot))
            .sort((a, b) => b.repoRoot.length - a.repoRoot.length)[0];
        const baseline = owner ? this.baselineGitContexts.get(owner) : undefined;
        const signature = JSON.stringify({ owner, current, available: !!contexts });
        const result = (error?: string, crossBranch = false) => ({ signature, error, crossBranch });
        if (this.gitContextPending) { return result('Git initialization and context reconciliation are pending'); }
        // Preserve ordinary non-Git and legacy same-context behavior. A pause can
        // only be relaxed with a live authoritative monitor, never cached events.
        if (!this.gitContextProvider) { return result(this.getGitPauseReason(filePath)); }
        if (!owner && !current) { return result(); }
        if (!baseline || !current || current.repoRoot !== owner) {
            return result('Git repository/worktree ownership is missing or changed');
        }
        // An explicit stopped action refreshes its UI evidence on demand. A token
        // from before this observation still fails the signature check and must be retried.
        if (!this.isRecording) { this.latestGitContexts.set(owner!, { ...current }); }
        const strict = compareGitContexts(baseline, current);
        const paused = this.getGitPauseReason(filePath);
        if (!strict.compatible || paused) {
            const observed = this.latestGitContexts.get(owner!);
            if (!observed || JSON.stringify(observed) !== JSON.stringify(current)) {
                return result('Git monitoring state is inconsistent; wait for context reconciliation');
            }
            if (!canKeepAcrossGitBranches(baseline, current)) {
                return result(strict.reason ?? paused ?? 'Git branch context cannot be verified');
            }
        }
        return result(undefined, baseline.headName !== current.headName);
    }

    public getCrossBranchKeepCount(tokens: ReviewToken[]): number {
        // This synchronous confirmation count shares one verified observation.
        // No snapshot is retained for an action or across an asynchronous wait.
        let contexts: GitContextSnapshot[] | undefined;
        try { contexts = this.gitContextProvider?.(); } catch { /* Fail closed. */ }
        const verified = { contexts };
        return new Set(tokens.filter(token => {
            if (!this.matchesReview(token)) { return false; }
            const context = this.captureKeepGitContext(token.filePath, verified);
            return context.crossBranch && !this.validateKeepTarget(token.filePath, token.keepGitContextSignature, false, context);
        }).map(token => token.filePath)).size;
    }

    /** Keep changes only saved text before-images. Do not use this for workspace writes or snapshots. */
    private validateKeepTarget(filePath: string, signature?: string, committing = false, verified?: { signature: string; error?: string; crossBranch: boolean }): string | undefined {
        const readiness = committing ? undefined : this.validateActionReadiness();
        if (readiness) { return readiness; }
        if (this.recoveryBlocked || this.disposed || this.workspaceContextChanged || this.archiveRestoreTask ||
            this.restoringEpoch !== undefined || this.persistenceFailed) { return 'Review session is unavailable'; }
        const context = verified ?? this.captureKeepGitContext(filePath);
        if (context.error) { return `Keep refused: ${context.error}`; }
        if (signature !== undefined && context.signature !== signature) {
            return 'Keep refused because review, disk, or Git context became stale';
        }
        return this.validateResourceTarget(filePath);
    }

    private keepHasUnverifiedEvidence(filePath: string): boolean {
        const tracked = this.trackedChanges.get(filePath);
        return !!this.coverageGaps.get(filePath)?.file ||
            !!(tracked && (tracked.reviewKind !== 'text' || tracked.unavailableReason));
    }

    private keepReviewStillCurrent(review: ReviewToken, signature: string, committing = false): boolean {
        if (!this.isCurrentEpoch(review.epoch) || this.validateKeepTarget(review.filePath, signature, committing) ||
            this.hasDirtyDocument(review.filePath)) { return false; }
        if (!committing && !this.matchesReview(review)) { return false; }
        if (this.keepHasUnverifiedEvidence(review.filePath)) { return false; }
        const doc = vscode.workspace.textDocuments.find(value => value.uri.scheme === 'file' &&
            this.canonicalTrackingPath(value.uri.fsPath) === review.filePath);
        // The durable commit guard is synchronous. Re-read the bounded text file
        // here so undelivered watcher/editor events cannot accept stale content.
        try {
            const stat = fs.statSync(review.filePath);
            if (!stat.isFile() || stat.size > 5 * 1024 * 1024) { return false; }
            const bytes = fs.readFileSync(review.filePath);
            if (bytes.length > 5 * 1024 * 1024 || this.isLikelyBinaryContent(bytes) ||
                (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)) { return false; }
            const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            return this.revision(content, true) === review.currentRevision && (!doc || doc.getText() === content);
        } catch (error) {
            return this.isFileNotFound(error) && this.revision('', false) === review.currentRevision;
        }
    }

    private validateSnapshotTarget(
        filePath: string,
        identityBudget?: PathIdentityWorkBudget
    ): string | undefined {
        if (this.recoveryBlocked) { return 'Session recovery is blocked; preserve or discard the damaged state before review actions'; }
        if (this.disposed || this.workspaceContextChanged) { return 'Session is closed or workspace membership changed; review is paused'; }
        const gitPauseReason = this.getGitPauseReason(filePath);
        if (gitPauseReason) { return gitPauseReason; }
        return this.validateResourceTarget(filePath, identityBudget);
    }

    private pathBelongsToRoot(filePath: string, root: string): boolean {
        const relative = path.relative(root, filePath);
        return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
    }

    private repositoryOverlapsWorkspace(repoRoot: string): boolean {
        return this.getWorkspaceRoots().some(workspaceRoot =>
            this.pathBelongsToRoot(workspaceRoot, repoRoot) || this.pathBelongsToRoot(repoRoot, workspaceRoot));
    }

    public setGitContextPending(pending: boolean): void {
        if (this.disposed || this.gitContextPending === pending) { return; }
        this.gitContextPending = pending;
        if (!pending) {
            // Ready handlers reconcile while the global initialization gate is
            // still closed. Recheck any pause observed in that window now,
            // without requiring another Git event or weakening live validation.
            this.revalidatePausedGitContexts();
        }
        this.emitTrackChangesEvent({ fullRefresh: true });
    }

    private revalidatePausedGitContexts(): void {
        if (this.disposed) { return; }
        for (const root of [...this.pausedGitRepositories.keys()]) {
            const context = this.latestGitContexts.get(root);
            if (context) { this.observeGitContext(context); }
        }
    }

    public setBaselineGitContexts(contexts: GitContextSnapshot[]): void {
        contexts = contexts.filter(context => this.repositoryOverlapsWorkspace(context.repoRoot));
        this.latestGitContexts = new Map(contexts.map(context => [context.repoRoot, { ...context }]));
        this.baselineGitContexts.clear();
        this.pausedGitRepositories.clear();
        for (const context of contexts) {
            if (context.inProgress) {
                this.pausedGitRepositories.set(context.repoRoot, 'Git merge or rebase is in progress; review actions are paused');
            } else {
                this.baselineGitContexts.set(context.repoRoot, { ...context });
            }
        }
        this.schedulePersistState();
        this.emitTrackChangesEvent({ fullRefresh: true });
    }

    public reconcileRestoredGitContexts(contexts: GitContextSnapshot[]): void {
        if (this.mayAdoptLegacyGitContexts) {
            this.mayAdoptLegacyGitContexts = false;
            // One-time migration for sessions written before Git contexts existed.
            this.setBaselineGitContexts(contexts);
            return;
        }
        const currentRoots = new Set(contexts.map(context => context.repoRoot));
        for (const context of contexts) { this.observeGitContext(context); }
        for (const root of this.baselineGitContexts.keys()) {
            if (!currentRoots.has(root)) { this.observeGitRepositoryRemoved(root); }
        }
    }

    public observeGitContext(context: GitContextSnapshot): string | undefined {
        // VS Code can expose repositories for loose files outside the workspace,
        // including in a folderless window. They have no baseline to rebuild.
        if (!this.repositoryOverlapsWorkspace(context.repoRoot)) { return undefined; }
        const previous = this.latestGitContexts.get(context.repoRoot);
        const tokenContextChanged = JSON.stringify(previous) !== JSON.stringify(context);
        this.latestGitContexts.set(context.repoRoot, { ...context });
        const baseline = this.baselineGitContexts.get(context.repoRoot);
        if (!baseline) {
            const reason = 'Git repository appeared after the baseline was created; review actions for it are paused';
            this.pausedGitRepositories.set(context.repoRoot, reason);
            this.emitTrackChangesEvent({ fullRefresh: true });
            this.schedulePersistState();
            return reason;
        }
        if (this.pausedGitRepositories.has(context.repoRoot)) {
            // Events alone are not authority to resume. Recheck current disk HEAD
            // and operation markers through the existing verified Git boundary.
            // This retains the documented unsupported same-path manual .git
            // replacement boundary; it does not invent historical identity proof.
            let verified: GitContextSnapshot | undefined;
            if (!this.recoveryActionRunning && !this.baselineTransaction && this.activeScopeApplications === 0 &&
                !this.archiveRestoreTask && this.restoringEpoch === undefined &&
                !this.gitContextPending && !this.recoveryBlocked && !this.persistenceFailed &&
                this.snapshotInitialized && !this.baselineBuilding && !this.workspaceContextChanged) {
                try { verified = this.gitContextProvider?.()?.find(item => item.repoRoot === context.repoRoot); }
                catch { /* Unverified state remains paused. */ }
            }
            if (!verified || JSON.stringify(verified) !== JSON.stringify(context) ||
                !compareGitContexts(baseline, verified).compatible) {
                if (tokenContextChanged) { this.emitTrackChangesEvent({ fullRefresh: true }); }
                return undefined;
            }
            this.pausedGitRepositories.delete(context.repoRoot);
            this.emitTrackChangesEvent({ fullRefresh: true });
        }
        const comparison = compareGitContexts(baseline, context);
        if (!comparison.compatible) {
            const reason = `${comparison.reason ?? 'Git context changed'}; review actions for this repository are paused`;
            this.pausedGitRepositories.set(context.repoRoot, reason);
            this.emitTrackChangesEvent({ fullRefresh: true });
            this.schedulePersistState();
            return reason;
        }
        // Commit movement remains compatible, but token-bearing views must
        // refresh because action signatures intentionally pin the exact HEAD.
        this.baselineGitContexts.set(context.repoRoot, { ...context });
        this.schedulePersistState();
        if (tokenContextChanged) { this.emitTrackChangesEvent({ fullRefresh: true }); }
        return undefined;
    }

    public observeGitRepositoryRemoved(repoRoot: string): string | undefined {
        if (!this.repositoryOverlapsWorkspace(repoRoot)) { return undefined; }
        this.latestGitContexts.set(repoRoot, undefined);
        if (!this.baselineGitContexts.has(repoRoot)) { return undefined; }
        const existing = this.pausedGitRepositories.get(repoRoot);
        if (existing) { return undefined; }
        const reason = 'Git repository became unavailable or was closed; review actions for it are paused';
        this.pausedGitRepositories.set(repoRoot, reason);
        this.emitTrackChangesEvent({ fullRefresh: true });
        this.schedulePersistState();
        return reason;
    }

    public getGitPauseReason(filePath: string): string | undefined {
        if (this.gitContextPending) { return 'Git initialization and context reconciliation are pending; review actions are paused'; }
        const owner = this.getRepositoryOwner(filePath);
        return owner ? this.pausedGitRepositories.get(owner) : undefined;
    }

    private getRepositoryRoots(): string[] {
        return [...new Set([...this.baselineGitContexts.keys(), ...this.latestGitContexts.keys(), ...this.pausedGitRepositories.keys()])];
    }

    private getRepositoryOwner(filePath: string): string | undefined {
        return this.getRepositoryRoots()
            .filter(root => this.pathBelongsToRoot(filePath, root)).sort((a, b) => b.length - a.length)[0];
    }

    public getPausedGitRepositories(): Array<{ repoRoot: string; reason: string }> {
        return [...this.pausedGitRepositories.entries()]
            .map(([repoRoot, reason]) => ({ repoRoot, reason }))
            .sort((left, right) => left.repoRoot.localeCompare(right.repoRoot));
    }

    private cleanupResolvedBaselineBackup(): void {
        const intent = this.getPersistedStateUri(this.keepIntentFileName);
        const backup = this.getPersistedStateUri(this.preKeepFileName);
        if (!intent || !backup || intent.scheme !== 'file' || backup.scheme !== 'file') { return; }
        try {
            try { fs.statSync(intent.fsPath); return; }
            catch (error) { if (!this.isFileNotFound(error)) { return; } }
            fs.unlinkSync(backup.fsPath);
        } catch (error) {
            // Cleanup is not part of the durable commit. An orphan without an
            // intent is inert and retried at startup; never undo a saved Keep.
            if (!this.isFileNotFound(error)) { console.warn('Could not remove resolved baseline acceptance backup.', error); }
        }
    }

    private readBaselineAcceptanceIntent() {
        return this.readBaselineRollbackIntent(this.keepIntentFileName, this.preKeepFileName, 'Baseline acceptance');
    }

    private readArchiveRestoreIntent() {
        return this.readBaselineRollbackIntent(this.archiveRestoreIntentFileName, this.preRestoreFileName, 'Archived review');
    }

    private async readBaselineRollbackIntent(intentFileName: string, backupFileName: string, operation: string): Promise<
        { kind: 'absent' } | { kind: 'invalid'; reason: string } |
        { kind: 'valid'; state: PersistedTrackerState }
    > {
        const intentUri = this.getPersistedStateUri(intentFileName);
        const backupUri = this.getPersistedStateUri(backupFileName);
        if (!intentUri || !backupUri) { return { kind: 'absent' }; }
        try {
            const bytes = await vscode.workspace.fs.readFile(intentUri);
            if (bytes.byteLength > 1024) { throw new Error('Invalid restore marker size'); }
            const intent = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
            if (intent?.version !== 1 || !/^[a-f0-9]{64}$/.test(intent.backupSha256)) {
                throw new Error('Invalid restore marker');
            }
            const backup = await this.readPersistedCandidate(backupUri, true);
            if (backup.kind !== 'valid' || backup.digest !== intent.backupSha256) {
                throw new Error('The complete pre-restore safety backup cannot be verified');
            }
            return { kind: 'valid', state: backup.state };
        } catch (error) {
            if (this.isFileNotFound(error)) { return { kind: 'absent' }; }
            return { kind: 'invalid', reason: `${operation} recovery is blocked; preserve extension storage: ${String(error)}` };
        }
    }

    private archivedReviewConflict(state: PersistedTrackerState): string | undefined {
        if (this.disposed || this.gitContextPending || this.recoveryBlocked || this.persistenceFailed ||
            !this.snapshotInitialized || this.baselineBuilding || this.restoringEpoch !== undefined ||
            this.baselineTransaction || this.activeScopeApplications > 0 || this.scopeApplyPreflight ||
            this.coverageRecheckEpoch !== undefined || this.pendingMonitoringScope || this.workspaceContextChanged ||
            this.activeWriteFiles.size || this.pendingWriteFiles.size || this.fileActionQueues.size ||
            this.activeExternalOperations.size || this.activeCreations.size || this.automationSessions.size) {
            return 'Wait for a ready review session with no pending scope, recovery, automation or file operation before restoring.';
        }
        if (vscode.workspace.textDocuments.some(document => document.uri.scheme === 'file' && document.isDirty)) {
            return 'Save or discard unsaved editor changes before restoring the archived review.';
        }
        const roots = this.getWorkspaceRoots();
        const contexts = [...this.latestGitContexts.values()].filter((value): value is GitContextSnapshot => !!value);
        if (roots.length !== 1 || state.workspaceRoots.length !== 1 || state.gitContexts.length !== 1 ||
            contexts.length !== 1 || this.getRepositoryRoots().length !== 1 ||
            !this.pathBelongsToRoot(roots[0], contexts[0].repoRoot)) {
            return 'This first version restores whole sessions only in a single workspace root owned by one Git repository. Multi-root and multiple-repository sessions are refused to preserve unrelated reviews.';
        }
        if (!this.sameStringSet(state.workspaceRoots, roots) ||
            !this.sameWorkspaceRootIdentities(state.effectiveMonitoringScope.roots, this.currentWorkspaceRootIdentities())) {
            return 'The archive workspace roots or root identities do not match this extension-host workspace.';
        }
        if (state.baselineState !== 'ready' || state.effectiveMonitoringScope.scopeRevision !== this.effectiveMonitoringScope.scopeRevision ||
            state.effectiveMonitoringScope.kind !== this.effectiveMonitoringScope.kind) {
            return 'The archive baseline is incomplete or its effective monitoring scope differs from the current session.';
        }
        if (state.coverageGaps.some(([,record])=>record.file || record.subtree) || this.hasCoverageDiagnostics() || this.importedCoverageObligations.size) {
            return 'Resolve observation coverage gaps before restoring. Archives with unresolved coverage obligations are not supported in this first version.';
        }
        const context = contexts[0];
        const archivedContext = state.gitContexts[0];
        if (archivedContext.inProgress || (!archivedContext.headName && !archivedContext.headCommit)) {
            return 'The archive has no stable Git branch/HEAD context.';
        }
        const comparison = compareGitContexts(archivedContext, context);
        if (!comparison.compatible) {
            return `${comparison.reason}. Return to the archived branch/worktree yourself; DiffTracker never switches Git branches.`;
        }
        const identityIssue = this.getPathIdentityIssue();
        if (identityIssue) { return identityIssue; }
        const budget = { remainingEntries: this.maxPathIdentityPreparationEntries };
        try {
            for (const filePath of new Set([
                ...state.fileSnapshots.map(([target]) => target),
                ...state.opaqueBaselineFiles.map(([target]) => target),
                ...state.unresolvedBaselineFiles.map(([target]) => target),
                ...state.largeFileReminders.map(([target]) => target)
            ])) {
                const issue = this.validateResourceTarget(filePath, budget);
                if (issue) { return issue; }
            }
        } catch { return 'Archive resource identities cannot be verified within the safe preparation limit.'; }
        return undefined;
    }

    private archivedReviewToken(digest: string): string {
        return createHash('sha256').update(JSON.stringify({
            digest, epoch: this.sessionEpoch, review: this.trackedChangesVersion,
            state: this.buildPersistedState(), roots: this.currentWorkspaceRootIdentities(),
            contexts: [...this.latestGitContexts], watcherRevision: this.watcherCoverageRevision,
            policyRevision: this.ignorePolicyRevision
        })).digest('hex');
    }

    public async previewArchivedGitReview(): Promise<ArchivedGitReviewPreview> {
        const archiveUri = this.getPersistedStateUri(this.persistedStateArchiveFileName);
        if (!archiveUri) { return { status: 'refused', reason: 'Extension-host workspace storage is unavailable.' }; }
        if (this.archiveRestoreTask) { return { status: 'refused', reason: 'An archived review restore is already in progress.' }; }
        const intent = await this.readArchiveRestoreIntent();
        if (intent.kind !== 'absent') {
            return { status: 'refused', reason: 'An interrupted restore needs recovery. Reload this extension host; the archive and pre-restore backup are preserved.' };
        }
        const archive = await this.readPersistedCandidate(archiveUri, true);
        if (archive.kind === 'absent') {
            return { status: 'missing', reason: 'No archived Git review exists in this extension host’s workspace storage. Archive and Rebuild keeps only the most recent archive.' };
        }
        if (archive.kind === 'invalid') { return { status: 'invalid', reason: `The archive is unreadable or invalid: ${archive.reason}. Nothing was replaced.` }; }
        const conflict = this.archivedReviewConflict(archive.state);
        if (conflict) { return { status: 'refused', reason: conflict }; }
        return { status: 'ready', token: this.archivedReviewToken(archive.digest), archive: {
            workspaceRoots: archive.state.workspaceRoots,
            gitContext: archive.state.gitContexts[0],
            textBaselines: archive.state.fileSnapshots.length,
            opaqueBaselines: archive.state.opaqueBaselineFiles.length,
            unknownBaselines: archive.state.unresolvedBaselineFiles.length,
            recoveryRecords: archive.state.revertHistory.length,
            isRecording: archive.state.isRecording
        } };
    }

    public restoreArchivedGitReview(token: string): Promise<ArchivedGitReviewRestoreResult> {
        if (this.archiveRestoreTask) {
            return Promise.resolve({ status: 'refused', reason: 'An archived review restore is already in progress.' });
        }
        this.archiveRestorePolicyChanged = false;
        const task = this.queueRecoveryAction(() => this.performArchivedGitReviewRestore(token));
        this.archiveRestoreTask = task;
        return task.finally(() => {
            this.archiveRestoreTask = undefined;
            this.archiveRestoreFrozenReview = undefined;
            this.archiveRestoreStaging = false;
            this.archiveRestoreFinalizingEpoch = undefined;
            this.archiveRestorePolicyChanged = false;
            if (this.archiveRestoreStopRequested) {
                this.archiveRestoreStopRequested = false;
                this.stopRecording();
            }
            this.revalidatePausedGitContexts();
        });
    }

    private async performArchivedGitReviewRestore(token: string): Promise<ArchivedGitReviewRestoreResult> {
        const archiveUri = this.getPersistedStateUri(this.persistedStateArchiveFileName);
        const backupUri = this.getPersistedStateUri(this.preRestoreFileName);
        const intentUri = this.getPersistedStateUri(this.archiveRestoreIntentFileName);
        if (!archiveUri || !backupUri || !intentUri) { return { status: 'refused', reason: 'Extension storage is unavailable.' }; }
        const archive = await this.readPersistedCandidate(archiveUri, true);
        if (archive.kind !== 'valid') { return { status: 'refused', reason: 'The approved archive is no longer readable. Nothing was replaced.' }; }
        const conflict = this.archivedReviewConflict(archive.state);
        if (conflict || token !== this.archivedReviewToken(archive.digest)) {
            return { status: 'refused', reason: conflict ?? 'The archive or current review changed after preview. Preview and confirm again.' };
        }
        if ((await this.readArchiveRestoreIntent()).kind !== 'absent') {
            return { status: 'refused', reason: 'An earlier restore needs recovery; reload the extension host first.' };
        }
        if (!await this.flushPendingPersistence()) { return { status: 'failed', reason: 'The complete current session could not be saved; nothing was replaced.' }; }
        if (token !== this.archivedReviewToken(archive.digest) || this.archiveRestoreStopRequested) {
            return { status: 'refused', reason: 'The current review changed before backup; preview and confirm again.' };
        }
        const previousState = this.buildPersistedState();
        if (!previousState || !this.parsePersistedState(previousState)) { return { status: 'refused', reason: 'The current session cannot be preserved completely.' }; }
        const backupBytes = new TextEncoder().encode(JSON.stringify(previousState));
        const backupSha256 = createHash('sha256').update(backupBytes).digest('hex');
        const contextSignature = JSON.stringify([...this.latestGitContexts]);
        const rootsSignature = JSON.stringify(this.currentWorkspaceRootIdentities());
        const watcherRevision = this.watcherCoverageRevision;
        const policyRevision = this.ignorePolicyRevision;
        const oldEpoch = this.sessionEpoch;
        const stable = (): boolean => this.isCurrentEpoch(oldEpoch) && !this.archiveRestoreStopRequested &&
            !this.archiveRestorePolicyChanged &&
            !this.gitContextPending && !this.pendingMonitoringScope && !this.workspaceContextChanged &&
            this.activeScopeApplications === 0 && this.watcherCoverageRevision === watcherRevision &&
            this.ignorePolicyRevision === policyRevision && JSON.stringify([...this.latestGitContexts]) === contextSignature &&
            JSON.stringify(this.currentWorkspaceRootIdentities()) === rootsSignature &&
            !vscode.workspace.textDocuments.some(document => document.uri.scheme === 'file' && document.isDirty);
        try {
            await vscode.workspace.fs.writeFile(backupUri, backupBytes);
            const backup = await this.readPersistedCandidate(backupUri, true);
            if (backup.kind !== 'valid' || backup.digest !== backupSha256 || !stable() ||
                token !== this.archivedReviewToken(archive.digest)) {
                return { status: 'refused', reason: 'The safety backup or current context changed. Current review and archive are unchanged.' };
            }
            const approvedArchive = await this.readPersistedCandidate(archiveUri, true);
            if (approvedArchive.kind !== 'valid' || approvedArchive.digest !== archive.digest || !stable()) {
                return { status: 'refused', reason: 'The archive or workspace changed while preparing the backup; preview again.' };
            }
            await vscode.workspace.fs.writeFile(intentUri, new TextEncoder().encode(JSON.stringify({ version: 1, backupSha256 })));
            if (!stable() || token !== this.archivedReviewToken(archive.digest)) {
                await this.deletePersistedFile(intentUri);
                return { status: 'refused', reason: 'The current review changed while preparing restoration; preview and confirm again.' };
            }
        } catch (error) {
            try { await this.deletePersistedFile(intentUri); }
            catch { this.recoveryBlocked = true; }
            return { status: 'failed', reason: `Cannot preserve the pre-restore session. Nothing was replaced: ${String(error)}` };
        }
        // A durable intent now selects the safety backup on every interrupted restart.
        const previous = {
            fileSnapshots: new Map(this.fileSnapshots), fileModes: new Map(this.fileModes),
            baselineExistingFiles: new Set(this.baselineExistingFiles),
            unresolvedBaselineFiles: new UnresolvedBaselineMap(this.unresolvedBaselineFiles),
            postBaselineUnknownFiles: new Set(this.postBaselineUnknownFiles),
            opaqueBaselineFiles: new Map(this.opaqueBaselineFiles),
            largeFileReminders: new Map(this.largeFileReminders), trackedChanges: new Map(this.trackedChanges),
            lineChanges: new Map(this.lineChanges), inlineViews: new Map(this.inlineViews),
            revertHistory: [...this.revertHistory], baselineGitContexts: new Map(this.baselineGitContexts),
            pausedGitRepositories: new Map(this.pausedGitRepositories), sessionWorkspaceRoots: [...this.sessionWorkspaceRoots],
            effectiveMonitoringScope: this.effectiveMonitoringScope, retainedReviewPaths: new Set(this.retainedReviewPaths),
            coverageGaps: new Map(this.coverageGaps), importedCoverageObligations: new Set(this.importedCoverageObligations),
            pendingScopeSuspendedPaths: new Set(this.pendingScopeSuspendedPaths),
            committedLegacyWatchExcludeByRoot: new Map(this.committedLegacyWatchExcludeByRoot),
            snapshotInitialized: this.snapshotInitialized, baselineBuilding: this.baselineBuilding,
            scanCoverage: this.scanCoverage, isRecording: this.isRecording, workspaceContextChanged: this.workspaceContextChanged
        };
        this.archiveRestoreStaging = true;
        if (this.persistTimer) { clearTimeout(this.persistTimer); this.persistTimer = undefined; }
        const epoch = this.advanceEpoch();
        this.restoringEpoch = epoch;
        this.archiveRestoreFinalizingEpoch = epoch;
        const contextCurrent = (): boolean => this.isCurrentEpoch(epoch) && !this.archiveRestorePolicyChanged &&
            !this.gitContextPending && !this.pendingMonitoringScope && !this.workspaceContextChanged &&
            this.activeScopeApplications === 0 && this.watcherCoverageRevision === watcherRevision &&
            this.ignorePolicyRevision === policyRevision && JSON.stringify([...this.latestGitContexts]) === contextSignature &&
            JSON.stringify(this.currentWorkspaceRootIdentities()) === rootsSignature;
        const current = (): boolean => contextCurrent() && !this.archiveRestoreStopRequested &&
            !vscode.workspace.textDocuments.some(document => document.uri.scheme === 'file' && document.isDirty);
        let finalScope: EffectiveMonitoringScope | undefined;
        const rollbackMemory = (): void => {
            this.disposeFileWatchers();
            Object.assign(this, previous);
            this.resetChangeBlocksCaches();
            this.trackedChangesVersion++;
            this.trackedChangesCacheVersion = -1;
        };
        const transaction = this.beginBaselineTransaction(rollbackMemory);
        transaction.valid = current;
        let committed = false;
        try {
            if (!current()) { throw new Error('Context changed before restoration'); }
            const outcome = await this.reconcilePersistedState(epoch, archive.state, false, true);
            if (outcome !== 'restored' || !current() || this.hasCoverageDiagnostics() ||
                [...this.trackedChanges.values()].some(change => change.reviewKind === 'unknown' &&
                    !this.unresolvedBaselineFiles.has(change.filePath))) {
                throw new Error('Archived files, identity or observation coverage could not be safely reconciled');
            }
            // Persist only the fully reconciled candidate, with both interruption
            // markers held until the final context check has passed.
            if (!await this.flushPersistState(false, transaction, true) || !current() || this.restoreEvents.size) {
                throw new Error('Restore publication failed or the workspace changed during publication');
            }
            // Sole durable commit point. Stop/dispose requests during this await
            // run after the operation, never roll memory back behind this commit.
            // Keep the existing incomplete-write marker until any events seen
            // across this commit have also been reconciled and saved.
            finalScope = this.effectiveMonitoringScope;
            await this.deletePersistedFile(intentUri);
            committed = true;
            this.endBaselineTransaction(transaction, true);
            this.persistenceIssue = undefined;
            this.emitTrackChangesEvent({ fullRefresh: true, baselineChanged: true });
            this._onDidChangeRecordingState.fire(this.isRecording);
            this._onDidChangeBaselineState.fire(this.getBaselineState());
            return { status: 'restored' };
        } catch (error) {
            if(!previousState.isRecording){
                // A policy notification can arrive during rollback discovery
                // or later intent cleanup. Preserve only the original known
                // resources until both phases finish, including legacy Rules.
                this.archiveRestoreFrozenReview={epoch,paths:new Set([
                    ...previous.fileSnapshots.keys(),...previous.unresolvedBaselineFiles.keys(),
                    ...previous.opaqueBaselineFiles.keys(),...previous.largeFileReminders.keys(),...previous.trackedChanges.keys()
                ])};
            }
            this.endBaselineTransaction(transaction, false);
            if (!this.isCurrentEpoch(epoch)) {
                this.recoveryBlocked = true;
                return { status: 'failed', reason: 'Restore was interrupted. Reload to recover the preserved pre-restore session; the archive is unchanged.' };
            }
            try {
                this.recoveryBlocked = false;
                const outcome = await this.reconcilePersistedState(epoch, previousState, false, false, !previousState.isRecording);
                this.reconcileRestoredGitContexts([...this.latestGitContexts.values()].filter((value): value is GitContextSnapshot => !!value));
                this.archiveRestoreStaging = false;
                if (outcome !== 'restored' || !await this.flushPendingPersistence()) { throw new Error('Rollback could not be saved'); }
                finalScope = this.effectiveMonitoringScope;
                await this.deletePersistedFile(intentUri);
                this.emitTrackChangesEvent({ fullRefresh: true, baselineChanged: true });
                return { status: 'rolled-back', reason: `Restore did not complete; the current session was recovered and the archive is unchanged. ${String(error)}` };
            } catch (rollbackError) {
                this.recoveryBlocked = true;
                this.isRecording = false;
                this.disposeFileWatchers();
                this.persistenceIssue = `Restore rollback needs extension-host reload. Both preserved sessions remain in storage. ${String(rollbackError)}`;
                return { status: 'failed', reason: this.persistenceIssue };
            }
        } finally {
            if (!committed) { this.endBaselineTransaction(transaction, false); }
            if (this.isCurrentEpoch(epoch)) {
                this.archiveRestoreStaging = false;
                try {
                    if (!this.recoveryBlocked) {
                        await this.replayArchiveRestoreEvents(() => contextCurrent() && this.effectiveMonitoringScope === finalScope,
                            !committed && !previousState.isRecording);
                    }
                } catch (error) {
                    const message = `Archive restoration finished its storage transaction, but newer workspace activity could not be safely reconciled. Review is paused; preserve extension storage before rebuilding. ${String(error)}`;
                    if (this.isCurrentEpoch(epoch)) {
                        await this.pauseRecordingForUnpersistableCoverage(message, error);
                    }
                    this.recoveryBlocked = true;
                    this.isRecording = false;
                    this.disposeFileWatchers();
                    this.persistenceIssue = message;
                    return { status: 'failed', reason: message };
                } finally {
                    if (this.restoringEpoch === epoch) { this.restoringEpoch = undefined; }
                    if (!this.isRecording) {
                        this.disposeFileWatchers();
                        this.externalWatcherEnabled = false;
                    }
                }
            }
        }
    }

    private async replayArchiveRestoreEvents(contextCurrent: () => boolean, existingReviewOnly = false): Promise<void> {
        let remainingEvents = this.maxScopePreflightEntries;
        const existingBudget={remainingEntries:this.maxScopePreflightEntries};
        // Keep restoringEpoch active until every observed event and its durable
        // evidence is drained. Temporary observation never enables recording.
        while (true) {
            if (!contextCurrent() || this.recoveryBlocked) {
                throw new Error('Restore context or monitoring policy changed; the preserved review requires recovery');
            }
            const events = [...this.restoreEvents.values()];
            const work = events.length + this.pendingExternalChanges.size;
            if (work > remainingEvents) {
                throw new Error('Post-restore activity exceeded the bounded reconciliation allowance');
            }
            remainingEvents -= work;
            for (const event of events) {
                const { uri, kind } = event;
                const reconcileDirectory = this.queuedEventNeedsObservation(event);
                if (!contextCurrent() || this.recoveryBlocked) {
                    throw new Error('Restore context or monitoring policy changed; the preserved review requires recovery');
                }
                if (this.restoreEvents.get(uri.fsPath) !== event) { continue; }
                if (existingReviewOnly) {
                    this.restoreEvents.delete(uri.fsPath);
                    if (!await this.reconcileExistingReviewEvent(uri,this.sessionEpoch,existingBudget)) {
                        throw new Error('Stopped review rollback observation was superseded');
                    }
                    continue;
                }
                const directory = reconcileDirectory && await this.isUntrackedDirectory(uri);
                if (!contextCurrent() || this.recoveryBlocked) {
                    throw new Error('Restore context changed while classifying a directory notification');
                }
                if (this.restoreEvents.get(uri.fsPath) !== event) { continue; }
                this.restoreEvents.takeForReplay(event, reconcileDirectory);
                if (directory) {
                    if (this.isPathIgnored(uri,true)) { continue; }
                    if (!contextCurrent() || !await this.reconcileQueuedDirectory(uri,this.sessionEpoch,true,kind === 'create')) {
                        throw new Error('Post-restore directory reconstruction could not be verified without inventing child before-images');
                    }
                }
                else if (kind === 'create' && !reconcileDirectory) { await this.replayQueuedCreation(event,true); }
                else if (kind === 'delete') { await this.onExternalFileDeleted(uri, true); }
                else { await this.readFileAndUpdate(uri.fsPath, uri); }
            }
            await this.processPendingExternalChanges(true);
            if (this.hasCoverageDiagnostics()) {
                throw new Error('Post-restore activity left observation coverage incomplete');
            }
            if (!contextCurrent() || this.recoveryBlocked ||
                (work > 0 && !await this.flushPendingPersistence())) {
                throw new Error('Post-restore observations could not be saved');
            }
            if (this.restoreEvents.size > 0 || this.pendingExternalChanges.size > 0) { continue; }

            const finish = async (): Promise<boolean> => {
                if (!contextCurrent() || this.recoveryBlocked ||
                    this.baselineTransaction || this.activeScopeApplications > 0 ||
                    this.hasCoverageDiagnostics() || !this.snapshotInitialized || this.baselineBuilding) {
                    throw new Error('Post-restore completion was superseded');
                }
                // Work may have arrived while an earlier writer was finishing.
                if (this.restoreEvents.size > 0 || this.pendingExternalChanges.size > 0) { return false; }
                // This synchronous cutoff ends the one-shot observation. Later
                // stopped-session edits are outside this restore; active sessions
                // resume their ordinary event handlers and persistence queue.
                this.restoringEpoch = undefined;
                if (!this.isRecording) {
                    this.disposeFileWatchers();
                    this.externalWatcherEnabled = false;
                }
                this.archiveRestoreFinalizingEpoch = undefined;
                const failureUri = this.getPersistedStateUri(this.persistenceFailureFileName);
                if (failureUri) { await this.deletePersistedFile(failureUri); }
                return true;
            };
            this.persistStateWriteQueue = this.persistStateWriteQueue.then(finish, finish);
            if (await this.persistStateWriteQueue) { return; }
        }
    }

    private async archiveCurrentSession(): Promise<boolean> {
        const targetUri = this.getPersistedStateUri();
        const archiveUri = this.getPersistedStateUri(this.persistedStateArchiveFileName);
        if (!targetUri || !archiveUri) {
            this.reportPersistenceIssue('Cannot archive the Git review because extension storage is unavailable.');
            return false;
        }
        if (!await this.flushPendingPersistence()) { return false; }
        try {
            await vscode.workspace.fs.copy(targetUri, archiveUri, { overwrite: true });
            return true;
        } catch (error) {
            this.reportPersistenceIssue('Failed to archive the current Code Diff Tracker review; repository rebuild was blocked.', error);
            return false;
        }
    }

    public async rebuildRepositoryBaseline(repoRoot: string, context: GitContextSnapshot): Promise<boolean> {
        const epoch = this.sessionEpoch;
        return this.queueRecoveryAction(() => this.isCurrentEpoch(epoch)
            ? this.performRepositoryRebuild(repoRoot, context) : Promise.resolve(false));
    }

    private async performRepositoryRebuild(repoRoot: string, context: GitContextSnapshot): Promise<boolean> {
        const requestedEpoch = this.sessionEpoch;
        const ownsPath = (filePath: string): boolean => this.pathBelongsToRoot(filePath, repoRoot) &&
            (this.getRepositoryOwner(filePath) ?? repoRoot) === repoRoot;
        const ownershipSignature = (): string => JSON.stringify(this.getRepositoryRoots()
            .filter(root => this.pathBelongsToRoot(root, repoRoot)).sort());
        const originalOwnership = ownershipSignature();
        const contextStillCurrent = (): boolean => {
            const latest = this.latestGitContexts.get(repoRoot);
            return ownershipSignature() === originalOwnership && !!latest && compareGitContexts(context, latest).compatible &&
                context.headCommit === latest.headCommit && !latest.inProgress;
        };
        if (this.disposed || this.gitContextPending || this.recoveryBlocked || !this.snapshotInitialized || this.baselineBuilding ||
            context.repoRoot !== repoRoot || context.inProgress || !path.isAbsolute(repoRoot)) {
            return false;
        }
        if (!this.repositoryOverlapsWorkspace(repoRoot)) { return false; }
        if (vscode.workspace.textDocuments.some(document =>
            document.uri.scheme === 'file' && ownsPath(document.uri.fsPath) && document.isDirty)) {
            return false;
        }
        if (!await this.archiveCurrentSession()) { return false; }
        if (!this.isCurrentEpoch(requestedEpoch) || !contextStillCurrent()) { return false; }

        const previous = {
            fileSnapshots: new Map(this.fileSnapshots),
            fileModes: new Map(this.fileModes),
            baselineExistingFiles: new Set(this.baselineExistingFiles),
            trackedChanges: new Map(this.trackedChanges),
            lineChanges: new Map(this.lineChanges),
            inlineViews: new Map(this.inlineViews),
            revertHistory: [...this.revertHistory],
            unresolvedBaselineFiles: new UnresolvedBaselineMap(this.unresolvedBaselineFiles),
            opaqueBaselineFiles: new Map(this.opaqueBaselineFiles),
            largeFileReminders: new Map(this.largeFileReminders),
            baselineGitContexts: new Map(this.baselineGitContexts),
            pausedGitRepositories: new Map(this.pausedGitRepositories),
            snapshotInitialized: this.snapshotInitialized,
            scanCoverage: this.scanCoverage,
            baselineBuilding: this.baselineBuilding
        };
        let transaction: BaselineTransaction;
        const restoreMemory = (): void => {
            // Roll back the baseline candidate, not observations made while it
            // was being built. Editor-only changes need not emit a watcher event.
            const observedReviewPaths = [...this.trackedChanges.keys()].filter(ownsPath);
            this.fileSnapshots = previous.fileSnapshots;
            this.fileModes = previous.fileModes;
            this.baselineExistingFiles = previous.baselineExistingFiles;
            this.trackedChanges = previous.trackedChanges;
            this.lineChanges = previous.lineChanges;
            this.inlineViews = previous.inlineViews;
            this.revertHistory = previous.revertHistory;
            this.unresolvedBaselineFiles = previous.unresolvedBaselineFiles;
            this.opaqueBaselineFiles = previous.opaqueBaselineFiles;
            this.largeFileReminders = previous.largeFileReminders;
            this.baselineGitContexts = previous.baselineGitContexts;
            // Pauses observed during the transaction belong to the live Git
            // context and must survive rollback of the baseline candidate.
            this.pausedGitRepositories = new Map([...previous.pausedGitRepositories, ...this.pausedGitRepositories]);
            this.snapshotInitialized = previous.snapshotInitialized;
            this.scanCoverage = previous.scanCoverage === this.ignoreFingerprint ? previous.scanCoverage : undefined;
            this.baselineBuilding = previous.baselineBuilding;
            for (const filePath of observedReviewPaths) {
                if (this.isPathIgnored(vscode.Uri.file(filePath))) { continue; }
                // Preserve a visible conflict synchronously even when Stop or
                // disposal cancels the remaining async reconciliation. When the
                // session stays active, reread against the restored before-image.
                this.markFileUnavailable(filePath, 'Baseline rebuild was interrupted; reconcile current file and editor changes before review');
                this.pendingExternalChanges.add(filePath);
            }
            this.resetChangeBlocksCaches();
            this.trackedChangesVersion++;
            this.trackedChangesCacheVersion = -1;
        };
        const restorePrevious = async (): Promise<void> => {
            if (!this.isCurrentEpoch(epoch)) { return; }
            this.endBaselineTransaction(transaction, false);
            if (this.isRecording && !this.externalWatcherEnabled) { await this.startExternalWatchers(); }
            await this.processPendingExternalChanges();
            await this.flushPendingPersistence();
            this._onDidChangeBaselineState.fire(this.baselineBuilding ? 'building' : 'ready');
            this.emitTrackChangesEvent({ fullRefresh: true });
        };

        const previousEpoch = this.sessionEpoch;
        let replacementWatchers: vscode.FileSystemWatcher[] | undefined;
        if (this.isRecording) {
            try {
                // Register the next epoch's watchers while the current epoch's
                // watchers remain active, then switch them without an await gap.
                await this.refreshIgnoreMatchers();
                if (!this.isCurrentEpoch(previousEpoch) || !contextStillCurrent()) { return false; }
                replacementWatchers = this.createExternalWatchers(previousEpoch + 1);
            } catch (error: any) {
                this.reportExternalWatcherFailure(error);
                this.reportPersistenceIssue('Failed to prepare file watcher coverage for repository baseline rebuild.', error);
                return false;
            }
        }

        const epoch = this.advanceEpoch();
        // No asynchronous work may occur between the epoch change and handoff.
        if (replacementWatchers) { this.activateExternalWatchers(replacementWatchers); }
        transaction = this.beginBaselineTransaction(restoreMemory);
        transaction.valid = contextStillCurrent;
        const previousReviewPaths = [...this.trackedChanges.keys()].filter(ownsPath);
        this.snapshotInitialized = false;
        this.scanCoverage = undefined;
        this.baselineBuilding = true;
        this._onDidChangeBaselineState.fire('building');
        try {
            const repositoryBaselinePaths = new Set([
                ...this.fileSnapshots.keys(),
                ...this.unresolvedBaselineFiles.keys(),
                ...this.opaqueBaselineFiles.keys(), ...this.largeFileReminders.keys()
            ]);
            for (const filePath of repositoryBaselinePaths) {
                if (!ownsPath(filePath)) { continue; }
                this.fileSnapshots.delete(filePath);
                this.fileModes.delete(filePath);
                this.baselineExistingFiles.delete(filePath);
                this.unresolvedBaselineFiles.delete(filePath);
                this.opaqueBaselineFiles.delete(filePath);
                this.largeFileReminders.delete(filePath);
                this.deleteTrackedChange(filePath);
                this.lineChanges.delete(filePath);
                this.inlineViews.delete(filePath);
                this.markLineChangesUpdated(filePath);
            }

            // Repository rebuild permanently drops recovery history owned by the
            // repository. Remove those items before projecting durable capacity
            // so obsolete history cannot consume replacement-baseline bytes.
            this.revertHistory = this.revertHistory.map(record => ({
                ...record,
                items: record.items.filter(item => !ownsPath(item.filePath))
            })).filter(record => record.items.length > 0);

            const projectedScanCoverage =
                previous.scanCoverage === this.ignoreFingerprint ? previous.scanCoverage : undefined;
            const repositoryPersistenceBudget =
                this.createCandidatePersistenceBudget(projectedScanCoverage);

            const normalizedRepoRoot = path.resolve(repoRoot);
            const nestedRepositoryRootSet = new Set(
                this.getRepositoryRoots()
                    .map(root => path.resolve(root))
                    .filter(root => root !== normalizedRepoRoot && this.pathBelongsToRoot(root, normalizedRepoRoot))
            );
            const files = await this.findScopeFilesUnderDirectory(
                repoRoot,
                undefined,
                undefined,
                {
                    seedOverlappingWorkspaceRoots: true,
                    identityBudget: { remainingEntries: this.maxPathIdentityPreparationEntries },
                    skipTraversalPath: targetPath => {
                        for (let current = path.resolve(targetPath); ; current = path.dirname(current)) {
                            if (nestedRepositoryRootSet.has(current)) { return true; }
                            if (current === normalizedRepoRoot || path.dirname(current) === current) { return false; }
                        }
                    }
                }
            );
            if (!this.isCurrentEpoch(epoch)) { throw new Error('Session changed during repository baseline rebuild'); }
            await this.runWithConcurrency(files.filter(uri => uri.scheme === 'file' && ownsPath(uri.fsPath) && !this.isPathIgnored(uri)), 8, async uri => {
                const state = await this.readFileSnapshot(uri);
                if (!this.isCurrentEpoch(epoch)) { throw new Error('Session changed during repository baseline rebuild'); }
                this.recordScannedBaseline(uri.fsPath, state, 'repository', repositoryPersistenceBudget);
            });

            if (!contextStillCurrent()) { throw new Error('Git context changed during baseline rebuild'); }
            this.baselineGitContexts.set(repoRoot, { ...context });
            this.scanCoverage = projectedScanCoverage;
            this.resetChangeBlocksCaches();
            this.snapshotInitialized = true;
            await this.processPendingExternalChanges();
            if (!this.isCurrentEpoch(epoch) || !contextStillCurrent()) {
                await restorePrevious();
                return false;
            }
            if (this.persistTimer) {
                clearTimeout(this.persistTimer);
                this.persistTimer = undefined;
            }
            if (!await this.flushPersistState(true, transaction)) {
                await restorePrevious();
                return false;
            }
            if (!this.isCurrentEpoch(epoch) || !contextStillCurrent()) {
                await restorePrevious();
                await this.flushPendingPersistence();
                return false;
            }
            this.baselineBuilding = false;
            this.endBaselineTransaction(transaction, true);
            this._onDidChangeBaselineState.fire('ready');
            this.pausedGitRepositories.delete(repoRoot);
            this.emitTrackChangesEvent({ removedFiles: previousReviewPaths, fullRefresh: true, baselineChanged: true });
            return true;
        } catch (error) {
            if (this.isCurrentEpoch(epoch)) {
                this.reportPersistenceIssue('Failed to rebuild the repository baseline; the archived review remains preserved.', error);
            }
            await restorePrevious();
            return false;
        }
    }

    private validateResourceTarget(
        filePath: string,
        identityBudget?: PathIdentityWorkBudget
    ): string | undefined {
        if (this.disposed) { return 'Session is closed; resource access is blocked'; }
        const uri = vscode.Uri.file(filePath);
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        if (!path.isAbsolute(filePath) || !folder || folder.uri.scheme !== 'file') {
            return 'Resource is outside the current local workspace; action blocked';
        }
        const isWithin = (root: string, target: string): boolean => {
            const relative = path.relative(root, target);
            return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
        };
        if (!isWithin(folder.uri.fsPath, filePath)) {
            return 'Resource is outside the workspace or is its root; action blocked';
        }
        const relativePath = this.toPosixPath(path.relative(folder.uri.fsPath, filePath));
        const rootIdentity = this.workspaceRootIdentityForFolder(folder);
        if (typeof rootIdentity.caseSensitive !== 'boolean') {
            return 'Cannot verify workspace path case-sensitivity; action blocked';
        }
        let targetIsDirectory = false;
        try { targetIsDirectory = fs.lstatSync(filePath).isDirectory(); }
        catch (error) { if (!this.isFileNotFound(error)) { return 'Cannot verify the resource workspace boundary; action blocked'; } }
        if (isHardUnmonitorableRelativePath(
            relativePath,
            rootIdentity,
            targetIsDirectory,
            identityBudget
        )) {
            this.assertPathIdentityBudget(identityBudget);
            return 'Resource is inside a DiffTracker hard-excluded internal path; action blocked';
        }
        this.assertPathIdentityBudget(identityBudget);
        try {
            const realRoot = fs.realpathSync(folder.uri.fsPath);
            // Reject aliases even when they stay inside the workspace. Checking
            // ancestors also covers directory links and dangling target links.
            for (let component = path.resolve(filePath); isWithin(folder.uri.fsPath, component); component = path.dirname(component)) {
                try {
                    if (fs.lstatSync(component).isSymbolicLink()) { return 'Symbolic link target is read-only; action blocked'; }
                } catch (error) { if (!this.isFileNotFound(error)) { throw error; } }
            }
            let existing = filePath;
            while (true) {
                try {
                    fs.lstatSync(existing);
                    break;
                } catch (error) {
                    if (!this.isFileNotFound(error)) { throw error; }
                    const parent = path.dirname(existing);
                    if (parent === existing) { throw error; }
                    existing = parent;
                }
            }
            const realExisting = fs.realpathSync(existing);
            if (realExisting !== realRoot && !isWithin(realRoot, realExisting)) {
                // Native Windows paths can spell the same root differently
                // (drive casing or short/long names), especially when the
                // nearest existing target is the workspace root itself. Prove
                // that exact physical directory instead of folding path text.
                const sameRoot = this.supplementalIdentityMatches(
                    fs.statSync(realExisting,{bigint:true}),fs.statSync(realRoot,{bigint:true})
                );
                if (!sameRoot) { return 'Symbolic link resolves outside the workspace; action blocked'; }
            }
        } catch {
            return 'Cannot verify the resource workspace boundary; action blocked';
        }
        return undefined;
    }

    private actionResult(filePath: string, status: ActionResult['status'], reason?: string, bufferChanged = false): ActionResult {
        return { filePath, status, reason, bufferChanged };
    }

    private fileStateMatches(left: PersistedFileState, right: PersistedFileState): boolean {
        return left.exists === right.exists && (!left.exists || left.content === right.content);
    }

    private createRevertItem(
        filePath: string,
        before: PersistedFileState,
        after: PersistedFileState,
        saveMode: PersistedRevertItem['saveMode']
    ): PersistedRevertItem | undefined {
        const baseline = this.fileSnapshots.get(filePath);
        if (baseline === undefined) { return undefined; }
        return {
            filePath,
            baselineRevision: this.revision(baseline, this.baselineExistingFiles.has(filePath)),
            before: { ...before, mode: before.mode ?? (before.exists ? this.readFileMode(filePath) : undefined) },
            after: { ...after, mode: after.mode ?? this.fileModes.get(filePath) },
            saveMode
        };
    }

    private async prepareRevertRecord(items: PersistedRevertItem[]): Promise<PersistedRevertRecord | undefined> {
        if (items.length === 0) { return undefined; }
        const epoch = this.sessionEpoch;
        const previousHistory = [...this.revertHistory];
        // Session transitions roll this back synchronously, before Stop/dispose
        // can capture a persistence payload. The shared action queue serializes
        // preparation with Keep, Undo and other Reverts.
        const transaction = this.beginBaselineTransaction(() => { this.revertHistory = previousHistory; });
        const record: PersistedRevertRecord = {
            id: `revert-${Date.now()}-${this.nextRevertRecordId++}`,
            createdAt: new Date().toISOString(),
            items
        };
        this.revertHistory.push(record);
        this.revertHistory = this.revertHistory.slice(-this.maxRevertHistory);
        let committed = false;
        try {
            committed = await this.flushPersistState(false, transaction) && this.isCurrentEpoch(epoch);
            if (committed) { this.preparedHistory.set(record, previousHistory); }
            return committed ? record : undefined;
        } finally {
            this.endBaselineTransaction(transaction, committed);
        }
    }

    private async removeRevertRecord(record: PersistedRevertRecord): Promise<void> {
        const previousLength = this.revertHistory.length;
        // IDs can be reused after session reset; an old callback owns only this object.
        const previous = this.preparedHistory.get(record);
        this.preparedHistory.delete(record);
        // Restore evicted records only while this candidate still owns a slot.
        if (previous && this.revertHistory.includes(record)) { this.revertHistory = previous; }
        else { this.revertHistory = this.revertHistory.filter(candidate => candidate !== record); }
        if (previous || this.revertHistory.length !== previousLength) { await this.flushPendingPersistence(); }
    }

    private createFileRevertItem(filePath: string): PersistedRevertItem | undefined {
        const change = this.trackedChanges.get(filePath);
        if (!change || !this.fileSnapshots.has(filePath)) { return undefined; }
        return this.createRevertItem(
            filePath,
            { exists: !change.isDeleted, content: change.currentContent },
            { exists: this.baselineExistingFiles.has(filePath), content: change.originalContent },
            'disk'
        );
    }

    private preparedRecordMatchesItem(record: PersistedRevertRecord, expected: PersistedRevertItem): boolean {
        const item = record.items.find(candidate => candidate.filePath === expected.filePath);
        return !!item && item.baselineRevision === expected.baselineRevision && item.saveMode === expected.saveMode &&
            this.fileStateMatches(item.before, expected.before) && this.fileStateMatches(item.after, expected.after);
    }

    private async finalizeBatchRevertRecord(batch: PreparedBatchRevert): Promise<void> {
        const current = this.revertHistory.find(candidate => candidate === batch.record);
        if (!current) { this.preparedHistory.delete(batch.record); return; }
        current.items = current.items.filter(item => batch.retainPaths.has(item.filePath));
        if (current.items.length === 0) {
            await this.removeRevertRecord(current);
            return;
        }
        this.preparedHistory.delete(batch.record);
        await this.flushPendingPersistence();
    }

    private clearFileReview(filePath: string, baselineChanged = false): void {
        this.deleteTrackedChange(filePath);
        this.releaseRetainedReviewBaseline(filePath);
        this.lineChanges.delete(filePath);
        this.markLineChangesUpdated(filePath);
        this.inlineViews.delete(filePath);
        this.emitTrackChangesEvent({ removedFiles: [filePath], baselineChanged });
    }

    private beginAcknowledgeTransaction(
        filePath: string, review: OpaqueReviewToken | UnknownReviewToken, approved: CurrentFileState,
        kind: 'opaque' | 'unknown' = 'opaque',
        targetGuard: () => boolean = () => !this.validateLiveGitTarget(filePath) && !this.validateSnapshotTarget(filePath)
    ): BaselineTransaction {
        this.freshTextOnlyAdmissions.delete(filePath);
        const recovery = this.captureBaselineAcceptanceRecovery(!!this.storageUri);
        const approvedChange = this.trackedChanges.get(filePath);
        const stopped = !this.isRecording;
        const previous = {
            snapshotPresent: this.fileSnapshots.has(filePath),
            snapshot: this.fileSnapshots.get(filePath),
            modePresent: this.fileModes.has(filePath),
            mode: this.fileModes.get(filePath),
            baselineExists: this.baselineExistingFiles.has(filePath),
            unresolved: this.unresolvedBaselineFiles.get(filePath),
            opaque: this.opaqueBaselineFiles.get(filePath),
            postBaselineUnknown: this.postBaselineUnknownFiles.has(filePath),
            revertHistory: this.revertHistory,
            baselineBuilding: this.baselineBuilding,
            snapshotInitialized: this.snapshotInitialized
        };
        const transaction = this.beginBaselineTransaction(() => {
            if (previous.snapshotPresent) { this.fileSnapshots.set(filePath, previous.snapshot!); }
            else { this.fileSnapshots.delete(filePath); }
            if (previous.modePresent) { this.fileModes.set(filePath, previous.mode!); }
            else { this.fileModes.delete(filePath); }
            if (previous.baselineExists) { this.baselineExistingFiles.add(filePath); }
            else { this.baselineExistingFiles.delete(filePath); }
            if (previous.unresolved !== undefined) { this.unresolvedBaselineFiles.set(filePath, previous.unresolved); }
            else { this.unresolvedBaselineFiles.delete(filePath); }
            if (previous.opaque) { this.opaqueBaselineFiles.set(filePath, previous.opaque); }
            else { this.opaqueBaselineFiles.delete(filePath); }
            if (previous.postBaselineUnknown) { this.postBaselineUnknownFiles.add(filePath); }
            else { this.postBaselineUnknownFiles.delete(filePath); }
            this.revertHistory = previous.revertHistory;
            this.baselineBuilding = previous.baselineBuilding;
            this.snapshotInitialized = previous.snapshotInitialized;
            if (stopped) { this.restoreFrozenActionReview(filePath, approvedChange); }
        });
        transaction.baselineRecovery = recovery;
        // Reconciliation against the candidate can clear its pending projection.
        // Approval pins the reviewed identity, not that temporary list entry.
        // Still reject newly observed uncertainty and relevant editor/scope loss.
        transaction.valid = () => {
            if (!this.isCurrentEpoch(review.epoch) || !targetGuard() || this.hasDirtyDocument(filePath)) { return false; }
            if (kind === 'unknown' && (this.hasUnknownResetCoverageGap(filePath) || this.isPathIgnored(vscode.Uri.file(filePath)))) { return false; }
            const latest = this.trackedChanges.get(filePath);
            if (!latest || latest === approvedChange) { return true; }
            if (latest.reviewKind === 'unknown' || latest.unavailableReason) { return false; }
            return latest.reviewKind === 'opaque'
                ? this.currentStateMatchesOpaqueReview(latest, approved)
                : approved.kind === 'text' && !latest.isDeleted && latest.currentContent === approved.content;
        };
        transaction.commitValid = () => this.acknowledgedIdentityStillCurrent(filePath, approved);
        this.revertHistory = previous.revertHistory
            .map(record => ({ ...record, items: record.items.filter(item => item.filePath !== filePath) }))
            .filter(record => record.items.length > 0);
        return transaction;
    }

    private acknowledgedIdentityStillCurrent(filePath: string, approved: CurrentFileState): boolean {
        return !this.hasDirtyDocument(filePath) && this.diskIdentityStillCurrent(filePath, approved);
    }

    private diskIdentityStillCurrent(filePath: string, approved: CurrentFileState, metadataRetries = 1): boolean {
        if (this.validateResourceTarget(filePath)) { return false; }
        // No await separates this authoritative read from intent deletion. Hash
        // in fixed-size chunks, at most the approved byte count; never adopt a
        // newer identity or retry indefinitely when notifications keep arriving.
        const size = this.getCurrentStateSize(approved);
        if (size !== undefined && size > this.maxFullContentBytes) { return false; }
        const fingerprint = approved.kind === 'text'
            ? createHash('sha256').update(approved.content, 'utf8').digest('hex')
            : approved.kind === 'unavailable' ? approved.fingerprint : undefined;
        let descriptor: number | undefined;
        try {
            const before = fs.statSync(filePath);
            if (approved.kind === 'missing' || !before.isFile() || size === undefined ||
                !fingerprint || before.size !== size) { return false; }
            if (approved.kind === 'text' && approved.mode !== undefined && (before.mode & 0o777) !== approved.mode) { return false; }
            descriptor = fs.openSync(filePath, 'r');
            const opened = fs.fstatSync(descriptor);
            if (!opened.isFile() || opened.size !== size || opened.dev !== before.dev || opened.ino !== before.ino) { return false; }
            const hash = createHash('sha256');
            const buffer = Buffer.alloc(Math.min(64 * 1024, Math.max(1, size)));
            let position = 0;
            while (position < size) {
                const read = fs.readSync(descriptor, buffer, 0, Math.min(buffer.length, size - position), position);
                if (read === 0) { return false; }
                hash.update(buffer.subarray(0, read));
                position += read;
            }
            const after = fs.fstatSync(descriptor);
            const current = fs.statSync(filePath);
            if (hash.digest('hex') !== fingerprint || after.size !== size || current.size !== size ||
                current.dev !== after.dev || current.ino !== after.ino) { return false; }
            const stableMetadata = opened.mtimeMs === after.mtimeMs && opened.ctimeMs === after.ctimeMs &&
                current.mtimeMs === after.mtimeMs && current.ctimeMs === after.ctimeMs;
            if (stableMetadata || metadataRetries === 0) { return stableMetadata; }
            // A touch may move metadata without changing the approved bytes.
            // Retry that same identity once, never recapture or accept new bytes.
            fs.closeSync(descriptor);
            descriptor = undefined;
            return this.diskIdentityStillCurrent(filePath, approved, metadataRetries - 1);
        } catch (error) {
            return approved.kind === 'missing' && this.isFileNotFound(error);
        } finally {
            if (descriptor !== undefined) { fs.closeSync(descriptor); }
        }
    }

    private applyAcknowledgedStateAsBaseline(filePath: string, state: CurrentFileState): boolean {
        this.unresolvedBaselineFiles.delete(filePath);
        this.postBaselineUnknownFiles.delete(filePath);
        if (state.kind === 'missing') {
            this.fileSnapshots.set(filePath, '');
            this.fileModes.delete(filePath);
            this.baselineExistingFiles.delete(filePath);
            this.opaqueBaselineFiles.delete(filePath);
            return true;
        }
        if (state.kind === 'text') {
            this.fileSnapshots.set(filePath, state.content);
            if (state.mode === undefined) { this.fileModes.delete(filePath); } else { this.fileModes.set(filePath, state.mode); }
            this.baselineExistingFiles.add(filePath);
            this.opaqueBaselineFiles.delete(filePath);
            return true;
        }
        if (this.isStableUnsupportedState(state)) {
            this.fileSnapshots.delete(filePath);
            this.fileModes.delete(filePath);
            this.baselineExistingFiles.delete(filePath);
            this.opaqueBaselineFiles.set(filePath, {
                reason: state.reason,
                size: state.size,
                mtime: state.mtime,
                fingerprint: state.fingerprint
            });
            return true;
        }
        return false;
    }

    private async commitAcknowledgeTransaction(filePath: string, epoch: number, transaction: BaselineTransaction): Promise<boolean> {
        let committed = false;
        try {
            // The candidate baseline already contains the approved identity.
            // Publish its stopped pending projection in the same durable write,
            // including opaque-to-text/deletion and explicit Unknown reset.
            // beginAcknowledgeTransaction restores the exact prior projection if
            // this candidate fails. Metadata-only reminders have their own
            // acknowledged/retained-review state and are not cleared here.
            if (!this.isRecording && !this.trackedChanges.get(filePath)?.largeFileReminder) {
                this.restoreFrozenActionReview(filePath, undefined);
            }
            if (!await this.prepareBaselineAcceptancePersistence(transaction)) { return false; }
            const completed = await this.completeBaseline(epoch, transaction);
            committed = !!transaction.durablyCommitted || (completed &&
                this.baselineTransaction === transaction && this.isCurrentEpoch(epoch));
            return committed;
        } catch (error) {
            if (this.isCurrentEpoch(epoch)) {
                this.reportPersistenceIssue('Acknowledge transaction failed; prior baseline retained.', error);
            }
            return false;
        } finally {
            const invalidTarget = this.isCurrentEpoch(epoch) && transaction.valid && !transaction.valid();
            this.endBaselineTransaction(transaction, committed);
            if (!committed) { await this.rollbackBaselineAcceptancePersistence(transaction, epoch, !!invalidTarget); }
            if (!committed && this.isCurrentEpoch(epoch) && this.isRecording) {
                await this.readFileAndUpdate(filePath, vscode.Uri.file(filePath));
            }
        }
    }

    public acknowledgeOpaqueChange(
        filePath: string,
        token = this.getOpaqueReviewToken(filePath),
        options?: { allowCrossBranch?: boolean }
    ): Promise<ActionResult> {
        filePath = this.canonicalTrackingPath(filePath);
        // Folder and mixed batches omit this opt-in and retain strict Git guards.
        const targetGuard = options?.allowCrossBranch
            ? () => this.validateSelectedOpaqueTarget(filePath, token?.gitContextSignature)
            : () => this.validateLiveGitTarget(filePath) ?? this.validateSnapshotTarget(filePath);
        return this.queueRecoveryAction(() => this.queueOpaqueFileAction(
            filePath,
            token,
            (review, state) => this.acknowledgeOpaqueReviewed(filePath, review, state, targetGuard)
        ));
    }

    private validateSelectedOpaqueTarget(filePath: string, signature?: string): string | undefined {
        // Candidate publication temporarily marks the baseline as building;
        // action readiness is checked before creating that transaction.
        if (this.recoveryBlocked || this.disposed || this.workspaceContextChanged || this.archiveRestoreTask ||
            this.restoringEpoch !== undefined || this.persistenceFailed) { return 'Review session is unavailable'; }
        const context = this.captureKeepGitContext(filePath);
        if (context.error) { return `Acknowledge refused: ${context.error}`; }
        if (this.gitContextProvider && this.getRepositoryOwner(filePath) &&
            (signature === undefined || signature !== context.signature)) {
            return 'Acknowledge refused because the reviewed Git context changed; review again';
        }
        return this.validateResourceTarget(filePath);
    }

    private async acknowledgeOpaqueReviewed(
        filePath: string,
        review: OpaqueReviewToken,
        state: CurrentFileState,
        targetGuard: () => string | undefined
    ): Promise<ActionResult> {
        const targetError = this.validateActionReadiness() ?? targetGuard();
        if (targetError) { return this.actionResult(filePath, 'conflict', targetError); }
        if (!this.matchesOpaqueReview(review)) {
            return this.actionResult(filePath, 'conflict', 'Read-only review changed during Acknowledge');
        }
        const current = await this.readCurrentFileState(filePath);
        const change = this.trackedChanges.get(filePath);
        if (!this.matchesOpaqueReview(review) || !change || !this.currentStateMatchesOpaqueReview(change, current)) {
            await this.refreshRejectedReview(filePath);
            return this.actionResult(filePath, 'conflict', 'File changed since this read-only review; review again');
        }
        // Prefer the second authoritative read. The first state exists only to
        // prove the queued action targeted the same review before entering here.
        void state;
        const finalTargetError = targetGuard();
        if (finalTargetError) { return this.actionResult(filePath, 'conflict', finalTargetError); }
        const epoch = this.sessionEpoch;
        const transaction = this.beginAcknowledgeTransaction(filePath, review, current, 'opaque', () => !targetGuard());
        if (!this.applyAcknowledgedStateAsBaseline(filePath, current)) {
            this.endBaselineTransaction(transaction, false);
            return this.actionResult(filePath, 'conflict', 'Current resource identity is not reliable enough to acknowledge');
        }
        if (!await this.commitAcknowledgeTransaction(filePath, epoch, transaction)) {
            return this.actionResult(filePath, 'failed', 'Acknowledge could not be saved; read-only review remains pending');
        }
        if (!this.isCurrentEpoch(epoch)) {
            return this.actionResult(filePath, 'success', 'Acknowledge was saved before the session changed');
        }
        // The accepted identity is now the baseline even when the follow-up read
        // merely clears the old review. Notify original-content providers
        // explicitly so already-open diff editors cannot retain the old baseline.
        this.emitTrackChangesEvent({ changedFiles: [filePath], baselineChanged: true });
        if (this.isRecording) { await this.readFileAndUpdate(filePath, vscode.Uri.file(filePath)); }
        else { this.clearFileReview(filePath, true); this.schedulePersistState(); }
        return this.actionResult(filePath, 'success');
    }

    private hasUnknownResetCoverageGap(filePath: string): boolean {
        return !!this.coverageGaps.get(filePath)?.file ||
            this.getSubtreeCoverageGaps().some(gap => this.pathBelongsToRoot(filePath, gap.targetPath));
    }

    private stableUnknownResetIdentity(state: CurrentFileState): string | undefined {
        if (state.kind === 'missing') { return 'missing'; }
        if (state.kind === 'text') {
            return `text:${this.revision(state.content, true)}:${state.mode ?? 'unknown-mode'}`;
        }
        if (this.isStableUnsupportedState(state) && state.fingerprint) {
            return `opaque:${state.fingerprint}:${state.size}:${state.reason}`;
        }
        return undefined;
    }

    /**
     * Explicitly abandon one unknown before-image and establish a verified
     * current-state baseline. This never writes or deletes workspace content.
     */
    public resetUnknownBaseline(
        filePath: string, token = this.getUnknownReviewToken(filePath)
    ): Promise<ActionResult> {
        filePath = this.canonicalTrackingPath(filePath);
        const epoch = this.sessionEpoch;
        return this.queueRecoveryAction(async () => {
            const previous = this.fileActionQueues.get(filePath) ?? Promise.resolve();
            const task = previous.catch(() => undefined).then(() =>
                this.resetUnknownBaselineReviewed(filePath, token, epoch));
            this.fileActionQueues.set(filePath, task);
            void task.finally(() => {
                if (this.fileActionQueues.get(filePath) === task) { this.fileActionQueues.delete(filePath); }
            }).catch(() => undefined);
            return task;
        });
    }

    private async resetUnknownBaselineReviewed(
        filePath: string, token: UnknownReviewToken | undefined, epoch: number
    ): Promise<ActionResult> {
        if (!token || token.filePath !== filePath || !this.matchesUnknownReview(token) || !this.isCurrentEpoch(epoch)) {
            return this.actionResult(filePath, 'conflict', 'Unknown review changed; refresh before resetting its baseline');
        }
        const invalid = this.validateActionTarget(filePath);
        if (invalid) { return this.actionResult(filePath, 'conflict', invalid); }
        if (this.hasUnknownResetCoverageGap(filePath)) {
            return {
                ...this.actionResult(filePath, 'conflict', this.pendingMonitoringScope
                    ? 'Monitoring coverage is incomplete. Apply or restore the pending monitoring scope, then run Check Observation Coverage before Reset. Original review is preserved.'
                    : 'Monitoring coverage is incomplete. Run Check Observation Coverage before resetting this baseline. Original review is preserved.'),
                monitoringRecovery: this.pendingMonitoringScope ? 'manage' : 'check'
            };
        }
        if (this.hasDirtyDocument(filePath)) {
            return this.actionResult(filePath, 'conflict', 'Save or discard unsaved editor changes before resetting this baseline');
        }
        if (this.isPathIgnored(vscode.Uri.file(filePath))) {
            return this.actionResult(filePath, 'conflict', 'The file is outside the effective monitoring scope');
        }
        const first = await this.readCurrentFileState(filePath);
        if (this.isCurrentEpoch(epoch) && this.isLargeFileState(first)) {
            if (this.isRecording) { this.reconcileLargeFileReminder(filePath, first); }
            return this.actionResult(filePath, 'needsAttention', 'File exceeds 64 MiB; acknowledge its metadata reminder instead. Unknown is preserved');
        }
        const beforeIdentity = this.stableUnknownResetIdentity(first);
        if (!beforeIdentity) {
            return this.actionResult(filePath, 'needsAttention', 'The current file state is unreadable or unverified; Unknown was preserved');
        }
        if (!this.matchesUnknownReview(token) || this.hasDirtyDocument(filePath)) {
            return this.actionResult(filePath, 'conflict', 'Unknown review or editor changed during the reset');
        }
        const second = await this.readCurrentFileState(filePath);
        if (this.isCurrentEpoch(epoch) && this.isLargeFileState(second)) {
            if (this.isRecording) { this.reconcileLargeFileReminder(filePath, second); }
            return this.actionResult(filePath, 'needsAttention', 'File exceeds 64 MiB; acknowledge its metadata reminder instead. Unknown is preserved');
        }
        if (this.stableUnknownResetIdentity(second) !== beforeIdentity || !this.matchesUnknownReview(token)) {
            return this.actionResult(filePath, 'conflict', 'The current file state changed while confirming the new baseline');
        }
        const finalError = this.validateActionTarget(filePath);
        if (finalError || this.hasDirtyDocument(filePath)) {
            return this.actionResult(filePath, 'conflict', finalError ?? 'An editor now contains unsaved changes');
        }
        // Native watcher failures may arrive while the disk reads are pending.
        // Keep the same condition live through the durable commit barrier too.
        if (this.hasUnknownResetCoverageGap(filePath)) {
            return this.actionResult(filePath, 'conflict', 'Monitoring coverage changed during the reset; Unknown was preserved');
        }

        const transaction = this.beginAcknowledgeTransaction(filePath, token, second, 'unknown');
        if (!this.applyAcknowledgedStateAsBaseline(filePath, second)) {
            this.endBaselineTransaction(transaction, false);
            return this.actionResult(filePath, 'needsAttention', 'No reliable current file state was available');
        }
        if (!await this.commitAcknowledgeTransaction(filePath, epoch, transaction)) {
            return this.actionResult(filePath, 'failed', 'Unknown baseline reset was not saved; the previous unknown state remains pending');
        }
        if (!this.isCurrentEpoch(epoch)) {
            return this.actionResult(filePath, 'success', 'New baseline was committed before the session changed');
        }
        // Recording resumes observation after the explicit replacement. A
        // stopped session clears only the approved review at this boundary.
        this.emitTrackChangesEvent({ changedFiles: [filePath], baselineChanged: true });
        if (this.isRecording) { await this.readFileAndUpdate(filePath, vscode.Uri.file(filePath)); }
        else { this.clearFileReview(filePath, true); this.schedulePersistState(); }
        return this.actionResult(filePath, 'success');
    }

    public async resetAllUnknownBaselines(
        tokens: UnknownReviewToken[] = this.getUnknownReviewTokens()
    ): Promise<BatchActionResult> {
        const results: ActionResult[] = [];
        for (const token of [...tokens]) {
            try { results.push(await this.resetUnknownBaseline(token.filePath, token)); }
            catch { results.push(this.actionResult(token.filePath, 'failed', 'Reset failed unexpectedly; Unknown was preserved')); }
        }
        const succeeded = results.filter(result => result.status === 'success').length;
        return { results, succeeded, failed: results.length - succeeded };
    }

    private mixedBatchResult(
        results: ActionResult[],
        acceptedPaths: Set<string>,
        acknowledgedPaths: Set<string>,
        revertedPaths: Set<string>
    ): MixedBatchActionResult {
        const accepted = results.filter(item => item.status === 'success' && acceptedPaths.has(item.filePath)).length;
        const acknowledged = results.filter(item => item.status === 'success' && acknowledgedPaths.has(item.filePath)).length;
        const reverted = results.filter(item => item.status === 'success' && revertedPaths.has(item.filePath)).length;
        const succeeded = accepted + acknowledged + reverted;
        return {
            results,
            succeeded,
            failed: results.length - succeeded,
            accepted,
            acknowledged,
            reverted,
            needsConfirmation: results.filter(item => item.status === 'needsConfirmation').length,
            needsAttention: results.filter(item => item.status === 'needsAttention').length,
            failures: results.filter(item => item.status === 'failed').length,
            conflicts: results.filter(item => item.status === 'conflict').length,
            cancelled: results.filter(item => item.status === 'cancelled').length
        };
    }

    public async acceptAllPendingChanges(
        textTokens: ReviewToken[] = this.getReviewTokens(),
        opaqueTokens: OpaqueReviewToken[] = this.getOpaqueReviewTokens(),
        unknownPaths: string[] = this.getUnknownReviewPaths()
    ): Promise<MixedBatchActionResult> {
        const results: ActionResult[] = [];
        const acceptedPaths = new Set<string>();
        const acknowledgedPaths = new Set<string>();
        for (const token of [...textTokens]) {
            const result = await this.keepAllChangesInFile(token.filePath, token, false);
            results.push(result);
            if (result.status === 'success') { acceptedPaths.add(token.filePath); }
        }
        for (const token of [...opaqueTokens]) {
            const result = await this.acknowledgeOpaqueChange(token.filePath, token);
            results.push(result);
            if (result.status === 'success') { acknowledgedPaths.add(token.filePath); }
        }
        for (const filePath of [...new Set(unknownPaths)]) {
            const current = this.trackedChanges.get(filePath);
            results.push(current?.reviewKind === 'unknown'
                ? this.actionResult(filePath, 'needsAttention', current.reviewReason ?? current.unavailableReason ?? 'Review evidence is incomplete')
                : this.actionResult(filePath, 'conflict', 'Review changed before the mixed Accept action completed'));
        }
        return this.mixedBatchResult(results, acceptedPaths, acknowledgedPaths, new Set());
    }

    public async revertAllPendingChanges(
        textTokens: ReviewToken[] = this.getReviewTokens(),
        opaquePaths: string[] = this.getOpaqueReviewTokens().map(token => token.filePath),
        unknownPaths: string[] = this.getUnknownReviewPaths()
    ): Promise<MixedBatchActionResult> {
        const textResult = await this.revertAllChanges(textTokens);
        const results = [...textResult.results];
        const revertedPaths = new Set(textResult.results.filter(item => item.status === 'success').map(item => item.filePath));
        for (const filePath of [...new Set(opaquePaths)]) {
            const current = this.trackedChanges.get(filePath);
            results.push(current?.reviewKind === 'opaque'
                ? this.actionResult(filePath, 'needsConfirmation', 'Read-only changes cannot be reverted; acknowledge or inspect them separately')
                : this.actionResult(filePath, 'conflict', 'Read-only review changed before the mixed Revert action completed'));
        }
        for (const filePath of [...new Set(unknownPaths)]) {
            const current = this.trackedChanges.get(filePath);
            results.push(current?.reviewKind === 'unknown'
                ? this.actionResult(filePath, 'needsAttention', current.reviewReason ?? current.unavailableReason ?? 'Review evidence is incomplete')
                : this.actionResult(filePath, 'conflict', 'Unknown review changed before the mixed Revert action completed'));
        }
        return this.mixedBatchResult(results, new Set(), new Set(), revertedPaths);
    }

    public revertAllChanges(tokens: ReviewToken[] = this.getReviewTokens()): Promise<BatchActionResult> {
        const epoch = this.sessionEpoch;
        const reviewedTokens = [...tokens];
        return this.queueRecoveryAction(() => this.isCurrentEpoch(epoch)
            ? this.performRevertAllChanges(reviewedTokens)
            : Promise.resolve({ results: [], succeeded: 0, failed: 0 }));
    }

    private async performRevertAllChanges(tokens: ReviewToken[]): Promise<BatchActionResult> {
        if (tokens.length === 0) { return { results: [], succeeded: 0, failed: 0 }; }
        if (this.gitContextPending) {
            const results = tokens.map(token => this.actionResult(token.filePath, 'conflict', this.getGitPauseReason(token.filePath)));
            return { results, succeeded: 0, failed: results.length };
        }
        const preparedPaths = new Set<string>();
        const items = tokens.flatMap(token => {
            if (preparedPaths.has(token.filePath)) { return []; }
            preparedPaths.add(token.filePath);
            const item = this.createFileRevertItem(token.filePath);
            return item ? [item] : [];
        });
        const record = await this.prepareRevertRecord(items);
        if (!record) {
            const results = tokens.map(token => this.actionResult(
                token.filePath,
                'failed',
                'Cannot persist the batch recovery record; Revert All was blocked'
            ));
            return { results, succeeded: 0, failed: results.length };
        }
        const batch: PreparedBatchRevert = { record, retainPaths: new Set<string>() };
        const result = await this.runReviewedBatch(tokens, token => this.revertFileQueued(token.filePath, token, batch));
        await this.finalizeBatchRevertRecord(batch);
        return result;
    }

    public async keepAllChanges(tokens: ReviewToken[] = this.getReviewTokens()): Promise<BatchActionResult> {
        return this.runReviewedBatch(tokens, token => this.keepAllChangesInFile(token.filePath, token, false));
    }

    private async runReviewedBatch(tokens: ReviewToken[], action: (token: ReviewToken) => Promise<ActionResult>): Promise<BatchActionResult> {
        const results: ActionResult[] = [];
        for (const token of [...tokens]) {
            try { results.push(await action(token)); }
            catch { results.push(this.actionResult(token.filePath, 'failed', 'Unexpected action failure; review retained')); }
        }
        const succeeded = results.filter(result => result.status === 'success').length;
        return { results, succeeded, failed: results.length - succeeded };
    }

    public revertFile(filePath: string, token = this.getReviewToken(filePath)): Promise<ActionResult> {
        filePath = this.canonicalTrackingPath(filePath);
        return this.queueRecoveryAction(() => this.revertFileQueued(filePath, token));
    }

    private revertFileQueued(
        filePath: string,
        token: ReviewToken | undefined,
        preparedBatch?: PreparedBatchRevert
    ): Promise<ActionResult> {
        this.setUndoKeep(undefined);
        return this.queueFileAction(
            filePath,
            token,
            review => this.revertFileReviewed(filePath, review, preparedBatch)
        );
    }

    private async revertFileReviewed(
        filePath: string,
        review: ReviewToken,
        preparedBatch?: PreparedBatchRevert
    ): Promise<ActionResult> {
        const targetError = this.validateRevertTarget(filePath);
        if (targetError) { return this.actionResult(filePath, 'conflict', targetError); }
        const change = this.trackedChanges.get(filePath);
        if (!change || !this.fileSnapshots.has(filePath)) {
            return this.actionResult(filePath, 'conflict', 'No known baseline is available');
        }
        const revertItem = this.createFileRevertItem(filePath);
        if (!revertItem) { return this.actionResult(filePath, 'failed', 'Cannot create a recovery record; revert blocked'); }
        if (preparedBatch && !this.preparedRecordMatchesItem(preparedBatch.record, revertItem)) {
            return this.actionResult(filePath, 'conflict', 'Batch recovery record no longer matches the reviewed file');
        }
        const recoveryRecord = preparedBatch?.record ?? await this.prepareRevertRecord([revertItem]);
        if (!recoveryRecord) {
            return this.actionResult(filePath, 'failed', 'Cannot persist a recovery record; revert blocked');
        }
        const result = await this.restoreFileToContent(filePath, change.originalContent, {
            deleteIfMissingInBaseline: !this.baselineExistingFiles.has(filePath), review
        });
        if (!preparedBatch && (result.status === 'success' || result.bufferChanged)) { this.preparedHistory.delete(recoveryRecord); }
        if (preparedBatch && (result.status === 'success' || result.bufferChanged)) {
            preparedBatch.retainPaths.add(filePath);
        }
        if (result.status !== 'success') {
            if (!preparedBatch && !result.bufferChanged) { await this.removeRevertRecord(recoveryRecord); }
            return result;
        }
        // Verify persisted state, including existence, before removing this item.
        // Our own save can race a watcher that observes the restored baseline and
        // clears the pending review before this continuation resumes. Treat that
        // as success only when the session, baseline revision and current bytes
        // still prove the exact reviewed target was restored.
        const current = await this.readCurrentFileState(filePath);
        const finalTargetError = this.validateRevertTarget(filePath);
        if (finalTargetError) {
            return this.actionResult(filePath, 'conflict', finalTargetError, result.bufferChanged);
        }
        const baseline = this.fileSnapshots.get(filePath);
        const baselineExists = this.baselineExistingFiles.has(filePath);
        if (!this.isCurrentEpoch(review.epoch) || baseline === undefined ||
            this.revision(baseline, baselineExists) !== review.baselineRevision) {
            return this.actionResult(filePath, 'conflict', 'Session or baseline changed during revert', result.bufferChanged);
        }
        const currentMatchesBaseline = baselineExists
            ? current.kind === 'text' && current.content === baseline
            : current.kind === 'missing';
        if (!currentMatchesBaseline) {
            return this.actionResult(filePath, 'conflict', 'File does not match the baseline after revert; review retained', result.bufferChanged);
        }
        // Any pending projection left here is stale with respect to the
        // authoritative resource state we just verified. This includes late
        // watcher/document events from our own write. A genuinely newer state
        // (dirty, unreadable, deleted, binary, or different text) cannot reach
        // this branch because readCurrentFileState/currentMatchesBaseline above
        // rejects it.
        this.clearFileReview(filePath);
        this.schedulePersistState();
        return result;
    }

    private async readUndoCurrentState(item: PersistedRevertItem): Promise<CurrentFileState> {
        const document = vscode.workspace.textDocuments.find(doc => doc.uri.scheme === 'file' && this.canonicalTrackingPath(doc.uri.fsPath) === item.filePath);
        if (document?.isDirty) {
            try {
                const stat = fs.statSync(item.filePath);
                if (stat.isFile() && stat.size > this.maxFullContentBytes) { return this.largeFileState(stat.size); }
            } catch { return this.readCurrentFileState(item.filePath); }
            return { kind: 'text', content: document.getText() };
        }
        return this.readCurrentFileState(item.filePath);
    }

    private async applyUndoItem(item: PersistedRevertItem, epoch: number,
        bufferRecovery?: {stillCurrent:()=>boolean}): Promise<ActionResult> {
        const isCurrent = () => this.isCurrentEpoch(epoch) && (!bufferRecovery || bufferRecovery.stillCurrent());
        if (!isCurrent()) {
            return this.actionResult(item.filePath, 'cancelled', 'Session changed before recovery');
        }
        const targetError = this.validateRevertTarget(item.filePath);
        if (targetError) { return this.actionResult(item.filePath, 'conflict', targetError); }
        const baseline = this.fileSnapshots.get(item.filePath);
        if (baseline === undefined || this.revision(baseline, this.baselineExistingFiles.has(item.filePath)) !== item.baselineRevision) {
            return this.actionResult(item.filePath, 'conflict', 'Baseline changed after the revert; recovery record is stale');
        }
        const current = await this.readUndoCurrentState(item);
        if (!isCurrent()) {
            return this.actionResult(item.filePath, 'cancelled', 'Session changed during recovery read');
        }
        const afterReadError = this.validateRevertTarget(item.filePath);
        if (afterReadError) { return this.actionResult(item.filePath, 'conflict', afterReadError); }
        if (current.kind === 'unavailable') { return this.actionResult(item.filePath, 'failed', current.reason); }
        const currentState: PersistedFileState = {
            exists: current.kind === 'text',
            content: current.kind === 'text' ? current.content : ''
        };
        if (this.fileStateMatches(currentState, item.before)) {
            if (bufferRecovery) { return this.actionResult(item.filePath, 'conflict', 'The native editor undo already restored this change'); }
            this.updateTrackedDiff(item.filePath, item.before.content, { currentExists: item.before.exists });
            return this.actionResult(item.filePath, 'success', 'The native editor undo already restored this change');
        }
        if (!this.fileStateMatches(currentState, item.after)) {
            return this.actionResult(item.filePath, 'conflict', 'File changed after the revert; recovery will not overwrite newer work');
        }

        if (bufferRecovery && (!item.before.exists || !item.after.exists || item.saveMode !== 'disk')) {
            return this.actionResult(item.filePath, 'conflict', 'This review is no longer available to undo');
        }
        const uri = vscode.Uri.file(item.filePath);
        const edit = new vscode.WorkspaceEdit();
        if (!item.before.exists) {
            // WorkspaceEdit.deleteFile has no expected-content/version condition.
            // Re-reading cannot protect a replacement while applyEdit is pending.
            return this.actionResult(item.filePath, 'conflict', 'Recovery would delete a restored file. Inspect and delete it manually, then retry Undo; the recovery record is retained');
        }
        if (!item.after.exists) {
            this.pendingWriteFiles.add(item.filePath);
            this.activeWriteFiles.add(item.filePath);
            let bufferChanged = false;
            try {
                const result = await this.createFileExclusively(item.filePath, item.before.content, epoch, item.before.mode);
                bufferChanged = !!result.bufferChanged;
                if (result.status !== 'success') { return result; }
                bufferChanged = false;
            } finally {
                if (this.isCurrentEpoch(epoch)) {
                    this.activeWriteFiles.delete(item.filePath);
                    if (!bufferChanged) { this.pendingWriteFiles.delete(item.filePath); }
                }
            }
            this.updateTrackedDiff(item.filePath, item.before.content, { currentExists: true });
            return this.actionResult(item.filePath, 'success', undefined, true);
        }

        const document = await vscode.workspace.openTextDocument(uri);
        if (item.saveMode === 'disk' && document.isDirty) {
            return this.actionResult(item.filePath, 'conflict', 'Unsaved editor changes appeared after revert; recovery blocked');
        }
        const version=document.version;
        const canRecover = async (expectedDocument: string): Promise<boolean> => {
            const disk = item.saveMode === 'disk' ? await this.readFileSnapshot(uri) : undefined;
            return isCurrent() && !this.validateRevertTarget(item.filePath)
                && this.revision(this.fileSnapshots.get(item.filePath) ?? '', this.baselineExistingFiles.has(item.filePath)) === item.baselineRevision
                && document.getText() === expectedDocument
                && (!disk || (disk.kind === 'text' && disk.content === item.after.content));
        };
        if ((bufferRecovery && (!vscode.workspace.isTrusted || !await this.isWritableDocument(document))) ||
            !await canRecover(item.after.content) || (item.saveMode === 'disk' && document.isDirty) ||
            (bufferRecovery && (document.isClosed || document.version!==version))) {
            return this.actionResult(item.filePath, 'conflict', 'File changed while opening recovery; newer work was preserved');
        }
        edit.replace(uri, this.getFullDocumentRange(document), item.before.content);
        this.pendingWriteFiles.add(item.filePath);
        this.activeWriteFiles.add(item.filePath);
        try {
            if (!isCurrent()) {
                return this.actionResult(item.filePath, 'cancelled', 'Session changed before recovery edit');
            }
            if (!await vscode.workspace.applyEdit(edit) || document.getText() !== item.before.content ||
                (bufferRecovery && (document.isClosed || document.version!==version+1))) {
                return this.actionResult(item.filePath, 'failed', 'Editor rejected recovery edit', document.getText() !== item.after.content);
            }
            if (bufferRecovery) {
                // Match native editor Ctrl+Z: restore the exact earlier text
                // in this source buffer, not the disk's persisted Revert.
                // Auto Save may already have saved these exact restored bytes.
                const disk=await this.readFileSnapshot(uri);
                const diskSafe=disk.kind==='text' &&
                    (disk.content===item.after.content || (!document.isDirty && disk.content===item.before.content));
                if (!isCurrent() || this.validateRevertTarget(item.filePath) || document.isClosed ||
                    this.revision(this.fileSnapshots.get(item.filePath)??'',this.baselineExistingFiles.has(item.filePath))!==item.baselineRevision ||
                    document.version!==version+1 || document.getText()!==item.before.content || !diskSafe) {
                    return this.actionResult(item.filePath,'conflict',
                        'Session, baseline or action target changed during recovery; buffer changed and recovery retained',true);
                }
                this.pendingWriteFiles.delete(item.filePath);
                this.updateTrackedDiff(item.filePath,item.before.content,{currentExists:true});
                return {...this.actionResult(item.filePath,'success',undefined,true),bufferNeedsSave:document.isDirty};
            }
            if (!await canRecover(item.before.content)) {
                return this.actionResult(item.filePath, 'conflict', 'Session, baseline or action target changed during recovery; buffer changed and recovery retained', true);
            }
            if (item.saveMode === 'disk') {
                if (!await canRecover(item.before.content)) {
                    return this.actionResult(item.filePath, 'conflict', 'File changed before recovery save; buffer changed but disk was preserved', true);
                }
                if (!await document.save()) {
                    return this.actionResult(item.filePath, 'failed', 'Recovery changed the buffer but saving failed', true);
                }
            }
            const savedState = item.saveMode === 'disk' ? await this.readFileSnapshot(uri) : undefined;
            if (document.getText() !== item.before.content || (savedState &&
                (savedState.kind !== 'text' || savedState.content !== item.before.content || document.isDirty))) {
                if (this.isCurrentEpoch(epoch)) {
                    this.pendingWriteFiles.delete(item.filePath);
                    if (this.isRecording) { this.updateTrackedDiff(item.filePath, document.getText(), { currentExists: true }); }
                }
                return this.actionResult(item.filePath, 'conflict', 'Recovery contents changed during save; recovery retained', true);
            }
            if (!this.isCurrentEpoch(epoch) || this.validateRevertTarget(item.filePath)) {
                return this.actionResult(item.filePath, 'conflict', 'Session or action target changed during recovery; recovery retained', true);
            }
            this.pendingWriteFiles.delete(item.filePath);
            this.updateTrackedDiff(item.filePath, item.before.content, { currentExists: true });
            return this.actionResult(item.filePath, 'success', undefined, true);
        } catch {
            return this.actionResult(item.filePath, this.isCurrentEpoch(epoch) ? 'failed' : 'cancelled',
                'Recovery edit failed or its session changed; recovery retained', document.getText() !== item.after.content);
        } finally {
            if (this.isCurrentEpoch(epoch)) {
                this.activeWriteFiles.delete(item.filePath);
                this.pendingWriteFiles.delete(item.filePath);
            }
        }
    }

    public async undoWebviewBlock(receipt: BlockReviewUndoReceipt,
        stillOpen:()=>boolean = ()=>true): Promise<ActionResult> {
        const token=receipt.token;
        const conflict=()=>this.actionResult(token.filePath,'conflict','This review is no longer available to undo');
        const current=()=>stillOpen() && this.isCurrentEpoch(token.epoch) &&
            this.effectiveMonitoringScope.scopeRevision===receipt.scopeRevision &&
            (this.gitContextProvider && this.getRepositoryOwner(token.filePath)
                ? this.observedKeepGitSignature(token.filePath) : undefined)===token.keepGitContextSignature;
        if (!current()) { return conflict(); }
        if (receipt.kind==='keepBlock') {
            if (receipt.keepUndoId === undefined) { return conflict(); }
            return await this.undoLastKeep(token, current, receipt.keepUndoId) ?? conflict();
        }
        return this.queueRecoveryAction(async()=>{
            if(!current()){return conflict();}
            const record=this.revertHistory[this.revertHistory.length-1];
            const item=record?.items[0];
            if(receipt.kind!=='revertBlock'||!record||record.id!==receipt.revertRecordId||
                record.items.length!==1||!item||item.filePath!==token.filePath||
                item.saveMode!=='disk'||!item.before.exists||!item.after.exists||
                item.baselineRevision!==token.baselineRevision||
                this.revision(item.after.content,true)!==token.currentRevision){return conflict();}
            // Leave the recovery evidence available, just like native editor
            // undo before an explicit save. Never consume other records/items.
            return this.applyUndoItem(item,token.epoch,{stillCurrent:()=>current()&&
                this.revertHistory[this.revertHistory.length-1]===record});
        });
    }

    public undoLastRevert(): Promise<BatchActionResult> {
        const epoch = this.sessionEpoch;
        return this.queueRecoveryAction(() => this.performUndoLastRevert(epoch));
    }

    private async performUndoLastRevert(epoch: number): Promise<BatchActionResult> {
        if (!this.isCurrentEpoch(epoch)) { return { results: [], succeeded: 0, failed: 0 }; }
        this.setUndoKeep(undefined);
        const record = this.revertHistory[this.revertHistory.length - 1];
        if (!record) { return { results: [], succeeded: 0, failed: 0 }; }
        const results: ActionResult[] = [];
        const remaining: PersistedRevertItem[] = [];
        for (const item of [...record.items].reverse()) {
            try {
                const result = await this.applyUndoItem(item, epoch);
                results.push(result);
                if (result.status !== 'success') { remaining.unshift(item); }
            } catch {
                results.push(this.actionResult(item.filePath, 'failed', 'Unexpected recovery failure; newer work was preserved'));
                remaining.unshift(item);
            }
        }
        const recordIndex = this.isCurrentEpoch(epoch)
            ? this.revertHistory.findIndex(candidate =>
                candidate === record && candidate.id === record.id && candidate.createdAt === record.createdAt
            )
            : -1;
        if (recordIndex >= 0) {
            if (remaining.length === 0) {
                this.revertHistory.splice(recordIndex, 1);
            } else {
                record.items = remaining;
            }
        }
        await this.flushPendingPersistence();
        const succeeded = results.filter(result => result.status === 'success').length;
        return { results, succeeded, failed: results.length - succeeded };
    }

    private readFileMode(filePath: string): number | undefined {
        try { return fs.statSync(filePath).mode & 0o777; } catch { return undefined; }
    }

    private ensureRestoreParentDirectories(filePath: string, epoch: number): string | undefined {
        const check = (): string | undefined => !this.isCurrentEpoch(epoch)
            ? 'Session changed before restoring parent directories' : this.validateRevertTarget(filePath);
        const initialError = check();
        if (initialError) { return initialError; }
        const missing: string[] = [];
        let directory = path.dirname(filePath);
        while (true) {
            try {
                const stat = fs.lstatSync(directory);
                if (stat.isSymbolicLink() || !stat.isDirectory()) { return 'Restore parent is not an ordinary directory'; }
                break;
            } catch (error) {
                if (!this.isFileNotFound(error)) { throw error; }
                missing.push(directory);
                const parent = path.dirname(directory);
                if (parent === directory) { throw error; }
                directory = parent;
            }
        }
        // No await between validation and each mkdir. Never follow a link or
        // replace a conflicting entry, and never recursively remove parents on
        // failure: another writer may already be using an empty directory.
        for (const parent of missing.reverse()) {
            const error = check();
            if (error) { return error; }
            // Directory modes were not captured. Never widen access by inheriting
            // the usual 0777 default; existing directories are left untouched.
            try { fs.mkdirSync(parent, { mode: 0o700 }); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; } }
            const stat = fs.lstatSync(parent);
            if (stat.isSymbolicLink() || !stat.isDirectory()) { return 'Restore parent changed during directory creation'; }
        }
        return check();
    }

    private async createFileExclusively(filePath: string, content: string, epoch: number, mode?: number): Promise<ActionResult> {
        let staging: string | undefined;
        let published = false;
        try {
            const parentError = this.ensureRestoreParentDirectories(filePath, epoch);
            if (parentError) { return this.actionResult(filePath, this.isCurrentEpoch(epoch) ? 'conflict' : 'cancelled', parentError); }
            staging = await fs.promises.mkdtemp(path.join(path.dirname(filePath), '.difftracker-restore-'));
            // Active operations must remain excluded even if they outlive the
            // grace interval. Expiry starts only when their cleanup completes.
            if (!this.disposed) {
                const key = this.creationTempKey(staging);
                const previous = this.creationTempExpiryTimers.get(key);
                if (previous) { clearTimeout(previous); this.creationTempExpiryTimers.delete(key); }
                this.creationTempRoots.add(key);
            }
            if (!this.isCurrentEpoch(epoch)) { return this.actionResult(filePath, 'cancelled', 'Session changed during recovery staging'); }
            const stagingError = this.validateRevertTarget(filePath);
            if (stagingError) { return this.actionResult(filePath, 'conflict', stagingError); }
            const payload = path.join(staging, 'content');
            await fs.promises.writeFile(payload, content, { flag: 'wx', mode: 0o600 });
            await fs.promises.chmod(payload, mode ?? (0o666 & ~process.umask()));
            if (!this.isCurrentEpoch(epoch)) { return this.actionResult(filePath, 'cancelled', 'Session changed before file creation'); }
            const error = this.validateRevertTarget(filePath);
            if (error) { return this.actionResult(filePath, 'conflict', error); }
            // A hard link publishes fully written bytes atomically, failing if any
            // file/symlink already occupies the destination. Never overwrite it.
            await fs.promises.link(payload, filePath);
            published = true;
            const state = await this.readFileSnapshot(vscode.Uri.file(filePath));
            if (!this.isCurrentEpoch(epoch) || this.validateRevertTarget(filePath) ||
                state.kind !== 'text' || state.content !== content) {
                return this.actionResult(filePath, 'conflict', 'Context or content changed during file creation; recovery retained', true);
            }
            return this.actionResult(filePath, 'success', undefined, true);
        } catch (error) {
            return this.actionResult(filePath, 'conflict', `Exclusive file creation failed; no overwrite attempted: ${error instanceof Error ? error.message : String(error)}`, published);
        } finally {
            if (staging) {
                // Only remove our payload; do not recursively delete unexpected files.
                try { fs.unlinkSync(path.join(staging, 'content')); } catch { /* Preserve the action result. */ }
                try { fs.rmdirSync(staging); } catch { /* Never delete unexpected children. */ }
                this.expireCreationTempRoot(staging);
            }
        }
    }

    private creationTempKey(filePath: string): string {
        return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
    }

    private expireCreationTempRoot(staging: string): void {
        const key = this.creationTempKey(staging);
        if (this.disposed) { this.creationTempRoots.delete(key); return; }
        const timer = setTimeout(() => {
            if (this.creationTempExpiryTimers.get(key) !== timer) { return; }
            this.creationTempExpiryTimers.delete(key);
            this.creationTempRoots.delete(key);
        }, this.creationTempGraceMs);
        timer.unref();
        this.creationTempExpiryTimers.set(key, timer);
    }

    private async restoreFileToContent(
        filePath: string,
        content: string,
        options?: { deleteIfMissingInBaseline?: boolean; review?: ReviewToken }
    ): Promise<ActionResult> {
        const epoch = this.sessionEpoch;
        const uri = vscode.Uri.file(filePath);
        const openDoc = vscode.workspace.textDocuments.find(doc => doc.uri.scheme === 'file' && this.canonicalTrackingPath(doc.uri.fsPath) === filePath);
        if (openDoc?.isDirty) {
            return this.actionResult(filePath, 'conflict', 'Unsaved editor changes; file skipped');
        }
        const state = await this.readCurrentFileState(filePath);
        if (options?.review && !await this.verifyReview(options.review)) {
            return this.actionResult(filePath, 'conflict', 'Review changed before revert');
        }
        if (state.kind === 'unavailable') {
            if (this.isRecording) { this.markFileUnavailable(filePath, state.reason); }
            return this.actionResult(filePath, 'failed', state.reason);
        }
        if (options?.deleteIfMissingInBaseline) {
            return this.deleteFileForMissingBaseline(uri, filePath, options.review);
        }
        let bufferChanged = false;
        let editedDocument: vscode.TextDocument | undefined;
        let beforeText: string | undefined;
        this.pendingWriteFiles.add(filePath);
        this.activeWriteFiles.add(filePath);
        try {
            if (state.kind === 'missing') {
                const result = await this.createFileExclusively(filePath, content, epoch, this.fileModes.get(filePath));
                bufferChanged = !!result.bufferChanged;
                return result;
            }
            const doc = await vscode.workspace.openTextDocument(uri);
            if (options?.review && !await this.verifyReview(options.review)) {
                return this.actionResult(filePath, 'conflict', 'Review changed while opening document');
            }
            if (doc.isDirty) {
                return this.actionResult(filePath, 'conflict', 'Unsaved editor changes; file skipped');
            }
            editedDocument = doc;
            beforeText = doc.getText();
            const edit = new vscode.WorkspaceEdit();
            edit.replace(uri, this.getFullDocumentRange(doc), content);
            const targetError = this.validateRevertTarget(filePath);
            if (targetError) { return this.actionResult(filePath, 'conflict', targetError); }
            if (!await vscode.workspace.applyEdit(edit)) {
                bufferChanged = doc.getText() !== beforeText;
                return this.actionResult(filePath, 'failed', 'Editor rejected the revert; review retained', bufferChanged);
            }
            bufferChanged = true;
            if (options?.review && (!this.matchesReview(options.review) || doc.getText() !== content)) {
                return this.actionResult(filePath, 'conflict', 'Document or session changed during edit; buffer not saved', true);
            }
            const diskBeforeSave = await this.readFileSnapshot(uri);
            if (options?.review && (!this.matchesReview(options.review) || diskBeforeSave.kind !== 'text' ||
                this.revision(diskBeforeSave.content, true) !== options.review.currentRevision || doc.getText() !== content)) {
                return this.actionResult(filePath, 'conflict', 'Disk changed during edit; buffer not saved', true);
            }
            const saveTargetError = this.validateRevertTarget(filePath);
            if (saveTargetError) { return this.actionResult(filePath, 'conflict', saveTargetError, true); }
            const saved = await doc.save();
            if (!this.isCurrentEpoch(epoch)) { return this.actionResult(filePath, 'cancelled', 'Session changed during save', true); }
            const afterSaveError = this.validateRevertTarget(filePath);
            if (afterSaveError) { return this.actionResult(filePath, 'conflict', afterSaveError, true); }
            if (!saved) {
                if (this.isRecording) { this.markFileUnavailable(filePath, 'Editor buffer changed but saving failed; pending review retained'); }
                return this.actionResult(filePath, 'failed', 'Editor buffer changed but saving failed; pending review retained', true);
            }
            bufferChanged = false;
            return this.actionResult(filePath, 'success', undefined, true);
        } catch {
            if (!this.isCurrentEpoch(epoch)) { return this.actionResult(filePath, 'cancelled', 'Session changed during revert', bufferChanged); }
            if (editedDocument && beforeText !== undefined) {
                bufferChanged = bufferChanged || editedDocument.getText() !== beforeText;
            }
            const reason = bufferChanged
                ? 'Editor buffer changed but saving failed; pending review retained'
                : 'Revert failed (open, edit or provider error); review retained';
            if (bufferChanged && this.isRecording) { this.markFileUnavailable(filePath, reason); }
            return this.actionResult(filePath, 'failed', reason, bufferChanged);
        } finally {
            if (this.isCurrentEpoch(epoch)) {
                this.activeWriteFiles.delete(filePath);
                // Keep the failed buffer from erasing the disk-level pending entry via document events.
                if (!bufferChanged) { this.pendingWriteFiles.delete(filePath); }
            }
        }
    }

    private async deleteFileForMissingBaseline(uri: vscode.Uri, filePath: string, review?: ReviewToken): Promise<ActionResult> {
        const doc = vscode.workspace.textDocuments.find(value => value.uri.scheme === 'file' && this.canonicalTrackingPath(value.uri.fsPath) === filePath);
        if (doc?.isDirty) {
            return this.actionResult(filePath, 'conflict', 'Unsaved editor changes; file skipped');
        }
        try {
            if (review && !await this.verifyReview(review)) { return this.actionResult(filePath, 'conflict', 'Review changed before deletion'); }
            const targetError = this.validateRevertTarget(filePath);
            if (targetError) { return this.actionResult(filePath, 'conflict', targetError); }
            // Like recovery deletion, this cannot be guarded by an expected file
            // version across an asynchronous WorkspaceEdit. Never dispatch it.
            return this.actionResult(filePath, 'conflict', 'Revert would delete a new file. Inspect and delete it manually; review remains pending until deletion is observed');
        } catch {
            return this.actionResult(filePath, 'failed', 'New-file deletion failed; review retained');
        }
    }

    public getIsRecording(): boolean {
        return this.isRecording;
    }

    public getBaselineState(): 'idle' | 'building' | 'ready' {
        if (this.baselineBuilding) {
            return 'building';
        }
        if (!this.isRecording) {
            return 'idle';
        }
        return 'ready';
    }

    public getTrackedChanges(): FileDiff[] {
        if (this.trackedChangesCacheVersion !== this.trackedChangesVersion) {
            this.trackedChangesCache = Array.from(this.trackedChanges.values())
                .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
            this.trackedChangesCacheVersion = this.trackedChangesVersion;
        }

        return this.trackedChangesCache.slice();
    }

    public getTrackedChange(filePath: string): FileDiff | undefined {
        return this.trackedChanges.get(this.canonicalTrackingPath(filePath));
    }

    public getLineChanges(filePath: string): LineChange[] | undefined {
        filePath = this.canonicalTrackingPath(filePath);
        return this.lineChanges.get(filePath);
    }

    public getOriginalContent(filePath: string): string | undefined {
        filePath = this.canonicalTrackingPath(filePath);
        return this.fileSnapshots.get(filePath);
    }

    public getOriginalFilePath(filePath: string): string | undefined {
        filePath = this.canonicalTrackingPath(filePath);
        return this.fileSnapshots.has(filePath) ? filePath : undefined;
    }

    public getInlineContent(filePath: string): string | undefined {
        filePath = this.canonicalTrackingPath(filePath);
        const view = this.ensureInlineView(filePath);
        if (!view) {
            return undefined;
        }

        return view.content;
    }

    public getInlineView(filePath: string): InlineDiffView | undefined {
        filePath = this.canonicalTrackingPath(filePath);
        return this.ensureInlineView(filePath);
    }

    public buildInlineViewFromContents(originalContent: string, currentContent: string): InlineDiffView {
        return this.buildDiffViewFromContents(
            originalContent,
            currentContent
        ).inlineView;
    }

    /**
     * Revert a specific change block to its original content
     */
    public revertBlock(filePath: string, blockRef: string | number, token = this.getReviewToken(filePath)): Promise<ActionResult> {
        filePath = this.canonicalTrackingPath(filePath);
        return this.queueRecoveryAction(() =>
            this.queueFileAction(filePath, token, review => this.revertBlockReviewed(filePath, blockRef, review)));
    }

    private canEditCurrentText(review: ReviewToken): boolean {
        const { filePath } = review;
        return this.isRecording && vscode.workspace.isTrusted && this.matchesReview(review) &&
            this.trackedChanges.get(filePath)?.isDeleted === false && !this.validateActionTarget(filePath) &&
            !this.isPathIgnored(vscode.Uri.file(filePath)) && !this.pendingWriteFiles.has(filePath) &&
            vscode.workspace.fs.isWritableFileSystem('file') === true;
    }

    private async isWritableDocument(document: vscode.TextDocument): Promise<boolean> {
        const uri = document.uri;
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        if (uri.scheme !== 'file' || !folder || document.isClosed) { return false; }
        try {
            const stat = await vscode.workspace.fs.stat(uri);
            if (stat.type !== vscode.FileType.File || (stat.permissions ?? 0) & vscode.FilePermission.Readonly) { return false; }
            if (this.textEditors.isReadOnly(uri)) { return false; }
            fs.accessSync(uri.fsPath, fs.constants.W_OK);
            return (fs.statSync(uri.fsPath).mode & 0o222) !== 0;
        } catch { return false; }
    }

    public async prepareCurrentTextEdit(review: ReviewToken): Promise<CurrentTextEdit | undefined> {
        if (!this.canEditCurrentText(review) || !await this.verifyReview(review)) { return undefined; }
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(review.filePath));
        const version = document.version;
        if (!await this.isWritableDocument(document) || !await this.verifyReview(review) ||
            !this.canEditCurrentText(review) || document.isClosed || document.isDirty || version !== document.version ||
            this.canonicalTrackingPath(document.uri.fsPath) !== review.filePath) { return undefined; }
        const content = document.getText();
        if (this.revision(content, true) !== review.currentRevision) { return undefined; }
        return { review: { ...review }, document, version, content };
    }

    public applyCurrentTextEdit(draft: CurrentTextEdit, text: string, save: boolean,
        stillOpen: () => boolean = () => true): Promise<ActionResult> {
        const { review, document, version, content } = draft;
        const { filePath } = review;
        return this.queueRecoveryAction(async () => {
            const conflict = 'The reviewed document changed or is read-only. Copy your draft before reloading.';
            const valid = () => stillOpen() && this.canEditCurrentText(review) &&
                !document.isClosed && !document.isDirty && document.version === version &&
                this.canonicalTrackingPath(document.uri.fsPath) === filePath && document.getText() === content;
            if (!valid() || !await this.isWritableDocument(document) || !await this.verifyReview(review) || !valid()) {
                return this.actionResult(filePath, 'conflict', conflict);
            }
            const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
            const next = text.replace(/\r\n?|\n/g, eol);
            const bytes = Buffer.from(next, 'utf8');
            if (bytes.length > Math.min(this.maxFullContentBytes, 5 * 1024 * 1024) ||
                next.startsWith('\ufeff') || bytes.toString('utf8') !== next || this.isLikelyBinaryContent(bytes)) {
                return this.actionResult(filePath, 'failed', 'Only supported UTF-8 text up to 5 MiB can be applied');
            }
            if (next === content) { return this.actionResult(filePath, 'success'); }
            // A WorkspaceEdit alone can mutate a session-readonly background
            // model. VS Code rejects save() for that model even when clean.
            // On a clean writable model it is a no-op (no save participants).
            // Never run this check on a dirty or superseded working document.
            const visibleEditor = () => vscode.window.visibleTextEditors.find(value => value.document === document);
            let editor = visibleEditor();
            if (!editor) {
                if (!valid() || !await document.save() || !valid() ||
                    !await this.isWritableDocument(document) || !await this.verifyReview(review) || !valid()) {
                    return this.actionResult(filePath, 'conflict', conflict);
                }
                editor = visibleEditor();
            }
            const edit: ReviewedEdit = { ...draft, next, source: 'webview' };
            this.setUndoKeep(undefined);
            this.activeWriteFiles.add(filePath);
            this.pendingWriteFiles.add(filePath);
            this.activeReviewedEdit = edit;
            try {
                const range = this.getFullDocumentRange(document);
                let applied: boolean;
                if (editor) {
                    applied = await editor.edit(builder => builder.replace(range, next));
                } else {
                    const workspaceEdit = new vscode.WorkspaceEdit();
                    workspaceEdit.replace(document.uri, range, next);
                    applied = await vscode.workspace.applyEdit(workspaceEdit);
                }
                if (!applied || document.isClosed || document.version !== version + 1 ||
                    document.getText() !== next || !this.matchesReview(review) || !this.isRecording ||
                    this.validateActionTarget(filePath)) {
                    return this.actionResult(filePath, applied ? 'conflict' : 'failed', conflict, document.getText() !== content);
                }
                if (save) {
                    if (!await this.isWritableDocument(document)) {
                        return this.actionResult(filePath, 'conflict', conflict, true);
                    }
                    const failure = await this.saveReviewedEdit(edit,
                        () => stillOpen() && this.isRecording && vscode.workspace.isTrusted);
                    if (failure) { return failure; }
                }
                return this.actionResult(filePath, 'success', undefined, true);
            } catch {
                return this.actionResult(filePath, 'failed', 'The edit could not be completed. Check the source editor and copy your draft.',
                    document.getText() !== content);
            } finally {
                if (this.isCurrentEpoch(review.epoch)) {
                    this.activeReviewedEdit = undefined;
                    this.activeWriteFiles.delete(filePath);
                    this.pendingWriteFiles.delete(filePath);
                    if (this.isRecording && !document.isClosed && !this.validateActionTarget(filePath)) {
                        this.processDocumentChange(document);
                    }
                }
            }
        });
    }

    private blockSaveConflict(doc: vscode.TextDocument, next: string): string | undefined {
        // TextDocument.save targets this document, but it runs save participants.
        // Save Without Formatting operates on selected editors, not a pinned URI.
        const files = vscode.workspace.getConfiguration('files', doc);
        const editor = vscode.workspace.getConfiguration('editor', doc);
        const actions = editor.get<unknown>('codeActionsOnSave');
        const runsActions = Array.isArray(actions) ? actions.length > 0 :
            actions && typeof actions === 'object' && Object.values(actions).some(value =>
                value === true || value === 'always' || value === 'explicit');
        if (editor.get<boolean>('formatOnSave') || runsActions ||
            (files.get<boolean>('trimTrailingWhitespace') && /[ \t]$/m.test(next)) ||
            (files.get<boolean>('insertFinalNewline') && next.length > 0 && !next.endsWith('\n')) ||
            (files.get<boolean>('trimFinalNewlines') && /(?:\r?\n){2}$/.test(next))) {
            return 'Save actions could change other lines. Review your save settings before reverting this block.';
        }
        return undefined;
    }

    // A save participant or a second writer can still change the file during save().
    private async saveReviewedEdit(edit: ReviewedEdit, valid: () => boolean = () => true): Promise<ActionResult | undefined> {
        const { review, document: doc, version: beforeVersion, content: beforeText, next: nextText } = edit;
        const { filePath } = review;
        const unchangedEdit = () => valid() && this.matchesReview(review) && !this.validateRevertTarget(filePath) &&
            !doc.isClosed && doc.version === beforeVersion + 1 && doc.getText() === nextText;
        // VS Code may surface an unsaved background model on its next dirty-file
        // check. Verify the exact local bytes without more provider round trips
        // between the writability check and save(). Re-read the saved file below.
        let alreadySaved = false;
        let matchesDisk: boolean;
        if (edit.source === 'webview') {
            alreadySaved = !doc.isDirty;
            matchesDisk = this.diskIdentityStillCurrent(filePath, {
                kind: 'text', content: alreadySaved ? nextText : beforeText
            });
        } else {
            const disk = await this.readFileSnapshot(doc.uri);
            alreadySaved = !doc.isDirty;
            matchesDisk = disk.kind === 'text' && disk.content === (alreadySaved ? nextText : beforeText);
        }
        if (!unchangedEdit() || !matchesDisk) {
            return this.actionResult(filePath, 'conflict', 'Disk or document changed during edit. Check the source editor.', true);
        }
        if (!alreadySaved && edit.source === 'block') {
            const conflict = this.blockSaveConflict(doc, nextText);
            if (conflict) { return this.actionResult(filePath, 'conflict', conflict, true); }
        }
        if (!alreadySaved && !await doc.save()) {
            return this.actionResult(filePath, 'failed', 'Editor buffer changed but saving failed; pending review retained', true);
        }
        const saved = await this.readFileSnapshot(doc.uri);
        if (!unchangedEdit() || doc.isDirty || saved.kind !== 'text' || saved.content !== nextText) {
            return this.actionResult(filePath, 'conflict', 'Saved content could not be verified. Check the source editor.', true);
        }
        return undefined;
    }

    private async revertBlockReviewed(filePath: string, blockRef: string | number, review: ReviewToken): Promise<ActionResult> {
        const completedScopeRevision=this.effectiveMonitoringScope.scopeRevision;
        this.setUndoKeep(undefined);
        const targetError = this.validateRevertTarget(filePath);
        if (targetError) { return this.actionResult(filePath, 'conflict', targetError); }
        const originalContent = this.fileSnapshots.get(filePath);

        if (originalContent === undefined) {
            return this.actionResult(filePath, 'failed', 'Block action could not be completed; review retained');
        }

        if (this.trackedChanges.get(filePath)?.unavailableReason) {
            return this.actionResult(filePath, 'failed', 'File is unavailable; refresh before block actions');
        }
        const block = this.resolveBlock(filePath, blockRef);
        if (!block) {
            return this.actionResult(filePath, 'failed', 'Block action could not be completed; review retained');
        }

        let editedDocument: vscode.TextDocument | undefined;
        let beforeText: string | undefined;
        let recoveryRecord: PersistedRevertRecord | undefined;
        try {
            const uri = vscode.Uri.file(filePath);
            const doc = await vscode.workspace.openTextDocument(uri);
            if (!await this.verifyReview(review)) { return this.actionResult(filePath, 'conflict', 'Block review changed while opening document'); }
            if (doc.isDirty) {
                return this.actionResult(filePath, 'conflict', 'Unsaved editor changes; block skipped');
            }
            editedDocument = doc;
            beforeText = doc.getText();
            const beforeVersion = doc.version;
            const currentModel = this.toTextLineModel(beforeText);
            const originalModel = this.toTextLineModel(originalContent);
            const nextLines = [...currentModel.lines];
            const startIdx = Math.max(0, block.startLine - 1);
            const deleteCount = Math.max(0, block.endLine - block.startLine + 1);

            if (block.type === 'added') {
                nextLines.splice(startIdx, deleteCount);
            } else if (block.type === 'modified') {
                const originalBlockLines = this.getOrderedOriginalLines(block);
                nextLines.splice(startIdx, deleteCount, ...originalBlockLines);
            } else if (block.type === 'deleted') {
                const deletedLines = this.getOrderedOriginalLines(block);
                nextLines.splice(startIdx, 0, ...deletedLines);
            }

            const nextHasFinalEol = this.blockTouchesEof(block, currentModel.lines.length, originalModel.lines.length)
                ? originalModel.hasFinalEol
                : currentModel.hasFinalEol;
            const nextText = this.serializeTextModel(
                {
                    lines: nextLines,
                    hasFinalEol: nextHasFinalEol,
                    dominantEol: currentModel.dominantEol
                },
                currentModel.dominantEol
            );

            if (nextText === doc.getText()) {
                return this.actionResult(filePath, 'success');
            }
            const saveConflict = this.blockSaveConflict(doc, nextText);
            if (saveConflict) { return this.actionResult(filePath, 'conflict', saveConflict); }

            const revertItem = this.createRevertItem(
                filePath,
                { exists: true, content: beforeText },
                { exists: true, content: nextText },
                'disk'
            );
            if (!revertItem) { return this.actionResult(filePath, 'failed', 'Cannot create a recovery record; block revert blocked'); }
            recoveryRecord = await this.prepareRevertRecord([revertItem]);
            if (!recoveryRecord) {
                return this.actionResult(filePath, 'failed', 'Cannot persist a recovery record; block revert blocked');
            }

            const edit = new vscode.WorkspaceEdit();
            const fullRange = this.getFullDocumentRange(doc);
            edit.replace(uri, fullRange, nextText);

            const targetError = this.validateRevertTarget(filePath);
            if (targetError || !await this.verifyReview(review) || doc.isClosed || doc.isDirty ||
                doc.version !== beforeVersion || doc.getText() !== beforeText) {
                await this.removeRevertRecord(recoveryRecord);
                recoveryRecord = undefined;
                return this.actionResult(filePath, 'conflict', targetError ?? 'Review or document changed while persisting recovery');
            }
            const beforeEditError = this.validateRevertTarget(filePath) ?? this.blockSaveConflict(doc, nextText);
            if (beforeEditError) {
                await this.removeRevertRecord(recoveryRecord);
                recoveryRecord = undefined;
                return this.actionResult(filePath, 'conflict', beforeEditError);
            }
            this.pendingWriteFiles.add(filePath);
            this.activeWriteFiles.add(filePath);
            const reviewed: ReviewedEdit = { review, document: doc, version: beforeVersion, content: beforeText,
                next: nextText, source: 'block' };
            this.activeReviewedEdit = reviewed;
            const success = await vscode.workspace.applyEdit(edit);
            if (!this.isCurrentEpoch(review.epoch)) {
                return this.actionResult(filePath, 'cancelled', 'Session changed during block edit', doc.getText() !== beforeText);
            }
            const afterEditError = this.validateRevertTarget(filePath);
            if (afterEditError || !this.matchesReview(review)) {
                const bufferChanged = doc.getText() !== beforeText;
                if (!bufferChanged) {
                    this.pendingWriteFiles.delete(filePath);
                    await this.removeRevertRecord(recoveryRecord);
                    recoveryRecord = undefined;
                } else {
                    if (this.isRecording) { this.markFileUnavailable(filePath, 'Review changed after the editor buffer was modified; recovery retained'); }
                }
                return this.actionResult(filePath, 'conflict', afterEditError ?? 'Session or review changed during block edit', bufferChanged);
            }
            if (!success) {
                const bufferChanged = doc.getText() !== beforeText;
                if (!bufferChanged) { this.pendingWriteFiles.delete(filePath); }
                else if (this.isRecording) { this.markFileUnavailable(filePath, 'Block edit failed after changing the editor buffer; review retained'); }
                if (!bufferChanged) {
                    await this.removeRevertRecord(recoveryRecord);
                    recoveryRecord = undefined;
                }
                return this.actionResult(filePath, 'failed', 'Block edit was rejected; review retained', bufferChanged);
            }
            if (doc.isClosed || doc.version !== beforeVersion + 1 || doc.getText() !== nextText) {
                const bufferChanged = doc.getText() !== beforeText;
                this.pendingWriteFiles.delete(filePath);
                if (this.isRecording) { this.updateTrackedDiff(filePath, doc.getText()); }
                if (!bufferChanged) {
                    await this.removeRevertRecord(recoveryRecord);
                    recoveryRecord = undefined;
                }
                return this.actionResult(filePath, 'conflict', 'Document changed during block edit; review again', bufferChanged);
            }

            const failure = await this.saveReviewedEdit(reviewed);
            if (failure) {
                if (!this.isCurrentEpoch(review.epoch)) {
                    return this.actionResult(filePath, 'cancelled', 'Session changed during save', true);
                }
                if (!doc.isDirty) { this.pendingWriteFiles.delete(filePath); }
                if (this.isRecording) { this.markFileUnavailable(filePath, failure.reason!); }
                return failure;
            }

            // Refresh immediately so WebView/CodeLens state does not wait for debounced document-change events.
            this.pendingWriteFiles.delete(filePath);
            this.updateTrackedDiff(filePath, nextText);
            this.schedulePersistState();
            return {...this.actionResult(filePath, 'success', undefined, true),
                completedReviewToken:{...review,currentRevision:this.revision(nextText,true)},
                completedScopeRevision,completedRevertRecordId:recoveryRecord?.id};
        } catch {
            const bufferChanged = !!editedDocument && beforeText !== undefined && editedDocument.getText() !== beforeText;
            if (!this.isCurrentEpoch(review.epoch)) { return this.actionResult(filePath, 'cancelled', 'Session changed during block edit', bufferChanged); }
            if (!bufferChanged) { this.pendingWriteFiles.delete(filePath); }
            else {
                this.pendingWriteFiles.add(filePath);
                if (this.isRecording) { this.markFileUnavailable(filePath, 'Block edit failed after changing the editor buffer; review retained'); }
            }
            if (recoveryRecord && !bufferChanged) {
                await this.removeRevertRecord(recoveryRecord);
                recoveryRecord = undefined;
            }
            return this.actionResult(filePath, 'failed', 'Block action could not be completed; review retained', bufferChanged);
        } finally {
            if (recoveryRecord) { this.preparedHistory.delete(recoveryRecord); }
            if (this.isCurrentEpoch(review.epoch)) {
                this.activeReviewedEdit = undefined;
                this.activeWriteFiles.delete(filePath);
            }
        }
    }

    /**
     * Keep a specific change block (accept the changes)
     * Updates the snapshot so this block's changes become the new baseline
     */
    public keepBlock(filePath: string, blockRef: string | number, token = this.getReviewToken(filePath)): Promise<ActionResult> {
        filePath = this.canonicalTrackingPath(filePath);
        const context = this.captureKeepGitContext(filePath);
        const signature = token?.keepGitContextSignature ?? context.signature;
        return this.queueRecoveryAction(() => this.queueFileAction(filePath, token,
            review => this.runKeep(review, signature, true, () => this.keepBlockReviewed(filePath, blockRef, review, signature))));
    }

    public getUndoKeepTarget(): string | undefined {
        return this.lastKeep?.review.filePath;
    }

    private setUndoKeep(entry: KeptReview | undefined): void {
        if (entry === this.lastKeep) { return; }
        this.lastKeep = entry;
        this.undoKeepChanged.fire(entry?.review.filePath);
    }

    private async runKeep(review: ReviewToken, signature: string, remember: boolean,
        action: () => Promise<ActionResult>): Promise<ActionResult> {
        this.setUndoKeep(undefined);
        const { filePath } = review;
        this.freshTextOnlyAdmissions.delete(filePath);
        const change = this.trackedChanges.get(filePath);
        const previous = remember && change ? { ...change } : undefined;
        const existed = this.baselineExistingFiles.has(filePath);
        const mode = this.fileModes.get(filePath);
        const retained = this.retainedReviewPaths.has(filePath);
        const { scopeRevision } = this.effectiveMonitoringScope;
        const policy = this.ignorePolicyRevision;
        // Recovery actions are serialized. Only the path being accepted needs
        // to defer release, and only until its final refresh or rollback ends.
        this.activeKeep = review;
        let result: ActionResult;
        try {
            result = await action();
        } finally {
            this.activeKeep = undefined;
            if (this.isCurrentEpoch(review.epoch)) { this.releaseRetainedReviewBaseline(filePath); }
        }
        const accepted = this.fileSnapshots.get(filePath);
        const released = retained && accepted === undefined && !this.trackedChanges.has(filePath) &&
            this.ignorePolicyRevision === policy && this.isPathIgnored(vscode.Uri.file(filePath));
        if (result.status === 'success' && previous && (accepted !== undefined || released) &&
            this.effectiveMonitoringScope.scopeRevision === scopeRevision && !this.validateActionTarget(filePath) &&
            this.keepReviewStillCurrent(review, signature, true)) {
            const acceptedRevision = accepted === undefined ? review.currentRevision
                : this.revision(accepted, this.baselineExistingFiles.has(filePath));
            if (acceptedRevision !== review.baselineRevision) {
                const id = this.nextKeepUndoId++;
                this.setUndoKeep({ id, review: { ...review }, signature, previous, existed, mode, scopeRevision,
                    ...(released ? { releasedAtPolicy: policy } : {}),
                    acceptedRevision, acceptedMode: released ? this.readFileMode(filePath) : this.fileModes.get(filePath) });
                // Identical text hashes may occur after Undo and a later Keep.
                // Only the specific newly armed Keep may authorize Webview Undo.
                if (result.completedReviewToken?.baselineRevision === acceptedRevision) {
                    result = { ...result, completedKeepUndoId: id };
                }
            }
        }
        return result;
    }

    /** Keep never writes the editor. Its single-session undo must not undo source edits either. */
    public undoLastKeep(expected?: ReviewToken, stillOpen:()=>boolean = ()=>true, expectedId?: number): Promise<ActionResult | undefined> {
        const entry = this.lastKeep;
        if (!entry) { return Promise.resolve(undefined); }
        if(expected && (entry.id!==expectedId||entry.review.filePath!==expected.filePath||entry.review.epoch!==expected.epoch||
            entry.review.currentRevision!==expected.currentRevision||entry.acceptedRevision!==expected.baselineRevision||
            entry.review.keepGitContextSignature!==expected.keepGitContextSignature)){
            return Promise.resolve(this.actionResult(expected.filePath,'conflict','Cannot undo Keep because the file, baseline or session changed'));
        }
        return this.queueRecoveryAction(async () => {
            const { review, signature, previous, existed, mode, acceptedRevision, acceptedMode } = entry;
            const { filePath, epoch } = review;
            const accepted = this.fileSnapshots.get(filePath);
            const released = entry.releasedAtPolicy !== undefined;
            const uri = vscode.Uri.file(filePath);
            const current = () => stillOpen() && this.lastKeep === entry && !this.validateLiveGitTarget(filePath) &&
                !this.getGitPauseReason(filePath) && !this.pendingScopeExplicitlyExcludes(uri) &&
                this.effectiveMonitoringScope.scopeRevision === entry.scopeRevision &&
                (!released || (this.ignorePolicyRevision === entry.releasedAtPolicy &&
                    this.isPathIgnored(uri, false, false, false) && this.readFileMode(filePath) === acceptedMode)) &&
                this.keepReviewStillCurrent(review, signature, true);
            const matchesAccepted = released
                ? !this.hasCapturedBaseline(filePath) && !this.trackedChanges.has(filePath) &&
                    !this.unresolvedBaselineFiles.has(filePath) && !this.largeFileReminders.has(filePath)
                : accepted !== undefined && this.revision(accepted, this.baselineExistingFiles.has(filePath)) === acceptedRevision &&
                    this.fileModes.get(filePath) === acceptedMode;
            if (this.validateActionReadiness() || !matchesAccepted || !current()) {
                return this.actionResult(filePath, 'conflict', 'Cannot undo Keep because the file, baseline or session changed');
            }
            const transaction = this.beginKeepTransaction(filePath, review, signature);
            // The final Keep of a retained review released its out-of-scope
            // baseline. An explicit undo restores that exact path only.
            if (released) { this.retainedReviewPaths.add(filePath); }
            this.fileSnapshots.set(filePath, previous.originalContent);
            if (existed) { this.baselineExistingFiles.add(filePath); } else { this.baselineExistingFiles.delete(filePath); }
            if (mode === undefined) { this.fileModes.delete(filePath); } else { this.fileModes.set(filePath, mode); }
            // Stopped sessions serialize the frozen review together with its baseline.
            if (!this.isRecording) { this.setTrackedChange(filePath, previous); }
            const valid = transaction.valid;
            transaction.valid = () => !!valid?.() && current() &&
                this.fileSnapshots.get(filePath) === previous.originalContent &&
                this.baselineExistingFiles.has(filePath) === existed;
            if (!await this.commitKeepTransaction(filePath, epoch, transaction)) {
                return this.actionResult(filePath, 'failed', 'Could not restore the review; the accepted baseline was retained');
            }
            if (this.isCurrentEpoch(epoch)) {
                this.setUndoKeep(undefined);
                if (this.isRecording) {
                    await this.refreshAfterKeep(filePath, epoch);
                } else {
                    this.restoreFrozenActionReview(filePath, previous);
                }
            }
            return this.actionResult(filePath, 'success');
        });
    }

    private beginKeepTransaction(filePath: string, review: ReviewToken, signature: string): BaselineTransaction {
        const frozenReview = !this.isRecording ? this.trackedChanges.get(filePath) : undefined;
        const stopped = !this.isRecording;
        const needsRecovery = !!(this.storageUri && this.gitContextProvider && this.getRepositoryOwner(filePath));
        const recovery = this.captureBaselineAcceptanceRecovery(needsRecovery);
        const content = this.fileSnapshots.get(filePath);
        const mode = this.fileModes.get(filePath);
        const exists = this.baselineExistingFiles.has(filePath);
        const history = this.revertHistory;
        const building = this.baselineBuilding;
        const initialized = this.snapshotInitialized;
        const transaction = this.beginBaselineTransaction(() => {
            if (content === undefined) {
                // Failed undo of a released review must not leave a phantom
                // baseline or an active watcher outside the configured scope.
                this.releaseScopeBaselineData(filePath, true);
                this.restoreFrozenActionReview(filePath, undefined);
                this.revertHistory = history;
                this.baselineBuilding = building;
                this.snapshotInitialized = initialized;
                return;
            }
            // Callbacks may have updated or removed the review while the
            // candidate baseline was being persisted. Preserve that newer view.
            const latest = this.trackedChanges.get(filePath);
            const currentContent = latest?.currentContent ?? this.fileSnapshots.get(filePath)!;
            const currentExists = latest ? !latest.isDeleted : this.baselineExistingFiles.has(filePath);
            this.fileSnapshots.set(filePath, content);
            if (mode === undefined) { this.fileModes.delete(filePath); } else { this.fileModes.set(filePath, mode); }
            if (exists) { this.baselineExistingFiles.add(filePath); } else { this.baselineExistingFiles.delete(filePath); }
            this.revertHistory = history;
            this.baselineBuilding = building;
            this.snapshotInitialized = initialized;
            if (stopped) { this.restoreFrozenActionReview(filePath, frozenReview); }
            else {
                this.updateTrackedDiff(filePath, currentContent, { baselineChanged: true, currentExists });
                if (latest?.unavailableReason) { this.markFileUnavailable(filePath, latest.unavailableReason); }
            }
        });
        transaction.baselineRecovery = recovery;
        const branchTolerant = this.captureKeepGitContext(filePath).crossBranch || !!this.getGitPauseReason(filePath);
        transaction.valid = () => {
            if (this.validateKeepTarget(filePath, signature, true)) { return false; }
            // Even ordinary same-context Keep must not accept a small baseline
            // after the resource has crossed into metadata-only monitoring.
            try { if (fs.statSync(filePath).size > this.maxFullContentBytes) { return false; } }
            catch (error) { if (!this.isFileNotFound(error)) { return false; } }
            return (!branchTolerant && !stopped) || this.keepReviewStillCurrent(review, signature, true);
        };
        // Remove only this path's obsolete recovery items, retaining other batch members.
        this.revertHistory = history.map(record => ({ ...record, items: record.items.filter(item => item.filePath !== filePath) }))
            .filter(record => record.items.length > 0);
        const currentMode = this.readFileMode(filePath);
        if (currentMode !== undefined) { this.fileModes.set(filePath, currentMode); }
        return transaction;
    }

    private captureBaselineAcceptanceRecovery(required: boolean): BaselineTransaction['baselineRecovery'] {
        if (!required) { return undefined; }
        const previous = this.buildPersistedState();
        if (!previous || !this.parsePersistedState(previous)) {
            throw new Error('The complete pre-acceptance session cannot be verified');
        }
        const payload = new TextEncoder().encode(JSON.stringify(previous));
        if (payload.byteLength > this.maxPersistedBytes) {
            throw new Error('The complete pre-acceptance session exceeds recovery limits');
        }
        return { payload, digest: createHash('sha256').update(payload).digest('hex'), prepared: false };
    }

    private async rollbackBaselineAcceptancePersistence(transaction: BaselineTransaction, epoch: number, invalidTarget: boolean): Promise<void> {
        // Both normal copies may already contain the candidate. Keep the full
        // rollback source until the old baseline has itself been durably saved.
        if (!invalidTarget && !transaction.baselineRecovery?.prepared) { return; }
        const rolledBack = await this.flushPendingPersistence();
        if (!rolledBack || !transaction.baselineRecovery?.prepared || !this.isCurrentEpoch(epoch)) { return; }
        try {
            await this.deletePersistedFile(this.getPersistedStateUri(this.keepIntentFileName)!);
            this.cleanupResolvedBaselineBackup();
        } catch (error) {
            this.recoveryBlocked = true;
            this.reportPersistenceIssue('Baseline rollback was saved but its recovery intent could not be cleared; reload before further review.', error);
        }
    }

    private async prepareBaselineAcceptancePersistence(transaction: BaselineTransaction): Promise<boolean> {
        const recovery = transaction.baselineRecovery;
        if (!recovery) { return true; }
        const backupUri = this.getPersistedStateUri(this.preKeepFileName);
        const intentUri = this.getPersistedStateUri(this.keepIntentFileName);
        if (!backupUri || !intentUri || backupUri.scheme !== 'file' || intentUri.scheme !== 'file') { return false; }
        const current = () => this.baselineTransaction === transaction && this.isCurrentEpoch(transaction.epoch) &&
            (transaction.valid?.() ?? true);
        try {
            // Never overwrite an unresolved rollback record from an earlier action.
            if ((await this.readBaselineAcceptanceIntent()).kind !== 'absent') {
                this.recoveryBlocked = true;
                this.persistenceIssue = 'An earlier baseline acceptance requires recovery; reload before further review.';
                return false;
            }
            if (!current() || recovery.payload.byteLength > this.maxPersistedBytes) { return false; }
            await vscode.workspace.fs.createDirectory(this.storageUri!);
            if (!current()) { return false; }
            await vscode.workspace.fs.writeFile(backupUri, recovery.payload);
            if (!current()) { return false; }
            const backup = await this.readPersistedCandidate(backupUri, true);
            if (!current() || backup.kind !== 'valid' || backup.digest !== recovery.digest) { return false; }
            recovery.prepared = true;
            this._onDidChangeLifecycleState.fire();
            await vscode.workspace.fs.writeFile(intentUri, new TextEncoder().encode(JSON.stringify({ version: 1, backupSha256: recovery.digest })));
            return current();
        } catch (error) {
            this.reportPersistenceIssue('Cannot preserve the pre-acceptance session; the reviewed before-images were not accepted.', error);
            return false;
        }
    }

    private commitPreparedBaselineAcceptancePersistence(transaction: BaselineTransaction): boolean {
        if (!transaction.baselineRecovery?.prepared || this.baselineTransaction !== transaction ||
            !this.isCurrentEpoch(transaction.epoch) || !(transaction.valid?.() ?? true)) { return false; }
        const failureUri = this.getPersistedStateUri(this.persistenceFailureFileName);
        const intentUri = this.getPersistedStateUri(this.keepIntentFileName);
        if (!failureUri || !intentUri || failureUri.scheme !== 'file' || intentUri.scheme !== 'file') { return false; }
        try {
            // The rollback intent survives publication and unsaved-marker removal.
            // No promise/event-loop boundary separates the final authoritative
            // Git/content check from the durable commit point (intent deletion).
            try { fs.unlinkSync(failureUri.fsPath); }
            catch (error) { if (!this.isFileNotFound(error)) { throw error; } }
            // Content hashing can take time even without yielding to JavaScript.
            // Recheck live Git after that work; external Git is not event-loop locked.
            if (!(transaction.commitValid?.() ?? true) || !(transaction.valid?.() ?? true)) { return false; }
            fs.unlinkSync(intentUri.fsPath);
            transaction.durablyCommitted = true;
            this.cleanupResolvedBaselineBackup();
            this.persistenceIssue = undefined;
            this.persistenceFailed = false;
            return true;
        } catch (error) {
            this.reportPersistenceIssue('Baseline acceptance was not committed; its rollback intent was retained for recovery.', error);
            return false;
        }
    }

    private async commitKeepTransaction(filePath: string, epoch: number, transaction: BaselineTransaction): Promise<boolean> {
        let committed = false;
        try {
            if (!await this.prepareBaselineAcceptancePersistence(transaction)) { return false; }
            const completed = await this.completeBaseline(epoch, transaction);
            committed = !!transaction.durablyCommitted || (completed &&
                this.baselineTransaction === transaction && this.isCurrentEpoch(epoch));
            return committed;
        } catch (error) {
            if (this.isCurrentEpoch(epoch)) { this.reportPersistenceIssue('Keep transaction failed; prior baseline retained.', error); }
            return false;
        } finally {
            const invalidTarget = this.isCurrentEpoch(epoch) && transaction.valid && !transaction.valid();
            this.endBaselineTransaction(transaction, committed);
            if (!committed) { await this.rollbackBaselineAcceptancePersistence(transaction, epoch, !!invalidTarget); }
            if (!committed && this.isCurrentEpoch(epoch) && this.isRecording && this.fileSnapshots.has(filePath) &&
                !this.keepHasUnverifiedEvidence(filePath)) {
                // Also cover edits with no delivered callback. A dirty buffer
                // remains unavailable, with its latest contents visible.
                const state = await this.readCurrentFileState(filePath);
                if (this.isCurrentEpoch(epoch) && !this.reconcileLargeFileReminder(filePath, state) &&
                    !this.keepHasUnverifiedEvidence(filePath)) {
                    const doc = vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && this.canonicalTrackingPath(d.uri.fsPath) === filePath);
                    if (doc?.isDirty) { this.updateTrackedDiff(filePath, doc.getText(), { baselineChanged: true }); }
                    if (state.kind === 'unavailable') { this.markFileUnavailable(filePath, state.reason); }
                    else { this.updateTrackedDiff(filePath, state.kind === 'text' ? state.content : '', { baselineChanged: true, currentExists: state.kind === 'text' }); }
                }
            }
        }
    }

    private async keepBlockReviewed(filePath: string, blockRef: string | number, review: ReviewToken, signature: string): Promise<ActionResult> {
        const completedScopeRevision=this.effectiveMonitoringScope.scopeRevision;
        const targetError = this.validateKeepTarget(filePath, signature);
        if (targetError) { return this.actionResult(filePath, 'conflict', targetError); }
        if (!this.keepReviewStillCurrent(review, signature)) { return this.actionResult(filePath, 'conflict', 'Keep refused because review, disk, or Git context became stale'); }
        if (this.trackedChanges.get(filePath)?.unavailableReason) {
            return this.actionResult(filePath, 'failed', 'File is unavailable; refresh before block actions');
        }
        const currentState = await this.readFileSnapshot(vscode.Uri.file(filePath));
        if (!this.keepReviewStillCurrent(review, signature) || !await this.verifyReview(review) || !this.keepReviewStillCurrent(review, signature)) { return this.actionResult(filePath, 'conflict', 'Block review changed; review again'); }
        if (currentState.kind !== 'text' || this.trackedChanges.get(filePath)?.isDeleted) {
            return this.actionResult(filePath, 'conflict', 'Missing or unavailable files require a file-level review');
        }
        const block = this.resolveBlock(filePath, blockRef);
        if (!block) {
            return this.actionResult(filePath, 'failed', 'Block action could not be completed; review retained');
        }
        const originalContent = this.fileSnapshots.get(filePath);
        const doc = vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && this.canonicalTrackingPath(d.uri.fsPath) === filePath);
        const currentText = doc?.getText() ?? this.trackedChanges.get(filePath)?.currentContent;

        if (originalContent === undefined || currentText === undefined) {
            return this.actionResult(filePath, 'failed', 'Block action could not be completed; review retained');
        }

        const originalModel = this.toTextLineModel(originalContent);
        const currentModel = this.toTextLineModel(currentText);
        const originalLines = [...originalModel.lines];
        const currentLines = currentModel.lines;

        // Get current file's lines for this block (what we want to keep)
        const currentBlockLines = currentLines.slice(block.startLine - 1, block.endLine);

        // Find original line numbers affected by this block
        const originalLineNumbers = block.changes
            .map(c => c.originalLineNumber)
            .filter((n): n is number => n !== undefined);

        if (block.type === 'deleted') {
            // Deleted block: remove lines from original (they don't exist in current)
            // Sort descending to avoid index shifting issues
            const sortedDesc = [...new Set(originalLineNumbers)].sort((a, b) => b - a);
            for (const origLineNum of sortedDesc) {
                const idx = origLineNum - 1;
                if (idx >= 0 && idx < originalLines.length) {
                    originalLines.splice(idx, 1);
                }
            }
        } else if (originalLineNumbers.length > 0) {
            // Modified or mixed block: replace original lines with current block lines
            const minOrig = Math.min(...originalLineNumbers);
            const maxOrig = Math.max(...originalLineNumbers);
            const origStartIdx = minOrig - 1;
            const deleteCount = maxOrig - minOrig + 1;
            originalLines.splice(origStartIdx, deleteCount, ...currentBlockLines);
        } else {
            // Pure addition (no original lines): insert at block position
            // Find the closest preceding unchanged line to determine insert position
            // Walk the existing diff in its two coordinate spaces. Earlier unaccepted
            // additions consume current lines only; deletions consume baseline lines only.
            let originalOffset = 0;
            let currentOffset = 0;
            const targetOffset = Math.max(0, block.startLine - 1);
            for (const segment of this.trackedChanges.get(filePath)!.changes) {
                const count = segment.count ?? this.toTextLineModel(segment.value).lines.length;
                if (segment.removed) { originalOffset += count; continue; }
                if (targetOffset < currentOffset + count) {
                    if (!segment.added) { originalOffset += targetOffset - currentOffset; }
                    break;
                }
                currentOffset += count;
                if (!segment.added) { originalOffset += count; }
            }
            const insertIdx = originalOffset;
            originalLines.splice(insertIdx, 0, ...currentBlockLines);
        }

        // Update snapshot using current editor newline style while keeping logical accepted content.
        const keepHasFinalEol = this.blockTouchesEof(block, currentModel.lines.length, originalModel.lines.length)
            ? currentModel.hasFinalEol
            : originalModel.hasFinalEol;
        const newSnapshot = this.serializeTextModel(
            {
                lines: originalLines,
                hasFinalEol: keepHasFinalEol,
                dominantEol: currentModel.dominantEol
            },
            currentModel.dominantEol
        );
        const finalTargetError = this.validateKeepTarget(filePath, signature);
        if (finalTargetError) { return this.actionResult(filePath, 'conflict', finalTargetError); }
        const keepEpoch = this.sessionEpoch;
        const transaction = this.beginKeepTransaction(filePath, review, signature);
        this.fileSnapshots.set(filePath, newSnapshot);
        this.baselineExistingFiles.add(filePath);
        if (!await this.commitKeepTransaction(filePath, keepEpoch, transaction)) {
            return this.actionResult(filePath, 'failed', 'Keep refused because review, disk, or Git context became stale, or persistence failed; review remains pending');
        }

        // Persistence awaits may admit newer editor/disk changes; never clear them
        // using the content reviewed before the write began.
        if (!this.isCurrentEpoch(keepEpoch)) { return this.actionResult(filePath, 'success', 'Keep saved before the session changed'); }
        const completedReviewToken = {...review,baselineRevision:this.revision(newSnapshot,true)};
        if (!this.isRecording) {
            // Only the selected block was accepted. Re-project the remaining
            // frozen bytes against that new baseline, without observing disk.
            this.updateTrackedDiff(filePath, currentText, { baselineChanged: true, currentExists: true });
            this.schedulePersistState();
            return {...this.actionResult(filePath, 'success'),completedReviewToken,completedScopeRevision};
        }
        const result=await this.refreshAfterKeep(filePath, keepEpoch);
        return result.status==='success' ? {...result,completedReviewToken,completedScopeRevision} : result;
    }

    /**
     * Keep all changes in a file (accept all changes)
     * Updates the snapshot to match current document content
     */
    public keepAllChangesInFile(filePath: string, token = this.getReviewToken(filePath), remember = true): Promise<ActionResult> {
        filePath = this.canonicalTrackingPath(filePath);
        const context = this.captureKeepGitContext(filePath);
        const signature = token?.keepGitContextSignature ?? context.signature;
        return this.queueRecoveryAction(() => this.queueFileAction(filePath, token,
            review => this.runKeep(review, signature, remember, () => this.keepFileReviewed(filePath, review, signature))));
    }

    private async keepFileReviewed(filePath: string, review: ReviewToken, signature: string): Promise<ActionResult> {
        const targetError = this.validateKeepTarget(filePath, signature);
        if (targetError) { return this.actionResult(filePath, 'conflict', targetError); }
        if (!this.keepReviewStillCurrent(review, signature)) { return this.actionResult(filePath, 'conflict', 'Keep refused because review, disk, or Git context became stale'); }
        const tracked = this.trackedChanges.get(filePath);
        if (!tracked || !this.fileSnapshots.has(filePath)) {
            return this.actionResult(filePath, 'conflict', 'No known baseline is available');
        }
        const state = await this.readCurrentFileState(filePath);
        if (!this.keepReviewStillCurrent(review, signature)) { return this.actionResult(filePath, 'conflict', 'Review changed during Keep'); }
        if (state.kind === 'unavailable') {
            if (this.isRecording) { this.markFileUnavailable(filePath, state.reason); }
            return this.actionResult(filePath, 'conflict', state.reason);
        }
        const currentContent = state.kind === 'text' ? state.content : '';
        if (currentContent !== tracked.currentContent || (state.kind === 'missing') !== tracked.isDeleted) {
            if (this.isRecording) { this.updateTrackedDiff(filePath, currentContent, { currentExists: state.kind === 'text' }); }
            return this.actionResult(filePath, 'conflict', 'File changed since review; review again');
        }
        const finalTargetError = this.validateKeepTarget(filePath, signature);
        if (finalTargetError) { return this.actionResult(filePath, 'conflict', finalTargetError); }
        const keepEpoch = this.sessionEpoch;
        const transaction = this.beginKeepTransaction(filePath, review, signature);
        this.fileSnapshots.set(filePath, currentContent);
        if (state.kind === 'missing') {
            this.baselineExistingFiles.delete(filePath);
        } else {
            this.baselineExistingFiles.add(filePath);
        }
        if (!await this.commitKeepTransaction(filePath, keepEpoch, transaction)) {
            return this.actionResult(filePath, 'failed', 'Keep refused because review, disk, or Git context became stale, or persistence failed; review remains pending');
        }
        if (!this.isCurrentEpoch(keepEpoch)) { return this.actionResult(filePath, 'success', 'Keep saved before the session changed'); }
        this.pendingWriteFiles.delete(filePath);
        if (!this.isRecording) {
            this.clearFileReview(filePath, true);
            this.schedulePersistState();
            return this.actionResult(filePath, 'success');
        }
        return this.refreshAfterKeep(filePath, keepEpoch);
    }

    /** Publishing a baseline can deliver a newer observation before Keep or its undo returns. */
    private async refreshAfterKeep(filePath: string, keepEpoch: number): Promise<ActionResult> {
        if (this.keepHasUnverifiedEvidence(filePath)) { return this.actionResult(filePath, 'success', 'Keep saved; newer unverified review remains pending'); }
        const afterKeep = await this.readCurrentFileState(filePath);
        if (!this.isCurrentEpoch(keepEpoch)) { return this.actionResult(filePath, 'success', 'Keep saved before the session changed'); }
        if (this.keepHasUnverifiedEvidence(filePath)) { return this.actionResult(filePath, 'success', 'Keep saved; newer unverified review remains pending'); }
        if (this.reconcileLargeFileReminder(filePath, afterKeep)) { return this.actionResult(filePath, 'success'); }
        if (afterKeep.kind === 'unavailable') { this.markFileUnavailable(filePath, afterKeep.reason); }
        else { this.updateTrackedDiff(filePath, afterKeep.kind === 'text' ? afterKeep.content : '', { baselineChanged: true, currentExists: afterKeep.kind === 'text' }); }
        return this.actionResult(filePath, 'success');
    }

    /**
     * Get change blocks for a file (used by CodeLens)
     */
    public getChangeBlocks(filePath: string): ChangeBlock[] {
        filePath = this.canonicalTrackingPath(filePath);
        if (this.trackedChanges.get(filePath)?.largeFileReminder) { return []; }
        const currentVersion = this.lineChangesVersionByFile.get(filePath) ?? 0;
        const cached = this.changeBlocksCache.get(filePath);
        if (cached && cached.version === currentVersion) {
            return cached.blocks.slice();
        }

        const lineChanges = this.lineChanges.get(filePath);
        if (!lineChanges || lineChanges.length === 0) {
            const emptyBlocks: ChangeBlock[] = [];
            this.changeBlocksCache.set(filePath, { version: currentVersion, blocks: emptyBlocks });
            return [];
        }

        // Keep original order from diff computation; sorting by line number can break EOF deletions.
        const changes = lineChanges
            .filter(c => c.type !== 'unchanged');

        if (changes.length === 0) {
            const emptyBlocks: ChangeBlock[] = [];
            this.changeBlocksCache.set(filePath, { version: currentVersion, blocks: emptyBlocks });
            return [];
        }

        const shouldMerge = (prev: LineChange, next: LineChange): boolean => {
            const prevSegment = prev.segmentId;
            const nextSegment = next.segmentId;
            if (prevSegment !== undefined && nextSegment !== undefined) {
                return prevSegment === nextSegment;
            }
            if (prevSegment !== undefined || nextSegment !== undefined) {
                return false;
            }
            return next.lineNumber <= prev.lineNumber + 1;
        };

        const groupedChanges: LineChange[][] = [];
        let currentGroup: LineChange[] = [];
        for (const change of changes) {
            if (currentGroup.length === 0) {
                currentGroup = [change];
                continue;
            }

            const prev = currentGroup[currentGroup.length - 1];
            if (shouldMerge(prev, change)) {
                currentGroup.push(change);
            } else {
                groupedChanges.push(currentGroup);
                currentGroup = [change];
            }
        }

        if (currentGroup.length > 0) {
            groupedChanges.push(currentGroup);
        }

        const coalescedGroups = this.coalesceChangeGroups(groupedChanges);
        const idCounter = new Map<string, number>();
        const blocks = coalescedGroups.map((group, index) => {
            const startLine = Math.min(...group.map(change => change.lineNumber));
            const endLine = Math.max(...group.map(change => change.lineNumber));

            const hasAdded = group.some(change => change.type === 'added');
            const hasDeleted = group.some(change => change.type === 'deleted');
            const hasModified = group.some(change => change.type === 'modified');
            const type: 'added' | 'modified' | 'deleted' =
                hasModified || (hasAdded && hasDeleted)
                    ? 'modified'
                    : (hasDeleted ? 'deleted' : 'added');

            const originalLineNumbers = group
                .map(change => change.originalLineNumber)
                .filter((n): n is number => n !== undefined)
                .sort((a, b) => a - b);
            const originalStart = originalLineNumbers.length > 0 ? originalLineNumbers[0] : 0;
            const originalEnd = originalLineNumbers.length > 0 ? originalLineNumbers[originalLineNumbers.length - 1] : 0;
            const segmentIds = [...new Set(
                group
                    .map(change => change.segmentId)
                    .filter((segmentId): segmentId is number => segmentId !== undefined)
            )].sort((a, b) => a - b);
            const segmentKey = segmentIds.length > 0 ? segmentIds.join(',') : '0';
            const key = `${type}:${startLine}:${endLine}:${originalStart}:${originalEnd}:${segmentKey}`;
            const seen = idCounter.get(key) ?? 0;
            idCounter.set(key, seen + 1);

            return {
                startLine,
                endLine,
                type,
                changes: group,
                blockId: `${filePath}::${this.sessionEpoch}:${this.getReviewToken(filePath)?.baselineRevision}:${this.getReviewToken(filePath)?.currentRevision}:${key}:${seen + 1}`,
                blockIndex: index
            };
        });
        this.changeBlocksCache.set(filePath, { version: currentVersion, blocks });
        return blocks.slice();
    }

    private coalesceChangeGroups(groups: LineChange[][]): LineChange[][] {
        if (groups.length <= 1) {
            return groups;
        }

        const coalesced: LineChange[][] = [];
        for (const group of groups) {
            if (group.length === 0) {
                continue;
            }

            if (coalesced.length === 0) {
                coalesced.push([...group]);
                continue;
            }

            const previous = coalesced[coalesced.length - 1];
            if (this.isSameEditCluster(previous, group)) {
                previous.push(...group);
            } else {
                coalesced.push([...group]);
            }
        }

        return coalesced;
    }

    private isSameEditCluster(prevGroup: LineChange[], nextGroup: LineChange[]): boolean {
        const prevSegments = new Set(
            prevGroup
                .map(change => change.segmentId)
                .filter((segmentId): segmentId is number => segmentId !== undefined)
        );
        const nextSegments = new Set(
            nextGroup
                .map(change => change.segmentId)
                .filter((segmentId): segmentId is number => segmentId !== undefined)
        );

        if (prevSegments.size > 0 && nextSegments.size > 0) {
            for (const segmentId of prevSegments) {
                if (nextSegments.has(segmentId)) {
                    return true;
                }
            }
        }

        const prevCurrentRange = this.getLineRange(prevGroup.map(change => change.lineNumber));
        const nextCurrentRange = this.getLineRange(nextGroup.map(change => change.lineNumber));
        const currentRangesTouch = this.areRangesAdjacentOrOverlapping(prevCurrentRange, nextCurrentRange);

        const combinedTypes = new Set<LineChange['type']>(
            [...prevGroup, ...nextGroup]
                .map(change => change.type)
                .filter(type => type !== 'unchanged')
        );

        if (currentRangesTouch && combinedTypes.size >= 2) {
            return true;
        }

        const oneSidePureBlankAdded = this.isPureBlankAddedGroup(prevGroup) || this.isPureBlankAddedGroup(nextGroup);
        if (!oneSidePureBlankAdded) {
            return false;
        }

        const otherGroup = this.isPureBlankAddedGroup(prevGroup) ? nextGroup : prevGroup;
        const hasModifiedOrDeleted = otherGroup.some(change => change.type === 'modified' || change.type === 'deleted');
        if (!hasModifiedOrDeleted) {
            return false;
        }

        const prevOriginalRange = this.getLineRange(
            prevGroup
                .map(change => change.originalLineNumber)
                .filter((line): line is number => line !== undefined)
        );
        const nextOriginalRange = this.getLineRange(
            nextGroup
                .map(change => change.originalLineNumber)
                .filter((line): line is number => line !== undefined)
        );
        const originalRangesTouch = this.areRangesAdjacentOrOverlapping(prevOriginalRange, nextOriginalRange);

        return currentRangesTouch || originalRangesTouch;
    }

    private isPureBlankAddedGroup(group: LineChange[]): boolean {
        if (group.length === 0) {
            return false;
        }

        return group.every(change => change.type === 'added' && (change.newText ?? '').trim().length === 0);
    }

    private getLineRange(lines: number[]): { start: number; end: number } | undefined {
        if (lines.length === 0) {
            return undefined;
        }

        const positiveLines = lines.filter(line => Number.isFinite(line) && line > 0);
        if (positiveLines.length === 0) {
            return undefined;
        }

        return {
            start: Math.min(...positiveLines),
            end: Math.max(...positiveLines)
        };
    }

    private areRangesAdjacentOrOverlapping(
        first: { start: number; end: number } | undefined,
        second: { start: number; end: number } | undefined
    ): boolean {
        if (!first || !second) {
            return false;
        }

        return second.start <= first.end + 1 && first.start <= second.end + 1;
    }

    private resolveBlock(filePath: string, blockRef: string | number): ChangeBlock | undefined {
        const blocks = this.getChangeBlocks(filePath);
        if (typeof blockRef === 'number') {
            if (blockRef < 0 || blockRef >= blocks.length) {
                return undefined;
            }
            return blocks[blockRef];
        }

        return blocks.find(block => block.blockId === blockRef);
    }

    private onDocumentChanged(event: vscode.TextDocumentChangeEvent) {
        if (event.document.uri.scheme === 'file') {
            const target = this.canonicalTrackingPath(event.document.uri.fsPath);
            this.pendingSnapshotReads.delete(target);
            this.freshTextOnlyAdmissions.delete(target);
        }
        if (this.deferArchiveRestoreEvent(event.document.uri, 'change')) { return; }
        const epoch = this.sessionEpoch;
        if (!this.isRecording) {
            return;
        }

        const doc = event.document;
        if (doc.uri.scheme !== 'file') {
            return;
        }

        const filePath = this.canonicalTrackingPath(doc.uri.fsPath);
        const uri = doc.uri.scheme === 'file' ? vscode.Uri.file(this.canonicalTrackingPath(doc.uri.fsPath)) : doc.uri;
        if (this.deferCoverageRecheckEvent(uri, 'change')) { return; }
        if (this.retainCoverageGapReview(filePath)) { return; }
        if (this.restoringEpoch === epoch) {
            this.queueRestoreEvent(uri,'change');
            return;
        }
        if (this.deferInitialIgnoreEvent(uri)) { return; }
        this.recordBaselineTransactionEvent(uri, 'change');
        if (this.scopeApplyPreflight && this.pendingScopeExplicitlyExcludes(uri)) {
            this.preserveDeferredScopeApplyEvent(filePath);
            return;
        }
        if (this.deferPendingScopeEvent(uri)) { return; }
        if (this.isPathIgnored(uri)) {
            return;
        }

        // VS Code does not provide reliable manual/formatter/reload provenance.
        // Unknown and mixed edits remain reviewable, including Undo/Redo.

        // For files without snapshot (not open when recording started),
        // capture the document's current content BEFORE this change as the baseline.
        // We do this immediately (before debounce) to avoid autosave overwriting
        // the on-disk content and erasing the true baseline.
        if (!this.fileSnapshots.has(filePath)) {
            if (this.opaqueBaselineFiles.has(filePath)) {
                this.processDocumentChange(doc);
                return;
            }
            this.ensureSnapshotForDocument(doc);
            if (!this.fileSnapshots.has(filePath)) {
                if (!this.snapshotInitialized) {
                    this.scanUncertainFiles.add(filePath);
                    this.recordUnresolvedBaseline(filePath, 'Document changed during baseline scan; before-image is unknown');
                }
                return;
            }
        }

        if (this.scopeApplyPreflight) {
            this.processDocumentChange(doc);
            return;
        }

        const existingTimer = this.documentChangeTimers.get(filePath);
        if (existingTimer) {
            clearTimeout(existingTimer);
        }

        const timer = setTimeout(() => {
            this.documentChangeTimers.delete(filePath);
            if (!this.isRecording || !this.isCurrentEpoch(epoch)) {
                return;
            }
            this.processDocumentChange(doc);
        }, 120);

        this.documentChangeTimers.set(filePath, timer);
    }

    private processDocumentChange(doc: vscode.TextDocument): void {
        if (this.deferCoverageRecheckEvent(doc.uri, 'change')) { return; }
        if (!this.isRecording) {
            return;
        }

        if (doc.uri.scheme !== 'file') {
            return;
        }

        const filePath = this.canonicalTrackingPath(doc.uri.fsPath);
        const uri = doc.uri.scheme === 'file' ? vscode.Uri.file(this.canonicalTrackingPath(doc.uri.fsPath)) : doc.uri;
        if (this.retainCoverageGapReview(filePath)) { return; }
        if (this.deferInitialIgnoreEvent(uri)) { return; }
        if (this.deferPendingScopeEvent(uri)) { return; }
        if (this.isPathIgnored(uri)) {
            return;
        }

        if (this.pendingWriteFiles.has(filePath)) { return; }
        if (this.observeLargeDocument(filePath)) { return; }
        if (this.opaqueBaselineFiles.has(filePath)) {
            if (doc.isDirty) {
                this.markFileUnavailable(filePath, 'Document changed from an unsupported baseline; original content is unavailable');
            } else {
                // Save/reload/Undo may return an opaque document to its baseline.
                // Verify bytes instead of feeding undecodable content to text diff.
                void this.readFileAndUpdate(filePath, uri).catch(() => undefined);
            }
            return;
        }
        try {
            fs.statSync(filePath);
        } catch (error) {
            if (this.isFileNotFound(error) && !doc.isDirty) {
                this.updateTrackedDiff(filePath, '', { currentExists: false });
            } else {
                this.markFileUnavailable(filePath, 'Resource is missing or unreadable while editor changes remain');
            }
            return;
        }
        this.updateTrackedDiff(filePath, doc.getText());
    }

    private ensureInlineView(filePath: string): InlineDiffView | undefined {
        const cached = this.inlineViews.get(filePath);
        if (cached) {
            return cached;
        }

        const view = this.buildDiffView(filePath);
        if (!view) {
            return undefined;
        }

        this.lineChanges.set(filePath, view.lineChanges);
        this.markLineChangesUpdated(filePath);
        this.inlineViews.set(filePath, view.inlineView);
        return view.inlineView;
    }

    private getCurrentContent(filePath: string): string | undefined {
        filePath = this.canonicalTrackingPath(filePath);
        const tracked = this.trackedChanges.get(filePath);
        if (tracked) {
            return tracked.currentContent;
        }

        if (this.largeFileReminders.has(filePath)) { return undefined; }
        const doc = vscode.workspace.textDocuments.find(textDoc => textDoc.uri.scheme === 'file' && this.canonicalTrackingPath(textDoc.uri.fsPath) === filePath);
        return doc?.getText();
    }

    private deferInitialIgnoreEvent(uri: vscode.Uri, kind: StartupEvent['kind'] = 'change'): boolean {
        if (this.initialIgnoreEpoch !== this.sessionEpoch) { return false; }
        const previous = this.initialIgnoreEvents.get(uri.fsPath);
        // First + latest event summarize complete transient incarnations while
        // retaining uncertainty that preceded the first observed creation.
        this.initialIgnoreEvents.set(uri.fsPath, { uri, firstKind: previous?.firstKind ?? kind, kind });
        return true;
    }

    private hasScanUncertainty(filePath: string): boolean {
        for (let current = filePath; ; current = path.dirname(current)) {
            if (this.scanUncertainFiles.has(current)) { return true; }
            if (path.dirname(current) === current) { return false; }
        }
    }

    private ensureSnapshotForDocument(
        doc: vscode.TextDocument,
        useDocumentContent = false,
        persistenceBudget?: CandidatePersistenceBudget
    ): void {
        if (!this.isRecording || this.initialIgnoreEpoch === this.sessionEpoch || this.restoringEpoch !== undefined) {
            return;
        }

        if (doc.uri.scheme !== 'file') {
            return;
        }

        const filePath = this.canonicalTrackingPath(doc.uri.fsPath);
        if (this.isPathIgnored(doc.uri)) {
            return;
        }

        // Opening a not-yet-classified batch child is observation, not an
        // independent creation. Its owner must classify/accept the before-image.
        // Temporary Unknown may be upgraded only by the batch's still-valid
        // creation evidence; historical Unknown is never relabelled here.
        const batches=this.snapshotInitialized && !this.hasCapturedBaseline(filePath) && !this.largeFileReminders.has(filePath)
            ? [...this.directoryCreationBatches].filter(candidate=>candidate.epoch===this.sessionEpoch &&
                this.pathBelongsToRoot(filePath,candidate.root) &&
                this.owningWorkspaceFolderForTraversal(filePath)?.uri.toString()===
                    this.owningWorkspaceFolderForTraversal(candidate.root)?.uri.toString()) : [];
        if(batches.length){
            if(this.unresolvedBaselineFiles.has(filePath)){return;}
            if(batches.some(batch=>batch.documents.size>=this.maxScopePreflightEntries)){
                void this.pauseRecordingForUnpersistableCoverage('Directory document observation exceeded its bounded allowance; before-images are preserved.');
                return;
            }
            const creationKnown=this.hasObservedCreation(filePath);
            for(const batch of batches){batch.documents.add(filePath);}
            ++this.directoryDocumentRevision;++this.baselineCompletionVersion;
            this.recordUnresolvedBaseline(filePath,'Document opened before directory classification completed; before-image is not yet accepted');
            if(creationKnown){this.postBaselineUnknownFiles.add(filePath);}
            return;
        }
        if (this.observeLargeDocument(filePath, useDocumentContent, persistenceBudget)) { return; }
        if (this.hasCapturedBaseline(filePath)) { return; }

        if (this.hasScanUncertainty(filePath)) {
            this.recordUnresolvedBaseline(filePath, 'File or parent changed during baseline scan; before-image is unknown');
            return;
        }
        const unresolvedReason = this.unresolvedBaselineFiles.get(filePath);
        const uncovered = this.snapshotInitialized &&
            ((this.hasUnprovenDirectoryObservation(filePath) && !this.hasObservedCreation(filePath)) ||
                !this.scanCoverage || this.scanCoverage !== this.ignoreFingerprint);
        if (unresolvedReason || uncovered) {
            const reason = 'Path was not covered by the baseline scan; before-image is unknown';
            if (!unresolvedReason && !this.trackedChanges.has(filePath) && this.canEvaluateTextOnlyResource(filePath)) {
                // A forced clean editor open must not turn a previously
                // filtered binary into an Unknown just because its directory
                // has no before-image. Reuse the bounded and ordered disk
                // observation, never the decoded editor contents.
                const epoch = this.sessionEpoch;
                const scope = this.effectiveMonitoringScope.scopeRevision;
                const current = () => this.isRecording && this.isCurrentEpoch(epoch) &&
                    this.restoringEpoch === undefined && this.effectiveMonitoringScope.scopeRevision === scope;
                void this.readFileAndUpdate(filePath, vscode.Uri.file(filePath), current, reason).catch(() => {
                    if (current() && !this.hasCapturedBaseline(filePath) && !this.unresolvedBaselineFiles.has(filePath) &&
                        !this.trackedChanges.has(filePath) && !this.largeFileReminders.has(filePath) &&
                        !this.isPathIgnored(vscode.Uri.file(filePath))) { this.recordUnresolvedBaseline(filePath, reason); }
                });
            } else {
                this.recordUnresolvedBaseline(filePath, reason);
            }
            return;
        }
        if (this.trackedChanges.get(filePath)?.unavailableReason) { return; }
        const targetError = this.validateSnapshotTarget(filePath);
        if (targetError) { this.markFileUnavailable(filePath, targetError); return; }

        try {
            const stat = fs.statSync(filePath);
            if (stat.isFile() && stat.size > 5 * 1024 * 1024 && this.suppressUnsupportedResource(filePath, {
                kind: 'unavailable', reason: 'File exceeds the 5 MiB limit', size: stat.size, mtime: stat.mtimeMs
            })) { return; }
            if (!stat.isFile() || stat.size > 5 * 1024 * 1024) {
                this.markFileUnavailable(filePath, 'Baseline is unsupported or exceeds the 5 MiB limit');
                return;
            }
            const bytes = fs.readFileSync(filePath);
            if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
                if (this.suppressUnsupportedResource(filePath, { kind: 'unavailable', reason: 'UTF-8 BOM files require encoding preservation and are read-only in this version', size: stat.size, mtime: stat.mtimeMs })) { return; }
                this.markFileUnavailable(filePath, 'UTF-8 BOM baseline is unsupported in this version');
                return;
            }
            if (this.isLikelyBinaryContent(bytes)) {
                if (this.suppressUnsupportedResource(filePath, { kind: 'unavailable', reason: 'Binary content is unsupported', size: stat.size, mtime: stat.mtimeMs })) { return; }
                this.markFileUnavailable(filePath, 'Binary baseline content is unsupported');
                return;
            }
            let diskContent: string;
            try { diskContent = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
            catch {
                if (this.suppressUnsupportedResource(filePath, { kind: 'unavailable', reason: 'Unsupported text encoding (expected UTF-8)', size: stat.size, mtime: stat.mtimeMs })) { return; }
                this.markFileUnavailable(filePath, 'Baseline cannot be read or decoded');
                return;
            }
            if (this.suppressUnsupportedResource(filePath, { kind: 'text', content: diskContent, mode: stat.mode })) { return; }
            if (this.snapshotInitialized && this.mayHaveSuppressedResource(filePath)) {
                this.recordUnresolvedBaseline(filePath, 'Earlier content was not recorded; explicitly reset the baseline to current disk state before text review');
                return;
            }
            const content = useDocumentContent ? doc.getText() : diskContent;
            const contentBytes = useDocumentContent ? new TextEncoder().encode(content) : bytes;
            if (contentBytes.length > 5 * 1024 * 1024 || this.isLikelyBinaryContent(contentBytes)) {
                this.markFileUnavailable(filePath, 'Baseline is unsupported or exceeds the 5 MiB limit');
                return;
            }
            const mode = stat.mode & 0o777;
            if (!this.snapshotInitialized && persistenceBudget) {
                this.consumeCandidatePersistenceBudget(
                    filePath,
                    { kind: 'text', content, mode, baselineExists: true },
                    persistenceBudget
                );
            }
            this.fileSnapshots.set(filePath, this.snapshotInitialized ? '' : content);
            this.fileModes.set(filePath, mode);
            if (!this.snapshotInitialized) { this.baselineExistingFiles.add(filePath); }
            else { this.updateTrackedDiff(filePath, content); }
        } catch (error) {
            // Persistence capacity is a preparation failure, not a file-read
            // failure. Do not translate a sealed budget into unresolved review
            // evidence or continue capturing later open documents.
            if (persistenceBudget?.failedReason) { throw error; }
            if (!this.isFileNotFound(error)) {
                this.markFileUnavailable(filePath, 'Baseline cannot be read or decoded');
                return;
            }
            if (this.snapshotInitialized && this.mayHaveSuppressedResource(filePath)) {
                this.recordUnresolvedBaseline(filePath, 'Earlier content was not recorded; explicitly reset the baseline to current disk state before text review');
                return;
            }
            if (!this.snapshotInitialized && persistenceBudget) {
                this.consumeCandidatePersistenceBudget(
                    filePath,
                    { kind: 'text', content: '', baselineExists: false },
                    persistenceBudget
                );
            }
            this.fileSnapshots.set(filePath, '');
            this.baselineExistingFiles.delete(filePath);
        }
        if (this.snapshotInitialized && this.storageUri) {
            void this.completeRuntimeBaseline(this.sessionEpoch);
        } else {
            this.schedulePersistState();
        }
    }

    private calculateLineChanges(filePath: string) {
        const view = this.buildDiffView(filePath);
        if (!view) {
            this.lineChanges.delete(filePath);
            this.markLineChangesUpdated(filePath);
            this.inlineViews.delete(filePath);
            return;
        }

        this.lineChanges.set(filePath, view.lineChanges);
        this.markLineChangesUpdated(filePath);
        this.inlineViews.set(filePath, view.inlineView);
    }

    private buildDiffView(filePath: string): { lineChanges: LineChange[]; inlineView: InlineDiffView } | undefined {
        const originalContent = this.fileSnapshots.get(filePath);
        const currentContent = this.getCurrentContent(filePath);

        if (originalContent === undefined || currentContent === undefined) {
            return undefined;
        }

        return this.buildDiffViewFromContents(originalContent, currentContent);
    }

    private buildDiffViewFromContents(
        originalContent: string,
        currentContent: string
    ): { lineChanges: LineChange[]; inlineView: InlineDiffView } {
        const originalModel = this.toTextLineModel(originalContent);
        const currentModel = this.toTextLineModel(currentContent);

        return this.buildDiffViewFromLines(
            originalModel.lines,
            currentModel.lines,
            originalModel.hasFinalEol,
            currentModel.hasFinalEol
        );
    }

    private buildDiffViewFromLines(
        originalLines: string[],
        currentLines: string[],
        originalHasFinalEol: boolean,
        currentHasFinalEol: boolean
    ): { lineChanges: LineChange[]; inlineView: InlineDiffView } {
        const originalNormalized = originalLines.map(line => this.normalizeLineForMatch(line));
        const currentNormalized = currentLines.map(line => this.normalizeLineForMatch(line));

        const diffResult = Diff.diffArrays(originalLines, currentLines);
        const lineChanges: LineChange[] = [];
        const inlineLines: string[] = [];
        const inlineTypes: InlineLineType[] = [];

        let originalIndex = 0;
        let currentIndex = 0;
        let originalLineNumber = 1;
        let currentLineNumber = 1;
        let lastMatchedCurrentLine = 0;
        let nextSegmentId = 1;
        let activeSegmentId: number | undefined;

        const pendingRemoved: PendingRemovedLine[] = [];
        const beginSegment = (): number => {
            if (activeSegmentId === undefined) {
                activeSegmentId = nextSegmentId++;
            }
            return activeSegmentId;
        };
        const closeSegment = (): void => {
            activeSegmentId = undefined;
        };

        const flushPendingRemoved = () => {
            if (pendingRemoved.length === 0) {
                return;
            }

            const segmentId = beginSegment();
            const anchorLine = lastMatchedCurrentLine;
            pendingRemoved.forEach(removed => {
                lineChanges.push({
                    lineNumber: currentLineNumber,
                    type: 'deleted',
                    originalLineNumber: removed.originalLineNumber,
                    oldText: removed.text,
                    anchorLineNumber: anchorLine,
                    segmentId
                });
                inlineLines.push(removed.text);
                inlineTypes.push('deleted');
            });

            pendingRemoved.length = 0;
        };

        for (const change of diffResult) {
            const length = change.value.length;
            if (length === 0) {
                continue;
            }

            if (change.removed) {
                for (let i = 0; i < length; i++) {
                    const oldLine = originalLines[originalIndex] ?? '';
                    pendingRemoved.push({
                        text: oldLine,
                        normalized: originalNormalized[originalIndex] ?? this.normalizeLineForMatch(oldLine),
                        originalLineNumber
                    });
                    originalIndex++;
                    originalLineNumber++;
                }
                continue;
            }

            if (change.added) {
                const segmentId = beginSegment();
                const addedLines = currentLines.slice(currentIndex, currentIndex + length);
                const addedNormalized = currentNormalized.slice(currentIndex, currentIndex + length);
                const pairing = this.pairLinesBySimilarity(pendingRemoved, addedLines, addedNormalized);

                pairing.pairedByAdded.forEach((deletedIndex, addedIndex) => {
                    const deleted = pendingRemoved[deletedIndex];
                    const nextLine = addedLines[addedIndex] ?? '';
                    lineChanges.push({
                        lineNumber: currentLineNumber + addedIndex,
                        type: 'modified',
                        originalLineNumber: deleted.originalLineNumber,
                        oldText: deleted.text,
                        newText: nextLine,
                        segmentId
                    });
                });

                const canSuppressBlankDeletes =
                    pendingRemoved.length > 0 &&
                    pendingRemoved.every(removed => (removed.text ?? '').trim().length === 0) &&
                    pendingRemoved.length === addedLines.length;

                pairing.unpairedDeleted.forEach(index => {
                    const deleted = pendingRemoved[index];
                    const isBlankDeleted = (deleted?.text ?? '').trim().length === 0;
                    if (canSuppressBlankDeletes && isBlankDeleted) {
                        return;
                    }

                    lineChanges.push({
                        lineNumber: currentLineNumber,
                        type: 'deleted',
                        originalLineNumber: deleted.originalLineNumber,
                        oldText: deleted.text,
                        anchorLineNumber: lastMatchedCurrentLine,
                        segmentId
                    });
                });

                pairing.unpairedAdded.forEach(index => {
                    const addedLine = addedLines[index] ?? '';
                    lineChanges.push({
                        lineNumber: currentLineNumber + index,
                        type: 'added',
                        newText: addedLine,
                        segmentId
                    });
                });

                const inlineDeleted = canSuppressBlankDeletes
                    ? pendingRemoved.filter(removed => (removed.text ?? '').trim().length !== 0)
                    : pendingRemoved;

                inlineDeleted.forEach(removed => {
                    inlineLines.push(removed.text);
                    inlineTypes.push('deleted');
                });

                addedLines.forEach(line => {
                    inlineLines.push(line ?? '');
                    inlineTypes.push('added');
                });

                pendingRemoved.length = 0;
                currentIndex += length;
                currentLineNumber += length;
                continue;
            }

            flushPendingRemoved();
            closeSegment();

            for (let i = 0; i < length; i++) {
                const newLine = currentLines[currentIndex] ?? '';
                inlineLines.push(newLine);
                inlineTypes.push('unchanged');
                lineChanges.push({
                    lineNumber: currentLineNumber,
                    type: 'unchanged',
                    originalLineNumber
                });
                originalIndex++;
                currentIndex++;
                originalLineNumber++;
                lastMatchedCurrentLine = currentLineNumber;
                currentLineNumber++;
            }
        }

        flushPendingRemoved();
        closeSegment();

        // Track metadata so final-EOL-only edits do not create phantom blocks.
        if (originalHasFinalEol !== currentHasFinalEol && lineChanges.every(change => change.type === 'unchanged')) {
            lineChanges.length = 0;
            inlineLines.length = 0;
            inlineTypes.length = 0;
            for (let i = 0; i < currentLines.length; i++) {
                inlineLines.push(currentLines[i] ?? '');
                inlineTypes.push('unchanged');
                lineChanges.push({
                    lineNumber: i + 1,
                    type: 'unchanged',
                    originalLineNumber: i + 1
                });
            }
        }

        return {
            lineChanges,
            inlineView: {
                content: inlineLines.join('\n'),
                lineTypes: inlineTypes
            }
        };
    }

    private pairLinesBySimilarity(
        deletedLines: PendingRemovedLine[],
        addedLines: string[],
        addedNormalized: string[]
    ): {
        pairedByAdded: Map<number, number>,
        unpairedDeleted: number[],
        unpairedAdded: number[]
    } {
        const pairedByAdded = new Map<number, number>();
        const usedDeleted = new Set<number>();
        const usedAdded = new Set<number>();

        // Always pair by position first (up to the minimum count).
        // This treats adjacent deleted+added as "modified" rather than separate operations,
        // which matches user expectations for edits like "# TBD" -> "# TBD123".
        const minLen = Math.min(deletedLines.length, addedLines.length);
        for (let i = 0; i < minLen; i++) {
            pairedByAdded.set(i, i);
            usedDeleted.add(i);
            usedAdded.add(i);
        }

        // If counts differ, try to pair remaining lines by similarity to keep modified hunks compact.
        const similarityThreshold = 0.3;
        const maxOffset = 5;
        for (let i = 0; i < addedLines.length; i++) {
            if (usedAdded.has(i)) {
                continue;
            }

            let bestDeleted = -1;
            let bestSimilarity = 0;

            for (let j = 0; j < deletedLines.length; j++) {
                if (usedDeleted.has(j)) {
                    continue;
                }

                if (Math.abs(j - i) > maxOffset) {
                    continue;
                }

                const similarity = this.calculatePairSimilarity(
                    deletedLines[j],
                    addedLines[i],
                    addedNormalized[i]
                );

                if (similarity > bestSimilarity) {
                    bestSimilarity = similarity;
                    bestDeleted = j;
                }
            }

            if (bestDeleted >= 0 && bestSimilarity >= similarityThreshold) {
                pairedByAdded.set(i, bestDeleted);
                usedDeleted.add(bestDeleted);
                usedAdded.add(i);
            }
        }

        // Remaining unpaired lines stay as pure deleted or pure added

        const unpairedDeleted = deletedLines
            .map((_, index) => index)
            .filter(index => !usedDeleted.has(index));

        const unpairedAdded = addedLines
            .map((_, index) => index)
            .filter(index => !usedAdded.has(index));

        return { pairedByAdded, unpairedDeleted, unpairedAdded };
    }

    private calculatePairSimilarity(
        deleted: PendingRemovedLine,
        addedLine: string,
        addedNormalized: string
    ): number {
        if (deleted.normalized.length > 0 && deleted.normalized === addedNormalized) {
            return 1;
        }

        const rawSimilarity = this.calculateSetSimilarity(deleted.text, addedLine);
        const normalizedSimilarity = this.calculateSetSimilarity(deleted.normalized, addedNormalized);

        return Math.max(rawSimilarity, normalizedSimilarity);
    }

    private calculateSetSimilarity(str1: string | undefined, str2: string | undefined): number {
        const tokens1 = this.tokenizeForSimilarity(str1);
        const tokens2 = this.tokenizeForSimilarity(str2);

        if (tokens1.length === 0 && tokens2.length === 0) {
            return 1;
        }

        const counts1 = new Map<string, number>();
        const counts2 = new Map<string, number>();
        for (const token of tokens1) {
            counts1.set(token, (counts1.get(token) ?? 0) + 1);
        }
        for (const token of tokens2) {
            counts2.set(token, (counts2.get(token) ?? 0) + 1);
        }

        let overlapCount = 0;
        for (const [token, count1] of counts1.entries()) {
            const count2 = counts2.get(token) ?? 0;
            overlapCount += Math.min(count1, count2);
        }

        const totalCount = tokens1.length + tokens2.length;
        return totalCount > 0 ? (2 * overlapCount) / totalCount : 0;
    }

    private tokenizeForSimilarity(input: string | undefined): string[] {
        const normalized = (input ?? '').trim().replace(/\s+/g, ' ');
        if (!normalized) {
            return [];
        }

        const tokens = normalized.match(/[A-Za-z0-9_]+/g);
        if (tokens && tokens.length > 0) {
            return tokens;
        }

        const compact = normalized.replace(/\s+/g, '');
        return [...compact];
    }

    private detectDominantEol(content: string): '\n' | '\r\n' | '\r' {
        const matches = content.match(/\r\n|\r|\n/g);
        if (!matches || matches.length === 0) {
            return '\n';
        }

        let lf = 0;
        let crlf = 0;
        let cr = 0;
        for (const token of matches) {
            if (token === '\r\n') {
                crlf++;
            } else if (token === '\r') {
                cr++;
            } else {
                lf++;
            }
        }

        if (crlf >= lf && crlf >= cr) {
            return '\r\n';
        }
        if (lf >= cr) {
            return '\n';
        }
        return '\r';
    }

    private normalizeEol(content: string): string {
        return content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    }

    private toTextLineModel(content: string): TextLineModel {
        const dominantEol = this.detectDominantEol(content);
        const normalized = this.normalizeEol(content);
        if (normalized.length === 0) {
            return { lines: [], hasFinalEol: false, dominantEol };
        }

        const hasFinalEol = normalized.endsWith('\n');
        const split = normalized.split('\n');
        const lines = hasFinalEol ? split.slice(0, -1) : split;
        return { lines, hasFinalEol, dominantEol };
    }

    private serializeTextModel(model: TextLineModel, preferredEol?: '\n' | '\r\n' | '\r'): string {
        const eol = preferredEol ?? model.dominantEol;
        let value = model.lines.join(eol);
        if (model.hasFinalEol) {
            value += eol;
        }
        return value;
    }

    private getOrderedOriginalLines(block: ChangeBlock): string[] {
        const byOriginalLine = new Map<number, string>();
        for (const change of block.changes) {
            if (change.originalLineNumber === undefined || change.oldText === undefined) {
                continue;
            }
            if (!byOriginalLine.has(change.originalLineNumber)) {
                byOriginalLine.set(change.originalLineNumber, change.oldText);
            }
        }

        if (byOriginalLine.size > 0) {
            return [...byOriginalLine.entries()]
                .sort((a, b) => a[0] - b[0])
                .map((entry) => entry[1]);
        }

        const fallback: string[] = [];
        for (const change of block.changes) {
            if (change.oldText !== undefined) {
                fallback.push(change.oldText);
            }
        }
        return fallback;
    }

    private blockTouchesEof(
        block: ChangeBlock,
        currentLineCount: number,
        originalLineCount: number
    ): boolean {
        const touchesCurrent = currentLineCount === 0 || block.endLine >= currentLineCount;
        const maxOriginal = block.changes
            .map(change => change.originalLineNumber ?? 0)
            .reduce((max, value) => Math.max(max, value), 0);
        const touchesOriginal = maxOriginal > 0 && maxOriginal >= originalLineCount;
        return touchesCurrent || touchesOriginal;
    }

    private getFullDocumentRange(doc: vscode.TextDocument): vscode.Range {
        if (doc.lineCount === 0) {
            return new vscode.Range(0, 0, 0, 0);
        }

        const firstLine = doc.lineAt(0);
        const lastLine = doc.lineAt(doc.lineCount - 1);
        const end = lastLine.rangeIncludingLineBreak.end;
        return new vscode.Range(firstLine.range.start, end);
    }

    /**
     * Patience Diff algorithm implementation.
     * 
     * Unlike LCS-based diff, this algorithm:
     * 1. Finds unique lines (appearing exactly once in both old and new)
     * 2. Uses unique lines as anchors
     * 3. Falls back to positional diff (not LCS) when no unique lines exist
     * 
     * This produces more intuitive diffs when similar code blocks exist nearby.
     */
    private patienceDiff(
        oldLines: string[],
        newLines: string[]
    ): Array<{ value: string[]; added?: boolean; removed?: boolean }> {
        return this.patienceDiffRecursive(oldLines, 0, oldLines.length, newLines, 0, newLines.length);
    }

    private patienceDiffRecursive(
        oldLines: string[],
        oldStart: number,
        oldEnd: number,
        newLines: string[],
        newStart: number,
        newEnd: number
    ): Array<{ value: string[]; added?: boolean; removed?: boolean }> {
        // Base cases
        if (oldStart >= oldEnd && newStart >= newEnd) {
            return [];
        }
        if (oldStart >= oldEnd) {
            // All remaining new lines are additions
            return [{ value: newLines.slice(newStart, newEnd), added: true }];
        }
        if (newStart >= newEnd) {
            // All remaining old lines are deletions
            return [{ value: oldLines.slice(oldStart, oldEnd), removed: true }];
        }

        // Find unique lines and their positions
        const oldUniques = this.findUniqueLineIndices(oldLines, oldStart, oldEnd);
        const newUniques = this.findUniqueLineIndices(newLines, newStart, newEnd);

        // Find matching unique lines (anchors)
        const anchors = this.findAnchors(oldLines, oldUniques, newLines, newUniques);

        if (anchors.length === 0) {
            // No anchors: fall back to positional diff
            return this.positionalDiff(oldLines, oldStart, oldEnd, newLines, newStart, newEnd);
        }

        // Process blocks between anchors
        const result: Array<{ value: string[]; added?: boolean; removed?: boolean }> = [];
        let prevOldIdx = oldStart;
        let prevNewIdx = newStart;

        for (const [oldIdx, newIdx] of anchors) {
            // Recursively process content before this anchor
            const beforeDiff = this.patienceDiffRecursive(
                oldLines, prevOldIdx, oldIdx,
                newLines, prevNewIdx, newIdx
            );
            result.push(...beforeDiff);

            // Add the anchor line itself (unchanged)
            result.push({ value: [oldLines[oldIdx]] });

            prevOldIdx = oldIdx + 1;
            prevNewIdx = newIdx + 1;
        }

        // Process content after the last anchor
        const afterDiff = this.patienceDiffRecursive(
            oldLines, prevOldIdx, oldEnd,
            newLines, prevNewIdx, newEnd
        );
        result.push(...afterDiff);

        return this.mergeConsecutiveChanges(result);
    }

    /**
     * Find indices of lines that appear exactly once in the given range.
     */
    private findUniqueLineIndices(
        lines: string[],
        start: number,
        end: number
    ): Map<string, number> {
        const counts = new Map<string, { count: number; index: number }>();

        for (let i = start; i < end; i++) {
            const line = lines[i];
            const existing = counts.get(line);
            if (existing) {
                existing.count++;
            } else {
                counts.set(line, { count: 1, index: i });
            }
        }

        const uniques = new Map<string, number>();
        for (const [line, { count, index }] of counts) {
            if (count === 1) {
                uniques.set(line, index);
            }
        }
        return uniques;
    }

    /**
     * Find matching unique lines between old and new, maintaining order.
     * Uses LCS on the unique lines only to find the longest matching sequence.
     */
    private findAnchors(
        oldLines: string[],
        oldUniques: Map<string, number>,
        newLines: string[],
        newUniques: Map<string, number>
    ): Array<[number, number]> {
        // Find common unique lines
        const commonUniques: Array<{ line: string; oldIdx: number; newIdx: number }> = [];

        for (const [line, oldIdx] of oldUniques) {
            const newIdx = newUniques.get(line);
            if (newIdx !== undefined) {
                commonUniques.push({ line, oldIdx, newIdx });
            }
        }

        if (commonUniques.length === 0) {
            return [];
        }

        // Sort by position in old file
        commonUniques.sort((a, b) => a.oldIdx - b.oldIdx);

        // Find LCS by new index (patience sorting)
        // This ensures we get the longest sequence of anchors that maintains order in both files
        const lcs = this.longestIncreasingSubsequence(
            commonUniques.map(u => u.newIdx)
        );

        return lcs.map(i => [commonUniques[i].oldIdx, commonUniques[i].newIdx] as [number, number]);
    }

    /**
     * Find the longest increasing subsequence indices.
     * Used to find the best anchor chain that maintains order.
     */
    private longestIncreasingSubsequence(nums: number[]): number[] {
        if (nums.length === 0) {
            return [];
        }

        const n = nums.length;
        const dp: number[] = new Array(n).fill(1);
        const parent: number[] = new Array(n).fill(-1);

        for (let i = 1; i < n; i++) {
            for (let j = 0; j < i; j++) {
                if (nums[j] < nums[i] && dp[j] + 1 > dp[i]) {
                    dp[i] = dp[j] + 1;
                    parent[i] = j;
                }
            }
        }

        // Find the index with maximum length
        let maxLen = 0;
        let maxIdx = 0;
        for (let i = 0; i < n; i++) {
            if (dp[i] > maxLen) {
                maxLen = dp[i];
                maxIdx = i;
            }
        }

        // Reconstruct the sequence
        const result: number[] = [];
        let idx = maxIdx;
        while (idx !== -1) {
            result.push(idx);
            idx = parent[idx];
        }
        result.reverse();

        return result;
    }

    /**
     * Positional diff: matches lines by position, not by content similarity.
     * This is the key difference from LCS - it prevents cross-matching similar lines
     * from different code blocks.
     * 
     * When block sizes differ, we first check if the content aligns at the start
     * or end (indicating simple deletion), before falling back to pure removed+added.
     */
    private positionalDiff(
        oldLines: string[],
        oldStart: number,
        oldEnd: number,
        newLines: string[],
        newStart: number,
        newEnd: number
    ): Array<{ value: string[]; added?: boolean; removed?: boolean }> {
        const oldLen = oldEnd - oldStart;
        const newLen = newEnd - newStart;
        const result: Array<{ value: string[]; added?: boolean; removed?: boolean }> = [];

        // If one side is empty, return pure add or remove
        if (oldLen === 0 && newLen > 0) {
            return [{ value: newLines.slice(newStart, newEnd), added: true }];
        }
        if (newLen === 0 && oldLen > 0) {
            return [{ value: oldLines.slice(oldStart, oldEnd), removed: true }];
        }

        // Check if this is a deletion at the START (old ends match new)
        // i.e., new content is a suffix of old content
        if (oldLen > newLen) {
            const diff = oldLen - newLen;
            let suffixMatch = true;
            for (let i = 0; i < newLen; i++) {
                if (oldLines[oldStart + diff + i] !== newLines[newStart + i]) {
                    suffixMatch = false;
                    break;
                }
            }
            if (suffixMatch) {
                // Lines at start were deleted, rest unchanged
                result.push({ value: oldLines.slice(oldStart, oldStart + diff), removed: true });
                result.push({ value: oldLines.slice(oldStart + diff, oldEnd) });
                return result;
            }
        }

        // Check if this is a deletion at the END (old starts match new)
        // i.e., new content is a prefix of old content
        if (oldLen > newLen) {
            const diff = oldLen - newLen;
            let prefixMatch = true;
            for (let i = 0; i < newLen; i++) {
                if (oldLines[oldStart + i] !== newLines[newStart + i]) {
                    prefixMatch = false;
                    break;
                }
            }
            if (prefixMatch) {
                // Lines at end were deleted, start unchanged
                result.push({ value: oldLines.slice(oldStart, oldStart + newLen) });
                result.push({ value: oldLines.slice(oldStart + newLen, oldEnd), removed: true });
                return result;
            }
        }

        // Check if this is an addition at the START (new ends match old)
        if (newLen > oldLen) {
            const diff = newLen - oldLen;
            let suffixMatch = true;
            for (let i = 0; i < oldLen; i++) {
                if (newLines[newStart + diff + i] !== oldLines[oldStart + i]) {
                    suffixMatch = false;
                    break;
                }
            }
            if (suffixMatch) {
                result.push({ value: newLines.slice(newStart, newStart + diff), added: true });
                result.push({ value: newLines.slice(newStart + diff, newEnd) });
                return result;
            }
        }

        // Check if this is an addition at the END (new starts match old)
        if (newLen > oldLen) {
            const diff = newLen - oldLen;
            let prefixMatch = true;
            for (let i = 0; i < oldLen; i++) {
                if (newLines[newStart + i] !== oldLines[oldStart + i]) {
                    prefixMatch = false;
                    break;
                }
            }
            if (prefixMatch) {
                result.push({ value: newLines.slice(newStart, newStart + oldLen) });
                result.push({ value: newLines.slice(newStart + oldLen, newEnd), added: true });
                return result;
            }
        }

        // No simple prefix/suffix match - fall back to finding leading/trailing unchanged
        const minLen = Math.min(oldLen, newLen);

        let leadingUnchanged = 0;
        while (leadingUnchanged < minLen &&
            oldLines[oldStart + leadingUnchanged] === newLines[newStart + leadingUnchanged]) {
            leadingUnchanged++;
        }

        if (leadingUnchanged > 0) {
            result.push({ value: oldLines.slice(oldStart, oldStart + leadingUnchanged) });
        }

        let trailingUnchanged = 0;
        while (trailingUnchanged < minLen - leadingUnchanged &&
            oldLines[oldEnd - 1 - trailingUnchanged] === newLines[newEnd - 1 - trailingUnchanged]) {
            trailingUnchanged++;
        }

        const oldMiddleStart = oldStart + leadingUnchanged;
        const oldMiddleEnd = oldEnd - trailingUnchanged;
        const newMiddleStart = newStart + leadingUnchanged;
        const newMiddleEnd = newEnd - trailingUnchanged;

        if (oldMiddleStart < oldMiddleEnd) {
            result.push({ value: oldLines.slice(oldMiddleStart, oldMiddleEnd), removed: true });
        }
        if (newMiddleStart < newMiddleEnd) {
            result.push({ value: newLines.slice(newMiddleStart, newMiddleEnd), added: true });
        }

        if (trailingUnchanged > 0) {
            result.push({ value: oldLines.slice(oldEnd - trailingUnchanged, oldEnd) });
        }

        return result;
    }

    /**
     * Merge consecutive changes of the same type for cleaner output.
     */
    private mergeConsecutiveChanges(
        changes: Array<{ value: string[]; added?: boolean; removed?: boolean }>
    ): Array<{ value: string[]; added?: boolean; removed?: boolean }> {
        if (changes.length === 0) {
            return [];
        }

        const result: Array<{ value: string[]; added?: boolean; removed?: boolean }> = [];

        for (const change of changes) {
            if (change.value.length === 0) {
                continue;
            }

            const last = result[result.length - 1];
            if (last &&
                last.added === change.added &&
                last.removed === change.removed) {
                last.value.push(...change.value);
            } else {
                result.push({ ...change, value: [...change.value] });
            }
        }

        return result;
    }

    private normalizeLineForMatch(input: string | undefined): string {
        let value = (input ?? '').trim();

        value = value.replace(/^\/\/\s?/, '');
        value = value.replace(/^#\s?/, '');
        value = value.replace(/^--\s?/, '');
        value = value.replace(/^\/\*\s?/, '');
        value = value.replace(/\*\/\s?$/, '');
        value = value.replace(/\s+/g, ' ');

        return value.trim();
    }

    private setTrackedChange(filePath: string, diff: FileDiff): void {
        this.trackedChanges.set(filePath, diff);
        this.markTrackedChangesDirty();
    }

    private deleteTrackedChange(filePath: string): void {
        if (this.trackedChanges.delete(filePath)) {
            this.markTrackedChangesDirty();
        }
    }

    private clearTrackedChanges(): void {
        if (this.trackedChanges.size === 0) {
            return;
        }
        this.trackedChanges.clear();
        this.markTrackedChangesDirty();
    }

    private markTrackedChangesDirty(): void {
        this.trackedChangesVersion++;
    }

    private bumpLineChangesVersion(filePath: string): number {
        const current = this.lineChangesVersionByFile.get(filePath) ?? 0;
        const next = current + 1;
        this.lineChangesVersionByFile.set(filePath, next);
        return next;
    }

    private invalidateChangeBlocksCache(filePath: string): void {
        this.changeBlocksCache.delete(filePath);
    }

    private resetChangeBlocksCaches(): void {
        this.changeBlocksCache.clear();
        this.lineChangesVersionByFile.clear();
    }

    private markLineChangesUpdated(filePath: string): void {
        this.bumpLineChangesVersion(filePath);
        this.invalidateChangeBlocksCache(filePath);
    }

    private emitTrackChangesEvent(event: Partial<TrackChangesEvent>): void {
        const normalizeFiles = (files: string[] | undefined): string[] => {
            if (!files || files.length === 0) {
                return [];
            }
            return [...new Set(files)];
        };

        this._onDidTrackChanges.fire({
            changedFiles: normalizeFiles(event.changedFiles),
            removedFiles: normalizeFiles(event.removedFiles),
            fullRefresh: event.fullRefresh === true,
            baselineChanged: event.baselineChanged === true
        });
    }

    private setIgnoreResultCache(cacheKey: string, ignored: boolean): void {
        this.ignoreResultCache.set(cacheKey, ignored);
        if (this.ignoreResultCache.size <= this.ignoreResultCacheMaxEntries) {
            return;
        }

        const oldestKey = this.ignoreResultCache.keys().next().value as string | undefined;
        if (oldestKey !== undefined) {
            this.ignoreResultCache.delete(oldestKey);
        }
    }

    public async dispose(extensionHostShutdown = false): Promise<void> {
        if (this.savedSessionRetryTask) { await this.savedSessionRetryTask; }
        if (this.archiveRestoreTask) {
            this.archiveRestoreStopRequested = true;
            await this.archiveRestoreTask;
        }
        this.advanceEpoch();
        this.disposed = true;
        this._onDidChangeLifecycleState.fire();
        this.creationTempExpiryTimers.forEach(timer => clearTimeout(timer));
        this.creationTempExpiryTimers.clear();
        this.creationTempRoots.clear();
        await this.flushPendingPersistence(extensionHostShutdown);
        this.clearExternalChangeTimers();
        this.clearDocumentChangeTimers();
        this.clearWatcherSuppressionTimers();
        this.clearAutomationSessions();
        this.disposeFileWatchers();
        this.importedDirectoryWatchers.clear();
        this.supplementalDirectoryWatchers.clear();
        this.supplementalCoverageRoots.clear();
        this.importedCoverageObligations.clear();
        this.disposables.forEach(d => d.dispose());
        this._onDidChangeRecordingState.dispose();
        this._onDidTrackChanges.dispose();
        this._onDidChangeBaselineState.dispose();
        this._onDidChangeLifecycleState.dispose();
        this.undoKeepChanged.dispose();
    }
}
