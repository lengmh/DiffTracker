import * as path from 'path';
import type { GitContextSnapshot } from './gitContext';
import { EffectiveMonitoringScope, parseEffectiveMonitoringScope } from './monitoringScope';

export interface PersistedFileState {
    exists: boolean;
    content: string;
    mode?: number;
}

export interface PersistedRevertItem {
    filePath: string;
    baselineRevision: string;
    before: PersistedFileState;
    after: PersistedFileState;
    saveMode: 'disk' | 'buffer';
}

export interface PersistedRevertRecord {
    id: string;
    createdAt: string;
    items: PersistedRevertItem[];
}

export interface LargeFileObservation { exists: boolean; size?: number; }
export interface LargeFileReminderState {
    observed: LargeFileObservation;
    acknowledged: LargeFileObservation;
    retainedReview: boolean;
}

export interface OpaqueBaselineState {
    reason: string;
    size: number;
    mtime: number;
    fingerprint?: string;
}

export interface CoverageGapEvidence {
    targetKind: 'file' | 'subtree';
    reasonCode: string;
    reason: string;
    scopeOperationRevision?: string;
}

export interface CoverageGapRecord {
    file?: CoverageGapEvidence;
    subtree?: CoverageGapEvidence;
    /** Before-image provenance for this baseline, independent of watcher health. */
    unprovenDirectoryObservation?: true;
}

export interface PersistedCoverageGapRecord extends CoverageGapRecord {
    /** Durable ownership obligation, independent of control/health diagnostics. */
    importedCoverageRequired?: true;
}

export type ReviewKind = 'text' | 'opaque' | 'unknown';

/** Evidence shared by an active review and its frozen representation at Stop. */
export interface ReviewDetails {
    largeFileReminder?: { pending: boolean; retainedReview: boolean; currentExists: boolean; currentSize?: number };
    sourceNote?: string;
    filePath: string;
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
}

export interface StoppedReviewSnapshot extends ReviewDetails {
    timestamp: number;
}

export interface PersistedTrackerState {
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

export const DEFERRED_RECHECK_REASON = 'The bounded Recheck replay left a deferred observation; original before-images are preserved and this target remains unverified.';
export const DIRECTORY_PUBLICATION_REASON = 'Directory publication was interrupted; before-images for unobserved descendants remain unknown. Recheck observation coverage.';
export const IMPORTED_COVERAGE_RESTART_CODE = 'imported-coverage-restart-required';
export const IMPORTED_COVERAGE_RESTART_REASON =
    'Imported-directory observation must be independently restored and reconciled before this subtree is trusted.';

export function sameLargeObservation(left: LargeFileObservation, right: LargeFileObservation): boolean {
    return left.exists === right.exists && left.size === right.size;
}

export function isStableUnsupportedBaselineReason(reason: string): boolean {
    return reason === 'File exceeds the 5 MiB limit' ||
        reason === 'UTF-8 BOM files require encoding preservation and are read-only in this version' ||
        reason === 'Binary content is unsupported' ||
        reason === 'Unsupported text encoding (expected UTF-8)';
}

function legacyUnprovenDirectoryObservation(record: CoverageGapRecord): boolean {
    if (record.file?.reasonCode === 'coverage-recheck-incomplete' && record.file.reason === DEFERRED_RECHECK_REASON) {
        return true;
    }
    const evidence = record.subtree;
    return !!evidence && (evidence.reasonCode.startsWith('supplemental-watcher-') ||
        evidence.reasonCode === 'directory-runtime-coverage-gap' || evidence.reasonCode === 'directory-scan-coverage-gap' ||
        evidence.reason === DEFERRED_RECHECK_REASON || evidence.reason.startsWith(DIRECTORY_PUBLICATION_REASON) ||
        (evidence.reasonCode === IMPORTED_COVERAGE_RESTART_CODE && evidence.reason !== IMPORTED_COVERAGE_RESTART_REASON));
}

interface SessionParseContext {
    maxPersistedSnapshots: number;
    maxRevertHistory: number;
    getWorkspaceRoots(): string[];
    createLegacyEffectiveScopeForRoots(roots: readonly string[]): EffectiveMonitoringScope;
}

// Only V1 needs live workspace roots. Resolve legacy scope lazily so that
// decoding a saved V4/V5 scope never consults today's filesystem policy.
export function parseSessionState(raw: unknown, context: SessionParseContext): PersistedTrackerState | undefined {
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
    if (candidate.fileSnapshots.length > context.maxPersistedSnapshots) { return undefined; }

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
        ? context.getWorkspaceRoots()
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
    if (!Array.isArray(rawUnresolved) || rawUnresolved.length > context.maxPersistedSnapshots) { return undefined; }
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
    if (!Array.isArray(rawOpaque) || rawOpaque.length > context.maxPersistedSnapshots) { return undefined; }
    const opaqueBaselineFiles: Array<[string, OpaqueBaselineState]> = [];
    const opaquePaths = new Set<string>();
    for (const entry of rawOpaque) {
        if (!Array.isArray(entry) || entry.length !== 2 || !entry[1] || typeof entry[1] !== 'object') { return undefined; }
        const [filePath, rawState] = entry;
        const value = rawState as Partial<OpaqueBaselineState>;
        if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !isWithinRoot(filePath) ||
            snapshotPaths.has(filePath) || unresolvedPaths.has(filePath) || opaquePaths.has(filePath) ||
            typeof value.reason !== 'string' || !isStableUnsupportedBaselineReason(value.reason) ||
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
    if (!Array.isArray(rawReminders) || rawReminders.length > context.maxPersistedSnapshots) { return undefined; }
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
    const revertHistory = parseRevertHistory(rawHistory, snapshotPaths, context.maxRevertHistory);
    if (!revertHistory) { return undefined; }

    const gitContexts = parseGitContexts(candidate.version === 1 ? [] : (candidate.gitContexts ?? []), normalizedRoots);
    if (!gitContexts) { return undefined; }

    const effectiveMonitoringScope = (candidate.version === 4 || candidate.version === 5)
        ? parseEffectiveMonitoringScope(candidate.effectiveMonitoringScope)
        : context.createLegacyEffectiveScopeForRoots(normalizedRoots);
    if (!effectiveMonitoringScope) { return undefined; }

    const parsePathList = (rawList: unknown): string[] | undefined => {
        if (!Array.isArray(rawList) || rawList.length > context.maxPersistedSnapshots) { return undefined; }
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
        rawLegacyWatchExcludeByRoot.length > context.maxPersistedSnapshots) {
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
            rawPatterns.length > context.maxPersistedSnapshots) {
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
    if (!Array.isArray(rawCoverageGaps) || rawCoverageGaps.length > context.maxPersistedSnapshots) { return undefined; }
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
        if(unprovenDirectoryObservation || legacyUnprovenDirectoryObservation(record)){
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
                review.largeFileReminder.pending !== !sameLargeObservation(reminder.observed, reminder.acknowledged) ||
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

function parseGitContexts(raw: unknown, workspaceRoots: string[]): GitContextSnapshot[] | undefined {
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

function parseRevertHistory(raw: unknown, snapshotPaths: Set<string>, maxRevertHistory: number): PersistedRevertRecord[] | undefined {
    if (!Array.isArray(raw) || raw.length > maxRevertHistory) { return undefined; }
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
