# Design

## Context

以下路径相对 `packages/pi-sessions/src/`。`types.ts` 的 `RemoteSessionRef` 暴露布局，`fork/session-catalog.ts` 和 `fork/full-text.ts` 使用传输细节；`fork/subtree-plan.ts` 与 `fork/storage/remote-actions.ts` 分别承担范围决策和物理检查。`fork/batch-archive/` 跨 worker 传递目标，不能直接传实例。生产行为以 `session-catalog`、`session-batch-archive` 和 `session-relocation` 的现行规则为基线。

## Goals / Non-Goals

- 目标：用一个包内操作契约承接全部归档入口，分离业务范围、活跃区交接与归档介质，支持无文件属性的记录。
- 非目标：不抽象 Pi SDK 的活跃区存储，不公开注册协议，不统一两种文件介质的冲突策略，不引入事务、索引或格式迁移。

## Decisions

### 1. 按会话交互，不把远端路径换成另一种 URI

新增 `fork/storage/backend.ts` 定义 `SessionArchiveBackend`，`fork/storage/factory.ts` 是生产配置到实现的装配点，复用 `fork/storage/config.ts`，无效配置只报告归档错误，不妨碍活跃列表。库描述包含稳定身份、展示名、改名支持、批量核验时机和删除范围策略；用具体能力而非一个远端布尔值决定行为。能力读取不发起 I/O 到远端。

`types.ts` 的归档记录经最小类型接缝引用包内类型。活跃行保留本地路径；归档行传递不透明 `ArchivedSessionRef`（库身份、库内记录键和由后端生成并复核的 `revision`），业务层只比较引用、据此隔离缓存，不用 Session ID 定位副本，确认后版本变化拒绝操作新版本，另带可用摘要、关系线索、核验状态及错误。内部保留全部副本作为关系候选，选中行的归档操作、失效和全文缓存使用组合身份。最终列表仍按原排序和有效 rawId 优先级去重，保留 archived 视图的活跃孪生隐藏条件；文件适配器和本地交接组件提供孪生核验结果，业务层不拼路径，rawId 不用于定位变更对象。各入口，不解析键、不将展示值交给 fs 或 SDK。物理路径和原始观测留在适配器；文件实现按原有正文、摘要和文件身份观测生成版本，执行前重新核对原有完整身份，不以缓存令牌代替检查。异常项可展示但不可误操作。非文件实现可直接用记录版本，无需伪造时间戳。

### 2. 业务层定范围，后端提供有针对性的查询

`fork/session-catalog.ts`、`fork/catalog-invalidation.ts`、`fork/full-text.ts` 通过渐进列举、按引用查询、核验和正文流工作，保留作用域、快照、刷新、缓存失效及过期结果不发布。文件实现复用 `fork/storage/remote-catalog.ts`、`browse-summary-cache.ts`、`remote-companion-check.ts` 和本地 `fork/archive-sidecar.ts`。远端浏览仅列顶层并读摘要，交互 Full、打开、恢复和删除前按需核验，保留原有摘要复用复核规则。

`fork/subtree-plan.ts`、`fork/remote-parent-safety.ts`、`fork/batch-archive/relation-index.ts` 通过 `findParentCandidates()` 取得关系候选、异常和歧义证据。原样传递 `parentSession` 路径，以字段存在性区分缺失与显式 null；这不是归档文件地址。跨 cwd 与同 ID 多副本按原规则判断，业务侧按原有保护与授权规则选取成员，不把查询失败视为不存在。由文件实现将受管相对关系线索映射为查询键，保留非批量相关目录查询、批量当前树匹配与批内复用；不用全库枚举替代定向探测。将 `fork/storage/remote-actions.ts` 中范围决策移出传输逻辑，保留原有恢复、删除各自的跨侧边界。

### 3. 完整操作和逻辑载荷分开

`fork/storage/payload.ts` 定义 `SessionPayload`：元数据、可按需打开的正文流、附带逻辑标识的伴生条目及其流。`SessionContent` 交换 Pi 可加载的 Session JSONL；内部存储形式自定，保持 Entry 顺序及未知插件字段。正文及伴生的 `size` 均可省略，共享流程不依赖归档路径、属性或字节布局，不做通用重序列化；Local 和 Rclone 仍按原规则保留内容、校验物理大小与完整性。逻辑标识由共享组件校验归属和允许范围，不将外部标识直接用作安装路径。后端直接复用 `fork/storage/live-handoff.ts` 中的 `LiveSessionHandoff` 规划本地路径、收集伴生数据并处理暂存、校验和安装。该组件复用 `fork/companions.ts`、`fork/move-preflight.ts` 的活跃区安全检查，负责固定源身份、导出、暂存、校验、无覆盖安装和本地清理。流随操作关闭，取消和异常沿用现有暂存清理与残留报告。非文件实现不接收本地路径。

