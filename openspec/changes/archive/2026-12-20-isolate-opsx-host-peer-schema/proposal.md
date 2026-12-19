# Proposal

## Why

宿主测试的临时 Agent 缓存和用户级 Schema 入口可能落在不同环境，清理缓存后留下断链。现有同名冲突提示不给出路径，用户无法判断是旧测试残留还是仍在使用的自定义入口。

## What Changes

- 在 host-peer 子进程启动前隔离用户数据目录，随本次测试清理。
- 在原有创建确认框中显示用户级冲突路径、对象类型及符号链接目标和状态；不删除外部入口，不改变继续或取消的含义。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-openspec-x`：补充宿主测试的数据隔离与派生 Schema 的用户级冲突诊断契约。

## Impact

涉及 `packages/pi-openspec-x/scripts/host-peer-contracts.mjs` 与 `packages/pi-openspec-x/src/requirements-schema.ts`，复用 `src/plan-create.ts` 的确认流程。无新依赖、公共 API 变更或数据迁移。
