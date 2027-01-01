<p align="center">
  <img src="./resources/readme-header.png" alt="Code Diff Tracker" width="1200" />
</p>

<p align="center">
  <strong>Review local changes before moving on.</strong><br />
  Keep or revert text changes in VS Code, with pending reviews preserved across restarts.
</p>

<p align="center">
  <a href="https://github.com/lengmh/DiffTracker/releases"><img src="https://img.shields.io/github/v/release/lengmh/DiffTracker?style=flat-square" alt="Release" /></a>
  <a href="https://github.com/lengmh/DiffTracker/stargazers"><img src="https://img.shields.io/github/stars/lengmh/DiffTracker?style=flat-square" alt="Stars" /></a>
  <a href="https://github.com/lengmh/DiffTracker/blob/main/LICENSE"><img src="https://img.shields.io/github/license/lengmh/DiffTracker?style=flat-square" alt="License" /></a>
</p>

<p align="center">
  <a href="#usage">Quick Start</a> ·
  <a href="#features">Features</a> ·
  <a href="https://github.com/lengmh/DiffTracker/blob/main/docs/development.md">Docs</a> ·
  <a href="https://github.com/lengmh/DiffTracker/releases">Releases</a>
</p>

# Code Diff Tracker

Code Diff Tracker is a VS Code extension that records local workspace file changes. Supported text can be reviewed and safely kept or reverted; non-text resources have file-level visibility and, when their identity can be verified, an Acknowledge action. Review views include:

- Inline read-only diff document
- VS Code side-by-side diff
- Cursor-like WebView diff with floating Undo/Keep actions
- Optional Native Review with read-only, version-bound snapshots

Review changes as they happen, then keep or safely revert them by block, file, or batch. Pending reviews can survive VS Code restarts, stale review actions are rejected, and Git-context changes are guarded before write operations continue.

[中文说明](./README_CN.md)

