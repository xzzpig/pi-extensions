# Design

## Context

以下路径相对 `packages/pi-openspec-x/`。对话查询从 `src/conversation.ts` 返回截断文本，可能带尾空白；普通答复已去除首尾空白。两者都经过 `src/plan-review-supervisor.ts` 的 `trackReviewQuestions`。原生路由（`../pi-subagents/src/intercom/fork-supervisor-routing.ts`）投递前执行 `trim()`。

## Goals / Non-Goals

**Goals:** 让所有完整审核的预期答复与原生投递规则一致，仍要求每条答复都有匹配证据。

**Non-Goals:** 不改查询、原生通道、报错、终态校验或裁决落盘流程，不读 Fleet 或自动重派。

## Decisions

- 仅在跟踪器保存每个 reply 时将预期 message 设为 `outcome.message.trim()`，原样返回 outcome。只改查询出口会遗漏其他来源；对实际记录也做 trim 则可能掩盖不符合投递契约的记录。
- 保留 `confirmsNativeReviewReply` 对 requestId、runId、agent、childIndex、message 的逐项严格比较，以及 `src/native-plan-review.ts` 的全部答复确认门禁。正文内部空白不折叠。
- 在 `test/native-plan-review.test.ts` 用合成对话和真实查询逻辑构造边界，按实际通道规则独立生成分支记录，使用真实确认逻辑而非恒真回调。通过 `test/plan-flow.test.ts` 的工具调用验证原运行裁决返回和记录次数。

## Risks / Trade-offs

- 模拟投递若直接复制跟踪器预期值会掩盖回归 → 从响应原文生成投递记录，先验证截断确实保留尾空白，再验证成功与拒绝路径。
- 原生规则未来变化可能导致偏差 → 将合成样例的预期投递正文固定为明确文本，不引入跨包新接口。
