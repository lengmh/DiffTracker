import { createHash } from 'crypto';
import { fileURLToPath } from 'url';
import * as path from 'path';
import * as fs from 'fs';
import ignore from 'ignore';
import { isManagedProject } from './agentIntegration';
import {
    asciiCaseFold,
    createPathIdentityRuntimeContext,
    detectLocalPathCaseSensitivity,
    PathIdentityRuntimeContext,
    PathIdentityWorkBudget,
    RelativePathIdentity,
    sameExistingDirectoryEntry,
    resolveRelativePathIdentity
} from './utils/pathIdentity';

export type MonitoringScopeMode = 'rules' | 'wholeWorkspace';
export type MonitoringRuleScope = 'all' | 'folder';

export interface WorkspaceRootIdentity {
    name: string;
    uri: string;
    caseSensitive?: boolean;
}

export interface CanonicalWorkspaceRootIdentity extends WorkspaceRootIdentity {
    caseSensitive: boolean;
}

export interface MonitoringIncludeRule {
    scope: MonitoringRuleScope;
    folder?: string;
    path: string;
}

export interface MonitoringExcludeRule {
    scope: MonitoringRuleScope;
    folder?: string;
    pattern: string;
}

export interface MonitoringScopeRequest {
    mode: MonitoringScopeMode;
    includes: MonitoringIncludeRule[];
    excludes: MonitoringExcludeRule[];
}

export interface CanonicalMonitoringScope extends MonitoringScopeRequest {
    roots: CanonicalWorkspaceRootIdentity[];
    scopeRevision: string;
}

export interface ScopeValidationError {
    field: 'mode' | 'roots' | 'include' | 'exclude';
    index?: number;
    message: string;
}

export interface ScopeValidationResult {
    ok: boolean;
    scope?: CanonicalMonitoringScope;
    errors: ScopeValidationError[];
    warnings: string[];
}

export interface ScopeExpansionResult {
    expands: boolean;
    reasons: string[];
}

export interface ScopeConsentRecord {
    model: 1;
    scopeRevision: string;
    roots: CanonicalWorkspaceRootIdentity[];
}

export interface ScopeMigrationRecord {
    model: 2;
    roots: CanonicalWorkspaceRootIdentity[];
    approvedLegacySourceFingerprint: string;
    currentLegacySourceFingerprint: string;
    targetScopeRevision: string;
    decision: 'automatic' | 'manual';
}

export interface LegacyRuleMigrationPreview {
    excludes: MonitoringExcludeRule[];
    includes: MonitoringIncludeRule[];
    manual: string[];
    ignoredNoops: string[];
}

export interface ConfiguredScopeDecision {
    monitored: boolean;
    source: 'identityUnknown' | 'hardBoundary' | 'explicitExclude' | 'explicitInclude' | 'wholeWorkspace' | 'ordinaryPolicy';
}

export interface LegacyEffectiveMonitoringScope {
    kind: 'legacyV3';
    roots: CanonicalWorkspaceRootIdentity[];
    legacyWatchExclude: string[];
    scopeRevision: string;
}

export interface ConfiguredEffectiveMonitoringScope extends CanonicalMonitoringScope {
    kind: 'configured';
}

export type EffectiveMonitoringScope = LegacyEffectiveMonitoringScope | ConfiguredEffectiveMonitoringScope;

const SCOPE_REVISION_MODEL = 1;

function stableHash(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function canonicalEvidenceValue(value: unknown): unknown {
    if (value === undefined) { return { __type: 'undefined' }; }
    if (value === null || typeof value === 'string' || typeof value === 'boolean') { return value; }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : { __type: 'number', value: String(value) };
    }
    if (Array.isArray(value)) { return value.map(canonicalEvidenceValue); }
    if (typeof value === 'object') {
        const source = value as Record<string, unknown>;
        const result: Record<string, unknown> = {};
        for (const key of Object.keys(source).sort(compareText)) {
            result[key] = canonicalEvidenceValue(source[key]);
        }
        return result;
    }
    return { __type: typeof value, value: String(value) };
}

export function createLegacySourceFingerprint(source: unknown): string {
    return createHash('sha256')
        .update(JSON.stringify({ model: 1, source: canonicalEvidenceValue(source) }))
        .digest('hex');
}

function compareText(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeRoots(
    roots: readonly WorkspaceRootIdentity[],
    errors: ScopeValidationError[]
): CanonicalWorkspaceRootIdentity[] {
    const seenUris = new Set<string>();
    const normalized: CanonicalWorkspaceRootIdentity[] = [];
    for (const root of roots) {
        if (!root || typeof root.name !== 'string' || root.name.length === 0 ||
            typeof root.uri !== 'string' || root.uri.length === 0 ||
            typeof root.caseSensitive !== 'boolean') {
            errors.push({ field: 'roots', message: 'Workspace roots require non-empty name/URI values and explicit case-sensitivity identity.' });
            continue;
        }
        if (seenUris.has(root.uri)) {
            errors.push({ field: 'roots', message: `Duplicate workspace root URI: ${root.uri}` });
            continue;
        }
        seenUris.add(root.uri);
        normalized.push({ name: root.name, uri: root.uri, caseSensitive: root.caseSensitive });
    }
    return normalized.sort((a, b) => compareText(a.uri, b.uri) || compareText(a.name, b.name));
}

function rootNameCounts(roots: readonly WorkspaceRootIdentity[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const root of roots) {
        counts.set(root.name, (counts.get(root.name) ?? 0) + 1);
    }
    return counts;
}

function validateRuleTarget(
    rule: { scope?: unknown; folder?: unknown },
    roots: readonly WorkspaceRootIdentity[],
    field: 'include' | 'exclude',
    index: number,
    errors: ScopeValidationError[]
): { scope: MonitoringRuleScope; folder?: string } | undefined {
    if (rule.scope !== 'all' && rule.scope !== 'folder') {
        errors.push({ field, index, message: 'Rule scope must be "all" or "folder".' });
        return undefined;
    }
    if (rule.scope === 'all') {
        if (rule.folder !== undefined && rule.folder !== '') {
            errors.push({ field, index, message: 'All-workspace rules must not name a folder.' });
            return undefined;
        }
        return { scope: 'all' };
    }
    if (typeof rule.folder !== 'string' || rule.folder.length === 0) {
        errors.push({ field, index, message: 'Folder-scoped rules require a workspace folder name.' });
        return undefined;
    }
    const count = rootNameCounts(roots).get(rule.folder) ?? 0;
    if (count !== 1) {
        errors.push({
            field,
            index,
            message: count === 0
                ? `Workspace folder "${rule.folder}" does not exist.`
                : `Workspace folder name "${rule.folder}" is ambiguous.`
        });
        return undefined;
    }
    return { scope: 'folder', folder: rule.folder };
}

function hasEnvironmentExpansion(value: string): boolean {
    return /\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|%[^%]+%/.test(value);
}

function hasUnsupportedGlobStructure(value: string): boolean {
    let stars = 0;
    for (let index = 0; index < value.length; index++) {
        const character = value[index];
        if (character === '\\' && index + 1 < value.length) {
            index++;
            stars = 0;
            continue;
        }
        if (character === '*') {
            stars++;
            if (stars >= 3) { return true; }
        } else {
            stars = 0;
        }
    }

    const body = value.replace(/^\//, '').replace(/\/$/, '');
    const components = body.split('/');
    return components.some((component, index) =>
        component === '**' && components[index + 1] === '**'
    );
}

export function canonicalizeIncludePath(value: unknown, platform: NodeJS.Platform = process.platform): string | undefined {
    if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) { return undefined; }
    if (value === '.' || value.startsWith('./') || value.startsWith('/') || value.startsWith('//') ||
        /^[A-Za-z]:/.test(value) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) ||
        value === '~' || value.startsWith('~/') || hasEnvironmentExpansion(value)) {
        return undefined;
    }
    if (platform === 'win32' && value.includes('\\')) { return undefined; }
    const parts = value.split('/');
    if (parts.some(part => part.length === 0 || part === '.' || part === '..')) { return undefined; }
    return parts.join('/');
}