**Upgrading to 1.0.0?** JSON storage and private comments remain the defaults. See [Upgrade Notes](#upgrade-notes) and the [changelog](CHANGELOG.md).

This repository is the `lengmh/DiffTracker` continuation of the DiffTracker fork lineage:
[`wizyoung/DiffTracker`](https://github.com/wizyoung/DiffTracker) →
[`TinyTigerPan/DiffTracker`](https://github.com/TinyTigerPan/DiffTracker) →
[`lengmh/DiffTracker`](https://github.com/lengmh/DiffTracker).
The project retains the MIT license and upstream attribution. The Marketplace extension ID is `lengmh.code-diff-tracker`.

> **Compatibility note:** Before installing, disable or uninstall `TinyTigerPan.diff-tracker` and any earlier test VSIX published as `lengmh.diff-tracker`. These extensions register the same commands, views, and configuration keys and are not supported side by side. VS Code treats each extension ID separately, so saved review sessions are not migrated between IDs.

## Screenshots

| Cursor-like WebView Unified | Cursor-like WebView Split |
|:---------------:|:--------------:|
| ![Word diff](./resources/webview1.png) | ![Settings](./resources/webview2.png) |

|               Editor Inline View                |    Editor Inline View (hover effect)    |
| :---------------------------------------------: | :-------------------------------------: |
| ![Editor highlighting](./resources/inline1.png) | ![Inline diff](./resources/inline2.png) |

| Inline View 2 | Side-by-side diff |
|:---------------:|:--------------:|
| ![Word diff](./resources/diff2.png) | ![Settings](./resources/diff3.png) |

## Features

- Persistent review sessions: pending, unaccepted changes survive VS Code restarts
- Versioned review actions that reject stale CodeLens and WebView operations
- Block-, file-, and batch-level Keep/Revert workflows
- Bounded **Undo Last Revert** recovery for supported revert operations
- Git-context protection for branch, detached HEAD, worktree, and conflict changes
- Automation-only tracking mode for AI/agent or extension-driven edits
- Configurable WebView opening position (`current group` or `beside`)
- Automatic recovery of active sessions; recording in new workspaces is opt-in
- Private review comments with optional per-folder agent collaboration
- Optional per-file SQLite storage with an independent recovery copy
- Activity Bar **Change Recording** tree with file grouping
- Workspace baseline snapshots with start/stop recording controls
- Rules and Whole Workspace monitoring modes with local consent for scope expansion
- File watching within the effective scope, including external file changes and visible coverage gaps
- Read-only opaque/unknown review entries, with version-checked Acknowledge for eligible opaque changes
- Inline read-only diff view with line- and word-level highlights
- Side-by-side diff (`Original ↔ Current`) through the built-in VS Code diff editor
- Cursor-like WebView diff with Split/Unified, Wrap, Expand, Keep All, and Reject All
- Deleted-line badges, CodeLens actions, and hover details
- Settings panel and unified **Manage Monitoring Scope** editor with literal includes and restricted `.gitignore`-style excludes

## Interface language

Code Diff Tracker uses the VS Code display language. Choose Simplified Chinese (`zh-cn`) and reload VS Code to use the localized interface. English remains the default. If the native view or toolbar still shows the previous language immediately after changing the display language or updating the extension, reload the VS Code window before retrying. Do not clear the review baseline to change its language.

## Usage

1. Open **Code Diff Tracker** from the Activity Bar.
2. Choose **Start Recording** to build a baseline. New workspaces stay stopped by default. A new or expanded scope may need local confirmation first.
3. Edit files in your workspace.
4. In **Change Recording**, select a changed file to open the configured review view.
5. Use the context menu or editor title actions to open:
   - Inline Diff
   - Side-by-Side Diff
   - WebView Diff
   - Native Review Snapshot
6. In WebView Diff, use **Previous** and **Next** at the top right to follow the sidebar file order. Use **↑ / ↓** beside a block to move within the file. Navigation leaves files and review decisions untouched. Use **Undo/Keep** for a block or **Keep All/Reject All** for a file.
7. Use **Revert File** / **Revert Text Changes** for eligible text, or **Acknowledge Read-only Change** for eligible opaque changes.
8. Stop recording when you no longer want to track changes. Existing pending reviews keep the last captured content, including after reload; later edits, deletions and new files are not added. Keep/Revert still verify the actual file and editor, and refuse stale review without overwriting newer edits or refreshing the stopped snapshot. Start explicitly captures a new baseline and resumes recording.

**Webview keyboard review:** Click a changed line or block controls, or use **Alt+↑ / Alt+↓** (**⌥↑ / ⌥↓** on macOS), to select a pending block. The selected controls are outlined and the toolbar shows its position. Then press **Alt+Y** to Keep or **Alt+N** to Revert (**⌥Y / ⌥N** on macOS). These shortcuts work only in the focused Webview review, not in text inputs or while editing a draft. No block is accepted or reverted without selection. Enable `diffTracker.autoRevealNextChange` to select the next pending block in the same file after a successful single-block review. Press **Ctrl+Z** (**⌘Z** on macOS) in the same focused Webview to undo the last successful single-block review: Undo Keep restores the prior review baseline without changing the source; Undo Revert restores the earlier text in the source editor buffer, which must be saved to persist (Auto Save may do so). This is one-step, unavailable after switching file or losing the review context, and never undoes unrelated text or batch actions.

When stopped, opening Side-by-Side Diff uses a read-only Review Snapshot. Already-open **Live File** diffs remain normal VS Code views of working files; reopen **Native Review Snapshot** from the changed file’s context menu to see the stopped capture.

**Clear Pending Diffs** (command ID `diffTracker.clearDiffs`) resets the baseline to the current workspace while recording. When recording is stopped, it clears saved pending diffs, review evidence and Undo history and remains stopped, including after reload. It does not modify workspace files, dirty buffers or observation coverage.

**Check Observation Coverage** (the `diffTracker.recheckObservationCoverage` command, also called Recheck) is available in the Command Palette and Settings → Tools. For an active, ready configured scope, it checks existing observation owners and performs one bounded comparison against the original review baselines. Pending text/opaque reviews and unknown before-images are preserved. It refuses while recording is stopped, scope changes or recovery are pending, or editors have unsaved changes. Activity, unsupported coverage or resource limits may leave a visible coverage gap; retry after resolving the cause. It does not accept changes, rebuild the baseline or modify workspace files.

Coverage or scope warnings can offer **Check Observation Coverage**, **Rebuild Observation Coverage**, or **Manage Monitoring Scope** directly, depending on the current state. These buttons revalidate the current scope and coverage before acting; dismissing the notification changes nothing. They do not clear or rebuild the review baseline.

**Rebuild Observation Coverage** is the explicit watcher-recovery action in the same tools group. It uses the same active configured-scope, recording, persistence, Git and dirty-editor guards, then tears down and reinstalls host and supplemental observation owners before replaying one bounded comparison. It preserves original baselines, pending diffs, unknown before-images and Undo history. It is not **Clear Pending Diffs**, **Archive and Rebuild Paused Git Baseline**, or a request to treat ordinary `.gitignore` rules as explicit exclusions.

## Local review comments

1. In a trusted local workspace, select text in a file such as a `.tex` chapter. Right-click **Add Review Comment** or press **Alt+C**. Type below the selection and press **Enter** for a new line. Click **Add Comment** to save. Click **Cancel** to discard the draft. Adding a comment leaves the source untouched and works with recording stopped.
2. Open **Code Diff Tracker → Comments**. Select a comment to highlight the passage and read the thread. Use the filter to see **Open**, **Discuss**, **Review**, **Reopened** or **Resolved** comments.
3. Save the files. If you want to review later edits, start recording and check the scope before asking an agent to work. Use **Copy Agent Instructions** to share the selected folder's pending threads, independent of the view filter. See the project and agent workflow below.
4. Agent replies appear automatically. Use **Refresh Comments** if needed. **Discuss** means the agent has a question. **Review** means its response is ready. Right-click a comment and choose **Review File Changes** for the file's recorded diff. Reply inline or in the tree to reopen the conversation. **Resolve Comment** and **Reopen Comment** are independent of Keep and Revert.
5. To permanently remove a thread, right-click it in **Comments** and choose **Delete Comment**, or click the trash icon in its inline header. Deletion is permanent. If a new reply or a conflicting edit blocks deletion, the thread and its history stay together. If an old reply file cannot be removed after the thread is deleted, the extension identifies the remaining file. Source files and recorded changes are unaffected. Use **Resolve Comment** to keep the history.
6. Click the trash icon in the **Comments** view title or run **Code Diff Tracker: Delete All Comments…**. Check the project paths and counts before confirming. This permanently deletes the listed active stores’ discussions and replies, including resolved, unlocated and filtered threads. Disabled projects and migration backups are not included. Threads created or updated during confirmation are preserved.

Hover over your own comment or reply and click the pencil to edit it inline. To edit the first message, you can also right-click the thread in **Comments** and choose **Edit Comment**. Click **Save** to apply the edit, or **Cancel** to restore the original. Finish the current edit before editing another message or replying inline in the same thread. Edits preserve replies. Changing the request or its location invalidates the current proposal. Agent messages are read-only.

If the selected passage disappears while you edit a comment, the editor stays open with a **Needs location** label. You can still save or cancel the edit. Reattach the thread before starting another edit.

If the conversation changes while you are editing, your draft stays open. Copy it, cancel the edit, then reopen the updated message to reconcile the changes. Retrying the same draft keeps the original version check. If the thread becomes unavailable, only the active draft stays visible. Copy it and cancel the edit before reopening the discussion. All extension hosts share a write lock. External tools must use the reply file because directly replacing the thread JSON bypasses that lock.

The extension looks for the selected text and uses surrounding text to distinguish repeated passages. If the passage was rewritten or cannot be identified, open the comment to read the original and replies, select the new passage in the same file, then right-click the comment and choose **Reattach to Selection**. File renames and mapping comments to individual diff blocks are not supported.

When the source file was deleted, you can still open its saved conversation. **Review File Changes** opens the deletion when the tracker has retained a reviewable before-image. Reattachment requires an existing source file.

### Optional project comments

Ordinary comments stay in `review-comments` in VS Code's private workspace storage. Saving the first comment does **not** edit your project, even if the selection is in `.gitignore` itself.

1. In **Comments → Manage Agent Integration…**, choose a workspace folder. **Enable project comments** creates `.difftracker/` with `manifest.json`, `README.md`, `comments/` and an internal `.gitignore`. It does not edit the root `.gitignore` or `AGENTS.md`, or move private or legacy threads. Enabling an existing project displays its threads and imports their pending replies. Consent belongs to this workspace, folder and project identity. A copied manifest does not grant consent. A pre-existing, unrecognized directory is not adopted. If a nested folder becomes a separate workspace root, its old parent-owned threads are left on disk and flagged, not shown or updated under the new root.
2. **Check project storage and Git status** verifies the managed layout and the effective Git protection. Project writes stop if a repository tracks this data or Git protection cannot be checked. Ignored files are still readable by local tools, backups and sync services. Never include sensitive material in a shared thread.
3. **Move existing comments** is a separate confirmation. It covers private comments for this folder and the old `.vscode/.difftracker/comments/` layout. The old directory needs its own Git ignore protection. If it contains pending replies, confirm their import, inspect the updated thread JSON in that directory (not the sidebar), then choose **Move existing comments** again. Originals become `.bak` files in their original locations. A failed or conflicting move must be checked before deleting anything. Refresh to retry a confirmed move. Preserve the source, backup and target when resolving a conflict.
4. **Preview adding or updating AGENTS.md** shows the exact managed block. For an existing file, choose **Apply in Editor**, review the change and save. Cancel to leave it unchanged. Creating a new file requires confirmation. Modified or incomplete blocks need manual review. Restart the agent session to pick up the instructions. Removing the block is a separate preview. Save or cancel project comment edits before disabling the integration. Before disabling or changing workspace folders, submit or copy any unsent text in the native reply box. It may be lost when the thread is hidden. Disabling project comments hides them and returns new comments to private storage; it does not delete data or revoke filesystem access.

### Discuss first, then execute

Choose **Copy Agent Instructions** for one folder. Copying private storage locations requires separate confirmation. The extension never wakes an agent or calls an AI service. The agent needs access to the selected files, including ignored files for project comments.

- Ask for discussion only. The agent checks the source and posts a question or proposal in the thread. Reply to clarify. A proposal has a separate `resultFile` so it can receive a result without overwriting the proposal.
- Review the proposal. **Confirm Proposal** records your decision and creates a fresh `replyFile` for the next round. It does **not** run the agent. Explicitly ask the agent in its session to execute the agreed changes. A comment, a filename or a status alone is not authorization.
- The agent rereads the source and thread before executing, then posts `status: "review", kind: "result"` with changes, checks and limitations. Use the current `resultFile` for a proposal approved in chat. After **Confirm Proposal**, that filename expires: use the new `replyFile` and the latest hash instead. Review the recorded diff. Only you can resolve the discussion; Keep and Revert are independent of comment status.

Threads contain an absolute project root, a relative file path, a selection (up to 32,000 UTF-16 units), 64 units of surrounding context on either side, position hints, a document hash and discussion. Use the current filename only. Create a new UTF-8 JSON reply and copy `requestHash` to `inReplyTo` (omit it only for older threads with no hash). Never replace a thread or reply. Example: `{"status":"review","kind":"proposal","inReplyTo":"<requestHash>","body":"Change only the first example."}`. See `.difftracker/README.md` for the project protocol. Older `status`/`body` replies remain readable, but do not create a proposal. A message is limited to 16,000 UTF-16 units and a JSON file to 256 KiB.

The recorder excludes managed comment storage even if you add its directory as a second root alongside the project. Other folders named `.difftracker` are not automatically excluded. If a path could have belonged to a hidden comment store and the recorder has no evidence of its creation, it reports an unknown original instead of treating the file as new.

Updates need local storage with atomic hard-link support. Old replies stay on disk until deletion and are not imported into a new revision. If a reply races a committed edit, check the old reply before continuing. Deleting a migrated thread does not erase backups or reply files left in its original location.

## Monitoring Scope and File Types

Open **Settings → Tools → Manage Monitoring Scope**, or run **Code Diff Tracker: Manage Monitoring Scope**. The old **Edit Watch Ignores** command opens this same manager. It shows the requested scope, effective scope, pending changes, preparation errors and current observation coverage. During Apply or another scope operation, the manager shows the current phase, elapsed time and actual inspected/captured counts when available. The indicator is indeterminate while work is being discovered or waiting on I/O; it does not unlock the transaction. The Status diagnostics also retain the most recent operation’s phase timings for performance troubleshooting.

**Status** updates as recovery, baseline transactions, baseline scans and settings writes start or finish. It reports the actual blocking reason and available next step; interrupted durable baseline preparation requires **Reload Window**, not forcing a transaction lock clear. Unsaved scope drafts remain preserved during status updates.

`legacyV3` identifies compatible monitoring policy, not a corrupt session. With no legacy rules and no pending Workspace request, recording can continue in compatibility mode. Legacy rules require review through migration preview; a completed rule migration still needs **Apply Saved Request** before configured scope becomes effective. Status distinguishes these stages from recovery failures.

- **Rules** follows ordinary ignore policy. Explicit workspace-relative includes can add ignored paths; explicit exclusions still take precedence.
- **Whole Workspace** requests all monitorable resources in the workspace, including ordinarily ignored files. Explicit exclusions and safety boundaries still apply; it does not mean every path is safely observable.
- **Only record reviewable text** filters new resources in both modes. To track binary changes as read-only entries, turn it off before starting a baseline. This leaves text actions unavailable for binary data.
- Scope expansion requires a trusted workspace and local consent tied to the workspace roots and requested scope. Shared settings do not transfer consent to another machine or extension host. Saving a request alone does not make it effective.
- Preparation is bounded. Failure, cancellation or capacity limits keep the previous effective scope and pending reviews; an unprepared workspace does not become Ready. Unsupported watcher combinations remain visibly limited or paused.
- Includes are literal relative paths. New structured excludes use restricted `.gitignore`-style patterns without `!` negation. Use the manager's migration preview for legacy string rules; do not silently rewrite them.

In **Rules**, the default cache list ignores directories named `__pycache__`, `.pytest_cache`, `.mypy_cache` and `.ruff_cache` at any depth. A regular file with one of these names remains eligible. In **Manage Monitoring Scope → Edit cache directories in Settings**, remove individual names or set `diffTracker.ignoredCacheDirectories` to `[]`. Explicit includes can admit individual paths, and explicit exclusions still win. Existing pending reviews are preserved. This list does not apply to **Whole Workspace** or legacy compatibility mode.

Use **Exclude by extension** to check common suffixes or add your own (for example, `.csv` or `.tar.gz`). This edits the draft’s all-root `**/*.extension` rules without changing root-specific rules or other patterns. The same patterns also match folder names and exclude their contents. Use **Save and Apply** to make the changes effective. This is independent of the content-based **Only record reviewable text** setting.

Directory creation, imports and renames automatically receive bounded observation verification while recording. File/folder exclusions, **Save and Apply**, and **Restore Effective Scope Configuration** each continue through their necessary verification from one action, with one combined confirmation when needed. Cancellation preserves drafts and reviews. If settings are committed but verification cannot finish, the exclusion stays effective and the result reports partial completion; independent coverage problems are listed separately. Stopped sessions remain stopped.

The Change Recording eye button applies only the selected file or folder exclusion. Compatible unsaved scope edits stay in the draft and are not applied with it. If the draft conflicts or reviews would be discarded, the shortcut explains the impact and asks once before continuing.

Text baselines store content in workspace-specific extension storage. Opaque resources, such as binary files, unsupported encodings and oversized text, retain existence and bounded identity evidence rather than new content copies. **Acknowledge Read-only Change** rechecks the reviewed identity and persists it as the new baseline. It does not modify the file, back up its bytes or create non-text Undo/Revert capability. An unreadable file or unknown before-image cannot be accepted as a verified opaque baseline merely to clear the list. Coverage diagnostics for directories are separate from file reviews.

Recovery controls have distinct purposes:

- **Apply Pending Scope** reviews and applies a requested scope; **Retry Scope Preparation** retries preparation of an already authorized scope.
- **Check Observation Coverage** checks existing observation owners against the original baselines; **Rebuild Observation Coverage** force-reinstalls those owners and repeats the bounded check. Neither changes review baselines, pending diffs or Undo.
- **Retry Saved Review Recovery**, available in Monitoring Scope and the Command Palette, retries validation of preserved session/last-good recovery data. Success restores a paused review with its original before-images and Undo; it does not apply scope settings or start a new baseline. Start exposes this recovery choice even when requested and effective scopes differ.
- **Discard Saved Session…** separately confirms deletion of stored session, pending review and Undo recovery files, including interrupted-operation records. Preserve extension storage first if needed. It leaves workspace files and preferences unchanged and does not automatically rebuild. Failed validation may still require manual recovery; retry is not a guarantee of recovery.
- **Restore Effective Scope Configuration** explicitly writes the previous effective scope back to Workspace Settings; **Migrate Legacy Watch Rules** opens migration preview.
- **Clear Pending Diffs** rebuilds the baseline while recording, or clears saved review state while stopped. It is not a substitute for Check or Rebuild Observation Coverage.

## How It Works

When recording starts, Code Diff Tracker:

1. Captures baseline snapshots for supported workspace files.
2. Tracks file and document changes and rebuilds line/block diffs.
3. Serves virtual inline/original documents for review views.
4. Persists the baseline and pending reviews so they can be restored after restart.
5. Keeps the tree, decorations, CodeLens, and WebView synchronized.
6. Verifies review version, file state, persistence state, and Git context before mutating reviewed files.

## Storage and Cleanup

### Per-file storage (opt-in)

JSON remains the default. In **Settings → Storage** in the extension sidebar or **Manage Monitoring Scope → Storage**, select **Use SQLite (device)** (`diffTracker.useSQLiteStorage`). Close other windows using the same workspace, then reload. Each workspace migrates when opened. **Current workspace** shows the store actually in use, not just the preference. Turning the setting off stops **new** migrations. A migrated workspace always opens its SQLite store.

Migration and cleanup report the current step, elapsed time and available copy counts. You can follow startup progress in VS Code notifications without opening the panel. The panel also shows the latest result for this window.

On Windows x64 and glibc-based Linux x64, including Ubuntu in WSL, the VSIX includes the SQLite engine. You do not need to install SQLite. Each workspace keeps its own two databases and write-ahead logs in extension storage, separate from the installed extension.

Keep and Acknowledge update the primary and recovery databases in parallel. Each database can reuse identical text. Files keep separate histories and review decisions. A batch confirms one file at a time. Files already accepted stay accepted if another file conflicts.

Each database retains the current and previous confirmed states, Undo records and the latest archive. Consolidation is scheduled after 50 confirmed increments, 16 MiB of text referenced by those increments (counting repeated references), or 10 minutes from the first outstanding increment, whichever comes first. Freed pages can be reused without shrinking the files. Keep the databases, their journals and the migration records together.

The old JSON files remain in extension storage. After a restart verifies both databases, choose **Clean Up Legacy JSON…** in either storage view, **View Cleanup Preview** in the notification, or **Code Diff Tracker: Clean Up Legacy Review Data…** in the Command Palette. Check the names and estimated space, then choose **Keep All Copies** or **Delete Listed Copies**. Closing the dialog retains everything. Only verified, migrated copies can be deleted. Reopen the preview to retry files that were in use. Cleaning up removes those older rollback copies and leaves current reviews, Undo, archives, comments and project files intact.

Use a build with a compatible driver to reopen a migrated workspace. Older versions cannot read its new progress. If recovery is blocked, preserve the extension storage, close other windows and run **Code Diff Tracker: Retry Saved Review Recovery**. If exactly one storage marker is missing and both databases and the migration records agree, the dialog lists the missing file. Choose **Repair Missing Marker** to recreate only that file, or **Leave Unchanged** to cancel. Recovery does not overwrite conflicting markers or merge a new JSON session written by an older version. Never replace either database with a saved JSON file.

### Storage limits

- Review state lives in VS Code's workspace-scoped extension storage on the extension host. In Remote-WSL, that host is in WSL. Supported text baselines store full original content, including unchanged files in the captured scope; opaque files store identity metadata, not binary copies. This is not an unlimited copy of every edit. Undo retains up to 10 operations, each potentially covering several files.
- The 50 MiB limit applies to one serialized session, **not the whole storage directory**. In JSON mode, the primary state and last-good copy can use roughly twice that session's size; a temporary write can add another copy. The latest archive and recovery backups can add more.
- To reduce future baseline size, exclude unneeded build output, dependencies or logs through **Manage Monitoring Scope**, then review and explicitly apply the proposed scope. Exclusion is not a guarantee that all historical or recovery copies are deleted.
- When the current review is no longer needed, stop recording, then run **Clear Pending Diffs** and confirm to clear its saved baseline, pending review and Undo. This loses review evidence but does not change workspace files; it does not guarantee removal of every backup or secure erasure. While recording, Clear Pending Diffs instead captures a new baseline and may not reduce storage. **Archive and Rebuild** keeps the latest previous archive, so it is not a space-cleanup shortcut.

Do not delete individual session JSON files, recovery intents or failure markers to free space or bypass a recovery warning. Preserve the workspace and extension storage before troubleshooting an interrupted save.

## Safety and Recovery Behavior

### Edit current text in Webview

While recording in a trusted local workspace, double-click text on the current side of a saved, writable change or choose **Edit current**. In Split, edit on the right while the original stays read-only on the left. In Unified, edit the current text at full width. Deleted rows stay read-only. Line numbers and change highlights update as you type. Use **Preview** to see the full diff and **Resume editing** to return to your selection.

Use **Ctrl+Z** to undo typing in the draft. **Save** or **Ctrl+S** (macOS **⌘S**) saves the target file and keeps the Webview open. You can undo the saved edit in the source editor. Choose **Continue in editor** to open the source and continue editing the draft there, or **Discard draft** to return to review.

Finish or discard the draft before switching files. Drafts live only in the open panel. If the document, review or session changes, copy the draft before discarding it or closing the panel. Deleted files, stopped snapshots, unsupported resources and unverified reviews remain read-only.

### Optional Native Review

Choose **Native Review** in **Settings → Display → Default open mode**, or set `diffTracker.defaultOpenMode` to `nativeReview` in VS Code settings. Clicking a changed text file then opens a read-only Native Review snapshot. Opaque and unknown resources use the WebView fallback. The default remains `webview`; other review modes remain available.

You can also run **Open Native Review Snapshot** for the active changed file, or **Review Text Changes Natively** for a multi-file view. Both sides are read-only, version-bound snapshots. VS Code 1.80 and hosts without Multi Diff use an explicit file picker and single-file Diff; more than 50 text changes also use this bounded fallback. This limit applies to one Multi Diff view, not the monitoring capacity.

Right-click inside the snapshot's current side to **Keep Reviewed File**, **Revert Reviewed File**, or act on one exactly selected whole block. Partial selections, deleted-line blocks, stale snapshots, and ambiguous editor targets are refused. Use file-level review when a block cannot be mapped safely.

**Block Revert** restores a block to its baseline and saves only that file, even with Auto Save off. Press **Ctrl+Z** (macOS **⌘Z**) in the source editor to bring back the previous text. With Auto Save off, save that edit to put it back on disk.

Block Revert refuses to start if format-on-save or code actions could rewrite other lines, or if whitespace or newline settings would change the result. The extension checks the editor and disk again after saving. An extension that modifies text during save can still alter the file. If verification fails, inspect the source, pending review and recovery record before retrying.

**Keep** accepts saved text into the review baseline without rewriting the source. **Undo Last Keep** restores the previous baseline and pending changes for the most recent single file or block in this session. You can also press **Ctrl+Z** (**⌘Z**) in the matching source editor before typing or leaving it. Later typing uses the editor's own Undo. Batch actions and Git-paused reviews do not enable this shortcut. Changes to the session, monitoring scope, accepted baseline or source can invalidate the command.

The separate `diffTracker.nativeQuickDiff` setting remains `false` by default; selecting Native Review does not enable it. Enable it explicitly to use the **Code Diff Tracker Review** gutter provider. Its **Open Native Review Snapshot** menu opens a fresh review; it does not directly apply unversioned Quick Diff hunks. Read-only/unknown resources remain in the existing Changes view.

### Review consistency and persistence

Code Diff Tracker rejects an action when the displayed review is stale, the baseline is incomplete, persistence has failed, or the target cannot be validated safely. JSON saves use atomic replacement and keep a last-known-good copy. SQLite commits each database separately and reports success only after both confirm. If the extension cannot verify the saved state after an interruption, it pauses recovery rather than silently starting over.

Baseline growth and Keep operations must be persisted before review actions resume.

### Git context changes

`diffTracker.autoStartRecording` defaults to `false`. Opting in starts only workspaces without a saved session (including non-Git folders); empty windows remain idle. Previously recording sessions resume normally; saved stopped sessions remain stopped. Damaged or incomplete sessions are preserved for explicit recovery through Start.

`diffTracker.promptOnGitBranchChange` defaults to `false`. While recording, enabling it permits an Archive and Rebuild prompt after a Git context change; it never archives automatically. Stop suppresses these prompts and background Git snapshot sampling. Existing review remains frozen and viewable. Keep/Revert still verify live Git context and current file contents when invoked; a stale action may require retrying from the refreshed review. Revert cannot write an old branch's baseline into another branch.

Start while already recording is a no-op. Starting again from a stopped session builds a new baseline and asks before replacing pending review. Cancel leaves the review intact. Repository Archive and Rebuild requires recording and explicit confirmation. Clear Pending Diffs retains its separate explicit confirmation; while stopped it clears saved review without scanning a new baseline.

Fresh recording waits for the VS Code Git API to become ready before establishing the Git baseline. If a repository later changes branch, detached HEAD, worktree identity, or enters an unstable merge/rebase state, existing review data is preserved, while Revert and Undo actions for that repository pause. Returning to a compatible Git context automatically revalidates the live repository before resuming future review actions. Existing before-images, pending reviews and Undo records are retained; an in-flight action that observed the incompatible context is not revived. **Archive and Rebuild Paused Git Baseline** explicitly starts a new baseline, rather than unlocking the existing review.

After switching between stable named branches in the same verified repository and worktree, text **Keep** can still update the selected review baselines. Both branches must have commits, and the review version, current content, unsaved-editor state, monitoring scope and saved-session checks must pass. Keep does not modify workspace files, the Git index or HEAD. It does not change the Git context originally recorded with the session or clear its pause.

This applies to file, block, folder and batch text Keep. Batch confirmation shows the number of eligible text files; mixed batches do not relax the restrictions on non-text **Acknowledge** or unknown-baseline reset. If the Git context or reviewed content changes while Keep is pending, the operation is refused or rolled back. If saving is interrupted, reload to recover the saved review before starting a new baseline. **Revert**, **Undo**, folder/batch non-text **Acknowledge** and unknown-baseline reset retain their strict Git-context restrictions.

The single-file **Acknowledge Read-only Change** action can accept a verified current identity across stable named branches under the same Git checks as text Keep. It advances only that file’s baseline, leaves other reviews and the repository pause unchanged, and removes only that file’s obsolete Undo entries. It does not save binary before-images or provide binary Revert. Different file content after returning to the original branch becomes pending again. Ordinary single-file Accept/Acknowledge runs directly; conflicts remain visible without accepting a newer version automatically.

Acknowledge and explicit Unknown Reset preserve a complete pre-action session before publication. Interrupted saves recover the prior review rather than relying on an in-memory rollback; unchanged watcher notifications do not invalidate an approved file identity.

Files larger than **64 MiB** use reminders only: the extension does not read their full contents or compute content fingerprints. Reminders compare path, existence and size; same-size content edits and timestamp-only changes are intentionally ignored. Files already present when the baseline is established do not produce an initial reminder. Later additions, size changes and deletions do; renames can appear as deletion of the old path and addition of the new path.

Acknowledging a large-file reminder marks that observed path/size state as seen. It does not verify or accept file contents, replace an earlier text baseline, remove earlier Undo evidence, or provide binary Revert. An earlier review remains preserved when a small file grows beyond the limit. If the file becomes small again, normal review resumes against any preserved before-image; missing original content remains Unknown. Use your own Git or software backups for recovery; the extension does not check that those backups exist.

Ordinary commits on the same named branch do not invalidate the review context.

Keep has these additional limits:

- Repositories using Git's **reftable** ref storage are not supported by the current verifier; Keep is refused when the Git state cannot be verified.
- Manually replacing or repointing `.git` or linked-worktree metadata at the same path is not treated as a normal branch switch. Use **Archive and Rebuild Paused Git Baseline** once the repository is stable before continuing.
- A Git repository must have an initial commit before Keep is available, including ordinary same-branch Keep. Creating that commit is a separate user action; DiffTracker does not create it.
- When a restored session contains recorded Git provenance, Keep is refused if the VS Code Git monitor is unavailable (for example, the Git extension is disabled, missing or fails to start). Restore Git monitoring before retrying; switching to non-Git behavior does not bypass that saved provenance.

Use **Code Diff Tracker: Restore Archived Git Review** from the Command Palette to restore the latest review saved by Archive and Rebuild. Preview the repository, branch/HEAD, workspace root and saved baseline evidence, then confirm replacement of the current DiffTracker review state. Return to the archived branch yourself before restoring; the command never switches branches or changes Git history or workspace files.

Restoration supports one workspace root and one repository, with matching root identities and monitoring scope. A missing/incompatible archive, unverified Git state, merge/rebase, dirty editor or pending scope/recovery operation blocks restoration. Any remaining Git pause is cleared only after the archived context is validated. Current disk content is reconciled against the archived before-images; unknown before-images stay unknown.

Restoration preserves the archive's recording state. Active archives resume tracking; stopped archives receive one bounded reconciliation, including later-added files, and remain stopped. Temporary watchers verify the restore transaction and are released for a stopped session. A stopped current session can still restore an active archive. **Start Recording** creates a fresh baseline from current files; it does not resume an archived baseline.

Archive and Rebuild replaces the latest archive. JSON storage uses `session-state.archive.json` and saves the current state to `session-state.pre-restore.json` before restoring an archive. SQLite keeps the archive in both databases and verifies the previous state before publishing a replacement. Remote-WSL uses the WSL extension host's storage. Recovery pauses if the saved progress cannot be verified.

### Created and deleted files

Code Diff Tracker does not automatically delete a file when a Revert or Undo operation would remove a file that was absent from the baseline. VS Code does not expose a conditional, version-checked delete primitive, so automatic deletion could destroy newer work. Inspect and delete the file manually, then retry the operation if required. Batch Revert reports that item as a conflict and continues with other eligible files.

When restoring a deleted file, Code Diff Tracker publishes fully written content without overwriting a destination that appeared concurrently. If the destination already exists or the filesystem cannot provide the required safe publication behavior, the action reports a conflict.

### Baseline and ignore provenance

A newly discovered path is classified as a new file only when Code Diff Tracker has sufficient baseline-scan provenance to prove that it was absent. Files exposed by changed ignore rules, or restored from older sessions without compatible scan provenance, remain pending with an unknown baseline until an explicit rebuild. Existing known baselines are preserved.

Changes to folder-scoped or nested ignore semantics may invalidate older scan provenance even when the visible rule text is unchanged.

### Unsupported or unsafe files

Within the effective monitoring scope, binary files, unsupported text encodings, UTF-8 BOM files and oversized resources are represented as read-only opaque changes when sufficient evidence is available. Unreadable resources and unknown before-images retain their uncertainty and reasons. They are not decoded and written speculatively. Paths outside the workspace and unsafe target identities remain excluded or safely refused. Pure line-ending-style changes are treated as no logical content change.

New snapshots and recovery records preserve POSIX file permission bits, including executability. Older sessions without mode metadata cannot reconstruct original permissions. Missing parent directories created during recovery use private permissions (`0700`, subject to umask); existing directory permissions are not changed. Directory ACLs and historical directory modes are not reconstructed automatically.

### Automation-only mode

Automation-only mode conservatively retains editor changes when their source cannot be proven. Saving a document does not silently accept those changes. Extensions can use the automation-session API described under **Extension Settings** to identify their own edits.

## Installation

### Marketplace

Search for **Code Diff Tracker** by publisher `lengmh`, or run:

```bash
code --install-extension lengmh.code-diff-tracker
```

### From VSIX

1. Download the `.vsix` and its `.sha256` file from the same [GitHub Release](https://github.com/lengmh/DiffTracker/releases). Compare the VSIX SHA-256 with the checksum before installing.
2. Open VS Code.
3. Open Extensions (`Cmd+Shift+X` / `Ctrl+Shift+X`).
4. Open the Extensions menu and select **Install from VSIX...**.
5. Select the downloaded file.

## Requirements

- VS Code `^1.80.0`
- The extension requires a trusted workspace. The bundled SQLite engine targets Windows x64 and glibc-based Linux x64. On platforms without a bundled module, SQLite storage requires a compatible built-in `node:sqlite`. On VS Code 1.80, Native Review opens a single-file diff instead of Multi Diff.

## Extension Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `diffTracker.showDeletedLinesBadge` | `true` | Show a badge indicating deleted lines |
| `diffTracker.showCodeLens` | `true` | Show CodeLens actions (Revert/Keep) above change blocks |
| `diffTracker.highlightAddedLines` | `true` | Highlight added lines with green background |
| `diffTracker.highlightModifiedLines` | `true` | Highlight modified lines with blue background |
| `diffTracker.highlightWordChanges` | `true` | Highlight word-level changes within modified lines |
| `diffTracker.defaultOpenMode` | `webview` | Changed-file opening mode; select `nativeReview` for version-bound text snapshots with WebView fallback for opaque/unknown resources |
| `diffTracker.nativeQuickDiff` | `false` | Separate opt-in Quick Diff provider whose menu opens a fresh Native Review snapshot |
| `diffTracker.monitoringScope` | `rules` | Requested `rules` or `wholeWorkspace` mode; expansion requires local consent and preparation |
| `diffTracker.watchInclude` | `[]` | Structured literal workspace-relative includes, managed with the scope editor |
| `diffTracker.webviewDiffStyle` | `split` | Initial WebView layout: `split` (side by side) or `unified` (one column) |
| `diffTracker.webviewWordWrap` | `false` | Wrap long lines in a new WebView panel |
| `diffTracker.webviewExpandUnchanged` | `false` | Expand all unchanged context lines in a new WebView panel |
| `diffTracker.openWebviewBeside` | `false` | Open WebView diff in a side editor group instead of the current editor group |
| `diffTracker.watchExclude` | `[]` | Structured explicit exclusions without `!` negation; legacy string entries retain compatibility until migration |
| `diffTracker.ignoredCacheDirectories` | `["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"]` | Directory names ignored by default in Rules mode |
| `diffTracker.useSQLiteStorage` | `false` | Migrate workspaces as they open after reload. Machine setting; turning it off does not undo migration. |
| `diffTracker.onlyRecordReviewableText` | `true` | Record new writable, supported text files that normally open in the text editor |
| `diffTracker.reviewableTextExtensions` | `[]` | Allow additional text suffixes such as `.svg` in text-only mode |
| `diffTracker.autoRevealNextChange` | `false` | After a single inline or Webview Keep or Revert, reveal the next pending block in this file |
| `diffTracker.autoOpenNextPendingFile` | `false` | Open the next pending file after successful single-file review, only when the current file has no remaining review |
| `diffTracker.enableSourceTracking` | `false` | Opt in to experimental source hints for Vibe Coding Only; baseline and coverage warnings remain visible when off |
| `diffTracker.onlyTrackAutomatedChanges` | `false` | Track external/tagged automation edits while retaining uncertain editor edits for explicit review |

Choose the opening mode in **Settings → Display → Default open mode**, through **Select Default Open Mode**, or in VS Code settings. The values are `webview`, `inline`, `sideBySide`, `original`, `splitOriginalWebview` and `nativeReview`. Display/highlight settings remain in the sidebar Settings panel; monitoring rules are in **Manage Monitoring Scope**.

WebView display defaults are also available under **Settings → Display**: **WebView default layout**, **WebView default: Wrap**, and **WebView default: Expand**. Expand shows unchanged context, including lines outside the changed hunks. These settings initialize a new panel; an existing panel keeps its toolbar choices during updates, hiding/revealing, and file switches. Close the WebView tab and open it again to apply changed defaults. Toolbar clicks do not rewrite your settings. These defaults do not change the native VS Code diff editor.

When `diffTracker.openWebviewBeside` is enabled, WebView diff opens in a side editor group. By default it opens in the current editor group.

**Only record reviewable text** is on by default. Explicit settings, recorded baselines and pending reviews survive upgrades. The filter checks `workbench.editorAssociations`, built-in media previews and the default editors registered by extensions for custom files and notebooks. Optional previews do not exclude files. PDF and gzip container paths (including `.synctex.gz`) are excluded by default even while a generator is still writing an empty file or a textual prefix. Directory-only discovery still preserves genuinely unknown text before-images, but does not create a new review for a stable unsupported resource with no prior review evidence. During an active text-only recording, a freshly observed external resource that initially looks like text can also be filtered after a verified stable non-text observation, regardless of suffix. A new uncommitted creation that vanishes under its unchanged verified parent is not a review object. Already accepted baselines, restored/retained reviews, open documents and genuine loss of coverage or identity remain protected. If a skipped path later becomes text, an unrecorded before-image is never replaced with a guessed empty one. Writable `.tex`, `.bib` and extensionless text are eligible. If VS Code opens SVG files in an image preview, add `.svg` under **Recording → Additional text extensions** to record them as text. The allowance still requires non-binary UTF-8 without a BOM, at most 5 MiB. A `.txt` name cannot make binary data reviewable.

When enabling the filter from the settings sidebar, choose whether to keep existing reviews or stop tracking verified unsupported items. Only the approved reviews and their Undo history are removed. Dirty editors, read failures and coverage gaps remain unresolved. A previously skipped resource needs **Reset Unknown Baseline (Current Disk State)** before review. Changing the allowance cannot recover missed history. A bounded, conservative membership record protects this rule across restart and may require a baseline reset for another untracked path.

Use **Stop Recording This File or Folder** from Explorer or a pending file/folder context menu to exclude that exact path. If it has pending reviews, confirmation lists those reviews **before** any settings or review state changes; Cancel leaves the scope and review unchanged. Confirmation removes only the selected path’s active review, baselines and Undo entries, without modifying workspace files or rebuilding the workspace baseline. A path with no pending review needs no discard dialog. Resolve existing pending scope requests or legacy migration in **Manage Monitoring Scope** first, and close unsaved scope drafts. Concurrent scope/review changes require a fresh confirmation; failure restores the quick action’s own request where it is still current, never overwriting newer user settings. Workspace roots, ambiguous folder names and paths that cannot be represented exactly by the restricted exclusion grammar are refused without changing settings.

Hover over a tracked change in the source editor to compare removed (`-`) and added (`+`) lines. With **Highlight → Word changes** on, the preview uses your VS Code theme's diff backgrounds and highlights the edited words in place. Bold text keeps edits visible when backgrounds are transparent. Long paragraphs wrap, and very long lines focus on the edit. Turn the setting off for a plain `diff` preview. Open the full review for omitted context.

In the source editor, the **↑ Previous / ↓ Next** CodeLens links move to adjacent blocks in the same file. Enable **Recording → Reveal next change in file** to move after a successful block Keep or Revert in the source editor or Inline Diff. The inline document remains read-only. Its CodeLens actions apply to the reviewed source file. Navigation uses the refreshed line positions and wraps to the first pending block when needed. In the Webview, the same setting selects the next pending block after a successful single-block review.

The separate **Auto-open next pending file** option applies when a single-file action clears the last pending review in that file. It uses stable path order and the configured open mode, wrapping to earlier files if necessary. Failed, stale, cancelled, paused and batch actions do not navigate. Switching editors cancels a pending jump.

When `diffTracker.onlyTrackAutomatedChanges` is enabled:

- Editor events without reliable source information remain pending. Optional source hints require `diffTracker.enableSourceTracking`, which is off by default. Switching it on affects new observations; it does not reconstruct source attribution for earlier edits.
- External tools or CLI processes that modify files on disk are still tracked through file watchers.
- VS Code extensions should call `diffTracker.beginAutomationSession` before applying edits and `diffTracker.endAutomationSession` after they finish.

Example integration from another VS Code extension:

```ts
const sessionId = await vscode.commands.executeCommand<string>(
  'diffTracker.beginAutomationSession',
  { allFiles: true, ttlMs: 30000 }
);

try {
  // Apply WorkspaceEdit or editor edits here.
} finally {
  await vscode.commands.executeCommand('diffTracker.endAutomationSession', sessionId);
}
```

## Upgrade Notes

**From 0.9.1:** Update the existing `lengmh.code-diff-tracker` installation. You do not need to start a new recording, clear pending diffs or enable SQLite. Private comments stay in workspace storage. Enabling project comments does not move existing threads.

Before opting into SQLite, back up the workspace and its extension storage. For a migrated workspace, use a compatible version to resume reviewing. Disabling the setting or reinstalling an older version does not restore the latest progress to JSON. See [Storage and Cleanup](#storage-and-cleanup).

When upgrading from older DiffTracker builds, saved review sessions remain associated with the extension ID that created them. Sessions from `TinyTigerPan.diff-tracker` or earlier `lengmh.diff-tracker` test builds are not migrated automatically to `lengmh.code-diff-tracker`.

This build saves review sessions as **Session V5**, adding bounded stopped-review snapshots to the effective scope and durable gap evidence introduced in V4. Valid V1–V4 sessions remain readable; observation coverage is re-established after activation. Restored older sessions remain in scope-compatibility mode until explicit rule migration and scope preparation succeed. Cancelled or failed migration retains the existing review state.

Version `0.7.2` already stores existence and content identity for opaque files. Upgrading preserves the evidence available in the saved session; it cannot reconstruct a missing historical fingerprint from the current file. Paths without a known before-image or reliable baseline scan remain visibly unknown.

The installed upgrade check uses the official `0.7.2` VSIX and verifies text reviews and ordered legacy rules from V3 through V5 with SQLite enabled. It tests recovery of newly recorded opaque changes across separate VS Code processes, not migration of opaque changes from `0.7.2` or the **Reload Window** menu action.

V5 is incompatible with builds that only read V4 or older formats; downgrade recovery is blocked rather than silently recapturing post-Stop edits or discarding saved review data. Older stopped sessions did not save pending current-content snapshots, so their baselines are preserved in an incomplete, paused state without guessing the missing review. Start or rebuild explicitly when ready. Explicit archived-review restoration retains its documented one-time current-filesystem reconciliation. Preserve the workspace and extension storage before changing versions. Do not delete recovery markers or saved state merely to bypass a compatibility warning.

## Known Issues

- SQLite waits for both copies of each file update. Slow disk synchronization can add up in a batch, and small sessions may be faster with JSON.
- Submit or copy unsent inline replies before disabling project comments or changing workspace folders. Hiding the thread can discard text in the native reply box.
- Pure line-ending-style changes (CRLF/LF only) are treated as no logical content change.
- Unsupported or unsafe files are not eligible for text Keep/Revert actions.
- If you find a reproducible diff/render edge case, open an issue with a minimal file sample.

## Release Notes

Release notes are maintained in [CHANGELOG.md](./CHANGELOG.md).

## Contributing

See the [development guide](docs/development.md) for local setup, checks and packaging.

## License

MIT

## Acknowledgements

[![LinuxDO](https://img.shields.io/badge/Community-Linux.do-blue?style=flat-square)](https://linux.do/)

Discuss, free AI, and get help at [linux.do](https://linux.do/).
