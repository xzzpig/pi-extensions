# Proposal

## Why

大目录同步扫描会阻塞界面，预览逐树访问远端，执行又反复解析目录。用户在确认前后都难以判断批次是否仍在推进。

## What Changes

- 保留 RPC 确认和阶段通知；支持自定义组件的 TUI 两入口、两种库的批次全程提供实时动作、计数、动画、耗时和分阶段 Esc 停止。
- **BREAKING**：rclone 确认数改为本地候选上限。远端歧义和冲突在确认后逐树检查，后续冲突不撤销已完成的树。
- 批次内复用未变化的扫描结果，保留每树写前复核。

## Capabilities

### New Capabilities

无新增独立能力。

### Modified Capabilities

- `session-batch-archive`：变更一次确认和执行报告契约，补充进度、取消和批次复用要求。

## Impact

影响 `packages/pi-sessions/src/fork/batch-archive/` 及其调用的本地、远端归档路径和 fork 测试与文档。无新持久数据、后台服务或归档格式变更。无参归档和单树操作不变。