function canonicalizeExcludePatternStructure(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || value.startsWith('!')) {
        return undefined;
    }
    if (value.startsWith('//') || /^[A-Za-z]:/.test(value) ||
        /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) || hasEnvironmentExpansion(value)) {
        return undefined;
    }

    // A single leading slash is meaningful to ignore() as a root anchor and a
    // single trailing slash is meaningful as a directory-only rule. Structural
    // persisted-state parsing preserves the serialized pattern exactly; current
    // supported-grammar checks happen only for live requests/restoration.
    const body = value.startsWith('/') ? value.slice(1) : value;
    if (body.length === 0) { return undefined; }
    const segmentsBody = body.endsWith('/') ? body.slice(0, -1) : body;
    if (segmentsBody.length === 0) { return undefined; }
    const parts = segmentsBody.split('/');
    if (parts.some(part => part.length === 0 || part === '.' || part === '..')) {
        return undefined;
    }
    return value;
}

export function canonicalizeExcludePattern(value: unknown, _platform: NodeJS.Platform = process.platform): string | undefined {
    const structural = canonicalizeExcludePatternStructure(value);
    if (structural === undefined) { return undefined; }
    // Structured S3 excludes deliberately do not expose backslash-escape
    // semantics. Segment splitting plus directory-only handling cannot safely
    // reproduce the full ignore parser for escaped metacharacters.
    if (structural.includes('\\') || hasUnsupportedGlobStructure(structural)) {
        return undefined;
    }
    return structural;
}

function canonicalRuleKey(rule: MonitoringIncludeRule | MonitoringExcludeRule): string {
    const target = rule.scope === 'folder' ? `folder:${rule.folder}` : 'all';
    const value = 'path' in rule ? rule.path : rule.pattern;
    return `${target}\0${value}`;
}

function dedupeAndSort<T extends MonitoringIncludeRule | MonitoringExcludeRule>(
    rules: T[],
    warnings: string[],
    label: string
): T[] {
    const byKey = new Map<string, T>();
    for (const rule of rules) {
        const key = canonicalRuleKey(rule);
        if (byKey.has(key)) {
            warnings.push(`Duplicate ${label} rule ignored for scope identity: ${'path' in rule ? rule.path : rule.pattern}`);
        } else {
            byKey.set(key, rule);
        }
    }
    return [...byKey.values()].sort((a, b) => compareText(canonicalRuleKey(a), canonicalRuleKey(b)));
}

function canonicalizeScopeRequest(
    request: unknown,
    rootsInput: readonly WorkspaceRootIdentity[],
    platform: NodeJS.Platform,
    validateLiveHardBoundaries: boolean,
    persistedStructureOnly = false
): ScopeValidationResult {
    const errors: ScopeValidationError[] = [];
    const warnings: string[] = [];
    const roots = normalizeRoots(rootsInput, errors);
    if (!request || typeof request !== 'object') {
        return { ok: false, errors: [{ field: 'mode', message: 'Monitoring scope request must be an object.' }, ...errors], warnings };
    }
    const raw = request as { mode?: unknown; includes?: unknown; excludes?: unknown };
    if (raw.mode !== 'rules' && raw.mode !== 'wholeWorkspace') {
        errors.push({ field: 'mode', message: 'Monitoring scope mode must be "rules" or "wholeWorkspace".' });
    }
    if (!Array.isArray(raw.includes)) {
        errors.push({ field: 'include', message: 'Monitoring includes must be an array.' });
    }
    if (!Array.isArray(raw.excludes)) {
        errors.push({ field: 'exclude', message: 'Monitoring excludes must be an array.' });
    }

    const includes: MonitoringIncludeRule[] = [];
    if (Array.isArray(raw.includes)) {
        raw.includes.forEach((entry, index) => {
            if (!entry || typeof entry !== 'object') {
                errors.push({ field: 'include', index, message: 'Include rule must be an object.' });
                return;
            }
            const value = entry as { scope?: unknown; folder?: unknown; path?: unknown };
            const target = validateRuleTarget(value, roots, 'include', index, errors);
            const includePath = persistedStructureOnly
                ? (() => {
                    if (typeof value.path !== 'string' || value.path.length === 0 || value.path.includes('\0')) { return undefined; }
                    if (value.path === '.' || value.path.startsWith('./') || value.path.startsWith('/') || value.path.startsWith('//') ||
                        /^[A-Za-z]:/.test(value.path) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value.path) ||
                        value.path === '~' || value.path.startsWith('~/') || hasEnvironmentExpansion(value.path)) {
                        return undefined;
                    }
                    const parts = value.path.split('/');
                    if (parts.some(part => part.length === 0 || part === '.' || part === '..')) { return undefined; }
                    return parts.join('/');
                })()
                : canonicalizeIncludePath(value.path, platform);
            if (!includePath) {
                errors.push({ field: 'include', index, message: 'Include path must be a non-root workspace-relative literal path using "/" separators.' });
            }
            const targetRoots = target
                ? target.scope === 'all'
                    ? roots
                    : roots.filter(root => root.name === target.folder)
                : [];
            const hardBoundary = validateLiveHardBoundaries && !!includePath && targetRoots.some(root =>
                isInOuterCommentStorage(localRootPath(root), includePath, roots) ||
                isHardUnmonitorableRelativePath(includePath, root)
            );
            if (hardBoundary) {
                errors.push({ field: 'include', index, message: 'Include path targets a DiffTracker hard monitoring boundary.' });
            }
            if (target && includePath && !hardBoundary) {
                includes.push({ ...target, path: includePath });
            }
        });
    }

    const excludes: MonitoringExcludeRule[] = [];
    if (Array.isArray(raw.excludes)) {
        raw.excludes.forEach((entry, index) => {
            if (!entry || typeof entry !== 'object') {
                errors.push({ field: 'exclude', index, message: 'Exclude rule must be an object.' });
                return;
            }
            const value = entry as { scope?: unknown; folder?: unknown; pattern?: unknown };
            const target = validateRuleTarget(value, roots, 'exclude', index, errors);
            const pattern = persistedStructureOnly
                ? canonicalizeExcludePatternStructure(value.pattern)
                : canonicalizeExcludePattern(value.pattern, platform);
            if (pattern === undefined) {
                errors.push({ field: 'exclude', index, message: 'Exclude pattern must be non-empty, workspace-relative, must not use "!" negation or backslash escapes, and must not contain unsupported triple-star runs or consecutive "**" components.' });
            }
            if (target && pattern !== undefined) {
                excludes.push({ ...target, pattern });
            }
        });
    }

    if (errors.length > 0 || (raw.mode !== 'rules' && raw.mode !== 'wholeWorkspace')) {
        return { ok: false, errors, warnings };
    }

    const canonicalIncludes = dedupeAndSort(includes, warnings, 'include');
    const canonicalExcludes = dedupeAndSort(excludes, warnings, 'exclude');
    const identity = {
        model: SCOPE_REVISION_MODEL,
        mode: raw.mode,
        roots,
        includes: canonicalIncludes,
        excludes: canonicalExcludes
    };
    return {
        ok: true,
        errors,
        warnings,
        scope: {
            mode: raw.mode,
            roots,
            includes: canonicalIncludes,
            excludes: canonicalExcludes,
            scopeRevision: stableHash(identity)
        }
    };
}

