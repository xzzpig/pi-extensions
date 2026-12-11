# Proposal

## Why

`opsx_review_spec` 发起的缺口分析和完整审查消耗子代理模型用量，但终态返回的 usage 未传递给 Pi，导致主会话费用统计偏低。

## What Changes

- 将对应审查子运行可用的 token 和费用使用量通过工具结果传递给 Pi，覆盖 `gap` 与 `review`。
- 保持独立裁决的来源、版本门禁和审查交互不变；缺失或无效用量不得虚构或重复记账。
- 验证 Pi 会话持久化及费用统计中的实际效果，并说明非成功终态能否获得用量的边界。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-openspec-x`: 为独立缺口分析与计划审查增加工具用量记账契约。

## Impact

影响 `packages/pi-openspec-x` 的原生审查桥接、工具结果和测试；依赖 Subagents 终态 usage 及 Pi 的工具用量协议，不改变供应商实际计费或追溯旧会话。
