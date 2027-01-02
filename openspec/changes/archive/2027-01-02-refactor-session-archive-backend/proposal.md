# Proposal

## Why

当前列表、搜索和变更入口直接识别 rclone 布局和本地归档路径，新增非文件存储时必须模拟文件属性并修改多个入口。需要让同一套会话操作可以接入仅理解逻辑载荷的包内后端。

## What Changes

- 所有归档入口通过 `SessionArchiveBackend` 查询、预检和变更，业务层保留范围决策、用户确认及调度。
- 用不透明引用和 `SessionPayload` 交接会话；共享本地组件管理活跃区。通过无文件语义的测试后端验证可替换性。
- 文件归档实现管理布局与摘要，local 和 rclone 实现下层文件系统，保留各自安全和性能策略。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `session-catalog`：增加包内归档后端的可替换性及载荷交接契约，覆盖批量和退出入口；不改变既有生产库和批量操作规则。

## Impact

涉及 `packages/pi-sessions/src/types.ts`、`src/fork/` 下的存储、查询、变更与 worker 交接，以及 `test/fork/`。不开放外部 API、不新增生产后端、不迁移数据、不改变活跃区存储和用户操作。