export function validateAndCanonicalizeScope(
    request: unknown,
    rootsInput: readonly WorkspaceRootIdentity[],
    platform: NodeJS.Platform = process.platform
): ScopeValidationResult {
    return canonicalizeScopeRequest(request, rootsInput, platform, true);
}

function canonicalizePersistedScope(
    request: unknown,
    rootsInput: readonly WorkspaceRootIdentity[],
    platform: NodeJS.Platform = process.platform
): ScopeValidationResult {
    // Persisted state validation must be deterministic from serialized bytes.
    // Current path existence/case identity is reconciled later during restore.
    return canonicalizeScopeRequest(request, rootsInput, platform, false, true);
}

function sameRule(left: MonitoringExcludeRule, right: MonitoringExcludeRule): boolean {
    return canonicalRuleKey(left) === canonicalRuleKey(right);
}

function includeRulesCollectivelyCover(
    effectiveRules: readonly MonitoringIncludeRule[],
    requested: MonitoringIncludeRule,
    roots: readonly CanonicalWorkspaceRootIdentity[]
): boolean {
    const affectedRoots = roots.filter(root => ruleAppliesToRoot(requested, root.name));
    return affectedRoots.length > 0 && affectedRoots.every(root =>
        effectiveRules.some(existing =>
            ruleAppliesToRoot(existing, root.name) &&
            includeCoversRelativePath(existing.path, requested.path, false, root)
        )
    );
}

export function createScopeConsentRecord(scope: CanonicalMonitoringScope): ScopeConsentRecord {
    return {
        model: 1,
        scopeRevision: scope.scopeRevision,
        roots: scope.roots.map(root => ({ ...root }))
    };
}

export function scopeConsentMatches(raw: unknown, scope: CanonicalMonitoringScope): boolean {
    if (!raw || typeof raw !== 'object') { return false; }
    const value = raw as Partial<ScopeConsentRecord>;
    if (value.model !== 1 || value.scopeRevision !== scope.scopeRevision || !Array.isArray(value.roots)) { return false; }
    if (value.roots.length !== scope.roots.length) { return false; }
    const key = (root: CanonicalWorkspaceRootIdentity) =>
        `${root.name}\0${root.uri}\0${root.caseSensitive ? 'cs' : 'ci'}`;
    const left = value.roots
        .filter((root): root is CanonicalWorkspaceRootIdentity => !!root && typeof root.name === 'string' &&
            typeof root.uri === 'string' && typeof root.caseSensitive === 'boolean')
        .map(key).sort(compareText);
    const right = scope.roots.map(key).sort(compareText);
    return left.length === value.roots.length && left.every((item, index) => item === right[index]);
}

function ruleAppliesToRoot(rule: { scope: MonitoringRuleScope; folder?: string }, rootName: string): boolean {
    return rule.scope === 'all' || (rule.scope === 'folder' && rule.folder === rootName);
}

function localRootPath(root: WorkspaceRootIdentity): string | undefined {
    try {
        const url = new URL(root.uri);
        return url.protocol === 'file:' ? fileURLToPath(url) : undefined;
    } catch {
        return undefined;
    }
}

function normalizeRelativeParts(value: string): string[] {
    return value.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '')
        .split('/').filter(Boolean);
}

function runtimeBoundedExistingIdentity(
    value: RelativePathIdentity | undefined,
    componentCount: number
): boolean {
    return value?.runtimeFallbackExhausted === true &&
        value.lookupVerifiedPrefixLength >= componentCount;
}

function identityUnavailableForSafety(
    value: RelativePathIdentity | undefined,
    componentCount: number
): boolean {
    return !!value?.unavailable && !runtimeBoundedExistingIdentity(value, componentCount);
}

/**
 * Compare two same-depth literal relative paths without treating root case
 * semantics as proof for descendant directories. Normal physical identity wins.
 * If runtime spelling recovery hit its bounded cap, only an existing lookup plus
 * a filesystem-proven insensitive parent may bridge an ASCII-case difference.
 */
function sameRelativeFilesystemIdentity(
    root: WorkspaceRootIdentity,
    leftValue: string,
    rightValue: string,
    workBudget?: PathIdentityWorkBudget,
    runtimeContext?: PathIdentityRuntimeContext
): boolean {
    const leftRequested = normalizeRelativeParts(leftValue);
    const rightRequested = normalizeRelativeParts(rightValue);
    if (leftRequested.length !== rightRequested.length) { return false; }
    if (leftRequested.every((part, index) => part === rightRequested[index])) { return true; }

    const rootPath = localRootPath(root);
    if (!rootPath || typeof root.caseSensitive !== 'boolean') { return false; }
    const leftRelative = leftRequested.join('/');
    const rightRelative = rightRequested.join('/');
    const left = resolveRelativePathIdentity(rootPath, leftRelative, root.caseSensitive, workBudget, runtimeContext);
    const right = resolveRelativePathIdentity(rootPath, rightRelative, root.caseSensitive, workBudget, runtimeContext);
    const leftResolved = normalizeRelativeParts(left.resolvedRelativePath);
    const rightResolved = normalizeRelativeParts(right.resolvedRelativePath);

    for (let index = 0; index < leftRequested.length; index++) {
        if (leftResolved[index] === rightResolved[index]) { continue; }

        // Physical spelling is still unresolved. Never use generic Unicode
        // folding, missing lookup, symlink uncertainty, or preparation-budget
        // exhaustion as alias proof.
        if (asciiCaseFold(leftRequested[index]) !== asciiCaseFold(rightRequested[index]) ||
            left.lookupVerifiedPrefixLength <= index ||
            right.lookupVerifiedPrefixLength <= index ||
            (left.runtimeFallbackExhausted !== true && right.runtimeFallbackExhausted !== true)) {
            return false;
        }

        const parentSensitive = index === 0
            ? root.caseSensitive
            : cachedExclusionDirectoryCaseSensitivity(
                path.join(rootPath, ...rightRequested.slice(0, index)),
                workBudget
            );
        if (parentSensitive !== false) { return false; }
    }
    return true;
}

