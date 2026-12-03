# 工作流控制 v1

同进程扩展可从 `@xzzpig/pi-goal-x/extensions/goal-workflow-control.ts` 导入 `getGoalWorkflowControl(sessionId)`。服务仅在实际 session_start 后存在，shutdown 注销；必须明确传当前会话 ID，没有单例或自动选目标回退。

核心控制接口：

- `version: 1`
- `getIdentity()`：返回冻结的 `{sessionId, goalId, status, goalRevision, focusRevision}`，不可用或未聚焦返回 undefined。查询不写目标、不改变焦点或调度。
- `getFocus()`：`null` 表示已确认无焦点，`undefined` 表示无法确认；否则返回冻结的当前身份。`unfocus(identity, {sessionFile, leafId})` 仅供已取得用户明确确认的调用方使用；在同会话、同分支、空闲且原生身份仍匹配时复用原生取消聚焦，不暂停、恢复或归档。返回 `true` 仅表示已确认无焦点；拒绝返回 `false` 或抛错。
- `getSnapshot()`：返回冻结的 `{version:1,identity,objective,turnBuffered}`，同一当前逻辑目标的身份与正文，不是磁盘旧正文；超出4MiB逻辑记录预算、捕获变化、无焦点或注销返回 undefined。查询不flush事务、不选择目标；调用方在await及动作前后重读，不能把快照当授权签名。
- `request({kind: 'pause' | 'resume', identity, reason})`：返回 Promise。成功为 `{ok: true, identity}`；拒绝为 `{ok: false, code, reason}`。本次原生动作可改变目标版本，后续请求应重新读身份。

`goalRevision` 是不透明逻辑记录指纹，包含原生 revision 和尚在回合缓冲内的状态；它不是原生磁盘 revision 数字，调用方不得解析或自行拼装。`focusRevision` 来自原生焦点计数。错误或旧身份、无焦点、目标完成、并发动作、原生调度／预算拒绝、未落盘及上下文失效均不能当成功。目标已暂停时沿用原生命令语义；显式、同身份且空闲的 pause 允许结清 Escape 后残留的原生事务，只有重读确认同一目标仍暂停且缓冲已落盘才成功。resume 只有原生 scheduler 确认成功才放行，不能因为目标原本 active 就报告成功。

控制复用原生暂停／恢复 handler、调度、预算、记账和生命周期事件；不包含完成、归档或删除的能力，不返回可变 core／pool。旧服务引用在注销或被替换后不可操作。

调用方仍负责其领域绑定：例如精简后的 spec-x 在动作前后核验当前项目、本地记录所指的 change／实现模式及确切原生 goalId。通用 goal-x 不解析这些私有语法。哈希只用于一致性比较，不证明用户授权，也不防同 UID 工具篡改状态文件或恶意扩展。

确定性契约使用真实 SDK、原生 core／scheduler／storage，位于 `tests/integration/fork-goal-workflow-control.test.ts`，由无 stub adapter 的 SDK 分组执行；可用 `OPSX_TEST_SDK_ENTRY` 指向指定宿主 SDK。它不执行模型回合、不替代真实 TUI 验收。完成前提检查是单独接口，控制模块本身不决定目标能否完成。

## 指定目标的完成前提 v1

从 `extensions/goal-workflow-guard.ts` 导入 `registerGoalWorkflowGuard(sessionId, goalId, owner, predicate)` 及 `GOAL_WORKFLOW_GUARD_VERSION`（1）。仅能为当前实际聚焦目标注册，返回精确注销器；同owner替换后旧注销器不会删除新注册。predicate接收冻结identity及只读 `{sessionId, cwd, leafId, stage, signal}`，返回 `{ok:true}` 或 `{ok:false,reason}`，不得修改目标或焦点。

检查位于审计开始前及所有最终提交路径前，包括审计批准、全局disabled、legacy skip和Escape用户bypass。异常、无效结果、1000ms共享预算超限、焦点／目标版本／分支／注册变化都拒绝，超时的迟到结果不能复活提交。每个目标至多32个provider，全部通过才可继续；注销或注册表失效不能在进行中的检查里变成“没有guard所以通过”。没有guard的普通目标保留原生同步提交及原有合法跳过审计行为。

guard 只提供前提机制。对于 spec-x 绑定目标，完成须有只读 `opsx-reviewer` 基于已审规格和原生执行窗口给出的独立批准；禁用或跳过审计不能代替批准。spec-x 不维护逐任务人工验收。`tests/integration/fork-goal-workflow-guard.test.ts` 使用真实SDK、原生完成编排与事务，auditor依赖是明确标注的确定性结果；Escape由真实dialog component的脚本按键驱动。这不是实际模型或真实终端验收证据。

OpenSpec 的 `/opsx:flow resume` 使用项目本地绑定与当前聚焦目标的逻辑快照，不依据旧会话记录，也不自动选择目标。原生任务工具和普通目标照原规则运行；项目绑定存储异常使归属无法判断时，spec-x 报错并指引修复，而非把异常当作无绑定。

### Native completion approval receipt

A commit guard can inspect `auditApproval` at `before-commit`. It is a frozen pair of the current native audit ID and the effective reviewer agent, supplied only after a structured independent approval was persisted. Disabled audit, legacy skip, and Escape bypass carry no approval. A passing guard may return `onCommitted`; it runs once only after the native commit succeeds, not when the independent audit merely returns approval. An observer failure cannot undo the native commit and must not be interpreted as a receipt. Goals without a registered guard keep their original audit and bypass behavior.

### Native audit admission v1

A `before-audit` guard can return a synchronous `beforeAuditLaunch` callback (capability `GOAL_WORKFLOW_AUDIT_ADMISSION_VERSION = 1`). It receives only the exact request ID, node ID, goal ID and effective auditor immediately before native delegation fanout, after asynchronous preflight. Only an explicit `true` authorizes that send. Changed focus, branch ancestry, registration or goal revision, competing admission callbacks, an exception or refusal does not send the request. This is separate from completion approval and does not apply to ordinary goals without an admission callback.

### 恢复前策略准备 v1

`goal-workflow-resume.ts` 提供 `pi-goal:before-workflow-resume:v1`。目标已明确聚焦且用户已确认恢复后、原生调度之前发出。监听者匹配会话与业务绑定后，必须在事件派发期间同步用 `prepare` 登记一个返回 Promise 的准备操作；Goal-X 显式等待该操作，不等待事件监听器的返回值。不匹配的目标不登记，不改普通目标行为。准备结果附带可同步重查的策略与回收动作，超时后信号中止，迟到成功不能触发调度；身份或分支变化也不得启动目标。该能力不替用户选择目标，也不探测其他会话是否空闲。

### 新版目标交接 v1

`handoffPaused(ctx, request)` 接受确切暂停源目标身份、交接 ID 以及已审的新正文和任务。Goal-X 复用原生确认，将完整原生基线接入唯一停用新版，再无回滚地归档旧目标并保留其历史。中断后只能按同次交接身份重试；若源归档可见但未确认同步，重新同步归档文件、归档目录及源活动目录，才允许发布新版。新版持有自己的基线侧车，不依赖已归档目标的侧车。该方法不恢复调度，扩展必须另行核验当前绑定及实际策略后再显式恢复。

原生 `/goal-tweak` 在用户确认后、写入前同步发布 `pi-goal:before-workflow-tweak:v1`；工作流仅拒绝自己持有且正在重规划或交接的目标。普通目标保留原生行为。
