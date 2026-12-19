# Design

## Context

以下路径相对 packages/pi-openspec-x/。src/flow-command.ts 同时在 allowNew 和显式 ID 分支排除了 agent。src/plan-create.ts 的 Permit 只记指定 ID，不携带模式；src/plan-entry.ts 的 createPlanInRun 既未设置 Entry.agentPlanning，也未给规划契约传入该值。只改菜单会得到普通规划和错误的审查范围。

## Goals / Non-Goals

两种明确的新建请求都复用现有创建与绑定过程，保留 agent 模式到完整审查。无需新命令、工具参数、存储或依赖。不调整普通规划、既有 change 的委托补充、实现暂停与重规划、无 UI 或 Goal-X 行为。

## Decisions

1. 在 src/flow-command.ts 对 agent 请求于解析后、查询或分派前检查空闲，保留原错误和通知渠道。无 ID 时两种 plan 均允许新建；复用 src/flow-change-selection.ts 的选择、取消和交付复核。只有返回 new 才传无指定 ID 的新建请求；选中或推断已有对象即使失效也不回退到新建。
2. 显式 agent ID 仅在有 UI、合法且 resolveChangePaths 确认不存在时进入新建；路径错误不视为不存在。无 UI 保留原分派。已有 ID 仍走原 agent start，不调用仅普通 plan 使用的 implementation.replan，不暂停实现。普通 plan 的 replan 顺序不变。保留 assertCanCreate 的内存规划检查，但不依赖其可选实现回调判断持久绑定。

   在 src/implementation-entry.ts 从 replan 复用只读准入判断，通过 src/index.ts 注入 agent 新建路径。显式新 ID 在启动调研前先检查；选择器拟名在拿到 ID 后检查。两条路径在确认后交接创建前重新读取项目记录并复核许可与会话。无 pending 且无绑定沿用快速路径；否则核验 pending、当前焦点及绑定、findPendingReplan 和目标池中该 ID 的开放绑定。仅允许普通 replan 无需进入重规划且可正常返回 false 的情形。需暂停或恢复的实现、待交接或已有后继按原规则拒绝并提示聚焦、恢复或交接重试；必要记录、目标池或上下文无法核实时拒绝。异步检查后复核项目、会话文件、分支、焦点和活动状态。不得调用有副作用的重规划段、切焦点或暂停目标。普通路径保持原语义。
3. 给 FlowActions.planNew(ctx, requestedId?, agentPlanning?) 增加可选末参，普通调用保持原样；两个 agent 入口传 true。src/plan-create.ts 在本次 Permit 固定模式，不从模型输入解析。保留启动前及异步获取探索策略后的空闲复核、会话和分支检查、指定 ID 校验、全文确认、一次性授权与清理。创建前仅允许现有探索调研；不在已经运行中的创建工具内再次要求空闲。
4. 从 permit 将模式经 createInRun 传到 createPlanInRun。新 Entry 保存 agentPlanning，沿用策略交接、目录缺失复核、CLI 结果验证、需求原文写入与保护。成功激活后通过工具结果返回 src/plan-flow.ts 的 renderPlanModeContract(changeId, policy, undefined, agentPlanning)，不重调 start 或发送第二个启动消息。创建已由当前工具调用确认，不模拟已有计划的 DELEGATION_START 消息。src/plan-entry.ts 的 isAgentPlanning 由此让 src/native-plan-review.ts 的完整审查覆盖委托编排，既有版本核对和 gap 语义不变。

## Risks / Trade-offs

显式拼错的 ID 可能进入准备阶段，但不会绕过全文确认。拒绝、上下文过期或重名不得创建或接管；失败沿用现有释放策略，不保留跨请求模式。若已创建但未激活，保留骨架，提示实际 ID 和带原模式的显式重试命令，不隐式降级或自动重试。模式仅绑定本次规划，不替用户决定实现模式。
