# Design

## Context

动机与行为契约见 `proposal.md` 与 `specs/goal-lifecycle/spec.md`。这里只记录决定实现形态的现状与约束：

- 分类器在 `packages/pi-goal-x/extensions/goal-format.ts`：`TRANSIENT_PROVIDER_ERROR_RE`（可恢复词表）与 `NON_TRANSIENT_PROVIDER_ERROR_RE`（配额/计费否决，先判）。两者都是模块级常量正则，当前该文件相对上游 `v0.34.1` 已有 fork 分歧（UI/卡片接缝）。
- 消费点在 `extensions/goal-events.ts` 的 `agent_end`：可恢复或 aborted → 记 `networkErrorRecoveryAfterSettleFor`，由 `agent_settled` 调 `runtime.scheduleNetworkErrorRetry`；其他 error → 只持久化与刷新界面（死路）。
- 恢复策略在 `extensions/network-error-backoff.ts`：5s→10s→20s→40s→80s 阶梯，`networkRecovery.maxAttempts`（0=无上限，默认）与 `maxDelayMs` 收口。该文件与上游逐字节一致。
- 设置管线在 `extensions/goal-settings.ts`：`networkRecovery` 是嵌套组（允许键集合、逐叶子校验、`track`/`resolveLeaf` provenance、克隆、持久化、`/goal-status` 展示行）；组内叶子目前只在文件/env 生效，没有交互编辑面。列表值已有可复用校验器 `asBoundedStringList`（拒空串、限条数与单条长度）与 `invalid_value` 诊断。
- 二开纪律：`packages/pi-goal-x` 是 `subtrees/pi-goal-x.json` 记录的导入子树，改动需遵守 `pi-fork-divergence`（fork 逻辑尽量放 fork-only 文件、上游字节最小化、`knownDebt`/`reapplyOnSync` 记账、`audit:fork-divergence` 必须退出 0）。

## Goals / Non-Goals

**Goals:**

- 让「哪些供应商错误算可恢复」成为配置数据，新网关文案不再需要改代码发版。
- 默认零行为变化：不配置时与今天逐字节等价。
- 否决优先级只有一份真相：配额/计费否决不因用户清单而失效。
- 上游文件改动降到最低：只新增一个导出，分类逻辑全部落在 fork-only 模块。
- 分类、诊断、降级路径均可单测，且覆盖 `agent_end` 集成分支。

**Non-Goals:**

- 不定位或修复 499 的生产者（反代读超时等基础设施问题）。
- 不新增「未匹配错误兜底重试」开关（`unclassifiedErrors`），也不为非瞬态错误增加可见提示——本次明确不动生命周期语义。
- 不改 Pi 核心的重试分类（`pi-ai` 的 provider/agent 两层门禁），不改 Pi 的 `retry.*` 设置。
- 不改审计子会话路径（审计错误已按「目标继续」处理）。
- 不为该叶子新增 env 变量，也不新增 `/goal-settings` 交互编辑面。
- 不新建 package-local `specs/<date>-*/` 目录（fork 变更的能力契约以 openspec 为准）。

## Decisions

**D1 条目按字面子串匹配，不做正则。**
正则需要非法模式诊断、有 ReDoS 面、且现实需求（`499`、`client closed request`、网关文案）都是字面量。替代方案「直接暴露正则」被拒；若将来确需正则，另开 `extraPatterns` 字段并单独评审。

**D2 单叶子替换语义 + 默认空。**
`networkRecovery.recoverableErrors: string[]` 就是全部额外可恢复文本，默认 `[]`。替代方案「fork 内置清单 + 追加字段」被拒：会产生「内置 vs 配置」的替换/追加歧义，且默认值把 fork 行为偷偷带进使用者环境。代价是升级后 499 仍会停，需使用者显式配置——这是刻意选择，用文档标准示例补偿。

