# Proposal

## Why

委托补齐会话在检查成功后仍反复从头核对，并把已开始的工作理解成等待指令。OPSX 每次构造上下文都在末尾追加操作步骤，容易让模型把工具返回误解为新一轮任务。

## What Changes

- 首次委托规划与活动计划补齐均在请求获准时明确交付一次指令，后续工具结果不再被相同命令覆盖。
- 明确补齐无需修改且已有当前委托裁决时报告并结束；仍允许用户显式调整，保留必要送审。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-openspec-x`：规定委托规划操作指令的交付时机、后续上下文顺序和无变化结束条件。

## Impact

影响 `packages/pi-openspec-x/src/plan-entry.ts` 的请求上下文、`src/plan-flow.ts` 的文案及对应测试。不改变权限、审查准入、宿主或 OM，不引入自动中止。
