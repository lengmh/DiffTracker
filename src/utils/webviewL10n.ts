import * as vscode from 'vscode';
import { localizeReason } from '../l10n';

const chinese: Readonly<Record<string, string>> = {
    "{0} unmodified line": "{0} 行未更改",
    "{0} unmodified lines": "{0} 行未更改",
    "No newline at end of file": "文件末尾没有换行符",
    "No Error Stack": "无错误堆栈",
    "applied": "已应用",
    "restored": "已恢复",
    "saved": "已保存",
    "conflict": "冲突",
    "invalid": "无效",
    "failed": "失败",
    "cancelled": "已取消",
    "Invalid JSON": "JSON 格式无效",
    "No path provided": "未提供路径",
    "No workspace folders": "没有工作区文件夹",
    "Path is outside workspace": "路径位于工作区之外",
    "Ignore rules not initialized yet": "忽略规则尚未初始化",
    "Workspace path case-sensitivity could not be verified": "无法核验工作区路径的大小写敏感性",
    "Matched an unmonitorable DiffTracker hard boundary": "匹配到 DiffTracker 的不可监控边界",
    "Matched explicit DiffTracker exclusion": "匹配到 DiffTracker 的显式排除规则",
    "Explicit DiffTracker inclusion overrides ordinary ignore policy": "DiffTracker 的显式包含覆盖普通忽略规则",
    "Whole Workspace target scope": "全工作区目标监控范围",
    "Not ignored": "未忽略",
    "Matched ordinary ignore policy": "匹配到普通忽略规则",
    "Matched a Rules cache directory": "匹配规则模式下的缓存目录",
    "Ignored cache directories in Rules": "规则模式下忽略的缓存目录",
    "Edit cache directories in Settings": "在设置中编辑缓存目录",
    "No cache defaults enabled": "已关闭所有默认缓存排除",
    "Remove names in Settings to turn off individual defaults. Explicit includes override these defaults. Whole Workspace does not use them.": "在设置中移除目录名即可逐项关闭。显式纳入优先于这些默认规则，全工作区模式不使用它们。",
    "Matched legacy ignore rules": "匹配到旧版忽略规则",
    "Code Diff Tracker: Manage Monitoring Scope": "Code Diff Tracker：管理监控范围",
    "Manage Monitoring Scope": "管理监控范围",
    "Storage": "存储",
    "Use SQLite (device)": "使用 SQLite（设备级）",
    "Current workspace": "当前工作区",
    "Clean Up Legacy JSON…": "清理旧版 JSON 数据…",
    "Save and Apply validates this draft, confirms expanded access and review discards together, and verifies the resulting observation state. Workspace files are not modified.": "保存并应用会验证此草稿、统一确认范围扩展与放弃审阅的影响，并核对最终监听覆盖状态。此操作不会修改工作区文件。",
    "Requested mode": "请求的监控模式",
    "Rules": "规则模式",
    "Whole Workspace": "全工作区模式",
    "Explicit includes (JSON array)": "显式包含（JSON 数组）",
    "Exclude by extension": "按扩展名排除",
    "Checked extensions are excluded across all workspace roots. These draft controls use the same rules as Explicit excludes: a matching folder name also excludes its contents. Apply the draft to change recording.": "勾选的扩展名将从所有工作区根排除。这里的草稿控件与显式排除使用相同规则：匹配到文件夹时也会排除其所有内容。应用草稿后才会更改记录范围。",
    "Custom extension": "自定义扩展名",
    "e.g. .csv or .tar.gz": "例如 .csv 或 .tar.gz",
    "Add": "添加",
    "Custom extensions in this draft": "此草稿中的自定义扩展名",
    "Remove": "移除",
    "Explicit excludes (JSON array)": "显式排除（JSON 数组）",
    "Save and Apply": "保存并应用",
    "Save Request Only": "仅保存范围请求",
    "Apply Saved Request": "应用已保存的请求",
    "Coverage checks are paused. Choose Apply Saved Request to use the saved rules or Restore Effective Configuration to keep the current rules. Check any remaining warnings separately.": "暂时无法检查监听覆盖。要使用已保存的规则，请选择「应用已保存的请求」；要保留当前生效的规则，请选择「恢复有效配置」。若仍有告警，请单独检查。",
    "Reload": "重新加载",
    "Discard Draft and Reload": "放弃草稿并重新加载",
    "Review Settings Conflict": "审阅设置冲突",
    "Migrate Legacy Watch Rules": "迁移旧版监控规则",
    "Mark Manual Migration Complete": "标记手动迁移完成",
    "Restore Effective Configuration": "恢复有效配置",
    "Dismiss Consent Prompt": "暂缓授权确认",
    "Status": "状态",
    "Retry Saved Review Recovery": "重试已保存审阅的恢复",
    "Discard Saved Session…": "丢弃已保存会话…",
    "Loading…": "正在加载…",
    "Test effective path": "测试有效监控路径",
    "e.g. src/app.ts": "例如 src/app.ts",
    "Test": "测试",
    "Monitoring-scope action in progress…": "正在执行监控范围操作…",
    "Scope operation progress": "监控范围操作进度",
    "Validating the requested scope": "正在校验请求范围",
    "Waiting for your confirmation": "等待你的确认",
    "Writing and verifying Workspace settings": "正在写入并核验工作区设置",
    "Waiting for existing ignore-policy refresh": "等待已有忽略规则刷新完成",
    "Checking candidate scope and paths": "正在预检候选范围及路径",
    "Settling existing file events": "正在处理此前的文件事件",
    "Preparing monitoring rules and ignore policy": "正在准备监控规则和忽略策略",
    "Preparing observation watchers": "正在准备文件监听覆盖",
    "Checking retained reviews and baselines": "正在核对保留的审阅与基线",
    "Scanning and capturing newly included baselines": "正在扫描并捕获新增监控基线",
    "Preparing durable review state": "正在持久化审阅状态",
    "Committing the effective monitoring scope": "正在提交有效监控范围",
    "Verifying observation coverage": "正在核对观察覆盖",
    "Restoring prior scope or settings": "正在恢复原范围或设置",
    "Inspected": "已检查",
    "Captured baselines": "已捕获基线",
    "Elapsed": "已用时",
    "Current stage": "本阶段耗时",
    "Last scope operation": "上次监控范围操作",
    "Workspace settings changed. Your draft is preserved. Review Settings Conflict to keep it, or explicitly discard it and reload.": "工作区设置已更改。草稿仍保留。审阅设置冲突以保留草稿，或明确放弃草稿后重新加载。",
    "Unsaved draft. Save and Apply completes the scope change; Save Request Only leaves it pending.": "草稿未保存。保存并应用可完成范围变更；仅保存范围请求则保留为待确认范围。",
    "Editor matches the saved monitoring request.": "编辑器内容与已保存的范围请求一致。",
    " must be a JSON array": "必须是 JSON 数组",
    "Includes": "包含项",
    "Excludes": "排除项",
    "Fix the Explicit excludes JSON to use these controls. Your draft is unchanged.": "请修正显式排除的 JSON 后再使用这些控件。草稿未更改。",
    "Enter one file extension, such as .csv or .tar.gz. Do not enter paths or wildcards.": "请输入一个文件扩展名，例如 .csv 或 .tar.gz。不要输入路径或通配符。",
    "Testing…": "正在测试…",
    "A scope settings write is still pending. Wait for it to finish.": "范围设置仍在写入。请等待完成。",
    "A monitoring scope action is in progress. Wait for it to finish.": "正在执行监控范围操作。请等待完成。",
    "This Monitoring Scope controller is closed. Reopen it after reloading the window.": "监控范围控制器已关闭。请重新加载窗口后再打开。",
    "No lifecycle blocker.": "没有生命周期阻塞。",
    "Ignored": "已忽略",
    "Monitored": "已监控",
    "A newer editor draft exists. The older save was not performed.": "已有更新的编辑器草稿。未执行旧版保存操作。",
    "Another scope action is in progress; your draft is preserved.": "另一项范围操作正在进行；草稿已保留。",
    "The editor draft or another scope operation changed. Your draft is preserved.": "编辑器草稿或其他范围操作已变化。草稿已保留。",
    "Reload the saved settings before saving this draft.": "保存此草稿前，请重新加载已保存的设置。",
    "Monitoring scope request saved only. It is pending until applied; excluded paths may pause reads.": "仅保存监控范围请求。应用前仍处于待确认状态；排除路径可能暂停读取。",
    "Saved settings changed after this editor loaded. Review the current settings; your draft is preserved.": "编辑器加载后，已保存的设置发生更改。请审阅当前设置；草稿已保留。",
    "Code Diff Tracker: Legacy Global watch rules migrated into this workspace request.": "Code Diff Tracker：旧版全局监控规则已迁移到此工作区的范围请求。",
    "Migration settings or draft changed. Review the current settings; your draft is preserved.": "迁移设置或草稿已更改。请审阅当前设置；草稿已保留。",
    "Save this editor target and mark the legacy monitoring migration as reviewed?": "保存此编辑器中的目标，并标记旧版监控规则迁移已经审阅？",
    "The exact editor target is validated and saved first, then migration evidence is bound to that Scope Revision. The committed legacy policy remains effective until Apply succeeds.": "首先验证并保存编辑器中的确切目标，然后将迁移证据与该范围配置版本绑定。应用成功之前，已确认的旧版策略仍然有效。",
    "Save and Mark Migration Complete": "保存并标记迁移完成",
    "The migration draft or Workspace settings changed during confirmation; newer settings and your draft are preserved.": "确认期间迁移草稿或工作区设置发生变化；较新的设置及草稿已保留。",
    "Migration target saved and reviewed. The effective legacy scope remains unchanged until Apply succeeds.": "迁移目标已保存并审阅。应用成功之前，有效的旧版监控范围保持不变。",
    "Restore Workspace Settings to the currently effective DiffTracker monitoring scope?": "将工作区设置恢复到 DiffTracker 当前的有效监控范围？",
    "Restore Effective Scope": "恢复有效监控范围",
    "Discard the unsaved monitoring-scope draft?": "放弃未保存的监控范围草稿？",
    "Only the editor draft will be replaced by current Workspace Settings. No settings, review or workspace files will be modified.": "仅用当前工作区设置替换编辑器草稿。不修改设置、审阅或工作区文件。",
    "Unsaved draft discarded. Current Workspace settings reloaded.": "未保存的草稿已放弃。已重新加载当前工作区设置。",
    "The draft changed during confirmation and has been preserved.": "确认期间草稿发生变化，已保留草稿。",
    "Keep this draft and use the current settings as its reviewed base?": "保留此草稿，并将当前设置作为已审阅的基准？",
    "Keep Draft and Use Current Base": "保留草稿并采用当前基准",
    "Current settings reviewed. The draft is unchanged and can now be validated against this exact settings version.": "已审阅当前设置。草稿未更改，现在可根据该确切设置版本进行验证。",
    "Draft or settings changed during conflict review; the draft is preserved.": "冲突审阅期间草稿或设置发生变化；草稿已保留。",
    "The unsaved scope editor draft could not be read safely.": "无法安全读取未保存的范围编辑草稿。",
    "Expanded file access:": "扩展文件访问：",
    "Workspace files will not be modified. Other reviews and original baselines are preserved.": "不会修改工作区文件。其他审阅和原始审阅基线均会保留。",
    "Save and apply this monitoring scope?": "保存并应用此监控范围？",
    "Confirm and Apply": "确认并应用",
    "Monitoring scope applied and observation coverage verified.": "已应用监控范围并核对监听覆盖。",
    "An unsaved draft or another scope action is open. Use Save and Apply for this draft; it has been preserved.": "有未保存的草稿或其他范围操作尚未结束。当前草稿已保留，请对该草稿执行保存并应用。",
    "Diff View": "差异视图",
    "Diff: ": "差异：",
    "Split": "并排",
    "Edit current": "编辑当前文本",
    "Double-click a current line to edit it here": "双击当前行可原地编辑",
    "Preview": "预览",
    "Resume editing": "继续编辑",
    "Original text": "原始文本",
    "Current text draft": "当前文本草稿",
    "Discard draft": "放弃草稿",
    "Continue in editor": "在编辑器中继续",
    "Save": "保存",
    "Finish or discard this draft before switching files.": "请先完成或放弃当前草稿，再切换文件。",
    "Open a saved, writable text change while recording to edit it here.": "请在录制期间打开已保存、可写的文本修改后再编辑。",
    "The draft is unavailable or too large to apply.": "草稿已失效或过大，无法应用。",
    "This review changed. Copy your draft before discarding it.": "审阅内容已变化，请先复制草稿再放弃。",
    "Previous": "上一份",
    "Next": "下一份",
    "Previous change": "上一处",
    "Next change": "下一处",
    "Change {0} of {1}": "第 {0} 处，共 {1} 处",
    "Unified": "合并",
    "Wrap": "自动换行",
    "Expand": "展开",
    "Keep All": "全部保留",
    "Reject All": "全部撤销",
    "Loading diff...": "正在加载差异…",
    "Failed to load local @pierre/diffs bundle.": "无法加载本地 @pierre/diffs 包。",
    "Another review action is in progress": "另一项审阅操作正在进行",
    "Review target is unavailable; reopen the file": "审阅目标不可用；请重新打开文件",
    "This review is no longer available to undo": "该审阅操作已无法撤回",
    "Text restored in the source editor. Save the file to persist Undo.": "文字已恢复到源码编辑器缓冲区。请保存文件以持久化撤回操作。",
    "Action did not complete": "操作未完成",
    "Unknown error": "未知错误",
    "Acknowledge Reminder": "确认提醒",
    "Acknowledge": "确认",
    "Dismiss this metadata reminder only; preserve prior review evidence and Undo": "只关闭此元数据提醒，保留此前的审阅证据及撤销记录",
    "Acknowledge this read-only file identity without modifying the workspace file": "确认此只读文件的身份，不修改工作区文件",
    "Accept all text changes in this file": "保留此文件中的全部文本更改",
    "Baseline: missing": "审阅基线：不存在",
    "Baseline: exists": "审阅基线：存在",
    "Current: missing": "当前：不存在",
    "Current: exists": "当前：存在",
    "Baseline SHA-256: ": "审阅基线 SHA-256：",
    "Current SHA-256: ": "当前 SHA-256：",
    "Undo": "撤销",
    "Keep": "保留",
    "Revert this change (block {0})": "撤销此更改（第 {0} 块）",
    "Accept this change (block {0})": "保留此更改（第 {0} 块）",
    "Current: deleted": "当前：已删除",
    "Large-file metadata reminder": "大文件元数据提醒",
    "Large-file reminder acknowledged": "已确认大文件提醒",
    ". Content was not compared; same-size content edits are not detected. ": "。未比较内容；无法检测大小不变的内容编辑。",
    "Acknowledge dismisses only this reminder and preserves prior review evidence and Undo.": "确认仅关闭此提醒，保留此前的审阅证据及撤销记录。",
    "Prior review evidence and Undo are still retained.": "此前的审阅证据及撤销记录仍然保留。",
    " The prior review remains pending; no content baseline was accepted.": "此前的审阅仍待处理；未接受内容基线。",
    "Read-only file change: ": "只读文件更改：",
    "Content is not text-reviewable": "内容无法进行文本审阅",
    "Review status unknown: ": "审阅状态未知：",
    "Evidence is incomplete": "证据不完整",
    "Empty file deleted — Keep or Revert this file.": "空文件已删除，可保留或撤销此文件的更改。",
    "Empty file created — Keep or Revert this file.": "空文件已创建，可保留或撤销此文件的更改。",
    "No changes detected": "未检测到更改",
    "Scope operation interrupted: {0} Check the effective scope in Status; your draft is preserved.": "范围操作已中断：{0}。请在状态中检查有效监控范围；草稿已保留。",
    "Request save did not complete: {0} Your draft is preserved.": "范围请求未保存完成：{0}。草稿已保留。",
    "Code Diff Tracker: Legacy rule migration needs attention. {0}{1}": "Code Diff Tracker：旧版规则迁移需要处理。{0}{1}",
    "Migration did not complete: {0} Check the saved request and effective scope; your draft is preserved.": "迁移未完成：{0}。请检查已保存的范围请求及有效监控范围；草稿已保留。",
    "Restore did not complete: {0}": "恢复未完成：{0}",
    "Discard {0} pending review item(s):": "放弃 {0} 项待审变化：",
    "Current Workspace monitoring request:\n{0}\n\nYour editor text will be preserved. No settings or review will change. Save and Apply will validate this draft against this exact version before applying it.": "当前工作区的监控范围请求：\n{0}\n\n编辑器文本将保留。不修改设置或审阅。保存并应用会先根据此确切版本验证草稿，再应用。"
};

