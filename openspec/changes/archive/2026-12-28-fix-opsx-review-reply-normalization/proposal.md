# Proposal

## Why

完整计划审核中，原生通道移除答复首尾空白后，OPSX 仍按原文核对，导致已投递的答复被判为未确认，原运行的有效裁决也随之丢失。

## What Changes

- 记录监督答复预期值时统一采用原生通道的 `trim()` 规则，仍严格核对身份与实际投递正文。
- 用合成查询覆盖截断、多次问答和真实不匹配，不依赖私人会话。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-openspec-x`：明确完整计划审核确认监督答复时的正文匹配规则。

## Impact

仅涉及 `packages/pi-openspec-x/src/plan-review-supervisor.ts` 和该包审核测试。不改变查询输出、原生通道、依赖、错误信息或正式裁决准入条件。
