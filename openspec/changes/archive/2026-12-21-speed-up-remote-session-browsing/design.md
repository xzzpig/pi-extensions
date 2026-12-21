# Design

## Context

以下源码路径相对 `packages/pi-sessions/`。`src/fork/storage/remote-catalog.ts` 的 `listRemoteSessions` 目前同时为列表和 `src/fork/storage/remote-actions.ts` 的恢复、删除预检提供递归清单。`inspectRemoteSession` 用这份清单核对伴生文件。全局去掉 recursive 会使合法条目误报缺件，也会改变预检。`src/fork/pick-in-tui.ts` 目前只在已有结果时等待渲染，空列表的初始进度可能被合帧。

## Goals / Non-Goals

- 交互浏览只列顶层和批量读取摘要；扫描、首批前、批次完成三个时点均可见。允许摘要先于伴生文件核验展示。
- 不优化实际传输、变更确认流程、重写关系判断或放宽操作预检。不新增后台任务、磁盘索引、远端文件或新依赖。不改静态 select/print 回退和本地加载。

## Decisions

### 1. 区分交互快照与严格清单

`src/fork/session-catalog.ts` 的 SessionCatalog 增加实例级可选交互浏览配置，仅在 `src/fork/pick-in-tui.ts` 创建私有实例时启用。默认和操作调用者继续严格递归，不共享两种快照。远端未缓存目录在 `src/fork/storage/remote-catalog.ts` 显式选择浏览模式：保留 filesOnly、noMimeType，省略 recursive。复用现有路径过滤、排序、布局、JSONL 候选、摘要解析及正文大小检查，仅跳过依赖深层清单的伴生循环。顶层错误仍走 abnormalEntry；声明伴生的有效条目在 picker 中视为未核验。不把此状态等同于 actionable=false，否则无法触发按需操作。无伴生的条目不产生额外请求。

### 2. 进度与渲染顺序

仅在交互模式发出可等待的扫描及计数通知。`loadRemoteArchive` 在 all 的 listRemoteSlugs 前、每个未缓存目录 lsjson 前通知扫描；`listRemoteSessions` 得到候选数后、首个 cat 前通知非空目录的 0/N。通过现有 progress 通道以 archive、0/0 表达扫描，0/N 表达已计数，保留已有 live 和前面目录的结果；仅在远端扫描期间用 picker 可选文案回调覆盖默认提示。空目录或不存在直接推进，不挂起；缓存命中沿用快照回放。每批最多 10 个摘要，异常也计入已处理数。active 不触发远端扫描。

`pick-in-tui.ts` 在扫描、0/N 和每个远端完成批次（包括最后 N/N）时，即使整批因孪生去重没有可见行也先注册 waitForFrame、请求 render 并等待已有渲染握手（保留取消及超时兜底），再开始下一步 I/O。切换范围或关闭用现有 loadToken、AbortSignal 丢弃旧通知，等待返回后再次检查取消。`src/picker.ts` 仅接入 fork 渲染辅助函数或可选回调，在行标题前加未核验标记，不改搜索数据、排序或行键。对已知远端异常，行映射优先返回仅含文件名和原因的标签，保留行键与导航，清空 right 和 badge，不拼接计数、年龄、路径、归档及待核验标记；顶层异常与按需异常共用此渲染分支。

### 3. 按使用核验，不做后台扫描

新增 `src/fork/storage/remote-companion-check.ts`。对有效摘要声明的每条必需路径用 `src/fork/storage/remote.ts` 的 remotePathFor 构造目标，按会话内串行调用 `src/fork/rclone/client.ts` 的 stat，传原 signal。明确不存在（not-found 转 undefined）、目录代替文件或可比较大小不符为确定异常；超时、权限、未知大小或无法解析为无法确认；取消不报缺件。首个失败即止，不下载内容。成功只授权本次使用，当前快照标记可消除，但后续新操作重新核验。无伴生直接通过。拒绝已知异常，不借用其它会话的结果。