**D3 分类入口放 fork-only 模块，`goal-events.ts` 只留一行接缝。**
新增 `extensions/fork-provider-error-recovery.ts`：`hasRecoverableProviderError(cwd, messages)` 先问内置分类器，再读设置匹配清单。替代方案「直接往 `goal-format.ts` 词表加 499」被拒：那会在上游文件里再增一处语义分歧，且以后每加一类都要再动上游字节。选择 fork-only 模块后，未来新增错误类只改 fork 代码。

**D4 否决优先级通过 `goal-format.ts` 新增导出复用。**
新增 `isNonTransientProviderErrorText(text)`（内部即 `NON_TRANSIENT_PROVIDER_ERROR_RE.test`）。替代方案「fork 模块自带一份否决词」被拒：上游以后新增否决词时会静默漂移，而否决表正是「不能重试」的安全边界。

**D5 匹配文本与既有分类器完全一致。**
用 `errorMessage` 与 `rawStopReason` 拼接文本，且只对 `stopReason === "error"` 的助手消息生效。不新增第三套文本提取逻辑，避免两个分类器对同一条消息给出不同结论。

**D6 设置读取在分类时进行，失败降级。**
`agent_end` 已有 `ctx`，`loadGoalSettings(ctx.cwd)` 走既有解析缓存；`fork-provider-error-recovery.ts` 内部 try/catch，异常时只按内置词表分类，绝不抛给 `agent_end`。

**D7 校验复用既有机制。**
用 `asBoundedStringList`（单条 ≤120 字符、条数 ≤20）+ 额外要求单条 ≥2 字符（防手滑写 `"9"`），非法值输出指向 `networkRecovery.recoverableErrors` 的 `invalid_value` 诊断并整体丢弃该叶子。选择「整条丢弃」而不是「逐条剔除」：与既有列表校验器行为一致，语义可预测。

**D8 不新增 env 变量。**
`maxAttempts`/`maxDelayMs` 有 `PI_GOAL_NETWORK_RECOVERY_*`，但数组经 env 需要分隔符与转义约定，收益不抵歧义。需要临时覆盖时用项目级设置文件。此项可在后续变更中补，不影响 spec。

**D9 测试落点。**
新增 fork-only 测试文件（不复用上游测试文件），并用 `node scripts/run-unit-tests.mjs --write-manifest` 钉进 `tests/.test-manifest.json`。除分类单测外，用既有 `tests/goal-network-recovery.test.ts` 的 harness 模式断言 `agent_end` 确实设置 `networkErrorRecoveryAfterSettleFor` 并在 `agent_settled` 排定重试。

**D10 二开记账与发布。**
`subtrees/pi-goal-x.json` 增一条 `knownDebt`（`goal-events.ts` 接缝 + `goal-format.ts` 导出）与一条 `reapplyOnSync`（重放接缝到 fork-only 模块、保留 `recoverableErrors` 叶子）；`FORK-CHANGELOG.md` 记录；`package.json` 补丁版本。上游 `CHANGELOG.md` 不动。

## Risks / Trade-offs

- [使用者写宽泛词（如 `axonhub`、`error`）导致确定性失败也重试] → 内置否决优先（D4）挡住配额/计费类；其余风险由文档明示，并建议同时设 `networkRecovery.maxAttempts`。
- [默认空导致升级后 499 仍停，问题看似没修] → 文档与 FORK-CHANGELOG 给标准示例；规格中把「默认空不改变行为」写死为可测契约。
- [恢复无上限 + 系统性 499（反代读超时）会 80s 一轮持续重试并消耗 `maxAutonomousRuns`] → 文档建议有界 `maxAttempts`；根本修复在基础设施侧，属 Non-Goal。
- [上游同步时接缝被覆盖] → `reapplyOnSync` 条目 + `pnpm run audit:fork-divergence` 门禁。
- [`agent_end` 新增一次设置读取带来副作用或异常] → 走缓存、try/catch 降级，并用单测锁定「读取抛错时分类与目标状态不变」。

## Migration Plan

纯新增叶子，默认值不改变行为，无需数据迁移。回滚方式：从设置中删除该叶子即可恢复旧行为；必要时降级包版本，已排定的恢复定时器随目标生命周期与既有策略收敛，不残留状态。
