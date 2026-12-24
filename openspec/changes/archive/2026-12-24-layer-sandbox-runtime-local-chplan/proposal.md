# Proposal

## Why

本地分层检查目前依赖公网可达性。代理可用不代表直连可用，连接后的协议失败也不能证明缺少能力。方案 A 从本地检查中移除真实公网步骤，不把网络故障误判为通过。

## What Changes

- 以原变更 `layer-sandbox-runtime-local-checks` 的工作树实现为前提，替代其端点探测、按可达性执行及归档前完整主机验收条款。旧目录不改、不归档。
- 固定省略公网部分，保留本地断言，分类报告策略和能力缺口。受限实测与可控夹具作为本次验收，完整环境补验延期。

## Capabilities

### New Capabilities

- `sandbox-runtime-local-offline-policy`：显式本地测试的公网边界、覆盖报告和验收差异。

### Modified Capabilities

无已归档能力变更。旧变更中的 `sandbox-runtime-verification` 尚未进入主规格；本增量不复制其余要求。

## Impact

涉及 `scripts/sandbox-runtime-test.mjs`、`scripts/release.mjs`、对应仓库测试、`packages/sandbox-runtime/test/`、`subtrees/sandbox-runtime.json` 及 `docs/automatic-publishing.md`。不改生产运行时、系统设置、CI 或发布标准。
