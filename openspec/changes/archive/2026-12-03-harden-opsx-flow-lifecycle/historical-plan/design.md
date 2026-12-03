# 流程生命周期、证据与统一入口设计

> **精简修订中，不可直接 apply。** 用户要求在本变更内重新收敛产品范围。下文是原硬化方案及其历史实施记录，不作为精简目标的新授权或完成证据。已确定的行为以修订后的 `specs/pi-openspec-x/spec.md` 和 `e2e.md` 为准；待确认内容不改实现，也不继承原勾选为新验收。

## Context

动机及范围见 `proposal.md`。现有行为契约位于 `openspec/specs/pi-openspec-x/spec.md`、`agent-profiles/spec.md` 和 `goal-lifecycle/spec.md`；本 change 的三份 delta 保留被修改要求的全部原场景，并明确调整漏报策略、审批版本及人工验收语义。

探索期基线：当前包 0.2.0 的 34 个测试文件／531 项及 typecheck 通过；确定性 fixture 已复现问题 1、2、3 的冲突路径、4、6、7–13、16、18。其余已有源码依据的项目不能冒充 live 验证；问题 5 是已确认的信任边界，不是观测到模型伪造授权。探索结果不是实现完成证据。

实施基线已由用户确认更新为 Pi 1.5.2；接口依据是该版本的 `docs/extensions.md`、`examples/extensions/commands.ts`、`RegisteredCommand.getArgumentCompletions` 声明与 `AgentSession.sendCustomMessage` 实现。命令参数补全接受完整 argumentPrefix；返回 AutocompleteItem 的 value／label 或 null。空闲启动必须显式 triggerTurn，忙碌调用按宿主队列处理。CLI 现场使用 OpenSpec 1.14.3，不能把这一版本的格式推广成任意版本兼容。

## Goals / Non-Goals

**目标：**

- 将流程身份、派发失效、原生终态、回执、归属和人工验收集中为可重放状态；副作用由命令／事件适配层执行。
- 权限状态、提示与展示必须诚实反映实际效果；完成必须对应当前产物的有效证据。
- 单一入口、可补全子命令、可解释等待及显式用户恢复／取消；保留原任务工具与独立审计职责。

**明确不做：**

- 不兼容／迁移 0.2.0 会话、旧批准和旧回执；不删除旧目标／会话。
- 不实现防同 UID 任意 bash／工具改写状态的安全存储、签名服务或授权守护进程；哈希只用于版本一致性。
- 不新增工作树单写者硬拦截、逐 child 启动校验或 pi-subagents 修改；由主代理控制同工作树尽量串行。不新增自动 worktree 创建、合并、冲突解决或通用调度系统。
- 不新增模型可调用的 worker 验收工具，不改变 update_goal_task 参数，不把完整报告塞入短 evidence。
- 不扩展 goal-x TaskStatus 枚举、不借用／导出其可变 GoalCore，不改变普通目标审计及用户原有合法 bypass。
- 不做任务粒度回滚，不把 cancel／exit 隐式映射为 clear、archive 或 rollback；不操作全局 trust／认证／配置。
- 本阶段只写计划；实现后也不自动提交、推送、发布、归档或安装全局副本。

## Decisions

### D1：共享纯状态转换与明确身份（问题 7–11、25）

新增 `src/flow-state.ts`、`src/flow-store.ts`。前者实现纯 `reduceFlow(state, event)` 与派生门控；后者负责校验、直接 append、落盘确认、当前分支重放及副作用适配。`flow-entries.ts` 保留展示条目，不再把 best-effort 展示 append 当权威证据。

新权威 customType 为 `pi-openspec-x/flow-event`，payload.version 固定为 2。每条包含 eventId、flowInstanceId、parentSessionId、projectRoot、changeId、modeEnteredEntryId、goalId（计划阶段可空）、contextEpoch、kind、data。flowInstanceId 在首次显式 plan／implement 入口生成；同 change 的批准后 plan→implement 保留实例，绑定新 mode entry／goal；重新开始产生新实例。contextEpoch 是操作代际，tree／switch／reload、暂停／恢复都递增，迟到操作不得写入新代际。

事件包括 flow-created、mode-transition-requested／committed／failed、goal-bound、dispatch、native-terminal、report-observed／rejected、receipt-accepted／revoked、scope-reviewed、verification-recorded、approval-recorded／invalidated、human-required／decided／invalidated、flow-paused／cancelled／completed。contextEpoch只校验正在进行的操作，不要求已确认的历史批准／回执／人工验收epoch等于当前epoch；它们按当前分支保留的实例、计划及产物身份复用，避免单纯暂停／冷恢复使全部历史证据失效。事件顺序使用 `getBranch()` 根到叶的原始序号；eventId 去重，不能用时间戳或分组数组下标替代顺序。重放只读取当前分支和匹配项目／实例的 v2 记录。

RunKey 分开保存 dispatchToolCallId 与 nativeRunId，另有 nativeStepIndex、attemptId、taskId、worktreeRoot。不得以“唯一 pending run”、相同 taskId 或相同 sessionFile 猜映射；只有本父调用的原生结果／所属 status 中的交叉证据可建立映射。未知映射保持阻塞。直接派发的 dispatch 先持久化成功才启动 worker；脚本工作流先持久化父调用失效屏障，再由该调用的规范子项证据展开真实运行，不从脚本文本推断 child／任务。立即更新 task.latestDispatch 并失效旧 receipt；无唯一任务的写派发形成 unresolved 全任务屏障，计划阶段无task的只读gap／review角色不形成worker任务屏障。

原生状态为 unknown／running／paused／succeeded／failed／stopped／timed-out；报告状态为 missing／candidate／valid／rejected。原生 failed／stopped／timed-out 在同一 attempt 内不可被成功覆盖；矛盾终态记录诊断并按失败处理。报告读取失败不是原生失败，原生成功但位置尚未齐可以在有界刷新后重新读取证据。原生 running／paused／unknown 占活跃配额，终态不占；直接派发超过接收预算时可在父侧拒绝；已启动工作流子项超预算时明确标记证据不可用，不伪造未启动或隐式停止，不删除历史记录。相同派发重复事件不得重新占名额或覆盖已有 run。

内存仅维护当前状态、每任务最新有效证据及活动运行，历史权威事件保留分支中；重放上限 32,768 个相关事件，单事件 512 KiB，超出明确阻塞而非截断放行。原规范会话 32 MiB、单行 4 MiB、报告 512 KiB、每 attempt 128 次报告调用和 1,000ms 刷新预算不扩大。活跃 32 与重放／证据预算是不同限制，50 串行任务和重试必须通过。

**拒绝方案：**继续维护独立 runs／receipts／tracker 数组并分别修补。那会再次丢失 dispatch／撤销顺序。tracker 仅从共享状态派生观测和空转展示，不拥有另一份完成权威。

### D2：实际策略快照及租约事务（问题 1–3、19）

