# Proposal

## Why

pi 在 axonhub 上偶发 `axonhub API error (499): 499 Client Closed Request`（会话记录显示 `usage` 全 0、`durationMs` 69–224 秒，2026-10 至 2026-12 跨多个模型反复出现）。这个错误穿过三道门禁都没被识别为可恢复：

- pi-ai provider 层只重试 `408/409/429/≥500`；
- pi-ai agent 层状态码白名单不含 `499`；
- pi-goal-x 的瞬态错误词表（`extensions/goal-format.ts`）也不含 `499` 或 `client closed request`。

于是 `extensions/goal-events.ts` 的 `agent_end` 走「非瞬态错误」死路：只 persist 与刷新界面，既不排 continuation 也不排恢复定时器；目标保持 `active` + `autoContinue`，但循环静默停住，直到用户发一条消息或 `/goal-resume`（下一会话 `restore()` 会以「Previous autonomous execution was interrupted」暂停它）。

更根本的问题是：**「哪些供应商错误算可恢复」是写死在代码里的词表**。499 这类取消症状码在不同网关下文案各异（`Client Closed Request`、网关自定义文案、新的状态码），靠改代码逐个穷举，每遇到一个新变体都要等一次发版。2026-10-02 的 HTTP/2 `PROTOCOL_ERROR` 修复就是同一模式的第二次发生。

## What Changes

- `networkRecovery` 组新增可配置叶子 `recoverableErrors: string[]`，**默认 `[]`**：不配置时行为与今天完全一致。
- 条目是大小写不敏感的**字面子串**，匹配对象与既有分类器一致（`errorMessage` 与 `rawStopReason` 拼接文本）；命中即视为可恢复，进入既有恢复退避（5s→10s→20s→40s→80s，`networkRecovery.maxAttempts` / `maxDelayMs` 语义不变）。
- **内置否决优先**：内置配额/计费否决词（`insufficient_quota`、`billing`、`quota exceeded` 等）先判，用户清单写得再宽也不会让配额、计费类确定性失败进入重试。
- 内置瞬态词表与「无用户信号的 aborted」处理保持不变；审计子会话路径（审计错误 → 目标继续）不受影响。
- 分类逻辑放在 fork-only 模块，`extensions/goal-events.ts` 只留一行接缝；上游 `extensions/goal-format.ts` 仅新增一个导出，复用内置否决正则，避免在 fork 侧复制否决清单。
- 非法配置值（非数组、空串、超长、条数超限）产生既有风格的 `invalid_value` 诊断并整条丢弃，不影响其他设置。
- 文档记录 `recoverableErrors` 与 499 的标准示例；**不**改变默认行为，因此升级后 499 仍会停，直到使用者显式配置。

## Capabilities

### New Capabilities

无。本变更扩展既有能力域，不新建窄 spec。

### Modified Capabilities

- `goal-lifecycle`: 新增「供应商错误恢复分类可配置」要求——配置叶子的语义（替换式、默认关闭）、字面子串匹配规则、内置否决优先级、非法值诊断、以及它与既有恢复退避策略的关系。

## Impact

- `packages/pi-goal-x/extensions/goal-settings.ts`：新增叶子（允许键、校验、解析与 provenance、克隆、持久化、`/goal-status` 展示行）。
- `packages/pi-goal-x/extensions/fork-provider-error-recovery.ts`：新增 fork-only 分类模块（读设置 + 否决优先级 + 分类入口）。
- `packages/pi-goal-x/extensions/goal-events.ts`：`agent_end` 一行接缝改调 fork 分类入口。
- `packages/pi-goal-x/extensions/goal-format.ts`：新增一个导出，暴露内置非瞬态（配额/计费）判定。
- 测试：新增 fork-only 单测并钉进 `tests/.test-manifest.json`；覆盖默认关闭、命中、否决优先、非法配置、设置读取失败降级与 `agent_end` 集成路径。
- 二开记账：`subtrees/pi-goal-x.json` 的 `knownDebt` 与 `reapplyOnSync`；`FORK-CHANGELOG.md`；`package.json` 补丁版本。
- 不涉及 Pi 核心包、Pi 的 `retry.*` 设置、审计子会话、prompt 文本与调度状态机。
