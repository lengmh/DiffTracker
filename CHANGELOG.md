# Changelog

## 1.0.2

- **Hover previews** now highlight edits directly in the removed and added lines using your theme's diff backgrounds. Long paragraphs wrap, and bold text marks edits even when the theme uses transparent backgrounds. Turn off **Highlight → Word changes** for a plain diff. (#132)

### 中文

- **悬停预览**直接在新旧行中用主题的差异背景色突出改动，不再另列摘要。长段落会自动换行；主题背景透明时，仍可通过粗体辨认改动。关闭 **Highlight → 词级变化** 可恢复普通差异预览。 (#132)

## 1.0.1

- **Hover previews** now highlight the changed words alongside the theme-colored `-` and `+` lines. Long lines focus on the edit. Turn off **Highlight → Word changes** to keep the plain diff preview. (#129)
- **Settings → Storage** and **Manage Monitoring Scope → Storage** now show the device preference and the current workspace's actual storage separately. Enable SQLite there, close other windows for this workspace and reload. JSON remains the default. Turning the preference off does not undo previous migrations. (#130)
- Follow migration and cleanup progress without keeping the settings page open. Migration keeps old JSON copies. After a successful restart verifies both databases, **Clean Up Legacy JSON…** previews the copies and their sizes. Nothing is deleted until you explicitly choose **Delete Listed Copies**.

### 中文

- **悬停预览**在红绿增删行之外突出显示具体改动的词句，长行优先显示改动附近的内容。关闭 **Highlight → 词级变化** 可保留普通差异预览。 (#129)
- **设置 → 存储** 和 **管理监控范围 → 存储** 都可以启用 SQLite，并单独显示当前工作区实际使用的存储方式。启用后，请关闭打开同一工作区的其他窗口，再重新加载窗口。默认仍用 JSON；关闭开关不会撤回已完成的迁移。 (#130)
- 迁移和清理时，即使未打开管理页，也能看到处理进度。迁移会保留旧版 JSON。重启并核验主库和恢复库后，点击 **清理旧版 JSON 数据…** 可预览副本及其大小。只有选择 **删除所列副本** 才会删除。

## 1.0.0

### Review changes

- In a focused Webview, select a block with **Alt+↑ / Alt+↓**, then press **Alt+Y** to keep it or **Alt+N** to revert it (use **Option** on macOS). Enable `diffTracker.autoRevealNextChange` to select the next block after a successful review. The panel reuses unchanged diffs instead of redrawing them on every status update.
- **Ctrl+Z** (**⌘Z** on macOS) undoes the last single-block review in the same Webview. Undoing a Keep restores the review baseline. Undoing a Revert puts the previous text back in the source editor; save it to update the file on disk. A late notification from that same save no longer makes the restored review briefly appear unknown.
- Hover over a change in the source editor to see removed and added lines together in a theme-colored diff. More native view and command labels are available in Simplified Chinese.

### Project comments and agents

- Comments stay private by default. Use **Comments → Manage Agent Integration…** to enable `.difftracker/` for one workspace folder. Moving existing discussions and adding instructions to `AGENTS.md` each require a separate decision. Project comments contain paths and source excerpts; Git ignore rules do not prevent local tools from reading them.
- Ask an agent for a proposal, discuss it inline, then review the result separately. **Confirm Proposal** records your decision; it does not start an agent or edit the source. Ask the agent to proceed in its own session. Thanks to @HR-Leo for the project comment workflow in #116, integrated in #126.

### Recording and recovery

- **Manage Monitoring Scope** shows the current step, elapsed time and available file counts. Coverage warnings offer actions to check or rebuild monitoring without clearing current reviews. If a file event interrupts the final check, the gap stays visible for another check. Save errors are still reported as failures.
- The recorder now excludes project comments even when their storage folder is also open as a workspace root. Enabling project comments no longer invalidates the scan used to recognize unrelated files created while VS Code was closed.
- In text-only mode, newly generated non-text files and short-lived placeholders are less likely to leave false pending entries. Existing reviews and genuinely unknown originals stay protected.
- When you switch to text-only recording, duplicate notifications for an unchanged binary file no longer cancel your choice to stop tracking it. If the file changes or is replaced, its review stays pending.
- SQLite now preserves a mandatory pause across a lost save confirmation or an archive rollback that leaves the session unchanged. If the extension cannot verify that it still owns the store, it reports the failure rather than writing over another window’s session.
- If **Undo Last Revert** restores files but cannot confirm the history update, it reports the file results separately. Reload and check the saved state before retrying.

### Upgrading

- **JSON remains the default.** To use per-file SQLite storage, close other windows on the same workspace, enable `diffTracker.useSQLiteStorage` on the extension host and reload. Each database reuses identical text within the workspace. Both copies must confirm each file, so small saves and batch reviews can still be slower on storage with long sync delays.
- Turning the setting off stops new migrations; it does not convert existing databases back to JSON. Older builds cannot read newer SQLite progress. After a successful restart, **Clean Up Legacy Review Data…** lets you review and optionally remove verified old copies.

### 中文

- 在聚焦的 Webview 中按 **Alt+↑ / Alt+↓** 选择变更块，按 **Alt+Y** 保留、**Alt+N** 撤销（macOS 使用 **Option**）。开启 `diffTracker.autoRevealNextChange` 后，处理成功会自动选中下一块。状态更新时，内容未变的差异不再重复绘制。
- 在同一 Webview 中按 **Ctrl+Z**（macOS 为 **⌘Z**）可撤回上一次单块审阅。撤回保留只恢复审阅基线；撤回撤销会把原文放回源码编辑器，保存后才写入磁盘。上一次撤销的保存通知延迟到达时，已恢复的差异不再短暂变成未知状态。
- 在源码编辑器中悬停可同时预览删除行和新增行，着色随主题变化。补齐部分原生视图和命令的简体中文显示。
- 批注默认保存在私有存储中。通过 **批注 → 管理 Agent 集成…** 为单个工作区文件夹启用 `.difftracker/`。迁移已有讨论、向 `AGENTS.md` 添加指令需分别确认。项目批注含路径和源码片段，即使 Git 已忽略，本地工具仍能读取。
- 可先与 Agent 讨论提案，再单独审阅执行结果。**确认提案** 只记录决定，不会启动 Agent 或改动源码。请在 Agent 会话中明确要求执行。感谢 @HR-Leo 在 #116 中贡献项目批注功能，由 #126 接续集成。
- **管理监控范围** 显示当前阶段、耗时和可用的文件计数。可从告警直接检查或重建监听覆盖，不清除待审内容。文件变化打断最终核验时保留缺口，稍后可重查；真正的保存错误仍报告失败。
- 把项目和批注目录同时作为工作区根打开时，录制仍排除受管批注。启用项目批注不再使无关文件的扫描记录失效，重启后仍可识别离线新增文件。
- 仅记录可审阅文本时，减少新生成的非文本文件和短暂占位文件造成的误报。保留已有待审项和确实缺失原始内容的记录。
- 切换到仅记录可审阅文本时，同一二进制文件的重复通知不再使“停止跟踪”的确认失效。确认期间文件被改写或替换，仍会保留待审项。
- 如果监听覆盖无法保存而被迫暂停，SQLite 现在会在保存回执丢失或归档回滚未改变会话时保留暂停标记。如果无法确认当前窗口仍有写入权，扩展会报告失败，不会覆盖其他窗口的会话。
- **恢复上次撤销** 已改回文件但未能确认历史记录时，分别报告文件结果和历史保存状态。请重新加载并核对后再决定是否重试。
- **默认仍使用 JSON。** 如需用 SQLite 按文件保存，请先关闭打开同一工作区的其他窗口，在扩展宿主所在设备上启用 `diffTracker.useSQLiteStorage`，再重载窗口。每个库在工作区内复用相同正文。每个文件都要等两份副本确认，磁盘同步很慢时，小量保存和批量审阅仍可能较慢。
- 关闭设置只会停止新迁移，不会把已有数据库转回 JSON。旧版本无法读取迁移后的新进度。重启并成功恢复后，可用 **清理旧版审阅数据…** 预览并按需删除已核验的旧副本。

## 0.9.1

### Review changes

- Double-click the current text in a Webview diff to edit it in place. Preview the diff, resume at your selection, or press **Ctrl+S** (**⌘S** on macOS) to save and keep reviewing in the same panel. The original stays read-only. If the source changes, you can copy your draft before discarding it.
- Use **Previous / Next** at the top right to switch files in sidebar order and **↑ / ↓** beside a change to move within a file. In the source editor, use **↑ Previous / ↓ Next** or turn on **Reveal next change in file** to advance after keeping or reverting a block.
- Reverting a block saves only the affected file, even with Auto Save off. **Keep** accepts saved text without rewriting it. Use **Undo Last Keep** to restore the last eligible file or block review. In the matching source editor, **Ctrl+Z** (**⌘Z** on macOS) can undo that Keep before you type or switch editors.
- Create and edit your own comments and replies below the selection. Drafts survive a moved or missing selection, and an older draft cannot overwrite a newer conversation. Thanks to @HR-Leo for the inline editor and draft handling in #104.

### Recording defaults

- **Only record reviewable text** is now on by default for new resources. Upgrades preserve explicit settings, recorded baselines and pending reviews. Use `diffTracker.reviewableTextExtensions` to include additional text formats.
- Rules mode now skips `__pycache__`, `.pytest_cache`, `.mypy_cache` and `.ruff_cache` by default. Adjust `diffTracker.ignoredCacheDirectories` to keep watching any of them.

### Fixed

- Restore recording after a burst of directory activity during startup and reduce repeated coverage warnings while active folders change.
- In Rules mode, stop showing stale directory coverage warnings for folders that `.gitignore` excludes and that have no pending review or monitored descendants. Restore the warning if the folder comes back into scope.
- When a pending scope blocks coverage checks, show **Pending Scope** above **Monitoring Coverage Limited** and point to the saved request before offering another exclusion.
- Keep a coverage recheck available when a parent folder takes over a child folder's unfinished watcher setup during a burst of file changes.
- On Linux, distinguish rapidly recreated directories from their previous instances so that file creation evidence and directory watches do not carry over incorrectly.
- On Windows, handle brief sharing conflicts when saving review comments. If the conversation changed or a reply arrived, preserve it instead of overwriting it.

### 中文

- 在 Webview 中双击当前版本的文本即可原地编辑。可预览差异后回到原选区，也可按 **Ctrl+S**（macOS 为 **⌘S**）保存并继续审阅。原文保持只读。若源文件有新变化，可以先复制草稿再放弃。
- 在 Webview 右上角用 **上一份 / 下一份** 按侧栏顺序切换文件，在修改块旁用 **↑ / ↓** 定位。源码编辑器中可点 **↑ 上一处 / ↓ 下一处**，也可开启 **自动定位文件内的下一处变更**，在保留或撤销一处后自动跳转。
- 逐块撤销后自动保存目标文件，即使关闭了自动保存也能继续审阅。**保留** 只更新审阅基线。用 **撤回上次保留** 可恢复最近一次符合条件的单文件或单块审阅，在对应源码编辑器中输入或切走前也可按 **Ctrl+Z**（macOS 为 **⌘Z**）撤回。
- 可在选区下方新建和编辑自己的批注与回复。原文移动或消失时保留草稿，讨论有更新时阻止旧草稿覆盖新内容。感谢 @HR-Leo 在 #104 中贡献行内编辑和草稿保留功能。
- 新资源默认开启 **仅记录可审阅文本**。升级时保留显式设置、已有基线和待审修改。可用 `diffTracker.reviewableTextExtensions` 额外纳入其他文本格式。
- 规则模式默认忽略 `__pycache__`、`.pytest_cache`、`.mypy_cache` 和 `.ruff_cache` 四类缓存目录。可通过 `diffTracker.ignoredCacheDirectories` 调整。
- 修复启动期间目录密集变动可能导致录制恢复失败的问题，减少活跃目录反复出现的覆盖告警。
- 在规则模式下，已被 `.gitignore` 排除且没有待审阅内容或受监控子项的目录不再显示过期的覆盖告警。重新纳入监控后，仍待复查的告警会恢复。
- 当待处理的监控范围阻止覆盖检查时，在覆盖告警上方显示 **Pending Scope**，引导用户先处理已保存的请求，再检查覆盖或添加排除项。
- 修复批量文件变动时父目录接管尚未完成的子目录监听，可能使父、子目录同时残留覆盖告警的问题。
- 修复 Linux 快速删除并重建同名目录时，可能沿用旧目录创建证据和监听的问题。
- Windows 保存批注时可处理短暂的文件占用；如果对话已更改或收到新回复，则保留现有内容，不强行覆盖。

## 0.9.0

### New

- Add Simplified Chinese localization for the VS Code extension UI and Webview review/settings surfaces. English remains available and is the fallback.
- Add local **Review Comments** for selections in trusted workspaces. Use the Comments view or inline threads to discuss changes, import versioned replies from a local agent, resolve or reopen conversations, and reattach comments to a new selection. No AI service is called by the extension. Thanks to @HR-Leo for the original contribution in #74, integrated through #78.

### Fixed

- Keep saved conversations readable after source files disappear and open recorded deletion diffs when a reviewable before-image exists. Interrupted comment writes can recover without dropping an active writer's lock; an agent reply from an older revision is preserved and reported when it arrives during a conflicting update.
- Reconcile scan-first observations when later evidence proves a file was newly created in a monitored directory, including common copy-in workflows. Unproven before-images still remain **Unknown**.
- Improve persistence when the extension host shuts down and restore unstarted configured monitoring scopes without a misleading partial-scan warning.

### 中文

- 新增简体中文界面，覆盖 VS Code 原生界面及 Webview 审阅、设置界面。
- 新增本地审阅批注：支持选区批注、导入本地 Agent 的版本化回复、解决或重开讨论，以及重新关联到选区。感谢 @HR-Leo 的原始贡献（#74，由 #78 纳入）。
- 源文件删除后仍可查看保存的批注；有可靠删除前内容时可审阅删除差异。修复批注写入中断后可能卡住的问题。
- 当监控目录中新复制进来的文件后来获得可靠的创建证据时，纠正误报 **Unknown** 的情况；缺少证据时继续保留 **Unknown**。改进扩展宿主关闭时的会话保存，并修正未开始录制的监控范围恢复提示。

## 0.8.17

- Add **Exclude by extension** in Manage Monitoring Scope. Select common extensions or enter a custom suffix, then use Save and Apply. Existing rules are preserved; matching folder names also exclude their contents.
- When enabling **Only record reviewable text**, choose whether to retain existing reviews or stop tracking verified non-reviewable items. Unverified reviews and unrelated Undo entries are preserved.
- Make the eye-button exclusion apply only the selected file or folder. Preserve compatible unsaved scope edits and combine any required draft or pending-review confirmation into one prompt.

## 0.8.16

- Add explicit Check and Rebuild Observation Coverage actions so users can verify or reinstall watcher ownership without replacing review baselines, pending diffs, Unknown evidence or Undo history.
- Preserve ignored-path baseline reset cleanup and host workspace-churn safety across the new coverage recovery flow.

## 0.8.15

- Fix baseline reset cleanup so ignored paths with stale unknown evidence are retired only after a successful, policy-consistent reset; failed or racing resets preserve unresolved state for retry.
- Stabilize the VS Code Host harness around transient multi-root workspace churn so scope-transaction coverage waits for settled roots without weakening production guards.

## 0.8.14

- Retire deleted directory coverage obligations after verified absence and reliable reconstruction observation. Preserve deletion reviews, original baselines and Undo without requiring permanent exclusions, a baseline rebuild or empty replacement directories.
- Preserve observation and exact file-creation evidence across directory replacement, Recheck, bounded-budget recovery, persistence and interrupted-session recovery. Unproven before-images remain Unknown; genuine identity, permission, watcher and storage failures remain Limited.
- Keep legacy and configured review state consistent during directory reconstruction and stopped-session policy changes. Reconcile missing tracked descendants without discovering unrelated stopped-session files or dropping frozen reviews.
- Reject stale asynchronous snapshots after newer editor observations and successful Keep/Revert actions, while allowing newer valid observations to complete when an older action is refused.
- Make experimental source hints opt-in with `diffTracker.enableSourceTracking`, disabled by default. Toggling respects existing Workspace preferences and updates open views without hiding baseline or coverage warnings.
- Show distinct lifecycle, recovery, transaction and settings-write blockers in Monitoring Scope. Provide reachable saved-session recovery, clarify legacy compatibility and migration status, and preserve drafts when delayed settings writes settle.
- Known limitations: historical VS Code 1.80 workspace-folder notifications and Windows synchronous fixture-removal failures were not fully attributed. Successful final verification does not establish their underlying causes.

## 0.8.13

- Apply exclusions when the settings file or its directory is already excluded. Require verified exclusion evidence before ignoring notifications, and preserve competing edits, drafts, pending reviews and Undo when identity or scope changes.
- Restore older imported-directory coverage obligations through guarded Recheck without replacing original baselines. Release overlapping watcher bridges only after their replacement is verified, and continue observing later changes.
- Reconcile buffered directory changes and deletions before reporting Recheck completion, including independent nested workspace roots below an excluded ancestor. Preserve revision-bound recovery evidence when activity exceeds the bounded queue or verification cannot finish.
- Keep final scope-operation results available across commands and closed panels. Reject stale migration confirmations instead of overwriting newer settings or drafts.
- Reconcile newly created files when the first read races a write, without depending on another notification. Continuing instability and read failures remain unverified rather than becoming accepted baselines.
- Known limitation: an earlier Windows settings-publication timeout was not reproduced by final verification; its underlying cause remains unconfirmed.

## 0.8.12

- Coordinate exclusion settings saves and Apply across single-folder configuration aliases, delayed readback and missing notifications. Quick exclusions, Save and Apply, Save Request Only and Restore retain their existing confirmation and safety guards.
- Avoid invalidating scope preparation for delayed notifications from an already verified settings-file write. Preserve competing edits, drafts, pending reviews, Unknown before-images and Undo; report saved requests that were not applied and incomplete verification without automatic late Apply or unsafe compensation.
- Expose guarded Recheck from coverage rows and replace obsolete unnamed-event advice that prescribed a baseline rebuild. Retain durable unverified evidence and original baselines when recovery cannot complete.
- Complete necessary directory observation after finite bursts of parent directory notifications without requiring an extra filesystem event. Preserve the original work budgets and continued observation of later file changes.

## 0.8.11

- Automatically reconcile directory creation, imports, renames and finite bursts of activity within bounded observation budgets. Continue observing subsequent file changes without requiring another event or manual Recheck.
- Finish necessary coverage verification from file/folder exclusion, Save and Apply, and Restore in one action. Preserve drafts, cancellation, pending reviews and Undo; retain committed exclusions and report partial completion when verification cannot finish.
- Keep excluded historical coverage gaps dormant through later directory activity and restart. Respect directory-only ignore rules before creating observation obligations, while preserving explicit includes and ordinary-file replacements.
- Attribute unfinished coverage to the scope change that introduced it across retries and recovery; list independent failures separately. Reuse healthy observation owners without raising capacity limits, preserve Unknown before-images, and keep stopped sessions stopped.

## 0.8.10

- Confirm quick file/folder exclusions before saving settings; cancellation preserves review state, concurrent changes invalidate consent, and failed Apply compensates only its own still-current request.
- Let Recheck Observation Coverage recover withdrawn pending-exclusion control gaps against original baselines without accepting changes or bypassing real coverage failures.
- Preserve stopped review snapshots when scope settings change, and retain file/editor events that invalidate an in-flight coverage repair.

## 0.8.9

- Add `diffTracker.onlyRecordReviewableText`, disabled by default, to skip new binary, unsupported-encoding and oversized resources using safe content classification. Preserve existing baselines, pending reviews and Undo; previously skipped content requires an explicit trustworthy baseline before text review.
- Add **Stop Recording This File or Folder** to Explorer and pending-review context menus. Stage exact exclusions through the existing scope manager and Apply confirmation without silently accepting pending changes.
- Add `diffTracker.autoOpenNextPendingFile`, disabled by default, to advance after successful single-file review with no pending content remaining. Preserve stable ordering and cancel navigation after an intervening editor or tab switch; batch actions do not navigate.

## 0.8.8

- Make automatic recording in new workspaces and Git branch archive/rebuild prompts opt-in through `diffTracker.autoStartRecording` and `diffTracker.promptOnGitBranchChange`, both disabled by default.
- Keep stopped reviews quiet: stop background Git snapshot sampling and branch prompts, preserve saved stopped sessions, and defer new baselines and recovery confirmations to explicit Start. Saved recording sessions continue to restore normally.
- Preserve pending review when Start is cancelled, avoid duplicate Start and recovery prompts, and reject archive prompts that became stale after Stop or restart.
- Verify repository, branch and file content at review mutation time while stopped. Reconcile a previously paused session at the next explicit action after returning to its baseline branch, retaining in-flight transaction safety checks.

## 0.8.7

- Fix stopped Clear Diffs restoring obsolete imported-directory coverage warnings after reload. Preserve future recording coverage obligations and safely retire missing imported directories when a new baseline is established.
- Freeze already-captured pending reviews when Recording stops, including after reload and ordinary ignore-setting refreshes. Post-Stop file changes are not added to the review; explicit Start establishes a fresh baseline. Keep/Revert/Acknowledge reject newer disk or dirty-editor edits without changing the frozen review.
- Open stopped side-by-side comparisons with read-only snapshots. Previously opened Live File tabs remain live and are labelled accordingly.
- Cancel older pending Start requests when Clear Diffs is confirmed, including asynchronous recovery/rebuild confirmations; cancelling Clear leaves Start requests untouched.
- Persist stopped-review snapshots in Session V5. Older builds cannot read this format. Older stopped sessions without enough saved current-side evidence are preserved in an incomplete, paused state rather than reconstructed from later file contents. Do not remove recovery markers or mix primary and backup files to force a downgrade.

## 0.8.6

- Keep windows without workspace folders idle, including restoration of recording sessions saved by older versions.
- Ignore Git repositories outside the workspace when establishing or updating review baselines, preventing unrelated repository recovery prompts. Preserve Git safety checks for parent and nested workspace repositories.

## 0.8.5

- Revalidate compatible Git returns without reloading or rebuilding review baselines; retain pending reviews and Undo, and keep in-flight writes blocked after an incompatible transition.
- Allow explicitly selected single-file opaque Acknowledge across verified stable named branches while leaving folder/batch opaque actions, Unknown Reset and Revert guards strict.
- Make shared Acknowledge/Unknown baseline updates recoverable after late persistence failure; reject unobserved content changes and tolerate unchanged notifications during publication.
- Execute ordinary single-file Accept/Acknowledge directly, without routine confirmation dialogs or success notifications.
- Use path/existence/size reminders for files larger than 64 MiB without reading or fingerprinting their contents. Acknowledging a reminder only marks that state as seen; preserve prior review and Undo evidence, and intentionally ignore same-size content or timestamp-only changes.

## 0.8.4

- Allow selected text Keep across stable named branches in the same verified repository and worktree, including file, whole-block, folder and batch actions. Keep updates only the selected DiffTracker review baselines; it does not write workspace files, change Git state or clear the recorded Git pause.
- Preserve strict Revert/Undo guards and the existing Acknowledge/Unknown reset policy. Git/content changes during Keep are rejected or rolled back, with interruption recovery for durable baseline updates.
- Document conservative Keep limits: reftable repositories, manually replaced Git/worktree metadata, branches without an initial commit, and restored Git-backed sessions without a working Git monitor.
- Hide obsolete missing-target supplemental watcher warnings only after the owning subtree is explicitly excluded by committed monitoring scope. Preserve saved uncertainty for re-inclusion, pending or failed Apply warnings, and unrelated review evidence.
- Simplify the user READMEs and keep maintainer release procedures separate.

## 0.8.3

- Add the missing right-click alternatives for coverage-subtree exclusion, text Accept/Revert, read-only Acknowledge, and Unknown Reset Baseline. Retain the existing inline icons, row-category restrictions and shared safety-checked handlers.
- Correct menu regression coverage to verify inline and right-click contributions separately; inline actions are not automatically included in the context menu.

## 0.8.2

- Add **Restore Archived Git Review** to the Command Palette. Restore the most recent Archive & Rebuild review, when compatible, after confirming replacement, with a separate pre-restore backup and current-file reconciliation. Active and stopped sessions are supported; workspace files and Git state are not modified.
- Fail closed when repository identity, monitoring scope, ignore policy or observation coverage changes during archive restoration. Preserve unknown before-images and recovery evidence if restoration cannot finish safely.
- Add a coverage-diagnostic shortcut to stage an exact directory exclusion in Workspace Settings. Preserve existing rules and unsaved scope-editor drafts; applying the scope remains explicit.
- Add category-specific file and folder review actions, including guarded text Accept/Revert, opaque Acknowledge and confirmed current-disk baseline reset for Unknown entries. Protect newer reviews from stale asynchronous reads.
- Clear stale imported-directory coverage warnings after explicit subtree exclusion, and suppress repeated delivered Git-pause dialogs across reactivation while retaining the paused safety state.

## 0.8.1

- Add configurable WebView defaults for Split/Unified layout, Wrap, and Expand (all unchanged context lines) in VS Code settings and the sidebar Display group. Existing defaults remain Split, Wrap off, and Expand off.
- Apply these defaults when a new WebView panel is created. Toolbar choices remain local to the current panel across refreshes and file switches; close and reopen to apply changed defaults.

## 0.8.0

These notes accompany the `0.8.0` source release preparation; they do not announce a published tag, GitHub release or Marketplace package. The merged feature candidate passed its bounded checks; the final release VSIX must separately pass the [release gates](docs/releasing.md) before publication.

- Add file-level text, opaque and unknown review visibility, version-checked **Acknowledge Read-only Change**, and mixed accept/acknowledge semantics. Non-text content is not backed up and cannot be reverted.
- Add the unified **Manage Monitoring Scope** manager, Rules and Whole Workspace modes, local scope-expansion consent, bounded preparation, explicit scope recovery controls and visible observation gaps.
- Persist effective scope and durable gap evidence in Session V4 while retaining supported older session data and blocking incompatible downgrades. Released `0.7.2` already provides opaque identity storage; migration preserves that evidence when present.
- Add bounded supplemental observation and imported-directory watcher handoff for the verified local Windows/Linux scope, without raising resource limits or claiming universal filesystem coverage.
- Add **Recheck Observation Coverage** to reinstall coverage and compare against original review baselines without accepting changes or modifying workspace files.
- Add optional stable-API Native Review with immutable text snapshots, guarded file/full-block Keep/Revert, real Quick Diff navigation and Multi Diff where available. VS Code 1.80 retains the file-picker/single-file Diff fallback.
- Add `nativeReview` to `diffTracker.defaultOpenMode` and the sidebar **Display → Default open mode** picker. The five existing values remain available, the default remains `webview`, opaque/unknown resources use WebView, and Quick Diff remains a separate disabled-by-default opt-in.

Bounded verification includes real installed-product activation and process-restart recovery, released `0.7.2` V3→V4 text/session migration with ordered legacy rules preserved, candidate-created opaque recovery, and mixed-workspace resource checks. It does not prove a physical **Reload Window** click or released-asset opaque migration. Exact candidate/main CI evidence and historical failures are retained in the [bounded RC checkpoint](docs/bounded-rc-checkpoint.md).

## 0.7.2

- Fix **Clear Diffs** immediately recreating unavailable reviews for stable unsupported files. **Stop Recording** followed by **Clear Diffs** now persists an empty stopped session without modifying workspace files.
- Preserve opaque baseline existence and content identity for UTF-8 BOM, binary, invalid-UTF-8, and oversized resources. Detect subsequent deletion, replacement, format changes, and file-to-directory replacement, including changes made while VS Code was closed.
- Unify workspace-scan and repository-rebuild acceptance checks. Concurrent editor and watcher changes remain unresolved, even if an editor is saved or closed before the scan completes; already-captured before-images are not overwritten or downgraded.
- Preserve dirty-editor reviews across identical disk replacement notifications. Clean save, reload, and unchanged create notifications reconcile actual bytes instead of creating false pending reviews or treating unsupported content as a text baseline.
- Preserve newly observed file/editor changes when repository rebuilds roll back after a Git-context change, Stop, or persistence failure.
- Use streaming SHA-256 identity for oversized files so same-size, timestamp-preserving rewrites are detected without loading the entire file into memory. The 5 MiB text-review limit remains unchanged.
- Write session schema **V3** while migrating V1/V2 sessions. Older releases reject V3 rather than silently discard opaque identities; downgrade recovery remains blocked until the user explicitly handles the incompatible state.
- Accept valid finite pre-epoch modification timestamps while retaining strict validation of malformed metadata.
- Add cross-product production regressions for unsupported formats, scan scopes, editor transitions, rollback, persistence, and schema compatibility, plus downgrade checks against the released 0.7.1 source. Verification details are maintained in `docs/opaque-baseline-invariants.md`.

## 0.7.1

- Prevent delayed VS Code Git initialization from being misclassified as a repository appearing after the review baseline.
- Make the initial Git reconciliation boundary emit `ready` before any repository `changed` or `removed` events.
- Add regression coverage for repository open, close, and HEAD-change events that occur while the Git API is still uninitialized.

## 0.7.0

- Publish under the unique Marketplace identity `lengmh.code-diff-tracker` and display name **Code Diff Tracker**.
- Preserve file-existence semantics for empty, created, deleted, and restored files.
- Keep failed or conflicted items visible during file, hunk, and batch review actions.
- Reject stale CodeLens and Webview actions with versioned review tokens.
- Coordinate same-file review actions and session lifecycle callbacks to prevent stale writes.
- Persist versioned sessions atomically with last-known-good recovery, strict migration, and corruption blocking.
- Add bounded **Undo Last Revert** recovery for file, hunk, creation, deletion, and batch reverts.
- Pause review writes when a Git branch, detached HEAD, worktree, or conflict context changes; add explicit archive-and-rebuild recovery.
- Recognize VS Code file-creation events so new text files receive an explicit absent baseline, exclude binary additions from text review counts, and explain that dirty files must be saved before Keep/Revert.
- Add Linux and Windows quality gates, real VS Code Stable Extension Host tests, temporary-repository Git tests, and workspace performance measurements.

## 0.6.0

- Persist recording sessions and workspace baselines across VS Code restarts.
- Add automation-only tracking and automation session commands.
- Add configurable Webview placement and automatic recording on activation.

## Earlier versions

See the repository history for the 0.1.x–0.5.x changes inherited from the upstream project.