function includeCoversRelativePath(
    includePath: string,
    relativePath: string,
    directory: boolean,
    root: WorkspaceRootIdentity,
    workBudget?: PathIdentityWorkBudget,
    runtimeContext?: PathIdentityRuntimeContext
): boolean {
    const includeParts = normalizeRelativeParts(includePath);
    const targetParts = normalizeRelativeParts(relativePath);
    if (targetParts.length >= includeParts.length) {
        return sameRelativeFilesystemIdentity(
            root,
            includeParts.join('/'),
            targetParts.slice(0, includeParts.length).join('/'),
            workBudget,
            runtimeContext
        );
    }
    return directory && sameRelativeFilesystemIdentity(
        root,
        targetParts.join('/'),
        includeParts.slice(0, targetParts.length).join('/'),
        workBudget,
        runtimeContext
    );
}

function explicitPatternForIgnore(pattern: string): string {
    let value = pattern;
    if (value.startsWith('#')) { value = `\\${value}`; }
    const trailing = value.match(/ +$/)?.[0].length ?? 0;
    if (trailing > 0) {
        value = value.slice(0, -trailing) + '\\ '.repeat(trailing);
    }
    return value;
}

// ASCII folding only finds candidates. Distinct entries with similar names
// must not become owned resources, even below an insensitive workspace root.
function commentStoragePrefix(parts: string[], rootCaseSensitive: boolean): string | undefined {
    // Only the first lookup is governed by the root's verified case semantics.
    const first = rootCaseSensitive ? parts[0] : asciiCaseFold(parts[0] ?? '');
    if (first === '.difftracker') { return first; }
    if (first !== '.vscode' || !parts[3] || asciiCaseFold(parts[1]) !== '.difftracker' ||
        asciiCaseFold(parts[2]) !== 'comments') { return undefined; }

    // A confirmed migration keeps only these protocol names reserved. Locks
    // cover their descendants; a file name does not reserve a subtree.
    const name = asciiCaseFold(parts[3]).replace(/^(\.?)c/, '$1C');
    const lock = /^\.C[a-f0-9]{8}\.[1-9][0-9]*\.locks$/.test(name);
    const file = parts.length === 4 &&
        /^C[a-f0-9]{8}(?:\.json(?:\.(?:[a-f0-9]{16}|[a-f0-9]{32})\.bak)?|\.[1-9][0-9]*\.(?:reply|result)\.json)$/.test(name);
    return lock || file ? '.vscode/.difftracker/comments/' + name : undefined;
}

// On case-folding mounts realpath can retain the requested spelling. Matching
// device and inode prove a directory alias, but not two hard-linked file names.
function sameCommentEntry(
    left: string, right: string, directory: boolean,
    budget?: PathIdentityWorkBudget, runtime?: PathIdentityRuntimeContext
): boolean | undefined {
    if (left === right) { return true; }
    try {
        const a = fs.lstatSync(left, { bigint: true });
        const b = fs.lstatSync(right, { bigint: true });
        if (directory && (!a.isDirectory() || !b.isDirectory())) { return false; }
        if (!directory && (!a.isFile() || !b.isFile())) { return false; }
        if (a.ino === 0n || b.ino === 0n) { return sameExistingDirectoryEntry(left, right); }
        if (a.dev !== b.dev || a.ino !== b.ino) { return false; }
        if (directory || (a.nlink === 1n && b.nlink === 1n)) { return true; }

        // A second link may be elsewhere. Resolve the two names in their shared
        // parent, reusing the bounded lookup rather than folding hard links.
        const context = runtime ?? (budget ? undefined : createPathIdentityRuntimeContext());
        const lookup = (file: string) => resolveRelativePathIdentity(
            path.dirname(file), path.basename(file), false, budget, context
        );
        const first = lookup(left), second = lookup(right);
        if (!first.verifiedPrefixLength || !second.verifiedPrefixLength) { return undefined; }
        return first.identity === second.identity;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === 'ENOENT' || code === 'ENOTDIR' ? false : undefined;
    }
}

/** @internal Only a verified directory alias may redirect a workspace lookup. */
export function sameCommentDirectory(left: string, right: string): boolean {
    return sameCommentEntry(left, right, true) === true;
}

function matchesCommentStorage(
    root: string, parts: string[], storage: string,
    budget?: PathIdentityWorkBudget, runtime?: PathIdentityRuntimeContext
): boolean {
    // At most four protocol components. Check each variant in its actual parent.
    return storage.split('/').every((name, index) => {
        if (parts[index] === name) { return true; }
        const parent = path.join(root, ...parts.slice(0, index));
        const directory = index < 3 || name.endsWith('.locks');
        // Inconclusive identity cannot prove a separate ordinary file.
        return sameCommentEntry(path.join(parent, parts[index]), path.join(parent, name), directory, budget, runtime) !== false;
    });
}

/** @internal Candidate for a previous exclusion, not evidence of current ownership. */
export function isCommentStorageCandidate(relativePath: string, rootPath?: string): boolean {
    const parts = normalizeRelativeParts(relativePath);
    const storage = parts.length > 1 && commentStoragePrefix(parts, false);
    return !!storage && (!rootPath || matchesCommentStorage(rootPath, parts, storage));
}

/** @internal A nested workspace folder changes rule ownership, not storage ownership. */
export function isInOuterCommentStorage(
    rootPath: string | undefined,
    relativePath: string,
    roots: readonly WorkspaceRootIdentity[] | (() => readonly string[]),
    ownership: 'managed' | 'possible' = 'managed',
    budget?: PathIdentityWorkBudget, runtime?: PathIdentityRuntimeContext
): boolean {
    // Most roots cannot be inside either layout. Avoid resolving other roots or
    // probing the filesystem for each ordinary file. Never search disk ancestors.
    if (!rootPath || !/(?:^|[\\/])\.(?:difftracker|vscode)(?:[\\/]|$)/i.test(rootPath)) { return false; }
    const candidates = typeof roots === 'function' ? roots() : roots;
    const nested = path.resolve(rootPath).split(path.sep).filter(Boolean);
    for (const candidate of candidates) {
        const outer = typeof candidate === 'string' ? candidate : localRootPath(candidate);
        if (!outer || outer === rootPath) { continue; }
        // Compare the two project roots, not just the final directory: an
        // intermediate link from an unrelated project can lead to that directory.
        const depth = path.resolve(outer).split(path.sep).filter(Boolean).length;
        if (depth >= nested.length) { continue; }
        const prefix = nested.slice(depth);
        const parts = prefix.concat(normalizeRelativeParts(relativePath));
        const storage = commentStoragePrefix(parts, false);
        if (!storage) { continue; }
        const project = path.resolve(rootPath, ...prefix.map(() => '..'));
        const possible = ownership === 'possible';
        if ((sameCommentEntry(outer, project, true) ?? possible) &&
            matchesCommentStorage(outer, parts, storage, budget, runtime) && (possible || isManagedProject(outer))) {
            return true;
        }
    }
    return false;
}

