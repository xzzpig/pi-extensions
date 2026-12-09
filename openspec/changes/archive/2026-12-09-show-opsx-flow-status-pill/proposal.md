# 当前 OpenSpec 流程状态标签

## Why

审查工具卡片只在对应调用中展示进度；平时要知道当前会话在处理哪个 change、是否在审查或实现，仍要手动执行 `/opsx:flow status`。需要在底栏提供一眼可见的状态，同时让详细信息按需展开。

## What Changes

- 在 Starline 底栏显示当前会话所关联的 OpenSpec change 和简短状态，例如 `OPSX · review · add-report-…`。无明确关联时隐藏，不猜测最近的 change。
- 点击标签打开只读详情，显示完整 change ID、当前阶段、当前规格版本的有效审查裁决，以及可确认的阻塞原因。旧版本的通过不能冒充当前版本的通过。
- 保留 `/opsx:flow status` 作为按需查询和无 Starline 时的入口；不新增项目 change 列表、工件清单或操作按钮。
- 不重复展示 Goal-X 任务进度、Sandbox 权限细节或 Fleet 审查输出，不改变流程、权限或审查与实施准入。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-openspec-x`：在既有「流程可观测界面」中补充当前会话的底栏标签、只读详情和降级行为。
- `goal-lifecycle`：提供按会话标识的版本化焦点变更通知，只供观察者重新读取。

## Impact

修改 `packages/pi-openspec-x` 的查询、展示接线、文档和测试，以及 `packages/pi-goal-x` 的最小焦点通知接缝、回归、文档和 fork 元数据。复用 Starline 的可选状态标签接口，不改动 Starline、Pi、Sandbox 或 Subagents，不改变 Goal-X 的焦点操作和调度，不引入运行时依赖或持久状态。