最小 sandbox 公共增量：`src/service.ts` 增加 `getPolicySnapshot(): SandboxPolicySnapshot`，结构为 `{ version:1, sessionId, generation:number, selectedProfile?:string, initialized:boolean, filesystemEnforced:boolean, startupError?:string, writeBoundary:{allowWrite:string[],denyWrite:string[]} }`。返回冻结的副本，不输出网络凭据、完整原始配置或可变对象。filesystemEnforced 来自实际已初始化 runtime 及有效 filesystem.disabled 开关，不能用 setProfile.ok 或 selectedProfile 推定。generation 在选择、重新初始化、用户开关变化／失败时更新。

新快照组装／副本 helper 放在 fork-only `packages/pi-sandbox/src/fork-policy-snapshot.ts`；`src/extension.ts` 只加字段接缝并传入已有 sandboxInitialized、有效配置和失败状态。不更改 setProfile 的“关闭时选择但不强制开启”语义。opsx 缺方法／未知 version 拒绝受限模式，不解析警告文本推定成功。

opsx 新增 `src/mode-transaction.ts`；`mode.ts` 保留调用门面。v2门面通过当前分支的已确认active_agent读取／追加及FlowStore模式事件接到真实SDK JSONL；direct新进入不探测／要求sandbox，受限选择才惰性加载版本化服务。对setProfile抛错后实际已应用、快照暂不可读、恢复成功但release事实未确认保留可重试状态；不能把最后一种情况误报成仍有权限限制，也不能把未确认写入当作退出事实。旧命令迁移前保留旧门面仅供迁移测试，不能据其存在宣称入口修复。ModeLease 包含进入前 identity、profile、当时 generation、opsx 选择后的 expectedProfile／generation 和所属实例。解析身份只使用当前分支的 active_agent；缺失为 null。流程进入顺序：解析安全路径／互斥／依赖→读 pre-state→请求 profile→核实快照有效隔离及边界→写身份→持久化 committed→追加启动提示。任一步失败恢复 pre-state；恢复失败进入 cleanup-failed，不启动执行。

同change转场经共享startup协调器读取当前v2批准并在入队及实际context两次复验版本，保留flowInstanceId；新mode anchor由mode-transition-requested／committed／failed显式桥接，旧身份的其他事件仍不能跨anchor改状态。plan→agent 不把 planner 当作新的操作者基线，沿用最初 pre-state；plan→direct 先释放 planner 租约，恢复原身份／profile后才 commit direct。已有同名用户 profile 保持优先，提示列出快照的真实 allow／deny，不再硬编码“只有 openspec 可写”而隐藏用户覆盖。不自动拓宽用户配置；快照表明可写源码时如实展示并警告其不同于默认限制。

成功、取消、exit、启动异常都走同一释放函数。只在实际租约仍匹配时恢复 snapshot；用户自行切换 profile／策略造成失配时不覆盖新选择，暂停目标并显示 cleanup-failed，操作者执行 exit 重试或在 UI 明确确认保留当前选择后释放租约。branch switch／session shutdown 尝试释放本进程租约，失败可观察；切branch清理只释放进程中的旧profile租约，不能把旧branch的pre-identity追加到新branch，新branch身份按其自身记录和未激活状态解析；新进程不按旧租约强制恢复已不存在的内存策略。逻辑恢复不重新获取隔离或执行，只有 resume 显式获取新租约。

**拒绝方案：**只调用当前 exitOpsxMode，它仅清到 undefined；或为了通过入口擅自启用沙箱。两者均违背操作者配置。

### D3：有限的 goal-x 工作流接缝（问题 3、21、24）

新增 fork-only `packages/pi-goal-x/extensions/goal-workflow-control.ts` 和 `goal-workflow-guard.ts`。控制模块导出 `getGoalWorkflowControl(sessionId)`，version=1，支持读取不可变 identity `{sessionId,goalId,status,goalRevision,focusRevision}` 和 `request({kind:'pause'|'resume',identity,reason})`。服务在真实会话开始注册，shutdown 注销；查询不能返回 core／pool。goalRevision是不透明的逻辑记录指纹，覆盖原生revision及回合缓冲状态；不能只把数字revision作为身份，因为多次缓冲更新在flush时可合并为一次磁盘revision增长。focusRevision直接使用原生计数。该指纹只作一致性比较，不证明用户授权。

`extensions/goal-commands.ts::registerGoalCommands` 中给现有 `handleGoalPause`、`handleGoalResume` 加最小注册／校验接缝。goal-x fork 模块只核验会话、明确目标、焦点／目标revision与原生生命周期，复用已有handler并确认实际结果；绝不进入chooseOpenGoal选择别的目标。opsx消费侧在调用前后核验当前flow binding、project／change／instance／goal身份和objective的change标记，不能把“当前有一个目标”当作本流程的目标。该分层保留全部检查，但不让通用goal-x服务解析opsx私有标记或增加change绑定注册API。resume复用scheduler.resume，保留预算、归属与自主额度校验，不复制其算法；上下文变化／完成／缺能力返回分类拒绝。

完成 guard 导出 `registerGoalWorkflowGuard(sessionId, goalId, owner, predicate): disposer`。predicate 接收不可变 identity 与当前上下文，返回 `{ok:true}` 或 `{ok:false,reason}`；失效、抛错／超预算按拒绝处理。实际位于fork-only `fork-completion-flow.ts::runGoalCompletionFlowInner` 的审计前检查，以及 `goal-completion.ts::commitGoalCompletion` 的最终事务薄包装分别验证前提（公开runGoalCompletionFlow仍由goal-completion再导出）。没有guard时直接同步执行原事务体，只有注册目标等待异步检查；检查后、真正开始审计或提交前再验证上下文和注册未变；审计正常通过、disabled、legacy skip 和用户跳过审计都经过相同提交前检查。没有注册 guard 的普通目标字节语义保持；不扩展 TaskStatus。

opsx 启动时注册能从当前分支恢复前提的 provider，而不是仅依赖热 Map；绑定 goal 后安装 goal-specific guard。其职责仅保证指定 opsx 目标的批准／归属／人工验收仍有效，不能替代独立 auditor。guard 在焦点未知或恢复证据不足时拒绝。插件被移除的跨安装防绕过不在承诺内，文档明确需要插件和保护策略实际加载。

**E6 实机修订（操作者批准）：** 复用 goal-x 既有公开的同步 `pi-goal:before-auto-continue:v1` 调度 veto，避免在启动后中止 provider、修改 goal 状态，或新增 peer 接缝。只在当前会话分支已证明该目标绑定到 opsx 实现流时介入；只读恢复或执行上下文尚未确认时，在领取自主调度和追加 checkpoint 前 defer。用户仍可手动发消息，非绑定目标不变。显式 resume 确认原目标和有效执行上下文后解除 defer。验收同时覆盖活跃目标冷启、分支变化、普通目标、手动消息与显式恢复后原目标续跑，不能以预先暂停目标的场景替代。

**E6 首绑实机修订（操作者批准）：** 仅调整 v2 尚未绑定时的候选来源。使用公开逻辑焦点快照的目标 ID／正文，并核对当前分支的原生 `pi-goal-focus` 创建记录：它须位于本实现 anchor 之后，且与当前逻辑目标 ID 匹配。`selected` 等非创建记录不能单独证明归属。跨 await 复核当前实例、anchor、分支及焦点后才允许提交首次绑定。目标目录不再按 changeId 为 v2 首绑挑第一项；已确认的绑定不得被替换，不修改 goal-x 的目标选择或调度。测试两个同变更目标、缺创建记录、手选旧目标、创建记录位于另一分支／旧 anchor 及焦点变化。

