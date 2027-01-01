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
  <a href="#使用方式">Quick Start</a> ·
  <a href="#核心特性">Features</a> ·
  <a href="https://github.com/lengmh/DiffTracker/blob/main/docs/development.md">Docs</a> ·
  <a href="https://github.com/lengmh/DiffTracker/releases">Releases</a>
</p>

# Code Diff Tracker

Code Diff Tracker 是一个 VS Code 扩展，用来记录本地工作区文件变化。受支持文本可查看 Diff，并按块、文件或批量 Keep/Revert；非文本文件提供文件级可见性，身份可核验时可执行 Acknowledge。

可用视图包括行内只读 Diff、VS Code 左右对比、交互式 WebView Diff，以及绑定审阅版本的只读 Native Review 快照。

[English](./README.md)

**升级到 1.0.0** 后，审阅会话仍默认使用 JSON，批注仍默认私有。详见[升级与降级](#升级与降级)和[更新记录](CHANGELOG.md)。

> 本 fork 的扩展 ID 为 `lengmh.code-diff-tracker`。安装前，请禁用或卸载上游
> `TinyTigerPan.diff-tracker`，以及此前用于测试的 `lengmh.diff-tracker` VSIX。
> 这些扩展共享命令、视图和配置名称，不支持同时启用。VS Code 会把各 ID
> 视为不同扩展，因此已保存的待审 session 不会自动迁移。

## 功能截图

| Cursor 风格 WebView（统一视图） | Cursor 风格 WebView（分栏视图） |
| :-----------------------------: | :----------------------------: |
| ![WebView Unified](./resources/webview1.png) | ![WebView Split](./resources/webview2.png) |

| 编辑器行内视图 | 编辑器行内视图（悬停效果） |
| :------------: | :-----------------------: |
| ![Inline 1](./resources/inline1.png) | ![Inline 2](./resources/inline2.png) |

| 行内视图示例 2 | 左右对比视图 |
| :------------: | :----------: |
| ![Diff 2](./resources/diff2.png) | ![Diff 3](./resources/diff3.png) |

## 核心特性

- 审阅操作携带版本，拒绝过期 CodeLens、WebView 和 Native Review 请求
- 默认用 JSON 保存审阅会话，可选用 SQLite 按文件保存，另有独立恢复副本
- 批注默认私有，可按工作区文件夹启用项目批注，与 Agent 讨论并审阅结果
- 文本文件、完整块与批量 Keep/Revert，以及受支持操作的有界 Undo 恢复
- 非文本和未知变化的只读可见性，以及可核验不透明变化的 Acknowledge
- Rules / Whole Workspace 监控范围、本机范围扩展确认和有界准备
- 统一范围管理器、监听覆盖诊断与独立 Recheck 恢复入口
- Git 分支、detached HEAD、worktree 和冲突上下文改变时保留审阅，并限制回滚操作
- 新工作区默认保持停止；重启后恢复原有录制状态与未处理的变化
- 监听有效范围内的文件变化，包括外部工具对磁盘文件的修改
- 工作区相对路径分组、编辑器高亮、删除行徽标、CodeLens 和悬停说明
- WebView 的统一 / 分栏、换行、展开和文件级操作，以及可配置的打开位置
- 可选的原生只读审阅快照与独立启用的 Quick Diff provider
- 仅跟踪自动化改动模式；来源不明的编辑保留待审

## 界面语言

扩展随 VS Code 的显示语言切换。在命令面板运行 **Configure Display Language**（配置显示语言），选择简体中文（`zh-cn`）并重载 VS Code。默认界面仍为英文。如果切换语言或更新扩展后，原生视图标题或顶部按钮仍显示旧语言，请先重载 VS Code 窗口。切换语言不需要清除审阅基线。

## 使用方式

1. 在 VS Code 左侧 Activity Bar 中打开 **Code Diff Tracker**。
2. 执行 **Start Recording** 建立基线。新工作区默认保持停止；新范围或范围扩展可能先需要本机确认：
   - `Code Diff Tracker: Start Recording`
   - `Code Diff Tracker: Stop Recording`
   - `Code Diff Tracker: Toggle Recording`
3. 在工作区中编辑文件，或通过外部工具改动文件。
4. 在 **Change Recording** 面板中点击已变更文件，按默认模式打开 Diff。
5. 也可以通过右键菜单或编辑器标题栏切换其他查看方式：
   - Inline Diff
   - Side-by-Side Diff
   - Webview Diff
   - Original File
   - Split: Original | Webview
   - Native Review Snapshot
6. 在 WebView Diff 右上角用 **上一份 / 下一份** 按侧栏顺序切换待审文件。块旁的 **↑ / ↓** 在当前文件内定位上一处或下一处变更。浏览不会保存文件或改变审阅状态。可逐块 **撤销 / 保留**，也可整文件 **全部保留 / 全部撤销**。
7. `Code Diff Tracker: Clear Pending Diffs` 在录制中会以当前工作区状态重建基线；停止录制后会清除已保存的基线和 Undo 历史，重载后仍保持停止。该命令不会修改工作区文件或未保存的缓冲区。

**检查监听覆盖**（`diffTracker.recheckObservationCoverage`）可从命令面板或设置中的工具组执行。它适用于正在录制、基线已就绪的已配置范围：检查现有监听，并按原审阅基线进行一次有界核对，保留文本、不透明和未知待审状态。停止录制、存在待处理范围或恢复操作、编辑器有未保存修改时会拒绝执行。核对期间有文件活动、覆盖不受支持或资源超限时，覆盖缺口继续可见；解决原因后可重试。范围操作会自动完成本次必要核对；未解决的观察故障仍可通过 Recheck 按原基线重试：没有变化的文件不再作为 Unknown 显示；真正缺少原始内容的文件仍须在覆盖验证成功后单独确认 Reset。该命令不接受修改、不重建基线，也不写回工作区文件。

监听覆盖或监控范围警告会根据当前状态提供「检查监听覆盖」「重建监听覆盖」或「管理监控范围」入口。点击前后均核对当前状态；关闭或忽略通知不会执行操作，这些入口也不会清除或重建审阅基线。

**Webview 快捷键审阅：** 点击变更行或块旁的按钮区域，也可以按 **Alt+↑ / Alt+↓**（macOS 为 **⌥↑ / ⌥↓**）选中待审变更块。选中后，块旁按钮显示边框，工具栏显示当前位置。按 **Alt+Y** 保留、**Alt+N** 撤销（macOS 为 **⌥Y / ⌥N**）。快捷键只在当前聚焦的 Webview 审阅中生效；未选中变更块、正在输入或编辑草稿时，不会保留或撤销。开启 `diffTracker.autoRevealNextChange` 后，单块审阅成功时自动选中本文件下一处待审变更。在同一个聚焦的 Webview 中按 **Ctrl+Z**（macOS 为 **⌘Z**），可以撤回最近一次成功的单块审阅：撤回保留恢复之前的审阅基线，不修改源码；撤回撤销将之前的文本恢复到源码编辑器缓冲区，需保存才能写入磁盘（自动保存也可能完成保存）。只支持一步，切换文件或审阅上下文失效后不可用，不影响其他文本编辑或批量操作。

### 在 Webview 内编辑当前文本

记录期间，在受信任的本地工作区打开已保存、可写的文本修改。双击当前版本中的文字即可原地编辑，也可以点 **编辑当前文本**。并排视图在右侧编辑，左侧原文只读。合并视图使用整行宽度编辑当前文本，删除行不能编辑。编辑时行号和差异底色随输入更新。点 **预览** 可查看完整差异，点 **继续编辑** 可回到输入处。

编辑时按 **Ctrl+Z** 撤回草稿输入。点 **保存** 或按 **Ctrl+S**（macOS 为 **⌘S**）会保存目标文件并留在 Webview，之后可在源码编辑器中撤销这次文本修改。只有点 **在编辑器中继续** 才会打开源码，把草稿交给编辑器处理。点 **放弃草稿** 可回到审阅。

切换文件前请先完成或放弃草稿。草稿仅保存在打开的面板中。文档、审阅版本或会话发生变化时，请先复制草稿再放弃或关闭面板。已删除文件、停止记录后的快照、暂不支持的资源及无法核验的审阅保持只读。

### 可选的 Native Review

在 **Settings → Display → Default open mode** 中选择 **Native Review**，或在 VS Code 设置中将 `diffTracker.defaultOpenMode` 设为 `nativeReview`。点击变化文本文件后会打开只读 Native Review 快照；不透明和未知资源回退到 WebView。默认值仍为 `webview`，其他查看方式仍可使用。

也可以对当前变化文件运行 **Open Native Review Snapshot**，或通过 **Review Text Changes Natively** 打开多文件视图。两侧均为绑定审阅版本的只读快照。VS Code 1.80、不提供 Multi Diff 的宿主以及超过 50 个待审文本的情况，使用明确的文件选择器和单文件 Diff 回退。50 只限制一次 Multi Diff 展示，不改变监控容量。

在快照 **current 侧编辑器内右键**，可执行 **Keep Reviewed File**、**Revert Reviewed File**，或对准确选中的一个完整块执行 Keep/Revert。部分选区、含删除行的块、过期快照或目标不明确时会拒绝。块无法安全映射时使用文件级审阅。

**逐块撤销（Revert）** 把选中的修改块恢复到基线，只保存该文件，即使关闭了自动保存也会生效。在源码编辑器内按 **Ctrl+Z**（macOS 为 **⌘Z**）可恢复撤销前的文本。关闭自动保存时，需要再保存一次才能把恢复的文本写回磁盘。

如果保存时格式化或运行代码操作可能改写其他行，或清理空格、调整文件尾换行会改变结果，扩展会在逐块撤销前提示并停止。保存后还会核对编辑器和磁盘。其他扩展仍可能在保存期间改写内容。核验失败时，请先检查源码、待审修改和恢复记录，再决定是否重试。

**保留（Keep）** 将已保存的文本纳入审阅基线，源码保持原样。用 **撤回上次保留（Undo Last Keep）** 可恢复本次会话中最近一次单文件或单块保留前的基线和待审修改。也可以在对应源码编辑器中、输入或离开前按 **Ctrl+Z**（**⌘Z**）。继续输入后，快捷键由编辑器处理。批量操作和 Git 暂停期间的保留不启用此快捷键。会话、监控范围、已接受的基线或源码发生变化时，撤回可能失效。

`diffTracker.nativeQuickDiff` 是独立开关，默认仍为 `false`；选择 Native Review 不会自动启用它。显式启用后可使用 **Code Diff Tracker Review** gutter provider。它的 **Open Native Review Snapshot** 菜单只打开新审阅，不直接应用缺少版本信息的 Quick Diff hunk。非文本和未知资源继续保留在原有 Changes 视图。

## 本地批注与 Agent 回复

1. 在受信任的本地工作区打开 `.tex` 或其他文本文件，选中原文，右键选择 **添加审阅批注**，或按 **Alt+C**。在选区下方输入批注，按 **Enter** 换行，点击 **添加批注** 保存。点击 **取消** 放弃草稿。批注不改动源码，停止记录时也能使用。
2. 打开 **Code Diff Tracker → 批注**，点击批注即可选中原文并查看讨论。可按待处理、待讨论、待审阅、重新打开和已解决筛选。
3. 保存文件。如果要审阅 Agent 的后续改动，先确认记录已开启且覆盖目标文件。**复制 Agent 指令** 可分享所选文件夹中等待回复的批注，不受当前筛选条件影响。具体用法见下文。
4. 回复会自动显示，必要时点击 **刷新批注**。右键批注选择 **审阅文件更改**，查看该文件已记录的差异。行内或侧栏回复会重新打开讨论。**解决批注** 和 **重新打开批注** 由你操作，与保留、撤销更改相互独立。
5. 要永久删除整条讨论，右键侧栏中的批注，选择 **删除批注**，或点击行内批注标题栏的垃圾桶。删除后无法撤销。若新回复或编辑冲突阻止删除，批注及其历史回复都会保留。若批注已删除但有旧回复文件未能清理，扩展会提示剩余文件名。源文件和已记录的更改不受影响。要保留讨论历史，请选择 **解决批注**。
6. 点击 **批注** 面板标题栏的垃圾桶，或在命令面板中选择 **Code Diff Tracker: 删除全部批注…**。核对各项目路径和数量后确认。这会永久删除所列存储中的批注和回复，包括已解决、需要重新定位和被筛选隐藏的批注，不包括已停用的项目批注或迁移备份。确认期间新增或更新的批注会保留。

将鼠标移到自己写的批注或回复上，点击铅笔图标即可行内编辑。也可以右键侧栏批注，选择 **编辑批注** 修改首条消息。点击 **保存** 提交，点击 **取消** 恢复原内容。在同一讨论中，请先结束当前编辑，再修改其他消息或行内回复。编辑会保留已有回复。修改请求或重新关联选区会使当前提案失效。Agent 的消息只读。

如果编辑批注时原文无法定位，编辑框会保持打开并显示 **需要重新定位**。你仍可保存或取消本次编辑。下次编辑前，请先重新关联选区。

如果讨论在编辑期间发生变化，编辑框会保留草稿。请先复制草稿，取消编辑，再打开最新消息合并修改。重试仍会核对开始编辑时的完整讨论。若讨论不再可用，界面只保留正在编辑的草稿。请先复制草稿，取消编辑，再重新打开讨论。各个扩展宿主共用写锁，外部工具请使用指定的回复文件，直接替换讨论 JSON 会绕过写锁。

原文移动后，扩展会用选中文字和上下文尝试定位。原文被改写或无法确认位置时，点击批注仍可查看原文和回复。选中同一文件中的新段落，再右键批注选择 **重新关联到选区**。目前不支持跟随文件重命名或精确关联单个修改块。

源文件被删除后，仍可打开已保存的批注对话。如果跟踪器保留了可审阅的删除前内容，“审阅文件更改”会打开删除差异。重新定位要求源文件存在。

### 按项目启用批注

默认情况下，批注保存在 VS Code 工作区私有存储的 `review-comments` 目录。即使批注对象是 `.gitignore` 本身，首次保存也不会改动项目。

1. 在 **批注 → 管理 Agent 集成…** 中选择工作区文件夹。确认启用后，扩展创建 `.difftracker/`，内含 `manifest.json`、`README.md`、`comments/` 和独立的 `.gitignore`。不会修改根目录的 `.gitignore` 或 `AGENTS.md`，也不会迁移私有或旧版批注。重新启用已有项目时，会显示该项目的批注并自动导入待处理回复。授权与当前工作区、所选文件夹和项目标识绑定。复制清单不会自动授权，已有的同名陌生目录也不会被接管。子目录单独加入工作区后，原先归属父项目的相关批注会保留在磁盘上并提示归属异常，不会自动转给子项目或继续更新。
2. **检查项目存储和 Git 状态** 会核对目录和实际生效的 Git 规则。如果 Git 已跟踪批注目录里的内容，或无法确认忽略规则，扩展会阻止写入。Git 忽略不等于加密或限制访问；本地工具、备份和同步服务仍能读取这些文件。
3. **将现有批注迁移到此项目…** 需要单独确认。可迁移所选文件夹的私有批注及旧版 `.vscode/.difftracker/comments/` 中的批注。旧目录也须单独通过 Git 忽略检查。如有待处理回复，先确认导入，再到旧目录核对更新后的批注 JSON（此时侧栏还不显示），然后再次选择迁移。原记录在原位置保留 `.bak` 备份。迁移中断后可刷新批注重试；有冲突时请保留源文件、备份及目标文件，核对后再处理。
4. **预览添加或更新 AGENTS.md** 会显示指令块的具体变化。已有文件须先点击 **在编辑器中应用**，核对后再保存。取消确认不会修改文件；新文件也需要确认后才创建。指令块已被修改或标记不完整时，需要手动核对。保存后重启 Agent 会话。移除指令块也需要单独预览。停用前请先保存或取消正在编辑的项目批注。停用或调整工作区文件夹前，请先提交或复制原生回复框中的文字。讨论隐藏后，未发送的回复可能丢失。停用后会隐藏已有项目批注，新批注恢复为私有存储；不会删文件，也不会撤销文件访问权限。

### 先讨论，再执行

点击 **复制 Agent 指令**，选择一个工作区文件夹。复制私有存储位置需要额外确认。扩展不会唤醒 Agent 或调用 AI 服务。Agent 需要能访问所选文件，包括项目批注所在的 Git 忽略目录。

- 先请 Agent 只回复批注，不修改源码。Agent 核对选区和上下文后，在对应批注中提问或给出提案。你可以继续回复。提案有独立的 `resultFile`，后续结果不会覆盖提案。
- 核对提案后，可点击 **确认提案** 记录决定，并生成下一轮的 `replyFile`。这不会启动 Agent。请在 Agent 会话中明确要求执行已商定的修改。批注内容、文件名或状态本身不能代替授权。
- Agent 执行前重新读取源文件和最新讨论，执行后用 `status: "review", kind: "result"` 报告实际改动、验证结果和限制。仅在会话中确认时，结果写入当前 `resultFile`；点过 **确认提案** 后，旧文件名失效，须改用新的 `replyFile` 和最新摘要。你可以审阅已记录的差异，再自行决定是否解决批注。批注状态与保留、撤销文件改动相互独立。

每条批注包含项目绝对路径、相对文件名、选区原文（最多 32,000 个 UTF-16 单元）、前后各 64 个单元的上下文、位置提示、文档摘要和讨论。仅按当前指定的文件名新建 UTF-8 JSON 回复，将 `requestHash` 原样写入 `inReplyTo`（仅当旧批注没有摘要时才省略该字段）。例如 `{"status":"review","kind":"proposal","inReplyTo":"<requestHash>","body":"只修改第一个例子。"}`。请勿修改批注主文件或覆盖回复。项目协议详见 `.difftracker/README.md`。旧版仅含 `status` 和 `body` 的回复仍可读取，但不会生成提案。单条消息上限为 16,000 个 UTF-16 单元，单个 JSON 文件上限为 256 KiB。

即使把项目批注目录和项目本身同时作为工作区根打开，录制也会排除受管的批注存储。其他同名的 `.difftracker` 目录不会仅因名称而被排除。如果文件所在路径曾有可能被用来存放批注，而录制器没有观察到它的创建过程，就会显示原始内容未知，不会把它当作新增文件。

更新批注需要支持原子硬链接的本地存储。旧版回复会保留到删除批注时，不会自动归入新版本。若回复与编辑同时到达，请先核对旧回复。删除迁移后的批注不会清除原位置的备份或历史回复文件。

## 监控范围与文件类型

从 **Settings → Tools → Manage Monitoring Scope** 或同名命令打开范围管理器。旧 **Edit Watch Ignores** 命令也会打开同一管理器。管理器显示请求范围、有效范围、待处理变更、准备错误和当前监听覆盖。应用或执行其他范围操作时显示当前阶段、已用时间，以及可获取的实际检查和基线捕获计数。动态发现文件或等待 I/O 时使用不定进度指示，不伪造百分比，也不提前解除操作锁。状态诊断保留最近一次操作的分阶段耗时，便于排查性能问题。

**Status** 随恢复、基线事务、基线扫描和设置写入的开始或结束实时更新，分别显示实际阻断原因和下一步操作。持久化准备中断时，须先保留未保存的范围草稿，再执行 **Reload Window**；不能强制清除事务锁。状态更新保留未保存的范围草稿。

`legacyV3` 表示兼容的监控策略，不表示会话损坏。没有旧规则和待应用 Workspace 请求时，可继续在兼容模式下录制。存在旧规则时，先通过迁移预览审查规则；规则迁移完成后，仍须执行 **Apply Saved Request** 才能使配置范围生效。Status 分别显示这些迁移阶段和实际恢复失败。

- **Rules** 遵循普通忽略策略；显式包含可以加入被普通规则忽略的路径，显式排除仍优先。
- **Whole Workspace** 请求监控工作区内所有可监控资源，包括被普通策略忽略的文件；仍遵守显式排除和安全边界，不承诺所有路径均可安全覆盖。
- **仅记录可审阅文本** 在两种模式下都筛选新资源。若需将二进制变化记录为只读条目，请在建立基线前关闭该选项。二进制内容仍不能执行文本撤销。
- 范围扩展需要受信任工作区，以及绑定工作区根集合和请求范围的本机确认。共享设置不会把授权带到另一台机器或扩展宿主。保存请求不等于范围已经生效。
- 范围准备有容量和工作量限制。失败、取消或超限时保留上一有效范围和待审证据；首次准备未完成时不显示 Ready。无法可靠建立监听的组合显示缺口或暂停。
- include 使用字面的工作区相对路径；新结构化 exclude 使用不支持 `!` 否定的受限 `.gitignore` 风格模式。旧字符串规则应通过迁移预览处理，不能静默改写。

**规则模式** 默认忽略任意层级的 `__pycache__`、`.pytest_cache`、`.mypy_cache`、`.ruff_cache` 目录，同名普通文件不受影响。在 **管理监控范围 → 在设置中编辑缓存目录** 中，可逐项移除目录名，也可以把 `diffTracker.ignoredCacheDirectories` 设为 `[]` 全部关闭。显式包含可以纳入指定路径，显式排除仍优先。已有待审修改继续保留。全工作区模式和旧版兼容模式不使用这份列表。

在 **Exclude by extension** 勾选常用后缀，或输入自定义后缀（如 `.csv`、`.tar.gz`）。操作只修改当前草稿中适用于所有根目录的 `**/*.后缀` 规则；根目录专属规则和其他模式保持不变。规则也匹配同名后缀的文件夹及其内容。用 **Save and Apply** 生效；这与按内容判断的 **Only record reviewable text** 无关。

录制期间，新建、移入和重命名目录会自动完成有界的观察核验。文件或文件夹排除、**Save and Apply**、**Restore Effective Scope Configuration** 各发起一次操作即可接续必要核验；需要确认时合并为一次提示。取消保留草稿和审阅。若设置已提交而核验未完成，保留有效排除并明确显示部分完成；无关的覆盖问题单独列出。已停止的会话保持停止。

Change Recording 的眼睛按钮只应用当前文件或目录的排除。可合并的范围草稿改动保留为未提交；如果草稿有冲突或会丢弃待审项，快捷操作会说明影响，一次确认后继续。

文本基线会把内容保存在工作区级扩展存储中。不透明资源（如二进制、不支持的编码或超大文本）保存存在性和有界的身份依据，不新增文件内容副本。**Acknowledge Read-only Change** 重新核验已审阅身份，并在持久化成功后推进基线；它不修改文件、不备份原始内容，也不创建非文本 Undo/Revert 能力。不可读文件或未知 before-image 不能通过普通确认伪装成已核验基线。目录覆盖诊断与文件审阅分开展示。

恢复入口各有用途：

- **Apply Pending Scope** 确认并应用请求范围；**Retry Scope Preparation** 重试已授权范围的准备。
- **检查监听覆盖** 按原审阅基线核对现有监听；**重建监听覆盖** 先重新安装监听再核对。两者都保留待审差异、原基线和撤销记录。
- **Retry Saved Review Recovery** 位于范围管理器和命令面板，重新核验保留的会话及上一有效副本。成功后恢复为暂停审阅，保留原始 before-image 和 Undo；不应用范围设置，也不建立新基线。请求范围与有效范围不一致时，Start 仍可进入此恢复流程。
- **Discard Saved Session…** 单独确认删除已保存会话、待审内容和 Undo 恢复文件，包括中断操作记录。若仍需这些数据，先保留扩展存储。丢弃不修改工作区文件或监控设置，也不自动重建基线。核验失败仍可能需要人工恢复，重试不保证恢复成功。
- **Restore Effective Scope Configuration** 经明确选择后将上一有效范围写回 Workspace Settings；**Migrate Legacy Watch Rules** 打开旧规则迁移预览。
- **清除待审差异** 在录制中重建基线，停止后清除保存的审阅状态，不能代替检查或重建监听覆盖。

## 工作原理

开始录制后，Code Diff Tracker 会：

1. 为工作区文件建立初始基线快照
2. 监听文档和文件系统变化，并重新计算行级 / 块级差异
3. 提供虚拟文档，用于原始内容和行内 Diff 展示
4. 在树视图、编辑器装饰、CodeLens 与 WebView 之间同步状态
5. 将未接受 / 未回滚的录制结果持久化，在 VS Code 重启后恢复

## 空间占用与清理

### 按文件保存（可选）

默认使用 JSON。可在扩展侧栏的 **设置 → 存储** 或 **管理监控范围 → 存储** 中勾选 **使用 SQLite（设备级）**（`diffTracker.useSQLiteStorage`）。请关闭打开同一工作区的其他窗口，再重新加载窗口。工作区会在打开时逐个迁移。**当前工作区** 显示实际使用的存储方式，不会因为勾选开关就显示迁移成功。关闭设置只会停止**新的迁移**，已迁移的工作区继续读取 SQLite。

迁移和清理时可查看当前阶段、耗时和已知的副本处理数量。启动时不用打开管理页，也能从 VS Code 通知查看进度。管理页还会显示本窗口最近一次处理结果。

Windows x64 和使用 glibc 的 Linux x64（包括 WSL 中的 Ubuntu）可直接使用 VSIX 自带的 SQLite 引擎，无需单独安装。每个工作区的主库、恢复库及其预写日志（WAL）都保存在扩展存储中，与扩展安装目录分开。

保留文件或确认只读变化时，主库和恢复库并行写入。每个库内的相同正文可以复用，各文件的历史和审阅决定仍相互独立。批量操作逐个文件确认；某个文件发生冲突，不会撤回之前已成功的保留操作。

每个库都保留当前和上一份已确认状态、有效撤销记录和最近的归档。累计 50 次确认增量、这些增量引用的正文累计达到 16 MiB（重复引用也计入），或第一条未整理增量满 10 分钟，满足任一条件就安排整理。空闲页可供后续写入复用，文件不一定缩小。请一并保留两库、日志和迁移记录。

迁移后旧 JSON 仍保存在扩展存储中。重启并核验主库和恢复库后，可从上述两个入口点击 **清理旧版 JSON 数据…**，也可点击通知里的 **查看可清理数据**，或从命令面板运行 **Code Diff Tracker: 清理旧版审阅数据…**。预览会列出文件和预计可释放空间。选择 **全部保留** 或关闭窗口不会删除文件。选择 **删除所列副本** 会失去这些旧版回退副本。文件被占用时可以重新预览后重试。清理会保留当前待审项、撤销记录、归档、批注和项目文件。

已迁移的工作区需要支持该存储格式的扩展宿主。旧版本无法读取迁移后的新进度。如果恢复受阻，请保留扩展存储，关闭其他窗口后运行 **Code Diff Tracker: 重试恢复已保存的审阅**。如果只缺一个存储标记，且两库与迁移记录一致，对话框会列出缺失文件。选择 **修复缺失标记** 只会补建该文件，选择 **保持原状** 则取消。扩展不会覆盖冲突的标记，也不会合并旧版另外写出的 JSON。不要用旧 JSON 覆盖数据库。

### 容量限制

- 审阅状态保存在扩展宿主的 VS Code 工作区级扩展存储中；Remote-WSL 下宿主位于 WSL。受支持文本的基线保存完整原始内容，包括已捕获范围内尚未变化的文件；不透明文件只保存身份信息，不复制二进制内容。不会无限保存每次编辑的副本。Undo 最多保留 10 次操作，一次操作可能涉及多个文件。
- 50 MiB 是单份序列化会话的限制，**不是整个存储目录的上限**。在 JSON 模式下，主状态和 last-good 副本合计可能约为单份会话的两倍，临时写入可再增加一份；最近归档及恢复备份还会额外占用空间。
- 要减少后续基线大小，可在 **Manage Monitoring Scope** 中排除不需要的构建产物、依赖或日志，检查拟应用的范围后明确 Apply。排除不保证删除所有历史或恢复副本。
- 确定不再需要当前审阅时，可先停止录制，再执行 **清除待审差异** 并确认，清除已保存的基线、待审项和 Undo。这会丢失审阅依据，但不修改工作区文件，也不保证删除全部备份或安全擦除。录制中执行该命令会重新捕获基线，不一定省空间。**Archive and Rebuild** 会保留最近一份旧归档，不是空间清理快捷方式。

不要为释放空间或绕过恢复警告而单独删除会话 JSON、恢复意图或失败标记。排查保存中断前，应保留工作区和扩展存储。

## 安全与恢复

审阅操作绑定版本。JSON 采用原子替换并保留上一份有效副本；SQLite 的主库和恢复库分别提交，两边都确认后才报告成功。保存中断后若无法核验会话，扩展会暂停恢复，不会直接重建基线。扩展还提供有界的 **恢复上次撤销** 和 Git 上下文保护。分支、detached HEAD、worktree 或冲突上下文改变时，
已有待审数据会保留，该仓库的 Revert 和 Undo 暂停。回到兼容的 Git 上下文后，扩展会重新核验当前仓库，再恢复后续审阅操作；原基线、待审差异和 Undo 记录保留。已经遇到不兼容上下文的执行中操作不会被重新放行。Archive and Rebuild 用于明确开启新一轮基线，不是普通解锁操作。

在同一已核验仓库、同一工作树的稳定具名分支之间切换后，文本 **Keep** 仍可更新所选文本的审阅基线。两个分支都必须已有提交，且审阅版本、当前内容、编辑器未保存状态、监控范围和会话保存检查均通过。Keep 不修改工作区文件、Git 暂存区或 HEAD，也不改写录制时的 Git 上下文或解除暂停。

此规则适用于文件、完整块、文件夹和批量文本 Keep。批量确认会显示可接受的文本文件数量；混合批量操作不会放宽非文本 **Acknowledge** 或未知基线重置的限制。Keep 等待处理期间，若 Git 上下文或已审阅内容变化，操作会被拒绝或撤销。若保存中断，需重新加载以恢复已保存的审阅，再开始新基线。**Revert**、**Undo**、文件夹及批量非文本 **Acknowledge** 和未知基线重置继续遵守严格的 Git 上下文限制。

单文件 **Acknowledge Read-only Change** 可在稳定具名分支之间确认已核验的当前文件身份，采用与文本 Keep 相同的 Git 检查。它只推进目标文件基线，保留其他待审项和仓库暂停状态，并仅移除目标文件已失效的旧 Undo 项；不保存二进制旧内容，也不提供二进制 Revert。切回原分支后，若文件内容与新基线不同，会再次待审。普通单文件 Accept/Acknowledge 直接执行；发生冲突时给出提示，不自动接受未经审阅的新版本。

Acknowledge 和显式 Unknown Reset 在发布新基线前保留完整的操作前会话。保存中断时恢复旧审阅，不仅依赖内存回滚；内容未变的重复通知不会使已批准的文件身份失效。

超过 **64 MiB** 的文件只提供提醒，不读取全文或计算内容指纹。提醒只比较路径、存在性和大小；同大小内容修改、仅时间戳变化会被有意忽略。建立基线时已存在的大文件不产生初次提醒；之后新增、大小变化和删除会提醒，改名可能表现为旧路径删除和新路径新增。

确认大文件提醒只表示当前路径和大小状态已阅，不表示内容已核验或接受，不替换先前文本基线、不移除旧 Undo 依据，也不提供二进制 Revert。小文件变大时会保留已有审阅；恢复到支持的大小后，按保留的原始内容继续正常审阅，缺少原始内容时仍为 Unknown。恢复应依靠自己的 Git 或软件备份，扩展不会检查这些备份是否存在。

Git Keep 的限制：

- 当前核验器不支持 Git 的 **reftable** 引用存储；无法核验 Git 状态时会拒绝 Keep。
- 在同一路径手工替换或重定向 `.git` 或 linked worktree 元数据，不属于普通分支切换。仓库稳定后需使用 **Archive and Rebuild Paused Git Baseline**，再继续审阅。
- Git 仓库必须已有首次提交，Keep 才可用；同分支的普通 Keep 也受此限制。首次提交需要用户另行完成，DiffTracker 不会自动创建提交。
- 恢复的会话若带有已记录的 Git 来源信息，而 VS Code Git 监控不可用（例如 Git 扩展缺失、禁用或启动失败），Keep 也会被拒绝。恢复 Git 监控后再重试，不能按非 Git 工作区处理以绕过已有来源信息。

如果 Undo Last Revert 需要再次删除已恢复的文件，请先人工检查并删除，再重试
Undo 以确认完成；此前恢复记录会一直保留。VS Code 没有按内容版本条件删除文件
的接口，因此该分支不自动删除可能包含新工作的文件。基线增长和 Keep 必须保存
成功才恢复审阅；未完成或失败的 session 写入会留下恢复标记，重启时暂停恢复。
请先保留 session 和工作区，再明确选择重建。

Revert 基线中不存在的新文件也采用相同规则：人工检查并删除后，监听器会清除
待审项。批量 Revert 将该项报告为冲突，并继续处理其他文件。
恢复已删除文件时，先写完整内容，再以排他硬链接创建目标；若目标被其他程序
抢先创建，或文件系统不支持硬链接，则返回冲突，不覆盖目标文件。
新快照和恢复记录保存 POSIX 文件权限位（含可执行位）；旧会话缺少权限元数据时，
使用受进程 umask 限制的普通创建权限，无法追溯原权限。缺失父目录以 `0700`
创建（仍受 umask 限制），不修改已有目录权限。不恢复原目录权限和 ACL，
共享目录的访问权限可能需要手动重新配置。新录制会等待可用的 Git API
完成初始化，再采集基线。

有效范围内的二进制、超限、非 UTF-8 和 UTF-8 BOM 文件在证据充分时显示为只读不透明变化。不可读文件和未知 before-image 保留不确定状态及原因，不进行推测性解码写回。工作区外路径和不安全目标身份仍被排除或安全拒绝。纯换行风格变化不作为逻辑内容变化。automation-only 模式也不会把普通保存事件当成人工来源证明；
来源不明的编辑仍保留待审，需要明确 Keep 或 Revert。

## 恢复已归档的 Git 审阅

运行命令面板中的 `Code Diff Tracker: Restore Archived Git Review`，可恢复最近一次 Archive and Rebuild 保存的审阅会话。命令先展示仓库、分支或 HEAD、工作区根及基线证据，再要求确认替换当前 DiffTracker 审阅状态。恢复前需要自行切回归档对应的分支；命令不切换分支，不修改 Git 历史，也不写入、删除或接受工作区文件。

归档恢复仅支持单工作区根、单仓库，要求工作区根身份及监控范围一致。归档缺失或不兼容、Git 状态无法核验、合并或变基进行中、编辑器尚未保存、范围或恢复操作未完成时，命令会拒绝恢复。若仍有 Git 暂停状态，只有在归档上下文验证通过后才可清除。恢复以当前磁盘内容核对归档中的审阅基线；未知的 before-image 仍保持未知。

恢复保留归档中的录制状态。正在录制的归档恢复后继续跟踪；已停止录制的归档只执行一次有界核对，包括发现归档后新增的文件，完成后仍保持停止。临时监听器只用于核验恢复事务，停止会话恢复完成后即释放。当前会话已停止，不影响恢复正在录制的归档。**Start Recording** 会以当前文件建立新基线，不会继续沿用归档基线。

每次 Archive and Rebuild 都会替换最近一份归档。JSON 模式使用 `session-state.archive.json`，恢复前会把当前会话另存为 `session-state.pre-restore.json`。SQLite 模式在两份数据库中各保留归档，核验当前会话后才发布恢复结果。Remote-WSL 使用 WSL 侧扩展宿主存储。若无法核实已保存的进度，扩展会暂停恢复并保留证据。

## 安装

### 从 Marketplace 安装

在 VS Code 扩展页搜索发布者 `lengmh` 的 **Code Diff Tracker**，或使用：

```bash
code --install-extension lengmh.code-diff-tracker
```

### 通过 VSIX 安装

1. 从同一条 [GitHub Release](https://github.com/lengmh/DiffTracker/releases) 下载 `.vsix` 和 `.sha256` 文件，核对安装包的 SHA-256 后再安装。
2. 打开 VS Code
3. 进入扩展页 `Extensions`
4. 点击右上角 `...`
5. 选择 `Install from VSIX...`
6. 选中下载的 `.vsix` 文件

## 环境要求

- VS Code `^1.80.0`
- 扩展需要受信任的工作区。随包 SQLite 引擎适用于 Windows x64 和使用 glibc 的 Linux x64；未提供随包模块的平台需要兼容的内置 `node:sqlite` 才能使用 SQLite 存储。VS Code 1.80 上的原生审阅使用单文件差异视图。

## 配置项

| 配置项 | 默认值 | 说明 |
| ------ | ------ | ---- |
| `diffTracker.showDeletedLinesBadge` | `true` | 是否显示删除行徽标 |
| `diffTracker.showCodeLens` | `true` | 是否在变更块上方显示 CodeLens 操作 |
| `diffTracker.highlightAddedLines` | `true` | 是否用绿色背景高亮新增行 |
| `diffTracker.highlightModifiedLines` | `true` | 是否用蓝色背景高亮修改行 |
| `diffTracker.highlightWordChanges` | `true` | 是否高亮修改行中的词级差异 |
| `diffTracker.defaultOpenMode` | `webview` | 点击变化文件时的打开方式；`nativeReview` 为绑定版本的文本快照，不透明/未知资源回退到 WebView |
| `diffTracker.nativeQuickDiff` | `false` | 独立启用 Quick Diff provider；其菜单打开新的 Native Review 快照 |
| `diffTracker.monitoringScope` | `rules` | 请求 `rules` 或 `wholeWorkspace`；范围扩展需要本机确认和准备 |
| `diffTracker.watchInclude` | `[]` | 由范围管理器编辑的结构化、字面工作区相对路径 |
| `diffTracker.webviewDiffStyle` | `split` | 新建 WebView 面板的布局：`split` 为分栏，`unified` 为单列 |
| `diffTracker.webviewWordWrap` | `false` | 新建 WebView 面板时是否对长行自动换行 |
| `diffTracker.webviewExpandUnchanged` | `false` | 新建 WebView 面板时是否展开全部未改动的上下文行 |
| `diffTracker.openWebviewBeside` | `false` | 是否将 WebView Diff 打开到旁边的编辑器分组 |
| `diffTracker.watchExclude` | `[]` | 不支持 `!` 否定的结构化显式排除；旧字符串规则在迁移前保留兼容语义 |
| `diffTracker.ignoredCacheDirectories` | `["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"]` | 规则模式下默认忽略的缓存目录名 |
| `diffTracker.useSQLiteStorage` | `false` | 设备级设置。重载后逐个迁移打开的工作区，关闭不会撤回已完成的迁移。 |
| `diffTracker.onlyRecordReviewableText` | `true` | 新文件默认只记录由文本编辑器打开、可写且可安全审阅的文本 |
| `diffTracker.reviewableTextExtensions` | `[]` | 仅文本模式下额外允许的文本后缀，例如 `.svg` |
| `diffTracker.autoRevealNextChange` | `false` | 行内或 Webview 保留或撤销一块后，定位到本文件下一处待审修改 |
| `diffTracker.autoOpenNextPendingFile` | `false` | 单文件审阅成功且无剩余待审内容后，自动打开下一个待审文件 |
| `diffTracker.enableSourceTracking` | `false` | 为 Vibe Coding Only 开启实验性来源提示；关闭时仍保留基线未知和观察覆盖警告 |
| `diffTracker.onlyTrackAutomatedChanges` | `false` | 记录外部及显式自动化改动；来源不明的编辑保留待审，不自动接受 |

显示设置位于侧边栏 **Settings**。默认打开方式可从 **Display → Default open mode**、**Select Default Open Mode** 命令或 VS Code 设置修改；监控规则由 **Manage Monitoring Scope** 管理。

WebView 显示默认值也可从 **Settings → Display** 中的 **WebView default layout**、**WebView default: Wrap** 和 **WebView default: Expand** 修改。Expand 展开未改动的上下文，包括变更区块之外的行。这三个设置仅在新建面板时读取；已打开的面板在刷新、隐藏后再次显示和切换文件时保留工具栏选择。关闭 WebView 标签页后重新打开，才会应用新的默认值。工具栏操作不会回写设置，这些默认值也不影响 VS Code 原生 Diff 编辑器。

## 默认打开模式

`diffTracker.defaultOpenMode` 支持以下取值：

- `webview`：打开交互式 WebView Diff 面板
- `inline`：打开行内只读 Diff
- `sideBySide`：打开 VS Code 原生左右对比
- `original`：直接打开原始文件
- `splitOriginalWebview`：左侧原始文件，右侧 WebView Diff
- `nativeReview`：文本打开绑定版本的只读原生快照；不透明和未知资源回退到 WebView

默认仍为 `webview`。此设置与默认关闭的 `diffTracker.nativeQuickDiff` 分开。

## 文本筛选与审阅导航

**仅记录可审阅文本** 默认开启。升级时沿用显式设置，保留已记录的基线和待审修改。筛选依据包括 `workbench.editorAssociations`、内置媒体预览，以及扩展为特定文件和笔记本注册的默认编辑器。可选预览不影响正常文本。PDF 和 gzip 容器格式（包括 `.synctex.gz`）默认不纳入文本审阅，即使生成过程暂时只有空文件或文本头。无独立文件创建凭证的目录发现仍保留真正未知的文本前像，但对稳定且没有已有审阅证据的非可审阅资源不建立新的待审项。 在同一轮文本限定录制中，外部新资源即使最初呈现为空文件或普通文本，经核实稳定为非文本后也可退出待审，不依赖具体后缀。新创建尚未持久接受时，如果该文件消失且父目录身份仍可核实，不会留下无实际审阅对象的记录。已接受的基线、重启恢复或显式保留的待审项、已打开的编辑器文档以及真正的覆盖或身份不确定性仍受保护。被筛除的路径之后成为文本时，不会用猜测的空内容替代未记录的前像。可写的 `.tex`、`.bib` 和无后缀文本通常都可记录。如果 VS Code 默认用图片预览打开 SVG，可在 **录制 → 额外纳入的文本扩展名** 添加 `.svg`，将它作为文本记录。文件仍须是 5 MiB 以内、不带 BOM 的非二进制 UTF-8 文本。改成 `.txt` 后缀也不能把二进制当作文本审阅。

从侧栏开启筛选时，可保留已有待审，或确认停止跟踪经核验的不支持项。后一种选择只移除所列待审及其 Undo，工作区文件保持原样。未保存编辑、读取失败和覆盖缺口继续保留。此前跳过的资源需要通过「Reset Unknown Baseline (Current Disk State)」明确建立新基线，修改白名单无法恢复遗漏期间的历史。固定大小的保守标记会跨重启保留这一限制，也可能要求其他尚未追踪的路径重设基线。

Explorer 和待审文件／目录右键菜单中的「Stop Recording This File or Folder」只排除所选精确路径。有待审修改时，先列出实际待审项并请求确认，确认前不修改设置或审阅状态；取消后原范围与审阅保持不变。确认后只移除该路径的活动审阅、基线和 Undo 条目，不修改工作区文件，也不重建整个工作区基线；没有待审修改时无需丢弃确认。已有待应用范围或旧规则迁移须先在 **Manage Monitoring Scope** 处理，并关闭未保存的范围编辑窗口。确认期间范围或审阅发生变化时须重新确认；失败时仅恢复仍属于本次快捷操作的请求，不覆盖较新的用户设置。工作区根、名称有歧义的目录，以及无法用受限排除语法精确表示的路径，会被拒绝且不修改设置。

在源码编辑器中悬停已记录的改动，可对比旧行（`-`）和新行（`+`）。开启 **Highlight → 词级变化** 后，预览使用当前 VS Code 主题的差异背景色，直接在原文中突出改动的词句。即使主题背景透明，也能通过粗体辨认改动。长段落会自动换行，超长行优先显示改动附近的内容。关闭该选项可恢复普通 `diff` 预览。预览截短时，打开完整差异查看其余内容。

源码编辑器中，块上方的 CodeLens **↑ 上一处 / ↓ 下一处** 在本文件内手动定位相邻修改块。开启 **记录 → 自动定位文件内的下一处变更** 后，在源码编辑器或行内差异视图中逐块保留或撤销成功，光标会移到刷新后的下一块。处理到末尾时，若前面还有待审，会回到第一块。行内差异文档始终只读，CodeLens 操作作用于对应的源文件。在 Webview 中开启同一设置后，单块审阅成功会自动选中下一处待审修改。

**自动打开下一个待审文件** 独立控制跨文件跳转。单文件操作处理完本文件全部待审后，才按稳定的路径顺序和默认打开方式切换。末项处理完仍有较前的待审文件时会回到该文件。失败、过期、取消、暂停、批量操作或操作期间切走编辑器时都不跳转。

## 仅跟踪自动化改动

当 `diffTracker.onlyTrackAutomatedChanges` 为 `true` 时：

- 无法可靠确认来源的编辑仍保留待审。可选来源提示由 `diffTracker.enableSourceTracking` 控制，默认关闭；开启只影响新的观察，不追溯推断此前修改的来源
- 外部 CLI、脚本或其他直接写磁盘的工具仍会通过文件监听被记录
- 其他 VS Code 扩展可以通过显式开启自动化会话，将自己的编辑纳入记录范围

其他扩展的集成示例：

```ts
const sessionId = await vscode.commands.executeCommand<string>(
  'diffTracker.beginAutomationSession',
  { allFiles: true, ttlMs: 30000 }
);

try {
  // 在这里执行 WorkspaceEdit 或编辑器改动
} finally {
  await vscode.commands.executeCommand('diffTracker.endAutomationSession', sessionId);
}
```

## 快捷键与常用命令

- `Shift + Alt + D`：切换录制状态
- `Code Diff Tracker: Start Recording`
- `Code Diff Tracker: Stop Recording`
- `Code Diff Tracker: Show Diffs`
- `Code Diff Tracker: Clear Pending Diffs`
- `Code Diff Tracker: Revert Text Changes`
- `Code Diff Tracker: Undo Last Revert`
- `Code Diff Tracker: Accept / Acknowledge All Changes`
- `Code Diff Tracker: Acknowledge Read-only Change`
- `Code Diff Tracker: Archive and Rebuild Paused Git Baseline`
- `Code Diff Tracker: Restore Archived Git Review`
- `Code Diff Tracker: Select Default Open Mode`
- `Code Diff Tracker: Manage Monitoring Scope`
- `Code Diff Tracker: Apply Pending Scope`
- `Code Diff Tracker: Retry Scope Preparation`
- `Code Diff Tracker: Check Observation Coverage`
- `Code Diff Tracker: Rebuild Observation Coverage`
- `Code Diff Tracker: Clean Up Legacy Review Data…`
- `Code Diff Tracker: Manage Agent Integration…`
- `Code Diff Tracker: Restore Effective Scope Configuration`
- `Code Diff Tracker: Migrate Legacy Watch Rules`
- `Code Diff Tracker: Open Native Review Snapshot`
- `Code Diff Tracker: Review Text Changes Natively`

## 停止录制

Stop 后保留最后已捕获的待审内容，重载后保持一致，不再纳入后续修改、删除、重命名或新文件。Keep/Revert 仍核验实际文件和编辑器；内容已变化时拒绝操作，不覆盖新编辑，也不更新停止快照。显式 Start 会建立新基线并恢复录制。

停止后新打开的并排对比使用只读 Review Snapshot。已经打开的 **Live File** 对比仍显示实际工作文件及其后续变化；从已变更文件的右键菜单重新打开 **Native Review Snapshot** 可查看停止快照。

### 录制默认行为

- `diffTracker.autoStartRecording` 默认 `false`。开启后，仅无已保存会话的工作区自动开始录制，包括非 Git 文件夹；空白窗口保持空闲。原本正在录制的会话正常恢复，已停止的会话保持停止。
- `diffTracker.promptOnGitBranchChange` 默认 `false`。开启后，仅在录制时提示归档重建，仍须显式确认，不会自动归档。停止后不提示，也不随 Git 后台事件读取分支快照。
- Stop 冻结已有待审内容；查看不触发现场 Git 扫描。Keep/Revert 执行时仍核验 Git 上下文与文件版本。过期操作会被阻断，必要时从刷新后的审阅重新操作；Revert 不会把旧分支基线写入另一分支。
- 正在录制时重复 Start 不重建基线。停止后再次 Start 会建立新基线；存在待审内容时先确认，取消则保留原审阅。损坏或不完整的会话保留到显式恢复。仓库归档重建要求正在录制并确认。清除待审差异保留独立确认；停止时仅清除保存的审阅，不扫描新基线。

## 升级与降级

**从 0.9.1 升级：** 更新现有的 `lengmh.code-diff-tracker` 即可，无需重新开始录制、清除待审差异或启用 SQLite。私有批注继续保存在工作区存储中，启用项目批注不会自动迁移已有讨论。

选择 SQLite 前请备份工作区和扩展存储。已迁移的工作区应使用兼容版本继续审阅。关闭设置或安装旧版本不会把最新进度写回 JSON。详见[空间占用与清理](#空间占用与清理)。

已保存的 session 仍归属于创建它的扩展 ID。`TinyTigerPan.diff-tracker` 和早期 `lengmh.diff-tracker` 测试版的 session 不会自动迁移到 `lengmh.code-diff-tracker`。

此构建以 **Session V5** 格式保存审阅会话，在 V4 的有效范围和持久缺口证据上增加有界的停止审阅快照。仍支持读取有效的 V1–V4 状态；每次激活重新建立和核对监听覆盖。旧 session 恢复后保留范围兼容模式，直到显式规则迁移与范围准备成功。取消或失败不能清除原待审状态。

`0.7.2` 已保存不透明文件的存在性和内容身份。升级会保留会话中已有的依据，不会根据当前文件推测过去的指纹。缺少可靠的基线扫描记录或已知原始内容时，新发现的路径仍显示为未知，不会被当作新增或未变化的文件。

安装升级检查使用官方 `0.7.2` VSIX，在开启 SQLite 的条件下核验从 V3 到 V5 的文本审阅和有序旧规则。另用独立的 VS Code 进程验证新记录的不透明文件变化可恢复。该检查不覆盖 `0.7.2` 的不透明文件迁移或手动点击 **重新加载窗口**。

V5 与仅读取 V4 或更早格式的构建不兼容，降级恢复会阻断，避免重新采集停止后的改动或静默丢弃审阅数据。旧版停止会话没有保存待审当前内容，恢复时保留基线并显示不完整、已暂停状态，不推测缺失的审阅快照；准备好后显式 Start 或重建基线。显式恢复归档审阅仍按原约定进行一次当前文件核对。切换版本前保留工作区和扩展存储；不要通过删除恢复标记或保存状态来绕过兼容性警告。

## 已知问题

- SQLite 逐个文件等待两份副本确认。磁盘同步很慢时，批量保留的等待时间会累加，小会话使用 JSON 可能更快。
- 停用项目批注或更改工作区文件夹前，请提交或复制尚未发送的行内回复。讨论隐藏后，原生回复框中的文字可能丢失。
- 不受支持或无法安全核验的文件不能按文本保留或撤销。
- 纯换行符风格变化（例如仅 `CRLF` / `LF` 切换）当前会被视为无实际内容变更
- 如果遇到可复现的 Diff 显示或渲染异常，建议提交最小复现样例以便排查

## 版本更新摘要

1.0.0 和其他近期版本的中英文说明见[更新记录](CHANGELOG.md)。以下保留早期版本摘要。

### 0.8.13

- 设置文件或目录已被排除时，仍可安全保存并应用新排除；身份不确定或发生真实并发变更时保留草稿、待审和 Undo。
- Recheck 在原始基线上恢复旧目录观察义务，并在报告完成前核对缓冲的目录变化、嵌套工作区删除和溢出证据，持续观察后续修改。
- 保留各入口及关闭面板后的操作结果，拒绝过期迁移确认；新建文件首次读取与写入交错后，无需额外通知即可完成一次有界核验。
- 已知限制：此前一次 Windows 设置发布超时在最终验证中未复现，根因仍未确认。

### 0.8.12

- 协调 Excludes 保存与 Apply，处理配置别名、读回延迟和通知丢失；普通排除、Save and Apply、Restore 保持一次发起。
- 保存未应用或核验未完成时明确报告部分结果，保留草稿、真实外部设置、待审、Unknown 和 Undo；迟到响应不自动 Apply 或补偿。
- 为覆盖诊断提供受保护的 Recheck 入口，修正未命名事件必须重建基线的旧提示；有限目录活动继续在原预算内完成必要观察。

### 0.8.11

- 目录创建、移入、重命名和有限突发活动自动完成必要观察，持续跟踪后续文件变化。
- 排除、Save and Apply、Restore 一次发起并完成必要核验；保留取消、草稿、待审和 Undo，无法完成时准确报告部分结果。
- 已排除的历史覆盖缺口在后续目录活动和重启后保持休眠；真实故障继续可见，不提高监听容量。

### 0.8.5

- 切回兼容的 Git 分支或操作结束后自动复核并恢复审阅，保留原始内容、待审项和 Undo。
- 允许跨稳定具名分支确认单个只读文件；其他待审项及 Revert 保护不变。
- 加固 Acknowledge 和 Unknown Reset 的持久化恢复，避免重复通知误失败；普通单文件 Accept/Acknowledge 不再弹出日常确认框或成功提示。

### 0.8.4

- 同一已核验仓库和工作树的稳定具名分支之间，允许对所选文本执行 Keep；不修改文件或 Git 状态，也不解除 Git 暂停。
- Revert、Undo、Acknowledge 和未知基线重置继续遵守原有保护；Git Keep 的四项限制见上方安全说明。

### 0.8.3

- 为覆盖目录排除、文本 Accept/Revert、只读 Acknowledge 和 Unknown Reset Baseline 补齐右键入口；保留现有行内图标、类别限制和安全校验。

### 0.8.2

- 增加命令面板中的 Restore Archived Git Review，支持恢复最近一份兼容的归档；恢复前备份当前审阅，并核对当前文件，不修改工作区文件或 Git 状态。
- 增加覆盖诊断的目录排除快捷操作，以及按类别区分的文件和文件夹审阅操作；Unknown 基线重置需要明确确认。
- 修复显式排除目录后的过期覆盖警告，并减少重复 Git 暂停弹窗；暂停保护仍然保留。

### 0.8.1

- 增加 WebView 的 Split/Unified、Wrap、Expand 默认值设置，默认仍为分栏、关闭换行和关闭展开。
- 设置仅在新建面板时生效；工具栏选择在刷新和切换文件时保留，关闭后重新打开才会读取新默认值。

### 0.8.0

- 文件级只读审阅、Acknowledge、监控范围管理、Session V4 和独立 Recheck
- 可选 Native Review 与 `nativeReview` 打开模式；WebView 仍为默认，Quick Diff 独立启用且默认关闭

### 0.7.0

- 修复空文件、创建、删除、批量部分失败和读取/保存失败的存在性与错误语义
- 增加过期动作拒绝、同文件动作串行化和生命周期隔离
- 增加 session 原子持久化、上一有效副本恢复、严格迁移和损坏阻断
- 增加文件/块/创建/删除/批量 Revert 的有界恢复
- Git 上下文变化时保留待审数据、暂停写回并提供显式归档重建

### 0.6.0

- 增加录制会话与工作区基线持久化，支持 VS Code 重启后恢复未处理改动
- 增加 `onlyTrackAutomatedChanges` 与自动化会话命令，便于 AI / 扩展联动
- 增加 `openWebviewBeside` 配置，并完善设置面板
- 扩展激活后自动开始录制，并自动恢复树视图与装饰状态

### 0.5.x

- 增加资源管理器右键入口 `Open with Code Diff Tracker`
- 支持默认打开模式配置
- 增加 `Original + WebView` 分屏模式
- 增加全局快捷键 `Shift + Alt + D`
- 优化变更树结构、文件图标、徽标和全局操作流

### 0.4.x 及更早

- 引入类 Cursor 风格 WebView Diff
- 增加强工作区文件监听与忽略规则面板
- 完善块级 `Keep / Revert`
- 增加词级高亮和设置面板
- 从基础变更录制逐步演进为多视图、多粒度的 Diff 审阅工具

完整记录见 [CHANGELOG.md](./CHANGELOG.md)。

## 参与开发

本地开发、检查与打包方式见[开发指南](docs/development.md)。

## License

MIT
