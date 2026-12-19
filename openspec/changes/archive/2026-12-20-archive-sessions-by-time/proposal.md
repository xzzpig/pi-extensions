# Proposal

## Why

清理长期未使用的会话需要逐棵归档。只看父会话日期或可见列表会误移近期仍在使用的子会话。

## What Changes

- `/archive <时间> [--all]` 和 `/sessions` 的 Ctrl+B 共用按活动时间筛选、整树预览、一次确认和执行报告。
- **BREAKING**：原先 `/archive` 忽略任意参数并登记当前会话；现在非空参数只走批量语法，非法输入拒绝。无参行为不变。
- 按已配置的本地或 rclone 目标顺序处理，跳过变化树，失败后不启动下一树。不做自动清理、手动多选、工具扩参、跨实例占用检测或事务回滚。

## Capabilities

### New Capabilities

- `session-batch-archive`: 按时间对活跃会话树执行有确认的批量归档。

### Modified Capabilities

无。沿用 `session-catalog` 的磁盘确认、位置、相对关系、传输与单项操作契约。

## Impact

影响 `packages/pi-sessions/src/index.ts` 的命令接缝、`packages/pi-sessions/src/fork/` 的列表、扫描及归档流程、`packages/pi-sessions/test/fork/`、`packages/pi-sessions/FORK.md` 和 `subtrees/pi-sessions.json`。不新增依赖或持久格式。全目录扫描和远端预检可能耗时，其他 Pi 实例静默占用仍由用户协调。