export function isHardUnmonitorableRelativePath(
    relativePath: string,
    identity: boolean | WorkspaceRootIdentity = true,
    leafIsDirectory = false,
    workBudget?: PathIdentityWorkBudget,
    runtimeContext?: PathIdentityRuntimeContext
): boolean {
    const rootPath = typeof identity === 'boolean' ? undefined : localRootPath(identity);
    const rootCaseSensitive = typeof identity === 'boolean'
        ? identity
        : identity.caseSensitive ?? false;
    const lookupContext = runtimeContext ?? (rootPath && !workBudget ? createPathIdentityRuntimeContext() : undefined);
    const resolved = rootPath
        ? resolveRelativePathIdentity(rootPath, relativePath, rootCaseSensitive, workBudget, lookupContext)
        : undefined;
    const parts = (resolved?.resolvedRelativePath ?? relativePath)
        .replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/$/, '').split('/').filter(Boolean);
    // Reserve only the owned project metadata at this workspace root. A file or
    // unrelated nested directory of the same name is still ordinary user data.
    const storage = rootPath && commentStoragePrefix(parts, rootCaseSensitive);
    if (storage && rootPath && resolved && isManagedProject(rootPath)) {
        const depth = storage.split('/').length;
        const target = parts.slice(0, depth).join('/');
        if (target === storage) { return true; }
        const canonical = resolveRelativePathIdentity(rootPath, storage, rootCaseSensitive, workBudget, lookupContext);
        if (canonical.identity === target) { return true; }
        // A missing or linked protocol spelling must not hide a distinct file.
        // Even after enumeration stops, direct lookup can distinguish the two.
        if ((resolved.unavailable || canonical.unavailable) &&
            matchesCommentStorage(rootPath, parts, storage, workBudget, lookupContext)) {
            return true;
        }
    }
    return parts.some((part, index) => {
        const folded = asciiCaseFold(part);
        const reserved = folded === '.git' ||
            (folded.startsWith('.difftracker-restore-') && (index < parts.length - 1 || leafIsDirectory));
        if (!reserved) { return false; }
        if (part === '.git' || part.startsWith('.difftracker-restore-')) { return true; }
        if (!rootPath || !resolved) {
            return typeof identity === 'boolean' ? !identity : true;
        }
        // Missing/unreadable reserved spellings are conservative boundaries.
        // Runtime spelling-scan exhaustion is different: when lookup already
        // proved the target prefix exists, continue to the canonical spelling
        // check instead of treating bounded recovery as identity failure.
        const targetPrefixLookupVerified =
            runtimeBoundedExistingIdentity(resolved, parts.length) &&
            resolved.lookupVerifiedPrefixLength > index;
        if (index >= resolved.verifiedPrefixLength && !targetPrefixLookupVerified) { return true; }
        const prefix = parts.slice(0, index);
        const targetPrefix = [...prefix, part].join('/');
        const reservedSpelling = folded === '.git' ? '.git' : '.difftracker-restore-' + part.slice('.difftracker-restore-'.length);
        const canonicalPrefix = [...prefix, reservedSpelling].join('/');
        const canonical = resolveRelativePathIdentity(
            rootPath,
            canonicalPrefix,
            rootCaseSensitive,
            workBudget,
            runtimeContext
        );
        if (identityUnavailableForSafety(canonical, index + 1)) { return true; }
        if (canonical.verifiedPrefixLength === index + 1 &&
            canonical.identity === targetPrefix) { return true; }
        return runtimeBoundedExistingIdentity(canonical, index + 1) &&
            sameRelativeFilesystemIdentity(
                identity as WorkspaceRootIdentity,
                targetPrefix,
                canonicalPrefix,
                workBudget,
                runtimeContext
            );
    });
}

function literalPatternComponent(component: string): string | undefined {
    let literal = '';
    for (let index = 0; index < component.length; index++) {
        const character = component[index];
        if (character === '\\' && index + 1 < component.length) { literal += component[++index]; }
        else if (character === '*' || character === '?' || character === '[') { return undefined; }
        else { literal += character; }
    }
    return literal;
}

const exclusionDirectoryCaseCache = new Map<string, { signature: string; value: boolean }>();

function exclusionDirectorySignature(directory: string): string | undefined {
    try {
        const stat = fs.statSync(directory);
        return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    } catch {
        return undefined;
    }
}

export function cachedExclusionDirectoryCaseSensitivity(
    directory: string,
    workBudget?: PathIdentityWorkBudget
): boolean | undefined {
    const key = path.resolve(directory);
    const before = exclusionDirectorySignature(directory);
    if (before !== undefined) {
        const cached = exclusionDirectoryCaseCache.get(key);
        if (cached?.signature === before) { return cached.value; }
        if (cached) { exclusionDirectoryCaseCache.delete(key); }
    }

    const value = detectLocalPathCaseSensitivity(directory, process.platform, workBudget);
    if (value === undefined || before === undefined) { return value; }
    const after = exclusionDirectorySignature(directory);
    if (after === before) {
        if (exclusionDirectoryCaseCache.size >= 4096) { exclusionDirectoryCaseCache.clear(); }
        exclusionDirectoryCaseCache.set(key, { signature: after, value });
    }
    return value;
}