在 `fork/storage/handoff.ts` 提供可复用的完整变更编排，供后端组合而非让每个存储实现重写活跃区处理。业务层按组提交归档、恢复或删除预检，取得绑定库、成员、版本、动作的进程内计划，执行前复核范围与身份。先完成组内阻塞检查再写；不承诺事务。复制归档由后端确认目标完整，交接组件再复核并清理本地源；复制恢复由交接组件安装并核验正文与全部伴生数据，后端再复核并清理所选归档源。安装失败保源，清理失败保目标并报告残留。非文件实现只提供逻辑记录的查询、接收、读取、删除和可选改名等能力。共享编排对上返回逐项状态、两侧残留或未知、已安装活跃引用和失效信息，传递取消、进度及失败阶段。失败不盲目重试或回滚。

### 4. 文件实现共享布局，保留不同的移动策略

新增 `fork/storage/filesystem-backend.ts`、`archive-filesystem.ts`、`local-filesystem.ts`、`rclone-filesystem.ts`（后三者同目录）。`FileSystemSessionArchiveBackend` 管理逻辑记录与相对布局、摘要编解码、伴生清单和核验；`ArchiveFileSystem` 只抽象列举、属性、按需读写、传输、删除等文件操作。local 用 Node 文件能力，rclone 包装 `fork/rclone/client.ts`，保持原错误、信号和分阶段超时。保留两种摘要格式及其兼容规则，不强制共同最低格式。

本地专用移动由共享活跃区组件与本地适配器协作，复用 `fork/archive-with-mutation.ts`、`fork/inode-sidecars.ts`、`fork/physical-twins.ts` 中物理逻辑。保留整组同盘检查、续写合并、让位、硬链接摘要保护和改名；跨盘不复制兜底。rclone 复用 `fork/storage/remote.ts` 的冲突、正文及伴生 `copyto` 传输、最后发布摘要、暂存与来源复核，活跃区步骤提取到共享组件。文件传输可在文件实现内部通过受控交接使用原生路径快路，不要求非文件实现提供路径，不强制经过内存或额外下载。

### 5. 入口、延迟和跨进程交接

`fork/command-operations.ts`、`fork/pick-in-tui.ts`、`fork/remote-operations.ts`、`fork/delete-with-mutation.ts`、`fork/resume.ts` 与 `archive.ts`、`delete.ts`、`rename.ts` 等接缝只消费契约与结果；保留确认、保护、待处理标记及缓存清理，恢复并进入由业务层用安装结果核对 SDK 身份与工作目录后调用 `ctx.switchSession(...)`。交互删除按执行时重新查询的子树生成执行计划，Rclone 可纳入确认期间新增且符合关系与保护规则的子项，仅删所选侧；这不放宽用户直接选中记录的版本复核。M12 针对直接选中的根记录，不冻结整个交互子树。例如恢复 A 和关联子会话 B 时，A 被替换即使粗略指纹相同也必须停止、零写入；若只是 B 的摘要显示名变化，执行时重新规划并核验关系、完整性与保护条件后仍可恢复。复用 `test/fork/remote-picker.test.ts:4735–4810`（子项改名）及 `:4812` 起（根被替换）的回归。批量仍不得扩大已确认候选范围。归档行迁移仍提示先恢复。`fork/remote-shutdown.ts` 按退出时配置重新装配、重新定范围，不复用旧计划。

`fork/batch-archive/{command,protocol,runner,worker-entry,plan,execute}.ts` 只传可序列化库描述、确认身份和既有业务数据，不传实例、流或准备计划。worker 使用同一工厂从可序列化描述重建后端并核对有效配置，向已确认目标交接前复核身份，变化则拒绝。预览按能力区分实际候选与未核验上限，后者确认前不查询远端。固定截止时间，确认后只在已确认候选集内逐树重新预检和执行，成员变化按既有规则跳过，组内阻塞冲突零写入，关系歧义跳过，冲突或失败停止后续树。测试以包内注入工厂运行相同 worker 处理函数，跨进程只验证协议与生产工厂，不假定内存状态跨进程共享。

## Risks / Trade-offs

- 路径隐式依赖遗漏 → 审计 `src/` 所有归档根、物理副本、具体客户端和远端记录引用，配合无路径后端入口验证，不能靠类型别名保留旧分支。
- 通用流程导致额外扫描或失去同盘语义 → 保留定向查询与原生移动，复用既有调用次数、批量预览、部分失败和身份变化回归用例。
- 上游冲突 → 新逻辑放 `src/fork/`，测试放 `test/fork/`，上游仅最小接缝，依仓库规则核对 `subtrees/pi-sessions.json` 和分歧审计。

## Migration Plan

依次引入契约及交接、适配两种现有介质、迁移查询和变更入口、切换 worker 与退出流程，最后移除业务层旧路径。作为一次兼容变更交付，不双写；回退代码即可继续读取原布局，不自动撤销已完成的会话操作。
