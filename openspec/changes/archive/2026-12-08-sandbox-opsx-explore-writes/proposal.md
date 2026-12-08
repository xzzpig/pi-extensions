## Why

`/opsx:flow explore` 目前按工具名只放行四个工具，连 `git diff` 等只读 Bash 查询也被拒绝。探索默认不额外开放工作区写入，但原生 Bash 临时路径和操作者的 Sandbox 配置仍然有效；这不应由 OPSX 的工具白名单替代。

## What Changes

- 取消探索的固定工具白名单，允许受 `pi-sandbox` 管理的 Bash 查询。默认注册 `opsx-explore`，不额外开放工作区写入。`/tmp/agents` 沿用 Sandbox 原生 Bash 临时写入规则；同名用户配置优先。其余访问沿用 Sandbox 原生授权与拒绝。
- 沿用 Sandbox 原生「仅本会话」授权范围：对匹配范围的授权不因探索回合结束自动撤销，不新增单次授权机制，也不放宽硬拒绝规则。
- **BREAKING**：`/opsx:flow explore` 启动前必须确认文件系统隔离与探索策略有效；Sandbox 缺失、关闭或无法确认时不启动。退出时若仍选中 `opsx-explore` 就恢复先前的 profile；改选其他名称时不覆盖。
- 写入授权不会解锁 OPSX 的创建变更、送审、实现、目标变更或实现委托入口。探索提示仍要求不创建变更；若 Sandbox 允许写入 `openspec/`，OPSX 不拦截普通文件工具、Bash 或外部 CLI 写出的文件或变更骨架，也不会把这种写入当作规划绑定或送审、实现的授权。保留既有目标取消聚焦确认和其他命令语义。已有 OPSX 流程本身不是探索的拒绝条件；不自动接续该流程，也不更改其策略归属校验。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-openspec-x`：修订统一入口的需求探索契约，区分 Sandbox 写入授权与 OPSX 流程授权。

## Impact

影响 `pi-openspec-x` 的探索入口、提示、文档及宿主回归。优先复用 `pi-sandbox` 现有策略服务、有效快照和原生授权；不预先引入 Sandbox 或 Goal-X 新接口，不编辑已归档变更。
