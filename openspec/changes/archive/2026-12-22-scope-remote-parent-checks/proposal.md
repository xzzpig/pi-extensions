# Proposal

## Why

大型项目批量归档遇到 120 秒的 lsjson 超时，旧提示无法确定查询类型。逐树扫描整个项目会重复读取无关目录，且一次失败就会中断后续树。

## What Changes

- 批量父会话检查按当前树候选路径查询；其他共享入口非递归列顶层。
- 只读取相交键的摘要并逐项检查伴生文件，保留歧义、冲突和失败处理。
- 区分三类 lsjson 超时，不延长时限或自动重试。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `session-batch-archive`：限制逐树父会话查询范围与别名覆盖。
- `session-catalog`：规定共享检查的顶层查询、摘要与伴生校验，以及超时诊断。

## Impact

影响 `packages/pi-sessions/src/fork/` 的批量规划、远端父关系检查、远端目录和 rclone 客户端。大树或多伴生文件会产生更多定点请求；不改变存储格式、依赖、普通浏览、恢复、删除及载荷时限。
