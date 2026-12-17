# Proposal

## Why

新建前的调研把 `sed`、`rg` 等组合查询按 Bash 工具名直接拒绝。三类审查代理已有 Sandbox，却既不提供 Bash，又共用只接受 Worker 策略的运行时检查。工具名称不能表达实际文件访问边界。

## What Changes

- 两个普通新建入口在确认前复用 Explore 的隔离及调研策略，确认后交接现有创建事务。
- 缺口分析、计划审查和最终审计开放受管 Bash，去掉子代理共用的 Worker 二次校验，交给 Sandbox 执行。配置覆盖与业务授权分离。

## Capabilities

### Modified Capabilities

- `pi-openspec-x`：普通规划创建唯一的送审对象、规划与实施保护需求文件。

## Impact

仅涉及 `packages/pi-openspec-x/` 的入口、子代理注册、隔离检查、包文件清单、测试与说明。依赖现有 Sandbox、Subagents 和 Goal-X 接口；不修改其他插件、不新增配置。无有效隔离时，新建调研将更早失败。**BREAKING**：用户同名 Worker Profile 若放宽 openspec/ 写入，OPSX 不再额外拒绝。
