# Tasks

路径相对 `packages/pi-sessions/`，命令从仓库根执行。新增实现、测试和文档优先放在 fork 专属文件，接缝改动同步核对 `subtrees/pi-sessions.json`。

## 1. 配置与传输

- [x] 1.1 新增 `src/fork/storage/config.ts`，接入 `src/paths.ts`、`src/fork/{subtree-plan,archive-with-mutation}.ts` 的计划和双向写前检查及 EXDEV 报错。`test/fork/storage-config.test.ts` 覆盖默认、绝对路径、家目录、同盘、跨盘拒绝、配置错误与不主动迁移提示；真实归档与恢复入口跨盘预检拒绝时源、既有目标和摘要均不变，提示改用 rclone；`FORK.md` 给出配置示例。
- [x] 1.2 新增 `src/fork/rclone/client.ts`。`test/fork/rclone-client.test.ts` 用假 CLI 验证独立 argv、非交互、默认校验不额外读回、缺失程序、认证失败、错误脱敏与取消回收。文档说明无哈希时的取舍。
- [x] 1.3 在 `src/fork/storage/remote.ts` 实现原布局、先检查冲突、发布摘要、下载暂存、安装后清源与失败报告；复用 `src/fork/companions.ts`。`test/fork/remote-transfer.test.ts` 验证双向移动、同路径不覆盖、用假 CLI 在传输后清源前注入本地追加、伴随替换及可观察的远端替换并验证不删源、传输与清理失败、异常路径及手动处置所需信息。

## 2. 列表与操作（依赖 1）

- [x] 2.1 接入 `src/fork/{session-catalog,full-text}.ts` 与降级入口；`test/fork/remote-catalog.test.ts` 验证 active 零请求、current 限域、批量摘要、异常行不读正文不可操作、Full 渐进取消和断网活跃可用。
- [x] 2.2 在 `src/fork/{parent-candidates,subtree-plan}.ts` 和 `src/archive.ts` 的必要接缝复用相对路径判断；双 agent 根夹具检查唯一匹配、歧义不连带操作、保护分支和 JSONL 原样保留。
- [x] 2.3 接入 `src/fork/{pick-in-tui,resume,command-operations,delete-with-mutation}.ts` 与必要 picker/命令接缝。`test/fork/remote-picker.test.ts` 驱动 Enter 和降级打开、Ctrl+A、Ctrl+R、Ctrl+D，验证不新增打开确认、缺失 cwd 保留文件、拒绝远端改名、同侧删除与实际数量、取消无误执行，本地行为不变。从目录加载同路径同 ID 双副本验证各筛选保留原去重，删除活跃行不动远端；另选可见远端父行，确认前后从两条增至三条，断言 deletefile 精确路径、另一侧与无关项保留、通知三条。
- [x] 2.4 在 `src/index.ts` 接通异步关闭。`test/fork/remote-shutdown.test.ts` 覆盖命令、工具、当前行、reload、同文件、新增及受保护子项、失败后换库使用执行时配置、退出等待和脱敏报错。更新 `FORK.md` 及 `FORK-CHANGELOG.md` 说明范围、删除影响与限制。

## 3. 集成验收（依赖 2）

- [x] 3.1 新建 `test/fork/integration/remote-webdav.test.ts` 及所需目录，运行 `env -u PI_SESSIONS_ARCHIVE_DIR node --test packages/pi-sessions/test/fork/integration/remote-webdav.test.ts`，临时 rclone 配置、回环 `rclone serve webdav`、两个隔离 agent，验证 A 归档、B 列表搜索和恢复、异常摘要、两侧删除隔离及断网报错保源。无论成败均回收服务和临时文件，不使用真实网盘。
- [x] 3.2 按 `pi-plugin-e2e-test` 在隔离真实 Pi 录制 `/sessions`、Full 取消、Enter 及 `/archive` 退出成功和失败。用临时 `PI_BIN` 包装器显式传临时 agent、rclone 配置和回环库，替换默认 `--session-dir` 为受管 `sessions/<cwd-slug>`，检查两端文件和 stderr。
- [x] 3.3 运行 `pnpm --filter @xzzpig/pi-sessions run typecheck`、`env -u PI_SESSIONS_ARCHIVE_DIR pnpm --filter @xzzpig/pi-sessions test`、`pnpm run audit:fork-divergence`、`pnpm run audit:fork-changelogs`、`pnpm run test:release`、`git diff --check`。用 `bash .agents/skills/pi-fork-divergence/scripts/audit-fork-divergence.sh --inventory pi-sessions` 核对接缝清单、已声明分歧与非零检查数。