- `pick-in-tui.ts` 的 onResume（含鼠标）在 finish(record) 前异步检查，既有 canAct 不能替代此门禁。Ctrl+A/Ctrl+D 直接调用 planRemoteRestore/Delete，在严格计划内先验证当前正文和摘要身份，再判定伴生异常，绝不先 stat 旧摘要路径。复用 picker 的异步忙碌/取消机制，阻止重复提交，失败留在列表。原有计划、确认、整树和执行时复核仍运行，不能用单行检查代替。非远端路径原样委托。
- 交互边界：在 `src/fork/storage/remote-actions.ts` 的操作选项增加可选交互核验上下文（本次操作的失败回调，缺省完全不走新增路径）。仅 TUI 异步计划与执行显式传入。`src/commands.ts` runSessions 按 ctx.mode 将 TUI 来源传给 `src/fork/resume.ts`，由 resume 透传至 restoreRemoteSubtree；Enter 在关闭 picker 前先核验所选项，关闭后执行再失败沿用恢复错误通知，不重开 picker。select/print 不传上下文，保持旧请求、未知大小判定和下载后校验。
- 仅带交互上下文时，严格清单在 `remote-catalog.ts` 将伴生异常转为无摘要 abnormalEntry 前，另向本轮计划报告原布局、有效摘要、正文和摘要元数据、伴生异常类别。计划在过滤 actionableEntries 或抛出目标失效前，将此证据与 expected 按原 matchesExpected 比较；同一目标且仅伴生缺失或大小变化则走专用核验失败，不能降为 stale。正文消失、摘要替换或身份变化仍走旧刷新。确认计划成功时，picker 保存此次计划的目标身份、摘要和父子边，绑定选中行及操作类型，仅交给对应确认执行，取消或新计划时丢弃。执行重算在 actionableEntries 过滤前用当前有效摘要（含另存的伴生异常证据）按原关系和歧义规则重建只读关系视图，不把异常项纳入写集合。对已确认且身份与关系仍匹配的子项，严格清单明确异常和补 stat 才确认异常一律在任何写入前停止整次操作，报告子项路径。移走、替换或关系已变的子项不按旧身份拦截，仍按当前范围处理。对子项异常按布局和匹配身份投影到对应快照，包括尚未显示但已缓存的目录；拒绝将旧异常套到新摘要。
- 仅带交互上下文时，`src/fork/storage/remote-actions.ts` 的 planRemoteDelete 和 planRemoteRestore 保持严格清单、子树收集、冲突跳过和归属检查。在各自实际 targets 确定后、返回成功前，对所有目标按本轮摘要执行上述核验（包括子项；同轮严格清单已确认大小的文件可复用该证据，未提供大小时必须 stat）。不得将未知大小当成功或缺失。deleteRemoteSubtree、restoreRemoteSubtree 执行时重建计划，不能沿用确认前证据；确认后新增目标同样纳入，在所有实际目标通过前不启动任何删除或恢复。
- 用独立核验失败类型携带目标位置、摘要身份、确定异常或无法确认的原因。Ctrl+A/D 计划 Promise 拒绝后，`pick-in-tui.ts` 的 onPlanError 优先识别该类型：不弹确认、不 forgetRemote、不 reload，按匹配引用投影确定异常或提示可重试失败后返回；不借用普通 refused 原因。执行前重建计划发生同类失败且无变更时也保留当前快照并走相同提示和投影。原有 stale-plan、实际变更和部分完成仍按既有失效与刷新路径处理。
- 执行结果不靠 Promise rejection 穿透包装器。每次 onToggleArchive / onDelete 创建独立交互上下文和局部失败槽，分别经 `src/commands.ts` toggleArchive → `src/fork/remote-operations.ts` → restoreRemoteSubtree，以及 `src/fork/delete-with-mutation.ts` deleteRemoteSession → deleteRemoteSubtree 透传。从计划到首次写入前的已有只读检查均透传同一回调：重建计划的专用失败、`src/fork/storage/remote.ts` 的 assertSubagentManifestOwnership 读取必需 metadata 明确 not-found、snapshotRemoteSource 针对伴生文件的缺失、非文件或大小不符，都在原始判断处分类型记录（仅当前身份已匹配的必需路径；未知大小和网络错误不作缺件，归属不符不当缺失）。在包装为 RemoteTargetChangedError、RemoteTransferError 或 RemoteRestoreError 前写槽，随后继续原报告和抛错流程，保留既有通知与 mutation 收尾。picker 两条路径在 then/catch 及 mutation 消费前区分：仅当槽有值且从本次执行阶段确定尚未启动任何写入时，不失效、不 reload，按槽中身份与原因刷新投影，不重复通知；其它结果照旧。具体在 `src/fork/remote-operations.ts` 捕获 RemoteRestoreError 时，在调用 recordRemoteRestoreProgress 之前判断：交互上下文已收到本轮只读预检核验失败、仍处于首个目标写入前且无已完成目标或安装/删除记录。以执行路径在首次可能写入（含暂存）前设置的写入开始标志为准，不从 mutation 汇总反推。仅此分支保留原始错误、report.unconfirmed、通知和 finally 收尾，但不将未检查路径交给 recordRemoteRestoreProgress 记作 touched 或 markUncertain，不触发变更广播失效。不得清空已有 mutation 记录；一旦有写入意图、阶段无法确定或已有部分结果，照旧记录和失效。非交互路径不变。
- `src/fork/full-text.ts` 的 scanRemote 在正文流启动前检查，复用当前扫描槽与取消信号，不另开并发池。仅对需要实际读取的条目执行，已知异常跳过。将核验结果传回 picker，单项失败不阻塞其余 Full 项，网络失败不在同一轮循环重试，重新发起可重试。

### 4. 保持核验结果与快照一致

在 picker 私有 catalog 按远端位置、路径和当前远端引用身份保存核验结果（以快照 remote 引用为弱键）。在 `session-catalog.ts` 每次 merge 前投影结果，覆盖正加载、缓存回放及最终列表；确认异常复用 remoteCatalogInfo 的无摘要分支，仅文件名和原因、不可操作。结果到达时同步重新投影当前 publishedRecords，剔除异常正文缓存和搜索命中，触发 render，不等待下一批。成功只去掉该引用的待核验提示；网络失败通知并保持可重试，不能永久标异常。快照失效后新引用不继承旧状态。使用范围、加载代次、引用和 Full token/epoch 检查，丢弃取消、已替换或已关闭的结果；同一快照的已确认异常优先于迟到成功，禁止继续提交或发布正文。

## Risks / Trade-offs

- 深层缺件可能长期不被浏览发现；标记明确区分未核验与异常。相较后台递归方案，避免所有用户支付遍历成本。
- 操作阶段可能重复已有预检的部分请求，Full 成本随伴生文件数增长。沿用现有最多 10 个扫描槽、取消与 rclone 超时；不承诺固定秒数。
- fork 代码放在 `src/fork/`，上游只做最小接缝。遵循 `subtrees/pi-sessions.json` 的同步与分歧审计要求，更新 `FORK.md` 中异常发现时机和代价。
