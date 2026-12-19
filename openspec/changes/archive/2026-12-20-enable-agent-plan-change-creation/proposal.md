# Proposal

## Why

没有未归档 change 时，`plan --agent` 直接拒绝，用户只能先建普通计划再切换。委托编排需要影响规划内容和审查范围，不应排除明确的新建请求。

## What Changes

- 有 UI 时为无关联的 `plan --agent` 提供新建选项，并支持显式指定不存在的合法 ID。沿用普通规划的需求全文确认、隔离和防重名规则。
- 新建并绑定后在同回合继续委托规划，完整审查覆盖委托编排。保留忙碌拒绝，不启动实现。

## Capabilities

### Modified Capabilities

- `pi-openspec-x`：调整无关联选择和新建送审对象两项契约。

## Impact

限于 `packages/pi-openspec-x/` 的命令分派、新建许可、规划绑定、测试与 README。复用现有 OpenSpec CLI、Sandbox 和审查机制，无新依赖或数据迁移。
