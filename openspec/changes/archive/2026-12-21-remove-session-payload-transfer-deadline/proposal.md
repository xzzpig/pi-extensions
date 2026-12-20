# Proposal

## Why

一次 325.4 MiB 会话正文上传触发了插件的 120 秒进程计时器，导致后续 53 棵树未尝试。该计时器无法区分正常的慢传输和停滞；提高统一上限仍会误杀更大的文件。

## What Changes

- 仅移除远端归档、恢复中正文和伴生文件传输的隐式总时限，沿用 rclone 的 I/O 超时及显式调用设置。
- 保留摘要、查询、传后检查的原策略。停止批次仍等待当前树结束，等待时间可能更长。
- 不改变完整报错、冲突检查、失败停止、清理顺序或重试与回滚策略。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `session-catalog`：补充远端会话归档与恢复的载荷和控制操作超时边界，沿用 `session-batch-archive` 的停止契约。

## Impact

限于 `packages/pi-sessions/src/fork/{rclone/client,storage/remote}.ts`、该包 fork 测试与文档。无需新依赖、配置项、远端格式变更或数据迁移。