function explicitExcludeMatches(
    pattern: string,
    relativePath: string,
    directory: boolean,
    root: WorkspaceRootIdentity,
    workBudget?: PathIdentityWorkBudget,
    runtimeContext?: PathIdentityRuntimeContext,
    requireProof = false
): boolean {
    const body = pattern.replace(/^\//, '').replace(/\/$/, '');
    const components = body.split('/');
    const rootPath = localRootPath(root);
    const resolved = rootPath
        ? resolveRelativePathIdentity(rootPath, relativePath, root.caseSensitive ?? false, workBudget, runtimeContext)
        : undefined;
    const target = (resolved?.resolvedRelativePath ?? relativePath).replace(/\/$/, '').split('/').filter(Boolean);
    const directoryOnly = pattern.endsWith('/');
    const anchored = pattern.startsWith('/') || body.includes('/');
    const componentMatches = (component: string, index: number): boolean => {
        // Preserve the installed ignore engine's escaping/glob semantics before
        // consulting filesystem identity for a literal that did not match.
        const exact = ignore({ ignorecase: false }).add('/' + explicitPatternForIgnore(component));
        if (exact.ignores(target[index])) { return true; }
        const literal = literalPatternComponent(component);
        if (literal !== undefined && exact.ignores(literal)) {
            if (!rootPath) { return false; }
            const requested = resolveRelativePathIdentity(
                rootPath,
                [...target.slice(0, index), literal].join('/'),
                root.caseSensitive ?? false,
                workBudget,
                runtimeContext
            );
            // Unreadable/ambiguous identity must not turn an exclusion into
            // permission to read. A runtime spelling cap with successful lookup
            // is not that condition: it still has to prove this literal matches
            // through physical/case semantics below. Missing paths remain distinct.
            const requestedComponentCount = index + 1;
            const targetComponentCount = target.length;
            if (identityUnavailableForSafety(requested, requestedComponentCount) ||
                identityUnavailableForSafety(resolved, targetComponentCount)) { return !requireProof; }
            if (requested.identity === target.slice(0, index + 1).join('/')) { return true; }
            // Runtime spelling recovery may be bounded while both lookups still
            // exist. Preserve genuine aliases, but never equate hard-link names
            // by inode or grant permission after an inaccessible proof.
            if (!workBudget &&
                (runtimeBoundedExistingIdentity(requested, requestedComponentCount) ||
                    runtimeBoundedExistingIdentity(resolved, targetComponentCount)) &&
                requested.lookupVerifiedPrefixLength >= requestedComponentCount &&
                (resolved?.lookupVerifiedPrefixLength ?? 0) >= requestedComponentCount) {
                const sameEntry = sameExistingDirectoryEntry(
                    path.join(rootPath, ...target.slice(0, index), literal),
                    path.join(rootPath, ...target.slice(0, index + 1))
                );
                return requireProof ? sameEntry === true : sameEntry !== false;
            }
            return false;
        }
        const parent = rootPath ? path.join(rootPath, ...target.slice(0, index)) : undefined;
        const sensitive = parent ? cachedExclusionDirectoryCaseSensitivity(parent, workBudget) : root.caseSensitive;
        return (requireProof ? sensitive === false : sensitive !== true) && ignore({ ignorecase: true })
            .add('/' + explicitPatternForIgnore(component)).ignores(target[index]);
    };
    const memo = new Map<string, boolean>();
    const matches = (patternIndex: number, targetIndex: number): boolean => {
        const key = `${patternIndex}:${targetIndex}`;
        const cached = memo.get(key);
        if (cached !== undefined) { return cached; }
        let result: boolean;
        if (patternIndex === components.length) {
            result = targetIndex > 0 && (!directoryOnly || targetIndex < target.length || directory);
        } else if (components[patternIndex] === '**') {
            // A trailing /** matches descendants, not the prefix node itself.
            result = patternIndex === components.length - 1
                ? directoryOnly
                    ? (targetIndex > 0 && (targetIndex < target.length || directory)) ||
                        (targetIndex < target.length && (directory || targetIndex + 1 < target.length))
                    : targetIndex < target.length
                : matches(patternIndex + 1, targetIndex) ||
                    (targetIndex < target.length && matches(patternIndex, targetIndex + 1));
        } else {
            result = targetIndex < target.length && componentMatches(components[patternIndex], targetIndex) &&
                matches(patternIndex + 1, targetIndex + 1);
        }
        memo.set(key, result);
        return result;
    };
    return anchored ? matches(0, 0) : target.some((_, index) => matches(0, index));
}

export function configuredScopeExplicitlyExcludesSubtree(
    scope: CanonicalMonitoringScope,
    rootIdentity: string | WorkspaceRootIdentity,
    relativeDirectory: string,
    workBudget?: PathIdentityWorkBudget,
    requireProof = false
): boolean {
    const rel = relativeDirectory.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
    const root = typeof rootIdentity === 'string'
        ? scope.roots.find(candidate => candidate.name === rootIdentity)
        : rootIdentity;
    const rootName = typeof rootIdentity === 'string' ? rootIdentity : rootIdentity.name;
    if (!root || typeof root.caseSensitive !== 'boolean') { return false; }

    const directoryPath = rel ? `${rel}/` : '';
    for (const rule of scope.excludes) {
        if (!ruleAppliesToRoot(rule, rootName)) { continue; }

        // A rule that excludes the directory node itself necessarily makes its
        // descendants unreachable to configured-scope discovery.
        if (rel && explicitExcludeMatches(rule.pattern, directoryPath, true, root, workBudget, undefined, requireProof)) {
            return true;
        }

        // Trailing universal child forms cover every strict descendant even
        // when they intentionally do not match the prefix directory node.
        // Preserve anchoring from the original slash-containing pattern while
        // proving the literal/glob prefix against this exact directory.
        const suffix = rule.pattern.endsWith('/**/*') ? '/**/*'
            : rule.pattern.endsWith('/**') ? '/**'
                : rule.pattern.endsWith('/*') ? '/*'
                    : undefined;
        if (!suffix) {
            if (!rel && (rule.pattern === '*' || rule.pattern === '**')) { return true; }
            continue;
        }
        const prefix = rule.pattern.slice(0, -suffix.length)
            .replace(/^\/+/, '').replace(/\/+$/, '');
        if (!rel) {
            if (!prefix || prefix === '**') { return true; }
            continue;
        }
        if (!prefix) { continue; }
        if (explicitExcludeMatches(`/${prefix}/`, directoryPath, true, root, workBudget, undefined, requireProof)) {
            return true;
        }
    }
    return false;
}

/** Positive rule evidence, excluding conservative identity-failure refusals. */
export function configuredScopeExplicitlyExcludesPath(
    scope: CanonicalMonitoringScope,
    root: WorkspaceRootIdentity,
    relativePath: string,
    directory = false
): boolean {
    if (typeof root.caseSensitive !== 'boolean') { return false; }
    // Reuse the ordinary decision's bounded identity allowance across rules.
    const runtimeContext = createPathIdentityRuntimeContext();
    return scope.excludes.some(rule => ruleAppliesToRoot(rule, root.name) &&
        explicitExcludeMatches(rule.pattern, relativePath, directory, root, undefined, runtimeContext, true));
}

export function evaluateConfiguredScope(
    scope: CanonicalMonitoringScope,
    rootIdentity: string | WorkspaceRootIdentity,
    relativePath: string,
    ordinaryIgnored: boolean,
    directory = false,
    workBudget?: PathIdentityWorkBudget
): ConfiguredScopeDecision {
    const rel = relativePath.replace(/^\.\//, '').replace(/^\/+/, '');
    const root = typeof rootIdentity === 'string'
        ? scope.roots.find(candidate => candidate.name === rootIdentity)
        : rootIdentity;
    const rootName = typeof rootIdentity === 'string' ? rootIdentity : rootIdentity.name;
    if (!root || typeof root.caseSensitive !== 'boolean') {
        return { monitored: false, source: 'identityUnknown' };
    }
    const caseSensitive = root.caseSensitive;
    // One normal runtime scope decision owns one identity allowance. Every hard
    // boundary, exclusion, final identity gate and include in this decision
    // reuses it. Preparation continues to use only the caller-owned workBudget.
    const runtimeContext = workBudget ? undefined : createPathIdentityRuntimeContext();
    const rootPath = localRootPath(root);
    if (isInOuterCommentStorage(rootPath, rel, scope.roots, 'managed', workBudget, runtimeContext) ||
        isHardUnmonitorableRelativePath(rel, root, directory, workBudget, runtimeContext)) {
        return { monitored: false, source: 'hardBoundary' };
    }
    for (const rule of scope.excludes) {
        if (!ruleAppliesToRoot(rule, rootName)) { continue; }
        if (explicitExcludeMatches(rule.pattern, rel, directory, root, workBudget, runtimeContext)) {
            return { monitored: false, source: 'explicitExclude' };
        }
    }
    if (rootPath) {
        const resolvedIdentity = resolveRelativePathIdentity(rootPath, rel, caseSensitive, workBudget, runtimeContext);
        const componentCount = rel.replace(/\/$/, '').split('/').filter(Boolean).length;
        if (identityUnavailableForSafety(resolvedIdentity, componentCount)) {
            return { monitored: false, source: 'identityUnknown' };
        }
    }
    for (const rule of scope.includes) {
        if (!ruleAppliesToRoot(rule, rootName)) { continue; }
        if (includeCoversRelativePath(rule.path, rel, directory, root, workBudget, runtimeContext)) {
            return { monitored: true, source: 'explicitInclude' };
        }
    }
    if (scope.mode === 'wholeWorkspace') {
        return { monitored: true, source: 'wholeWorkspace' };
    }
    return { monitored: !ordinaryIgnored, source: 'ordinaryPolicy' };
}

export function previewLegacyWatchExcludeMigration(
    input: readonly unknown[],
    platform: NodeJS.Platform = process.platform
): LegacyRuleMigrationPreview {
    const excludes: MonitoringExcludeRule[] = [];
    const includes: MonitoringIncludeRule[] = [];
    const manual: string[] = [];
    const ignoredNoops: string[] = [];
    const seenExclude = new Set<string>();
    const seenInclude = new Set<string>();
    const simpleNegations: Array<{ raw: string; includePath: string }> = [];

    for (const raw of input) {
        if (typeof raw !== 'string') { continue; }
        const line = raw.trim();
        if (!line || line.startsWith('#')) {
            if (line) { ignoredNoops.push(line); }
            continue;
        }
        if (!line.startsWith('!')) {
            const pattern = canonicalizeExcludePattern(line, platform);
            if (pattern === undefined) {
                manual.push(line);
                continue;
            }
            const key = `all\0${pattern}`;
            if (!seenExclude.has(key)) {
                seenExclude.add(key);
                excludes.push({ scope: 'all', pattern });
                // Later ordinary policy (.gitignore, Git exclude, VS Code policy)
                // can negate a legacy Global exclusion. A configured explicit
                // exclude would outrank that downstream negation, so this
                // conversion is a suggestion only and requires manual review.
                manual.push(line);
            }
            continue;
        }

        let literal = line.slice(1);
        if (!literal || /[*?[]/.test(literal)) {
            manual.push(line);
            continue;
        }
        literal = literal.replace(/^\/+/, '').replace(/\/+$/, '');
        const includePath = canonicalizeIncludePath(literal, platform);
        if (!includePath) {
            manual.push(line);
            continue;
        }
        simpleNegations.push({ raw: line, includePath });
    }

    // Configured scope gives explicit excludes higher priority than includes,
    // unlike ordered gitignore rules. Any simple negation that intersects a
    // migrated positive exclusion is therefore not semantics-preserving and
    // must be reviewed manually.
    const positivePatterns = excludes.map(rule => explicitPatternForIgnore(rule.pattern));
    const positiveCaseSensitive = ignore({ ignorecase: false }).add(positivePatterns);
    const positiveCaseInsensitive = ignore({ ignorecase: true }).add(positivePatterns);
    for (const candidate of simpleNegations) {
        const overlapsExclude = positivePatterns.length > 0 &&
            (positiveCaseSensitive.ignores(candidate.includePath) ||
                positiveCaseInsensitive.ignores(candidate.includePath));
        // Even without a Global overlap, later ordinary policy (.gitignore,
        // Git exclude, files/search excludes) can override a legacy negation.
        // Keep the explicit-include conversion as a UI suggestion, but require
        // manual migration rather than claiming semantics are preserved.
        manual.push(candidate.raw);
        const key = `all\0${candidate.includePath}`;
        if (!seenInclude.has(key)) {
            seenInclude.add(key);
            includes.push({ scope: 'all', path: candidate.includePath });
        }
        void overlapsExclude;
    }

    return { excludes, includes, manual, ignoredNoops };
}

export function createScopeMigrationRecord(
    roots: readonly CanonicalWorkspaceRootIdentity[],
    approvedLegacySourceFingerprint: string,
    currentLegacySourceFingerprint: string,
    targetScopeRevision: string,
    decision: 'automatic' | 'manual'
): ScopeMigrationRecord {
    return {
        model: 2,
        roots: roots.map(root => ({ ...root })).sort((a, b) => compareText(a.uri, b.uri) || compareText(a.name, b.name)),
        approvedLegacySourceFingerprint,
        currentLegacySourceFingerprint,
        targetScopeRevision,
        decision
    };
}

export function scopeMigrationMatches(
    raw: unknown,
    roots: readonly WorkspaceRootIdentity[],
    currentLegacySourceFingerprint: string,
    targetScopeRevision: string
): boolean {
    if (!raw || typeof raw !== 'object') { return false; }
    const value = raw as Partial<ScopeMigrationRecord>;
    if (value.model !== 2 || !Array.isArray(value.roots) ||
        typeof value.approvedLegacySourceFingerprint !== 'string' ||
        typeof value.currentLegacySourceFingerprint !== 'string' ||
        typeof value.targetScopeRevision !== 'string' ||
        (value.decision !== 'automatic' && value.decision !== 'manual')) {
        return false;
    }
    const fingerprint = /^[0-9a-f]{64}$/;
    if (!fingerprint.test(value.approvedLegacySourceFingerprint) ||
        !fingerprint.test(value.currentLegacySourceFingerprint) ||
        !fingerprint.test(currentLegacySourceFingerprint) ||
        !fingerprint.test(value.targetScopeRevision) ||
        !fingerprint.test(targetScopeRevision)) {
        return false;
    }
    const errors: ScopeValidationError[] = [];
    const canonicalRoots = normalizeRoots(roots, errors);
    if (errors.length > 0) { return false; }
    const expectedRoots = canonicalRoots.map(root => ({ ...root }))
        .sort((a, b) => compareText(a.uri, b.uri) || compareText(a.name, b.name));
    return JSON.stringify(value.roots) === JSON.stringify(expectedRoots) &&
        value.currentLegacySourceFingerprint === currentLegacySourceFingerprint &&
        value.targetScopeRevision === targetScopeRevision;
}

function rootKey(root: WorkspaceRootIdentity): string {
    const caseKey = root.caseSensitive === true ? 'cs' : root.caseSensitive === false ? 'ci' : 'unknown';
    return `${root.name}\0${root.uri}\0${caseKey}`;
}

function normalizeLegacyPatterns(patterns: readonly unknown[]): string[] {
    const result: string[] = [];
    for (const pattern of patterns) {
        if (typeof pattern !== 'string') { continue; }
        const trimmed = pattern.trim();
        if (trimmed) { result.push(trimmed); }
    }
    return result;
}

export function createLegacyEffectiveScope(
    rootsInput: readonly WorkspaceRootIdentity[],
    legacyWatchExcludeInput: readonly unknown[]
): LegacyEffectiveMonitoringScope {
    const errors: ScopeValidationError[] = [];
    const roots = normalizeRoots(rootsInput, errors);
    const legacyWatchExclude = normalizeLegacyPatterns(legacyWatchExcludeInput);
    const identity = {
        model: 'legacy-v3',
        roots,
        legacyWatchExclude
    };
    return {
        kind: 'legacyV3',
        roots,
        legacyWatchExclude,
        scopeRevision: stableHash(identity)
    };
}

export function parseEffectiveMonitoringScope(raw: unknown): EffectiveMonitoringScope | undefined {
    if (!raw || typeof raw !== 'object') { return undefined; }
    const candidate = raw as {
        kind?: unknown;
        roots?: unknown;
        legacyWatchExclude?: unknown;
        scopeRevision?: unknown;
        mode?: unknown;
        includes?: unknown;
        excludes?: unknown;
    };
    if (!Array.isArray(candidate.roots) || typeof candidate.scopeRevision !== 'string' ||
        !/^[a-f0-9]{64}$/.test(candidate.scopeRevision)) {
        return undefined;
    }
    const roots: CanonicalWorkspaceRootIdentity[] = [];
    for (const root of candidate.roots) {
        if (!root || typeof root !== 'object') { return undefined; }
        const value = root as { name?: unknown; uri?: unknown; caseSensitive?: unknown };
        if (typeof value.name !== 'string' || value.name.length === 0 ||
            typeof value.uri !== 'string' || value.uri.length === 0 ||
            typeof value.caseSensitive !== 'boolean') { return undefined; }
        roots.push({ name: value.name, uri: value.uri, caseSensitive: value.caseSensitive });
    }

    if (candidate.kind === 'legacyV3') {
        if (!Array.isArray(candidate.legacyWatchExclude)) { return undefined; }
        const parsed = createLegacyEffectiveScope(roots, candidate.legacyWatchExclude);
        return parsed.scopeRevision === candidate.scopeRevision ? parsed : undefined;
    }
    if (candidate.kind !== 'configured') { return undefined; }
    const validated = canonicalizePersistedScope({
        mode: candidate.mode,
        includes: candidate.includes,
        excludes: candidate.excludes
    }, roots);
    if (!validated.ok || !validated.scope || validated.scope.scopeRevision !== candidate.scopeRevision) {
        return undefined;
    }
    return { kind: 'configured', ...validated.scope };
}

function excludeRuleCoversOnRoot(
    candidate: MonitoringExcludeRule,
    effectiveRule: MonitoringExcludeRule,
    root: WorkspaceRootIdentity
): boolean {
    if (!ruleAppliesToRoot(candidate, root.name) || !ruleAppliesToRoot(effectiveRule, root.name)) {
        return false;
    }
    if (candidate.pattern === effectiveRule.pattern) { return true; }

    // Containment is structural, not inferred from finite path probes. In
    // particular, a slashless rule matches at arbitrary depths whereas /name
    // matches only at the root. Unproved glob relationships remain expansions.
    const literal = (pattern: string): { parts: string[]; anchored: boolean; directory: boolean } | undefined => {
        const body = pattern.replace(/^\//, '').replace(/\/$/, '');
        if (!body || /[\\*?\[\]{}\s]/.test(body)) { return undefined; }
        return { parts: body.split('/'), anchored: pattern.startsWith('/') || body.includes('/'),
            directory: pattern.endsWith('/') };
    };
    const effective = literal(effectiveRule.pattern);
    if (!effective || typeof root.caseSensitive !== 'boolean') { return false; }
    const raw = candidate.pattern;
    const recursive = raw.startsWith('**/') ? literal(raw.slice(3)) : undefined;
    const ordinary = literal(raw);
    const subtree = raw.endsWith('/**') ? literal(raw.slice(0, -3)) : undefined;
    // Structural containment quantifies over all descendants, including missing
    // and future directories. A root-wide case flag cannot prove their aliases.
    const equal = (left: string, right: string) => left === right;

    if (!effective.anchored) {
        const name = ordinary && !ordinary.anchored ? ordinary :
            recursive && !recursive.anchored ? recursive : undefined;
        return !!name && equal(name.parts[0], effective.parts[0]) &&
            (!name.directory || effective.directory);
    }
    if (ordinary) {
        if (!ordinary.anchored) {
            return effective.parts.some((part, index) => equal(part, ordinary.parts[0]) &&
                (index < effective.parts.length - 1 || !ordinary.directory || effective.directory));
        }
        return ordinary.parts.length <= effective.parts.length &&
            ordinary.parts.every((part, index) => equal(part, effective.parts[index])) &&
            (ordinary.parts.length < effective.parts.length || !ordinary.directory || effective.directory);
    }
    if (recursive && !recursive.anchored) {
        return effective.parts.some((part, index) => equal(part, recursive.parts[0]) &&
            (index < effective.parts.length - 1 || !recursive.directory || effective.directory));
    }
    // prefix/** covers every resource strictly below a literal prefix,
    // but cannot cover a file at that prefix itself.
    return !!subtree && subtree.parts.length < effective.parts.length &&
        subtree.parts.every((part, index) => equal(part, effective.parts[index]));
}

function excludeRulesCollectivelyCover(
    candidates: readonly MonitoringExcludeRule[],
    effectiveRule: MonitoringExcludeRule,
    roots: readonly WorkspaceRootIdentity[]
): boolean {
    const affectedRoots = roots.filter(root => ruleAppliesToRoot(effectiveRule, root.name));
    if (affectedRoots.length === 0) { return true; }
    return affectedRoots.every(root =>
        candidates.some(candidate => excludeRuleCoversOnRoot(candidate, effectiveRule, root))
    );
}

export function detectScopeExpansion(
    effective: CanonicalMonitoringScope,
    requested: CanonicalMonitoringScope
): ScopeExpansionResult {
    const reasons: string[] = [];
    const effectiveRoots = new Set(effective.roots.map(rootKey));
    for (const root of requested.roots) {
        if (!effectiveRoots.has(rootKey(root))) {
            reasons.push(`New workspace root: ${root.name}`);
        }
    }

    if (effective.mode === 'rules' && requested.mode === 'wholeWorkspace') {
        reasons.push('Whole Workspace mode expands beyond ordinary ignore rules.');
    }

    if (effective.mode !== 'wholeWorkspace') {
        for (const include of requested.includes) {
            if (!includeRulesCollectivelyCover(effective.includes, include, requested.roots)) {
                reasons.push(`New or broader explicit include: ${include.scope === 'folder' ? include.folder + ':' : ''}${include.path}`);
            }
        }
    }

    for (const exclude of effective.excludes) {
        const affectsRemainingRoot = requested.roots.some(root => ruleAppliesToRoot(exclude, root.name));
        if (!affectsRemainingRoot) {
            // The exclusion applied only to roots that no longer exist in the
            // requested workspace, so removing it cannot broaden remaining scope.
            continue;
        }
        if (!excludeRulesCollectivelyCover(requested.excludes, exclude, requested.roots)) {
            reasons.push(`Explicit exclude removed or changed: ${exclude.scope === 'folder' ? exclude.folder + ':' : ''}${exclude.pattern}`);
        }
    }

    return { expands: reasons.length > 0, reasons };
}
