# Proposal

## Why

在新会话直接运行 `/opsx:flow explore <主题>` 时，主题原先以自定义消息启动回合。Pi 的 `/resume` 无法用它生成默认会话摘要，只读取普通用户 prompt 的首轮钩子（例如 Hindsight 的自动注入）也拿不到主题。

## What Changes

- 当前会话没有聚焦 Goal-X 时，将探索主题作为当前回合的普通用户消息提交。主题应可作为 `/resume` 的首条用户消息摘要，也应可由首轮钩子正常读取；不新增 Hindsight 依赖或注入接口。
- 在 Pi 接受该输入后、首个探索模型请求前切换并验证 `opsx-explore`。输入未进入该回合时不得切换 profile，也不得把探索绑定到后来文本相同的普通输入。
- 保留 Sandbox 写入策略、工作流工具拦截、profile 恢复和已聚焦 Goal-X 时的确认流程。不回填旧会话，也不更改已有会话名称。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-openspec-x`：补充统一探索入口对普通用户输入、首轮钩子以及 Sandbox 切换时机的要求。

## Impact

涉及 `packages/pi-openspec-x/src/flow-explore.ts` 和 `packages/pi-openspec-x/test/plan-create-sdk.test.ts`。不更改 Pi、Hindsight、Sandbox 或 Goal-X 的公开接口和配置。
