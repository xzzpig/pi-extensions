# Proposal

## Why

让 `pi-sessions` 用户用一个环境变量把归档库指向 WebDAV 或其他 rclone 存储。归档与恢复仍是移动，不是备份或同步；不同设备可直接使用同一库。

## What Changes

- `PI_SESSIONS_ARCHIVE_DIR` 未设置保持默认，普通本地路径只支持同文件系统，`rclone://nas/pi-sessions` 选择已配置的 remote。只使用当前库，不迁移、提示或合并旧归档。
- 远端沿用本地相对布局和伴随规则。列表读摘要，异常文件显示但不自动修复；Full 按需读正文。跨设备按相对路径识别关系，不改写文件。
- Enter 直接恢复并打开，远端不改名。网盘模式下删除仅作用于选中侧。延迟归档按执行时的配置和实际范围处理。
- 采用 rclone 默认校验。失败报告两侧状态，不做持久化重试或额外授权流程。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `session-catalog`: 扩展归档根、远端目录、搜索、操作与失败语义，保留本地行为。

## Impact

涉及 `packages/pi-sessions/src/` 及其 fork 测试、文档和 `subtrees/pi-sessions.json`。仅远端依赖用户安装并配置 rclone；不增加运行时 npm 依赖。恢复会移除共享副本，服务端无可比哈希时可能只校验大小。未增加同步、备份或自动迁移。