**拒绝方案：**通过 `_goalCore` 测试钩子、修改目标文件／缓存，或者发送自由文本 `/goal-resume` 冒充已经执行管理动作。

**2.4绑定证据修订（用户已批准最小只读快照）：** 真实Pi1.5.2 SDK验证发现，GoalService回合缓冲中的objective已经改变时，goal-base磁盘reader仍可返回旧opsx标记；不能作当前逻辑绑定证明，也不能复制不透明goalRevision算法来臆推正文。仅扩展既有fork-only GoalWorkflowControl v1，新增getSnapshot()，返回冻结的GoalWorkflowSnapshot `{version:1,identity,objective,turnBuffered}` 或明确不可用；identity沿用上述原生逻辑指纹，objective来自当前聚焦逻辑GoalRecord，turnBuffered来自原生事务状态。同步捕获同一身份／正文，捕获前后不一致、预算或会话失效时不可用；读取不flush、不改目标／焦点、不自动选择目标、不暴露core／pool。预算沿用原生逻辑身份4MiB总记录上限，字符串及冻结的身份副本不共享可变对象。goal-x不解析opsx标记，opsx消费侧要求受支持快照、比对identity与控制服务当前身份、再解析objective核验flow绑定；await及控制前后重读快照，不能把磁盘旧标记或控制成功当逻辑归属证明。缺快照方法或版本未知明确拒绝，不回退旧reader。新增SDK契约覆盖缓冲中正文变化但磁盘仍旧、ABA、只读不flush、冻结／注销及错误绑定。 opsx领域适配器落在既有goal-base.ts，绑定检查复用FlowStore及逻辑snapshot，在capability await／原生控制后复核runtime对象、epoch、anchor和branch前缀，不能仅凭native ack记录流程成功。2.4及5.4仍须真实消费接线与测试后才能勾选；不扩大上游接缝、不强制flush来绕过正常事务。 实机修订（用户批准）：只读层继续禁止 flush；若 Escape 已暂停持久目标但留下原生记账缓冲，身份未变且会话空闲的显式 pause 可调用底座已有 flush 来确认该事务，并重新核对归属、状态及缓冲已关闭。忙碌、状态冲突或写入未确认都不放行，不改变普通 goal 命令。

### D4：统一命令与补全（问题 15、21、22及追加要求）

新增 `src/flow-command.ts`、`src/flow-command-completion.ts`。固定子命令按以下顺序返回：plan、implement、rollback、status、resume、cancel、exit、approve、accept。注册且只注册 `opsx:flow`；现有 plan-command、implement-command、rollback-command 提取执行 handler／事件接线，不再各自 registerCommand，不保留旧别名。所有生产提示、根 README 和包文档改为新形式，历史 archive 不批量替换。

