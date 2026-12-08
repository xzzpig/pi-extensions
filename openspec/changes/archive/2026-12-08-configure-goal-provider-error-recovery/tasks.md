# Tasks

## 1. 设置叶子 `networkRecovery.recoverableErrors`

- [x] 1.1 在 `extensions/goal-settings.ts` 增加叶子接线：`ALLOWED_NETWORK_RECOVERY_KEYS`、`GoalNetworkRecoverySettingsLayer` 与 `ResolvedGoalNetworkRecoverySettings` 的类型、`networkRecovery` 校验分支（复用 `asBoundedStringList`，单条 ≤120 字符、条数 ≤20、单条 ≥2 字符，非法值输出 `invalid_value` 并整体丢弃）、`track`/`resolveLeaf`（默认 `[]`）、`copyResolvedSettings` 克隆、持久化写回。验证：`pnpm --filter @xzzpig/pi-goal-x run typecheck` 通过，且既有 settings 单测（`tests/goal-settings*.test.ts`）全绿。
- [x] 1.2 在 `/goal-status` 设置表增加一行 `networkRecovery.recoverableErrors`，显示生效值与来源（default/project/global）。验证：`/goal-status` 输出中该行随设置变化，未配置时显示空列表与 `default`。

## 2. 分类模块与接缝

- [x] 2.1 在 `extensions/goal-format.ts` 新增导出 `isNonTransientProviderErrorText(text)`，内部复用 `NON_TRANSIENT_PROVIDER_ERROR_RE`。验证：既有 `tests/goal-network-recovery.test.ts` 与 `tests/network-error-backoff.test.ts` 全绿，否决优先级行为不变。
- [x] 2.2 新增 fork-only `extensions/fork-provider-error-recovery.ts`：导出 `hasRecoverableProviderError(cwd, messages)`，先问内置分类器，再按配置的字面子串匹配 `errorMessage` 与 `rawStopReason` 拼接文本（仅 `stopReason === "error"`），内置否决优先，设置读取异常时降级为只认内置。验证：新增单测覆盖大小写不敏感命中、正则元字符按字面、非 error 消息不命中、否决优先、读取异常降级。
- [x] 2.3 在 `extensions/goal-events.ts` 的 `agent_end` 用 `hasRecoverableProviderError(ctx.cwd, event.messages)` 替换现有调用，并移除因此不再使用的 import。验证：集成用例断言配置命中后 `networkErrorRecoveryAfterSettleFor` 被设置，`agent_settled` 排定重试并发出提示；未配置时仍走非瞬态死路。

## 3. 测试落点与清单

- [x] 3.1 把新增单测放进 fork-only 测试文件，并运行 `node scripts/run-unit-tests.mjs --write-manifest` 钉进 `tests/.test-manifest.json`。验证：`pnpm --filter @xzzpig/pi-goal-x run test` 全绿，`pnpm --filter @xzzpig/pi-goal-x run test:selfcheck` 通过。

## 4. 文档与二开记账

- [x] 4.1 在 fork 文档与 `FORK-CHANGELOG.md` 记录 `recoverableErrors`（含 499 标准示例 `{"networkRecovery":{"recoverableErrors":["499","client closed request"]}}`）与「默认关闭」的说明，并提示同时考虑 `maxAttempts` 收口。验证：文档中的示例 JSON 能通过设置解析（用 `parseGoalSettings` 跑一遍不产生诊断），文档命令/片段与实现一致。
- [x] 4.2 在 `subtrees/pi-goal-x.json` 增加 `knownDebt`（`goal-events.ts` 接缝与 `goal-format.ts` 导出）与 `reapplyOnSync`（重放接缝到 fork-only 模块、保留 `recoverableErrors` 叶子）。验证：`pnpm run audit:fork-divergence` 退出码 0，无 UNDECLARED/STALE。
- [x] 4.3 更新 `packages/pi-goal-x/package.json` 补丁版本与根 `versions.json`。验证：`node scripts/check-fork-identity.mjs` 通过，`pnpm exec prettier --check .` 通过。

## 5. 集成验证

- [x] 5.1 跑完整门禁：`pnpm --filter @xzzpig/pi-goal-x run typecheck`、`... run test`、`pnpm run audit:fork-divergence`、`pnpm exec prettier --check .`。验证：全部退出码 0。
- [x] 5.2 在隔离的真实 Pi 运行时中写入 `recoverableErrors`，确认 `/goal-status` 显示该叶子与来源、且未配置时行为与升级前一致。验证：真实运行时观察结果与 1.2、2.3 的单测断言一致。

## Workflow follow-up

- 评审通过后归档该变更，并确认归档后的 `openspec/specs/goal-lifecycle/spec.md` 已包含新增要求。
- 发布前按 `pi-publish` 技能跑预发布门禁（tarball 真实加载验证）。
