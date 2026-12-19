# Proposal

## Why

Worktree 删除后，旧会话仍可查询，却无法从原目录继续工作。独立 pi-move-session 只操作当前会话，不能从列表选择历史记录，也不适配本包的伴生产物。

## What Changes

- 从 `/move-session` 与 `/sessions` 的 Ctrl+G 进入同一目标选择、关系预览与确认流程。
- 仅处理本地活跃库，单条换 ID 脱离父级或保留 ID 搬整个家族，随迁可验证产物。
- 涉及当前会话时在目标目录启动 Pi，否则显示结果并关闭列表，下次主动打开正常加载。校验后永久清理原件，不依赖 trash，明确报告断链和残留。

## Capabilities

### New Capabilities

- `session-relocation`: 会话工作目录迁移、身份和关联处理、启动及清理。

### Modified Capabilities

无。新增动作不改变 session-catalog 的浏览、归档、删除和恢复契约。

## Impact

仅涉及 `packages/pi-sessions` 和 `subtrees/pi-sessions.json`。当前会话交接依赖 PATH 中的 pi；使用前停用独立同名插件。无数据格式迁移、网盘写入或新常驻服务。