| 语法                                                                                              | 行为                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/opsx:flow` 或 `status [changeId]`                                                               | 只读显示当前分支状态、权限、等待原因、下一步；指定其他 change 不自动切换                                                                                                                               |
| `plan <changeId>`                                                                                 | 安全校验及互斥后进入计划；已有同 change 活动计划只显示状态，不重复启动                                                                                                                                 |
| `implement [--agent\|--direct] <changeId>`                                                        | 先有效批准与模式选择；同 change approved-plan 是唯一自动事务转场，已有实现拒绝重复                                                                                                                     |
| `rollback <changeId>`                                                                             | 复用现有 goal 窗口 plan→backup→execute；活动写者存在时拒绝，先 cancel；成功后使受影响验证／人工验收 stale                                                                                              |
| `resume [changeId]`                                                                               | 仅当前分支 paused 或冷恢复未取消流程；验证绑定／批准／焦点，重新建立需要的租约，再通过控制服务恢复已有 goal；不创建新目标                                                                              |
| `exit [changeId]`                                                                                 | 有活动 child 时拒绝并指引 cancel；否则暂停当前 goal、释放租约，流程 paused，可显式 resume                                                                                                              |
| `cancel [changeId]`                                                                               | 先阻止新派发／自主执行，精确请求停止本流程后台 child，前台等待原生终态；确认终态后暂停 goal、释放租约、标记 cancelled；不清目标／回滚。cancelled 不能 resume，重新 implement 建新实例须明确处置旧 goal |
| `approve <changeId> [--approve\|--revise\|--reject]`                                              | 有 UI 且无决定 flag 时展示审批；无 UI 必须显式 flag，当前版本必须已有 OKAY；不启动实现                                                                                                                 |
| `accept <taskId> [--pass\|--reject]`                                                              | 人工验收：有 UI展示当前条件／产物；无 UI必须显式 flag；记录用户决定，不自动 tick／resume                                                                                                               |
| `accept <taskId> --scope [--assign <path>=task\|user\|prior:<taskId>\|runtime] [--reason <text>]` | 同一用户入口核对未声明／冲突差异，不是模型工具；UI 逐项确认，非 UI 每项必须显式分类及原因。只有当前产物摘要匹配时记录 scope-reviewed；runtime 限定 D8 白名单                                           |

parser 只接受表中语法，未知／矛盾 flags、额外参数、缺值在任何副作用前拒绝。changeId 省略只解析当前分支绑定，不能猜唯一 goal。无 UI 的显式 flag 是用户命令来源，不接收模型工具参数中的批准位；不对同 UID 任意进程伪造命令提供安全保证。

补全函数仅处理第一个参数：空串／仅空格返回九项 `{value:subcommand,label:subcommand}`；单 token 用 startsWith 过滤；未知 token 返回 null；包含已完成子命令及后续空格／参数返回 null。不增加动态 changeId／flags 补全，不调用 CLI、读全目录、触发 UI或状态写入。由 Pi `getArgumentCompletions` 接口将 value 替换参数位置；用真实 TUI 验证 `/opsx:flow imp<Tab>` 保留入口。调用失败不让补全打断输入。

用户已确认的空会话例外：当前真实 Pi 1.5.2 SDK 在只有 custom 条目时不会创建 JSONL；首条真实 user 消息才使它落盘。命令先完成无副作用校验并保存唯一待启动意图，调用一次 `pi.sendUserMessage`提交启动输入（空闲用steer，忙碌使用宿主followUp队列以等待现有轮次结束）；在模型请求前的 context 边界核对 session／实例／代际，确认用户消息已落盘，再完成权限租约、权威事件写入及落盘确认。成功后才让该模型请求继续；失败必须显式 `ctx.abort()`，不能只抛异常或让模型看到未提交状态。不得先发布 committed、重复用户启动输入或以自定义展示消息代替持久化证明。忙碌时将同一待启动意图与实际排队输入关联，不能在旧轮次 context 提前消费；真实 SDK 和 TUI 均需验证。查询、审批、验收不额外启动回合，resume 仅由 goal scheduler 发起。当前 `test/flow-startup-sdk.test.ts` 仅证明真实命令→单一用户输入→context 提交／abort 的可行性，不是生产入口 8.5 或实机 E3 的完成证据。生产启动协调器位于flow-startup.ts，计划命令已消费；plan-startup-sdk.test.ts另外使用实际计划命令与协调器验证空闲／忙碌、失败abort和树导航，策略port及模型provider仍为明确fixture，不替代OS／TUI验收。展示用模式契约须triggerTurn:false；原有review-ready后续轮次与唯一启动输入分别核验。flow-created只表示逻辑实例，modeReleased在实际mode-transition-committed前保持true。

**已批准的回滚路径修订：** Pi 1.5.2 隔离宿主复现：goal-x 在外部 `goalsRoot` 下创建归档目录，但按项目 cwd 写补丁，导致 `ENOENT`。允许在既有 fork-only `goal-change-rollback.ts` 使用当前目标存储路径解析器统一备份创建、写入与报告，不添加上游 seam 或改变回滚范围。opsx 拒绝活动目标／子运行，备份后重核分支、目标、差异与有界文件字节；任何工作树写入前持久化旧验证／验收失效屏障，以防部分执行或崩溃后沿用旧证据。

**拒绝方案：**保留三套旧入口状态机或独立补全 CLI；用户明确选择移除旧入口，只要求子命令补全，不扩展成昂贵动态参数系统。

### D5：安全 change 路径与事务写入（问题 6）

新增 `src/change-paths.ts`。ID 限定 `/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/`，长度 1–128；拒绝绝对路径、斜线／反斜线、点段、空字节、空白和编码后绕过。所有 plan／implement／rollback、父侧 gate、readTasksMarkdown／changeDirPath及 ledger reader／writer 共用解析；模型父侧gate只操作当前plan绑定，显式changeId不匹配时拒绝，不能借由显式参数改别的change。不再让字符串任意成为 path.join 输入。已有不合语法 change 明确拒绝，不做名称迁移。

安全根为真实项目下的 openspec/changes。先逐段 lstat 已存在 project→openspec→changes→change；第一版对这些受管理目录及写目标的任何符号链接都拒绝（包括指向根内的链接，减少检查／写入竞态），并确认 canonical path 在根内。对固定 ledger／reviews及 temp 文件使用排他创建、不跟随链接；受管理目录变动前后再核对 inode／canonical identity。父目录／文件身份改变则中止，不重试到新路径。写入基础通过已打开的目录fd锚定后续mkdir／open／rename，验证fd与路径身份一致；仅使用已验证可遍历的/proc/self/fd或/dev/fd命名空间，宿主不支持时明确拒绝写入，不退回重新跟随路径。目标须私有常规文件（拒绝多硬链接），新增事务编排位于本包plan-review-transaction.ts，权威session提交必须由具备独立代际／分支验证和落盘确认的调用方执行，单元测试committer不冒充生产接线。所有本包 change 写入按 canonical change 排队；先完成所有输入及目标验证，再创建内部目录／暂存文件。projection 写临时文件后原子替换，ledger 追加与 projection 失败有明确状态；append 未确认时拒绝批准，不以部分 projection 作为事实。

这阻断本包路径输入和 symlink 逃逸，不宣称抵御同 UID 恶意进程任意替换目录／挂载的全部竞态；同 UID 攻击属于 D10 文档信任边界。测试覆盖根祖先、change目录、固定目标文件链接及故障注入期间目录替换，拒绝时外部 fixture 字节不变且无外部新文件。

### D6：计划版本与批准（问题 4、5、22）

新增 `src/plan-revision.ts`；plan-review.ts、plan-gate.ts、approval-gate.ts共同消费。计划摘要按相对路径排序后 SHA-256：proposal.md、design.md、specs/\*_/_.md 取 LF 规范化文本；tasks.md 将合法 checkbox 内容统一为空，删除本模块自己生成的运行展示区，其余字节包括任务标题、验证条件和人工标记全部纳入。reviews.md、账本、运行证据不纳入。记录受限为 32 MiB 总文本，4 MiB 单文件，超预算／缺必要文件／symlink／读取中改变明确拒绝。不得因忽略全部 Markdown 注释而丢弃人工标记。

中途gap分析使用独立、持久化的advisory事实，关联当前flow及成功的原生gap报告；允许必要计划文件尚未齐全，不把它补成完整revision。审计／展示副本可包含该advisory，但它不能进入OKAY审查历史、满足批准或授权实现。完整plan-review在父侧派发前绑定完整revisionHash及下一reviewRound，重放保留该pin；新review派发立即使旧批准pending。父侧收到旧报告后不得按当前文件hash补绑版本，报告和当前版本不符则需重新派发。审查及批准都带 `projectRoot,flowInstanceId,changeId,revisionHash,reviewRound,eventId`。规范化审查事实使用v2 `plan-review-recorded` 事件，由共享纯记录解码器校验嵌套身份与外层一致；reducer保存原始有序审查历史，新裁决轮次原子地使批准回到pending，只有对应最新OKAY的同版本同轮次决定才生效。`plan-review-authority.ts` 将文件事务的最后一步连接真实FlowStore确认，并在排队、写入及读取批准时复验版本与上下文；它不是父侧上报工具，调用方仍必须提供D7验证后的原生审查来源。当前分支的 flow-event 是流程身份事实，change 账本追加对应副本／reviews展示，不从全局最后一个 approval 授予当前实例。新审查轮次先 invalidates；最新 OKAY 才可批准，REJECT／ITERATE永远不保留 earlier approved；询问前后及 implement前重新摘要。UI展示当前完整文件列表／摘要、风险、与上次批准的文件差异／文本差异、轮次与短hash。非UI命令带显式决定，不要求用户编辑文件。

账本普通文件与 session record均不是抗篡改存储；文档建议保护这些路径及可调用工具，不承诺裸 bash/write 下的防伪，也不复制 goal-x 的 headless 自动确认策略。

### D7：原生运行与规范报告（问题 7–11）

child-report-ingestion.ts同时覆盖活动plan和implement绑定，只归一化原生证据，向 D1 发送事件；计划角色无需worker任务marker，但其native身份、角色、review revision及轮次仍必须匹配。父侧opsx_plan_verdict记录必须对应当前版本已接收的成功review报告，参数裁决必须与它一致，不能将失败child的父侧重述当作有效审查。child-report-reader.ts补充终态／attempt尾部校验。支持当前 peer 的 foreground 根字段（runId、taskIndex、success、state、exitCode、sessionFile）及 details.results[]，async-owned status version3与 canonical session version3。协议测试从实际 peer execute／事件 producer边界取数据，不把所有 fixture都伪成results[]。dispatchToolCallId由父调用记录；nativeRunId由该调用结果／所属status映射，index必须为非负整数；缺identity不得回退index0。

当前peer线协议的身份适配：`shared/session-identity.ts::resolveCurrentSessionId`在有文件时使用父session文件路径，而D1使用UUID。仅从实际tool_call context捕获UUID／文件路径的精确别名，并绑定runtime与epoch；不从通知路径推断归属，也不以basename、realpath相似或唯一pending猜测。`AsyncStatus.steps`原始记录不含index，peer的`resolveAsyncStatusChild`与status投影以wire数组位置定义原生索引；适配器按该v3定义枚举，冲突的额外index拒绝，这不是给缺失的`Details.results[].index`回退0。async启动Details使用asyncId／asyncDir，未必带background布尔值；这些字段必须按实际生产包装核对。状态读取只读、有界，completionOwnerId、parent、root、模式和可用的toolCallId交叉匹配后才可向D1提交，不能以新helper存在代替生产接线证据。

成功需明确原生成功态／success与 exitCode=0，且无 stopped、timedOut、interrupted、acceptance拒绝。某来源缺字段只能由同identity的所属规范status补齐，不能凭工具调用结束推定。root失败且没有可验证独立子证据不能接收成功兄弟；后台独立证据只对其自身identity判断。已确认终态失败优先于迟到来源。

规范读取按当前attempt边界，报告调用必须有成功配对结果、schema合法、角色与任务相符；最后一次报告调用决定有效性。读取整个attempt的assistant终止状态，末端 error／aborted 或未闭合工具调用不能ready，缺终止尾或成功终态不明保持pending／拒绝。文件读取前后身份／size／mtime改变拒绝。不能搜索旧attempt来满足当前缺失报告。

refreshForCompletion主动核对已归属status与session，而不只是 ingestRun当前布尔值；使用D1预算、取消信号、contextEpoch；就绪报告也须检查撤销及当前身份。receipt-accepted必须持久化确认后才可ready；append抛错、磁盘无记录、receipt失败不放行。进度仅展示，失败通知先后不控制交付结果。

### D8：任务基线、编排纪律和验证（问题 12–14）

新增 `src/task-evidence.ts`。共享状态记录TaskAttemptBaseline；在worker派发前或direct的update_goal_task(start)前记录canonical worktree、HEAD/index身份、tracked当前差异（二进制patch）及untracked清单／内容摘要。保留修改／删除前字节及可重建的HEAD基线，不改变用户index、不stash/pop用户工作树。基线与终态增量／产物manifest作为有界内容对象保存在 `<agentDir>/cache/pi-openspec-x/evidence/<projectHash>/<flowInstanceId>/<attemptId>/`，session事件只存安全相对对象名、大小、SHA-256；拒绝symlink／路径越界，不扫描其他sessions。每attempt对象总32MiB、文件数32768，超限拒绝完成；终态释放活动句柄，历史对象在flow显式终止后才可清理，不在腾32名额时删除。

按用户后续决策，同工作树尽量单写者仅作为主代理的派发纪律，不新增强制启动校验或工作树排他租约，也不因不透明脚本工作流本身就拒绝派发。objective／worker提示明确共享工作树应串行、并行优先隔离工作树；运行记录保留实际canonical root及重叠attempt，无法证明的归属保持待核对。并发调度仍由原生subagents与主代理控制，不修改peer。活动接收预算与归属门控独立于这条编排建议。

任务核对使用本次基线→当前产物；goal-window仅保留最终审计／rollback。前序任务的基线内修改不计入本次增量。同文件再次修改要核对本次before/after摘要，不只比较路径存在。报告遗漏及未知额外文件产生scope-unresolved；用户accept --scope可以逐项认领task、说明来自prior任务／user，必须绑定当前manifest。用户已确认：对 worker 未声明且存在于封存清单的额外文件，用户显式 `user` 分类和理由是同一计划／尝试／产物版本的归属依据；仅从文件对账排除，不替代核验或人工通过。与声明冲突仍阻塞，`prior` 标签不能替代已完成任务的独立证据。runtime只允许 `.pi-lens-probe-home/`和本包生成的已知session／goal展示临时文件精确路径，不把整个.pi/、dist/、coverage/或.cache/通配排除。任务明确以这些文件为产出时不得过滤。无法取得基线时阻塞，不回退 report.changedFiles 自证明。

编排提示不构成互斥保证，也不证明外部编辑不存在。用户或未知进程并发改变且归属不明时必须人工scope核对；文档不承诺仅靠diff自动识别所有作者。主会话仍必须实际审查，本状态机不声称能证明模型认真思考。

report_work的新可选对象 `verification` 在opsx完成门中必需，旧selfVerification保留展示：`{status:'not-run'|'passed'|'failed'|'environment-blocked',command?:string,exitCode?:number,result?:string,toolCallId?:string,artifactHash?:string}`。passed必须command、非空result、exitCode=0、verificationPassed=true、artifactHash匹配、toolCallId指向当前attempt规范会话中真实执行工具成功结果；外部设备无工具执行结果应声明human而不是虚构退出码。普通自动与混合任务的其他状态不放行；明确标为纯人工的任务不要求自动通过，但仍须核实报告、归属及产物并满足D9。实际工具isError／非零结果优先于自报passed。report-reader校验声明与实际配对工具结果，不再解析自由文本FAIL当默认成功算法。

Pi 1.5.2 的原生 bash 在实时结果钩子公开结构化退出码，但不会把该字段写入规范消息。现有 worker 子扩展使用公开钩子把观测到的退出码、实际命令摘要、尝试身份及可证明的产物摘要补存到该结果的 details，不新增工具或修改 peer。通过证明要求受限的 Git 可见产物快照在验证命令前后相同，且与父侧终态／勾选时的快照一致；快照以 HEAD、index 与有界文件内容摘要为身份，不承诺覆盖 ignored 文件或外部资源。产物变化、缺少钩子证据或退出码不明均不以 worker 自报补齐。

direct自动任务保留主会话自行验证／最终审计，不新增worker要求；direct人工任务需start基线和当前产物核对；direct混合人工任务的批准版本必须另用 `<!-- opsx:verify-bash="pnpm test" -->` 指定一条精确的单行 Bash 命令（值为 JSON 字符串），以区别 `验证：` 后的人工作业条件。标记属于计划摘要；纯人工任务不得同时声明这条命令。主代理正常执行，不由扩展执行命令，也不由操作者或模型采信自由文本或填写调用 ID 放行。宿主观察到同一次已开始任务的精确命令、实际关闭后的退出码、执行前后及完成申请时一致的产物版本，并把可重放事实绑定到任务、基线、完整计划版本和原生调用。只采用当前尝试最近的匹配检查；失败／缺失／变化不得沿用旧通过。之后才进入D9。`dispatch-gate.ts::evaluateTickGate`用已验证TaskEvidence，missing结果／基线／scope-unresolved一律block；`decideTaskTick`与之同义，不再一处hold、一处改成warning。

### D9：正式人工验收（问题 24）

tasks.md checkbox行可显式带 `<!-- opsx:acceptance=human -->`（自动与人工均需）或 `<!-- opsx:acceptance=human-only -->`（计划明确没有适用自动检查）；验证说明仍用现有 `验证：` 后缀，必须写人工条件。同一行多重标记拒绝。tasks-md.ts移除标记再解析标题，并保存acceptanceMode；objective.ts、task-sync.ts保留此契约，不把人工完成强行改成agent可执行断言。该标记本身纳入计划摘要。

human-required记录task、计划revision、artifactManifestHash、具体人工条件，以及自动通过证据或明确的「自动检查不适用」策略；后者只能由当前计划的纯人工标记启用，不写成已通过。两类任务都要求已核实的本次产物和归属，缺证或未知差异保持阻塞。状态为awaiting-human-acceptance。用户accept --pass／--reject在询问前后重新核对所有身份；通过记录accepted，拒绝记录rejected，产物／条件改变追加invalidated并成为stale。scope确认与human决定是不同事件，accept --scope不会自动满足人工验收。Direct 重新核对产物或 Bash 验证版本时，仅将当前 change 的 `tasks.md` 中合法编号任务的复选框进度视为中性；计划内容、路径与 Git 身份、其他文件和实际产物仍须核对。

Direct 的混合和纯人工任务有文件变化时，都由操作者针对任务基线、尝试、批准版本及完整产物差异确认归属；真实 Bash 通过不能代替该事实。原生任务从待办实际转换为完成后，才写入独立完成工件引用。最终重核先验证封存的原始文件，再用同绑定、同工作树及 Git 身份下已原生完成的后续任务证据按序解释不相交的额外变化。仅开始任务、仅分类、后续文件字节不符或重叠原验收路径都不能借证。已结束流程的 status 明示记录中的终态验收，不再以无执行授权误报验收未确认，也不赋予恢复或新完成权。

E8 冷恢复实机修订：观察态与暂停的当前绑定目标可容许一个独立的用户决定入口。无标志仅展示；明确 `--pass`／`--reject` 只追加一个与既有待验收请求精确配对的 `human-decided`。前后读取逻辑目标／分支、批准版本、未缓冲的暂停身份、既有工件及验证证据；存在待关闭原生写者、清理异常或不确定、取消、工件变化、换分支则拒绝。观察态不重封工件、不追加失效或归属记录、不取得租约，不恢复目标，不开始模型，不勾任务。真实有效的待验收请求仍阻塞 resume。只读 status 在有界范围内重核当前产物：确定变更显示 stale，缺证显示 unconfirmed，均不追加事实。操作者显式 resume 时，在证明批准版本、原生终态、绑定与焦点仍匹配后复核现有请求；仅事务确认失效才持久化 invalidated 后继续既有恢复事务。仍待有效决定、归属未知、预算耗尽或上下文变化都拒绝，不能把失效等同于新的通过。

E10 实机修订：agent 最终审计重核时，只排除当前 change 的同一 `tasks.md` 上从未勾选到已勾选的纯进度差异。逐字节比较本次任务基线与当前文件，仅允许有当前分支同一绑定目标真实完成记录的唯一编号任务；路径已属于封存产物、删除／新建／文件模式／Git 身份变化、逆向勾选、重复编号及其余字节维持原规则。只在整体审计守卫启用，不影响任务勾选门、用户验收、验证证人或旧封存摘要。

agent和direct的task complete、updates[]批量、任务同步及goal整体完成共同检查。直接tick tasks.md只能成为与goal树不一致的诊断，不能绕过human gate；任务工具实际转换后才投影勾选，批量任何一项失败全拒绝。待人工时通过D3暂停绑定goal，停止自主重试；此等待暂停不释放仍匹配的模式租约，用户需要编辑／离开时用exit，随后resume重建。用户accept只记录决定，仍需显式resume／完成申请，不能自动继续或完成。

已完成goal-x任务不可重开：若完成后产物改变而human验收stale，整体guard拒绝目标完成，status要求修复当前产物并再次验收或显式重新规划，不直接改目标文件使completed任务变pending。新计划导致目标任务结构改变须经过新的用户批准／已有任务结构确认，不静默重写不可变任务。

### D10：异步CLI、缓存、内容与兼容（问题 16–20、26、27）

cli.ts改为Promise API，底层spawn而非spawnSync，默认30,000ms／4MiB输出上限；AbortSignal取消，超限／超时先终止进程、1,000ms后仍未退出再kill，清理listener和timer。进行中查询键为binary realpath+cwd+args+相关env摘要+contextEpoch；不跨项目或epoch共享。成功status缓存1,000ms，tree/switch、review/approval/task结构修改及命令动作立即失效；相同turn的相同query只启动一次。版本probe只成功缓存，失败不永久pin。

CLI版本先解析为受支持的安全semver，不能把原始stdout作为缓存路径组件；所有projectHash／instance／attempt缓存组件均使用插件生成UUID或SHA-256，禁止原始toolCallId中的分隔符进入路径。skills.ts使用`GENERATOR_VERSION=2`加五个rendered骨架和schema摘要的SHA-256；缓存目录 `<agentDir>/cache/pi-openspec-x/skills/<cliVersion>/<generatorDigest>/`。miss先在同父目录唯一临时目录生成、检查全部五SKILL.md和stamp，再原子rename；失败清临时目录、保持既有有效缓存。freeze仅在验证成功后写入；首次失败下一次discover可重试。会话freeze命中仍检查五文件存在且hash吻合，文件消失／被改返回明确不可用，不silent返回不存在目录；当前会话不重生成不同内容，下一会话修复。骨架与live指令的职责在README、生成文本中如实描述。

plan-flow.ts把context、instruction、rules、template分区全部保留，不复制本次OpenSpec项目config作为新的计划正文。fetchStatus／fetchInstructions／discover全部await；同阶段CLI数据变化时追加新revision指令块，不改已有前缀。配置只解析一次传入profile、plan／implement目标边界和status；有效快照的覆盖结果优先展示，direct显示保留的用户策略。

本change不做发布／版本提升（遵守pi-publish必须先归档的门）。实现期manifest将peer候选范围收紧为goal-x `>=0.12.2 <0.13.0`、sandbox `>=0.9.3 <0.10.0`、subagents `>=0.25.1 <0.26.0`；同时必须要求新增SandboxPolicySnapshot v1、GoalWorkflowControl v1和GoalWorkflowGuard v1能力检查。范围只是版本系列约束，不宣称该系列所有历史包都含新能力；旧已发布包缺接口明确拒绝。新能力正式发布前需另行归档／发布协调，再把范围更新到发布后的已验证版本，本change不声称npm组合已可安装。Pi声明 `>=1.5.2 <1.6.0`，OpenSpec1.14.x（最低1.14.3）的命令／字段为唯一支持系列，其他版本给出不兼容诊断；扩宽系列需新增契约测试。

goal-base.ts现有只读helper动态导入（goal-record、goal-pool、goal-settings、storage/goal-root与goal-files）集中在dependencies.ts同一个facet，明确版本／导出shape检查，不再散落调用或访问活core。仍允许helper自身既有缓存／目录维护，不误称零文件系统副作用。未来公开helper重构不在本轮范围，保留已验证路径的只读限制。

### D11：阶段、展示与生命周期（问题 21、23）

新增phase枚举：planning、plan-review、approval-wait、implementing、task-verification、awaiting-human-acceptance、final-review、paused、cancel-requested、cleanup-failed、cancelled、completed。安装auditor仅记录auditor-ready，不进入final-review；实际独立审计启动才转换。status展示change／flow／goal／branch代际、真实profile／隔离、活动children／预算、最新任务证据、等待原因及下一条完整命令。

所有状态／通知从D1派生；lifecycle.ts保留现有channel及version1旧字段的语义，新事件使用单独type与version2携带instance／epoch。已有mode_exited事件仅在租约释放成功发出，cleanup失败发新事件，不假装flow未完成（目标可能已完成但权限清理未完成，应两个字段独立显示）。进度／UI失败不会改变事件持久化、门控或权限事务。

### D12：取消与跨上下文操作的边界

用户确认：Pi 1.5.2 斜杠命令上下文不提供 `executeTool`，只用可用的公开控制接口。`cancel` 先确认当前流程并持久化 `cancel-requested`，阻止新派发；仅对 D1 已证明归属的后台运行通过公开 `requestAsyncStop` 发请求，使用核验过的 run 目录及完整子项身份。前台运行不发 stop 或 interrupt，不中止整个回合、不借模型转发，也不调用私有 executor。前台尚未结束、状态未知或 stop 未确认时保持 `cancel-requested`，提示等待原生终态；interrupted/paused 不算终态。收到全部可验证终态才暂停绑定目标并释放模式租约；不轮询、不伪造终态、不操作无关 child。重复 `cancel` 只重试仍未确认且可精确定位的后台请求；前台仍只等候终态。用户另确认：后端不提供兼容停止／终态接口的后台脚本工作流不得伪装成普通后台 runner。明确显示取消待确认，可靠终态缺失时可一直保持该状态；不猜子项、不发不受支持的停止、不释放租约。常规后台 runner 的精准停止与终态验证不降级。

取消事实落盘并释放租约不代表原模型执行回合已经结束。实际回合边界内，仅对当前会话、分支与匹配的流程实例／模式锚点，拒绝该取消所属回合在终态后发起的 OpenSpec 专用派发；回合结束即丢弃此临时约束，跨分支不继承。普通子代理、其余流程、之后用户实际启动的新回合均维持原有行为；无需中止宿主回合或改变原生工具注册。 父侧仅在该旧回合拒绝不透明工作流（文件、命名资源、回复块或 options.script 内联脚本），因为公开工具输入无法证明其运行时子角色。不读取或执行脚本推断角色，不修改 peer；明确普通角色的派发仍放行。这不是正常流程内的并发或工作流限制。 已取消回合对当前分支已确认归属运行的原生 resume 同样是新启动，不是 status 查询；历史压缩不能抹掉拒绝所需的身份。活动流程对文件、回复与 options.script 共用同一派发与终态记账，等待到前台返回或可核验后台终态。

独立审计走现有 goal-x 完成守卫的版本化启动前确认：在异步准备之后，发送 delegation 请求前同步复核当前焦点、绑定和租约，并由 OPSX 写入并确认同一 `requestId`／`nodeId` 的审计预留。取消先落盘、写入未确认、旧能力或上下文失效时不发送请求；预留先落盘时退出和取消均把它算入等待，进度只改变展示，只有原生桥的精确终态回复可结算，局部写失败保留最后已确认的等待。不改 pi-subagents 或一般子代理启动路径。

每个await前后核对session／leaf代际／flowInstance／goal／revision；tree切换立即使旧控制、CLI、报告、审批及completion申请失效。先释放旧租约，再只读恢复新branch；A→B→A也重新派生，不能用“见过leaf集合”跳过。无法安全释放时新branch只观察、不得执行。恢复与管理不得自动选择goal；焦点不一致由用户先显式选择，再重试统一命令。

## 文件范围与接缝

实施可新增的opsx生产模块：`flow-state.ts`、`flow-store.ts`、`flow-command.ts`、`flow-command-completion.ts`、`mode-transaction.ts`、`change-paths.ts`、`plan-revision.ts`、`task-evidence.ts`、`human-acceptance.ts`（均在src）。可以调整现有index.ts、mode.ts、dependencies.ts、plan-command.ts、implement-command.ts、rollback-command.ts、plan-gate.ts、plan-review.ts、approval-gate.ts、child-report-ingestion.ts、child-report-reader.ts、dispatch-gate.ts、worker-dispatch.ts、flow-entries.ts、flow-recovery.ts、goal-base.ts、review-scope.ts、task-sync.ts、tasks-md.ts、objective.ts、agent-prompts.ts、progress-observer.ts、progress-projection.ts、cli.ts、skills.ts、discover.ts、config.ts、plan-flow.ts及report-tools.ts；保留child-only入口注册，不新增主报告工具。其他生产文件若仅为这些显式调用者的类型适配可改，但必须列入实现报告，不顺便重构。

opsx新增测试：flow-state-replay.test.ts、flow-command.test.ts、flow-command-completion.test.ts、mode-transaction.test.ts、change-paths.test.ts、plan-revision.test.ts、task-evidence.test.ts、human-acceptance.test.ts、peer-contracts.test.ts、cli-async.test.ts、skills-retry.test.ts，、flow-startup-sdk.test.ts（真实SDK启动事务预检），以及test/e2e/probe.ts扩展只读观测。现有直接相关测试同步入口／语义；旧archived变更文件不修改。

sandbox新增fork-policy-snapshot.ts、test/fork-policy-snapshot.test.ts、docs/fork-policy-snapshot.md；只调整既有公开service和extension字段接缝，不重排／格式化上游文件。goal-x新增goal-workflow-control.ts、goal-workflow-guard.ts、tests/integration/fork-goal-workflow-control.test.ts、tests/integration/fork-goal-workflow-guard.test.ts、docs/fork-workflow-control.md；goal-commands／goal-completion仅最小注册／检查接缝。更新两份subtrees元数据的实际维护接缝，纯fork-only自有逻辑不添加虚假的reapply项。不改peer版本／上游ref、pi-subagents或sandbox-runtime。

文档／清单范围：根README.md；opsxREADME／CHANGELOG／package.json及pnpm-lock.yaml（机械更新peer范围）；peer fork-only docs和必要CHANGELOG。不更新versions.json（本轮不升版本），不改goal-x README布局。

**最终审计整改：** 复用现有 goal-x 完成守卫接缝；只有本次结构化独立批准且审计结果已持久化的原生分支才传审计 ID 与审核 agent，禁用／兼容跳过／Escape 路径没有此身份。OPSX 在提交前要求 `opsx-reviewer`，并仅在原生提交成功后追加当前分支批准回执；用该回执而非归档状态、工具 `isError` 或报告文字驱动 APPROVE 与归档指引。权限释放与原生目标结果独立展示；无回执保持失败关闭，普通目标不改变策略。

## 28 项问题与决策追踪

| 编号       | 决策        | 核心验收                                                 | 实施任务                                       |
| ---------- | ----------- | -------------------------------------------------------- | ---------------------------------------------- |
| 1          | D2          | 开关关闭／filesystem.disabled／初始化失败拒绝plan及agent | 2.1、4.1、12.2                                 |
| 2          | D2、D4      | plan批准后direct恢复进入前profile及identity              | 4.2、12.2                                      |
| 3          | D2、D3、D12 | 完成／退出／取消清理；实现A阻止计划B；清理失败可观察     | 4.3、8.2、12.3                                 |
| 4          | D6          | 修改计划、REJECT／ITERATE／新OKAY后旧批准不可用          | 3.3、3.4、12.2                                 |
| 5          | D6、D10     | 普通存储信任边界文档，无假防伪／自动批准                 | 10.1                                           |
| 6          | D5          | 所有入口遍历、祖先／叶链接和半写入检查                   | 3.1、3.2                                       |
| 7          | D1、D7      | report后error／abort／非零／乱序不能ready                | 5.1、5.2、5.3、12.3                            |
| 8          | D1          | 仅dispatch落盘后重启旧receipt失效                        | 1.2、5.4、12.3                                 |
| 9          | D1          | 多失败后成功、重复／迟到回执冷恢复一致                   | 1.2、5.4                                       |
| 10         | D1、D12     | A→B→A及agent/direct双向不串状态／权限                    | 5.4、12.3                                      |
| 11         | D1          | 50串行和重试通过，真正32活动才拒绝                       | 1.3、12.3                                      |
| 12         | D8          | command-only、空result／不明裁决／环境阻塞不完成         | 6.4                                            |
| 13         | D8          | undeclared源文件block；有限噪声及显式scope核对           | 6.3、8.3                                       |
| 14         | D8          | 前序任务／用户增量不混入本次，同文件冲突block            | 6.1、6.2、6.3、12.3                            |
| 15         | D4          | 实际Pi空闲自动启动与忙碌恰好一次投递                     | 8.5、12.2                                      |
| 16         | D10         | schemas／写入失败后重试不返回假cacheHit                  | 9.2                                            |
| 17         | D10         | 同CLI模板更新新会话换缓存，当前会话稳定                  | 9.2                                            |
| 18         | D10         | live context／instruction／rules／template全保留         | 9.3                                            |
| 19         | D2、D10     | 自定义配置／同名覆盖的真实边界与提示一致                 | 4.1、9.3                                       |
| 20         | D10         | 慢CLI时心跳可响应，timeout／abort清理                    | 9.1                                            |
| 21         | D3、D4、D11 | 唯一flow入口管理，无隐式clear／rollback                  | 8.1、8.2                                       |
| 22         | D4、D6      | 审批版本／风险／差异展示及正式非UI决定                   | 3.4、8.3                                       |
| 23         | D11         | auditor安装后仍implementing，真实审计才final-review      | 9.3                                            |
| 24         | D3、D9      | 正式等待／拒绝／通过／失效、两模式与所有完成路径         | 2.3、7.1、7.2、7.3、8.3                        |
| 25         | D1          | 同事件流在线与冷重放门控逐前缀等价                       | 1.1、1.2、5.4                                  |
| 26         | D10         | 文档／生成文本如实说明骨架与现场指令                     | 10.1                                           |
| 27         | D3、D10     | 收窄系列与能力检查，真实peer导出／版本错误拒绝           | 2.4、10.2                                      |
| 28         | D1–D12      | 连续路径、SDK／真实peer与live分层证据                    | 10.3、11.1、11.2、11.3、12.1、12.2、12.3、12.4 |
| 补充：补全 | D4          | 九候选、前缀／无匹配／参数位置及真实Tab                  | 8.4、12.2                                      |

## Risks / Trade-offs

- [共享工作树并发及外部作者不可完全自动识别] → 主代理编排纪律、任务基线／产物摘要、重叠运行记录、待核对差异与用户scope决定；不声称硬互斥或纯diff作者证明。
- [两处最小peer接缝增加维护成本] → fork-only实现、保留原handler／单一完成事务、fork-only测试／文档及真实audit；禁止复制调度算法。
- [普通状态存储可被同UID工具修改] → 如实声明边界并提供沙盒／权限保护建议；不偷换成“安全签名授权”。
- [新API尚未公开发布] → 本轮不发布；本地真实peer契约验证，旧包缺能力拒绝；归档后单独协调release范围。
- [取消未得到原生终态／租约恢复失败] → 保持cancel-requested／cleanup-failed，不清目标、不启动新写者，明确用户下一步。
- [任务已完成后产物变化] → 整体完成guard复验并要求当前版本重新验收；不私自重开不可变任务。
- [无模型、平台隔离或tmux] → live任务阻塞；既有531基线或新增fixture不是live成功证据。

## Migration Plan

实施只生成新v2记录／新CLI入口，旧记录及旧命令不兼容。冷读发现旧opsx模式／目标但无v2实例，显示“旧流程证据不受支持”，禁止恢复成新批准／ready，不删除目标，提示用户显式处置旧目标后重新plan。用户选择何时安装／reload另行决定；回退代码不删除会话、目标或计划记录，不导入v2证据到旧插件。发布、版本提升及OpenSpec归档须单独授权并按pi-publish门完成。

## 验证分层与独立验收

确定性：纯reducer对每个事件前缀和重复／乱序组合比较online与replay；保留规范报告预算、任务原子更新与child工具隔离。真实SDK／peer契约：实际注册命令及getArgumentCompletions、goal控制／所有completion分支、sandbox服务初始化失败、subagent根字段／details包装；不只手工stub成功形状。至少对失败复活、dispatch屏障、数组下标、分支提前返回、累计配额、command-only、漏报、冻结时机、context遗漏和补全缺失各停用修复一次，证明新增用例能失败。

用户确认的验证环境修订：peer局部node_modules可能含SDK测试shim，不能据其通过声称宿主契约成立。`native-peer-execute.test.ts`由隔离配置统一运行时与类型解析到宿主Pi1.5.2的coding-agent／agent-core／ai／tui／schema；包级test及typecheck必须串联该套件，任一阶段失败均非零，版本不符或找不到宿主明确失败而不回退。配置只写临时目录，不执行Pi启动脚本、不读取认证或trust、不修改node_modules／安装版本或peer源码。scripted child port只用于实际peer包装的部分契约，不代替真实child runtime、workflow或live。普通测试worker有界为2，不放宽30秒测试时限、1秒证据刷新或运行期边界。

从根执行：`direnv exec . pnpm --filter @xzzpig/pi-openspec-x run typecheck`、`... test`；sandbox `pnpm --filter @xzzpig/pi-sandbox run check`及`test`；goal-x `pnpm --filter @xzzpig/pi-goal-x run typecheck`及`pnpm --filter @xzzpig/pi-goal-x exec node --experimental-strip-types --test tests/integration/fork-goal-workflow-control.test.ts tests/integration/fork-goal-workflow-guard.test.ts`，再运行其既有integration／task／completion回归。格式仅本change／opsx及fork-only新文件，绝不全包重排上游。`direnv exec . pnpm run audit:fork-divergence`、`direnv reload`和`openspec validate harden-opsx-flow-lifecycle --strict`都需实际结果；规划阶段只执行最后的计划校验与本change格式检查。

live必须按同目录`e2e.md`执行：真实Pi/TUI／实际模型／子运行，手动tmux驱动并用只读probe及session／goal机器断言；不建立替代生产transport或新自动TUI长链runner。运行证据保留脱敏命令、pane及JSONL，未覆盖项记录阻塞。用户已批准D3最小只读逻辑快照方案；实现及验证未完成前，相关绑定控制仍不得宣称通过。认证是否可用、平台是否能提供隔离仍作为实施前置检查，不据此放宽要求。

### D6实施补充：实时逻辑焦点门

v2完成门默认从只读逻辑snapshot确认当前goal／objective，旧磁盘reader只作诊断。代际同时含native focus revision、逻辑记录指纹及flow instance／epoch／mode anchor；普通evidence追加不使代际失效，await期间真实goal／focus／branch变更必须拒绝旧请求。明确的其他普通goal不应用当前opsx worker条件，同一bound goal正文已不属于该change则不能用旧磁盘标记放行。只读恢复不获取mode lease／profile或自动选择goal，实际SDK导航覆盖与真实TUI仍分层验收。
