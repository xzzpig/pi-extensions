# Fork Changelog

Release history for `@xzzpig/pi-sessions`; version headings refer only to this fork.
Upstream does not provide CHANGELOG.md at the recorded baseline.
Current upstream baseline (not a claim about older releases): [0.2.0 / 8e81d7560748](https://github.com/Sion10032/pi-extensions/tree/8e81d75607488466c6c4362f21f8e809ae122a6c).

## [0.3.5] - 2027-01-02

### Fork changes

- 本地和 rclone 归档统一通过包内存储接口处理。现有命令、快捷键、配置和归档格式不变，无需迁移数据。
- 修复切换归档库或替换会话后可能复用旧搜索结果、操作错误副本的问题。恢复并进入前再次核对会话身份和工作目录。
- 批量归档在写入前发现成员变化时跳过该树，继续处理后续未变化的树。部分操作失败时区分已完成、残留和未尝试的项目。

## [0.3.4] - 2026-12-22

### Fork changes

- 修复远端归档检查父会话时反复递归列举整个项目目录、容易超时的问题。批量归档只查询当前树的候选路径，单会话和退出归档等入口只列举目录顶层；两种方式仍逐项核验匹配摘要声明的伴生文件。
- 改进 rclone 超时提示，区分顶层列举（`lsjson`）、递归列举（`lsjson --recursive`）和单路径检查（`lsjson --stat`）。元数据命令的默认时限仍为 120 秒。

## [0.3.3] - 2026-12-22

### Fork changes

- `/move-session`（含 `--family`）和 `/sessions` 的 Ctrl+G 支持 `$worktree:<分支>`，可按当前 Pi 仓库中已检出的本地分支补全并选择工作树。

### Upgrade notes

- **Breaking Changes**：裸 `$worktree:` 前缀现在保留给分支选择器。若原先直接输入同名相对目录，请改用 `./$worktree:xxx`。`$main-worktree` 仍指主工作树，`$worktree:main` 指检出 `main` 的工作树。

## [0.3.2] - 2026-12-22

### Fork changes

- 批量归档复用未变化的父子关系和分组，仍逐树复核文件、别名、目标与当前会话保护。
- 合并本地列表进度更新，复用未变化的列表行；长 JSONL 行跨块读取时不再重复扫描前缀。Full 搜索分批校验正文，避免绘制时逐个打开文件。
- 重新打开远端列表时仍列举目录，但可复用同一进程内大小和修改时间均未变化的浏览摘要。
- 修复大文件仍在传输却被插件在 120 秒时中断的问题。远端归档和恢复的正文、伴生文件不再有默认总时限，沿用 rclone 的 I/O 空闲超时。摘要及远端检查仍默认限时 120 秒。批量归档按 Esc 后仍可能长时间等待当前树结束。
- `/sessions` 交互浏览远端归档时先提示扫描，按目录显示 `0/N` 和分批进度；不再为显示摘要遍历伴生目录。

### Upgrade notes

- 无需迁移或修改配置。Full 校验期间标题仍可匹配，正文命中稍后显示。
- 远端摘要自读取起最多复用五分钟，命中不续期。其他设备以相同大小和修改时间覆盖摘要时，浏览可能暂时显示旧内容；打开、Full、恢复和删除前会重新读取并比对复用的摘要。
- `[companions unchecked]` 表示伴生文件尚未核验。打开、恢复、删除或 Full 读取时才检查，可能增加等待时间；已确认缺件的行不再可用。非交互恢复不变。

## [0.3.1] - 2026-12-20

### Fork changes

- `/archive <时间>` 和会话列表 `Ctrl+B` 在扫描、复核和归档时实时显示当前动作、计数和耗时。大文件处理不再阻塞界面，窄终端自动分行显示。
- 准备时按 Esc 取消；执行时按 Esc 让当前树安全结束，不再启动后续树，并报告未尝试数量。RPC 保留一次确认和阶段通知。
- 同一批次复用未变化会话的解析结果，仍在每棵树写入前复核成员、保护条件和目标库。

### Upgrade notes

- rclone 预览不再访问远端。确认数是本地候选上限，确认后逐树核验远端关系和目标冲突。关系有歧义时跳过整树；目标冲突、网络错误或部分失败会停止后续归档，不回滚已完成的树。

## [0.3.0] - 2026-12-20

### Fork changes

- 新增 `/archive <时间> [--all]` 和活跃会话列表 `Ctrl+B`，可按日期或时长预览并批量归档整棵会话树，支持本地及 rclone 归档库。

### Upgrade notes

- 无参 `/archive` 仍在关闭时归档当前会话。非法参数现在会报错，不再忽略参数并登记当前会话。

## [0.2.0] - 2026-12-19

### Fork changes

- 新增 `/move-session` 与列表 `Ctrl+G`，支持预览后迁移单条或整个本地家族。请先停用独立同名插件；单条换 ID 会断链，迁移校验后永久删除原件，清理失败会报告残留路径。

## [0.1.2] - 2026-12-17

### Upstream sync

- Adopt the [UI Kit picker](https://github.com/Sion10032/pi-extensions/tree/8e81d75607488466c6c4362f21f8e809ae122a6c) on upstream main (still 0.2.0). Keep Title/Full search, progressive loading and input guards during remote plans, confirmation and execution.

## [0.1.1] - 2026-12-16

### Fork changes

- **Configurable archive location and rclone remote storage.** `PI_SESSIONS_ARCHIVE_DIR` selects a local archive root or `rclone://` remote with exact layout, versioned summaries, noninteractive rclone transfer, no-overwrite conflict handling and manual failure reports; unknown settings fail loudly instead of falling back.
- **Remote-aware catalog, picker and operations.** Archived remote rows load through batched summary reads, Full scans stream bounded chunks with cancellation, relative parent matching works across agent roots, and archive/restore/delete keep same-side subtree and protection semantics with target revalidation. Remote `Ctrl+D` affects only the selected side of shared storage, warns that other devices are affected and no recycle bin is guaranteed, and reports the execution-time subtree (including eligible descendants added after confirmation); same-path/same-ID remote twins hidden by existing dedup require manual rclone-client cleanup. Missing/invalid local sidecars self-heal on later loads, while abnormal remote rows are display-only and never auto-download or repair.
- **Deferred archive completes on shutdown.** `/archive`, the `archive_session` tool and the current picker row reuse pending markers; shutdown uses the execution-time configuration and actual same-root subtree, protects `targetSessionFile` branches, awaits asynchronous remote upload, stops at the first failure, reports completed/failed/not-attempted paths and actual counts, and writes sanitized errors to stderr once the TUI has stopped. A later destination change points the pending entry at the new library without extra authorization or retry state.

## [0.1.0] - 2026-12-09

Initial `@xzzpig` fork of `Sion10032/pi-sessions` at upstream `0.2.0`.

### Upstream sync

- Imported `packages/pi-sessions` from [Sion10032/pi-extensions@5f49f02df6aa](https://github.com/Sion10032/pi-extensions/tree/5f49f02df6aa4fc99d3828e9adea6429b11b3251) as a squashed subtree.

### Fork changes

- **Progressive, scope-aware session listing.** `/sessions` mounts before loading, publishes batches and reads only the selected scope and archive filter. Active JSONL files still require a linear scan for metadata and message counts; the scanner retains a bounded preview instead of building the full `allMessagesText` corpus.
- **Archived sessions use per-session sidecars.** Archiving writes `<session>.meta.json` alongside each archived JSONL; a valid sidecar is listed without reading that JSONL. Legacy `sessions-archive/index.json` is read only for migration when the string ID matches and its date is not older than the file.
- **Full-text search is opt-in and lazy.** `ctrl+f` or the rebindable `app.tools.expand` key (default `ctrl+o`) toggles a cancellable scan of message bodies in the selected range. Unsafe or unverifiable descriptor access is explicitly refused; see [FORK.md](./FORK.md) for host requirements and the alt-screen focus sequence.
- **Mutation safety.** Disk-derived confirmation plans, physical identity checks, sidecar invalidation and scoped mutation results protect archive, restore, delete, rename and deferred shutdown operations, including shared-inode writes.

### Upgrade notes

- The first listing of each legacy archive scans it to build a sidecar; subsequent listings use a valid sidecar. Unstable files and failed writes remain visible and retry on a later load.
- `sessions-archive/index.json` is no longer written. It is left on disk and read only for archives that predate this release.