export function webviewLanguage(): string {
    const locale = (vscode.env?.language ?? 'en').toLowerCase().replace(/_/g, '-');
    return locale === 'zh' || locale === 'zh-cn' || locale === 'zh-sg' || locale === 'zh-hans' || locale.startsWith('zh-hans-') ? 'zh-CN' : 'en';
}
export function webviewDictionary(): Readonly<Record<string, string>> {
    return webviewLanguage() === 'zh-CN' ? chinese : {};
}
export function webviewText(message: string, ...args: unknown[]): string {
    const dictionary = webviewDictionary();
    const translated = Object.prototype.hasOwnProperty.call(dictionary, message) ? dictionary[message] : message;
    return translated.replace(/\{(\d+)\}/g, (match, index: string) => Number(index) < args.length ? String(args[Number(index)]) : match);
}
export function webviewMeta(): string {
    // Inert metadata; escape attribute delimiters and markup; no inline JS is required.
    return JSON.stringify(webviewDictionary()).replace(/&/g, '&amp;').replace(/"/g, '&quot;')
        .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
export function webviewReason(reason: string): string;
export function webviewReason(reason: undefined): undefined;
export function webviewReason(reason: string | undefined): string | undefined;
export function webviewReason(reason: string | undefined): string | undefined {
    if (reason === undefined || webviewLanguage() !== 'zh-CN') { return reason; }
    const direct = webviewText(reason);
    if (direct !== reason) { return direct; }
    // Preserve exception text and paths literally while translating surrounding
    // explanation. The pattern is built only from this built-in catalog.
    if (reason.length > 1536) { return localizeReason(reason); }
    for (const pattern of Object.keys(chinese).filter(key => /\{0\}/.test(key))) {
        const escaped = pattern.split(/\{\d+\}/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        const match = new RegExp('^' + escaped.join('([\\s\\S]*?)') + '$').exec(reason);
        if (match) { return webviewText(pattern, ...match.slice(1)); }
    }
    return localizeReason(reason);
}

/** Translate human-readable leaves of a diagnostics copy, not IDs or settings. */
export function webviewDiagnostics<T>(value: T): T {
    if (webviewLanguage() !== 'zh-CN') { return value; }
    const visit = (item: unknown, field?: string): unknown => {
        if (field === 'rawRequested' || field === 'effective' || field === 'requestRoots' ||
            field === 'legacyGlobalRules' || field === 'legacyCommittedRules') { return item; }
        if (typeof item === 'string') {
            return field === 'reason' || field === 'message' || field === 'expansionReasons' || field === 'warnings'
                ? webviewReason(item) : item;
        }
        if (Array.isArray(item)) { return item.map(entry => visit(entry, field)); }
        if (item && typeof item === 'object') {
            return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, visit(entry, key)]));
        }
        return item;
    };
    return visit(value) as T;
}
