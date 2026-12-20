# Tasks

## 1. 批次核心（packages/pi-sessions）

- [x] 1.1 在 `src/fork/batch-archive/` 定义进度事件、逐树许可和宿主快照接口，在 `plan.ts` 实现批次索引；用 `test/fork/batch-plan.test.ts` 统计活动解析次数，验证未变文件复用、替换/删除/新增子项重建及跨批次不复用。
- [x] 1.2 分离 `plan.ts` 本地预览与 `execute.ts` 逐树检查，接入事件和许可；在 `test/fork/batch-execute.test.ts` 使用可记录请求的假远端验证预览零调用、在 `src/fork/remote-parent-safety.ts` 限定本树逻辑/物理键后同目录后树缺摘要不阻塞前树且仅轮到后树才失败、歧义跳过、冲突/网络及部分失败停止、本地写前漂移与保护，调整读错夹具先改变文件并断言严格读取探针命中，更新 `FORK.md` 的候选口径和执行顺序。

## 2. 实时交互和隔离执行

- [x] 2.1 新增 `src/fork/batch-archive/{runner.ts,worker.mjs,worker-entry.ts,agent-dir.mjs}`，接入宿主快照、许可、终态回收与 mutation 回传；新增 `test/fork/batch-worker.test.ts` 验证真实线程启动、本地后端准备后 beforeWrite 前切换到嵌套会话整树不移动、许可前后目标漂移的不同计数、事件仅一次、失败与取消后无挂起线程，记录加载约束于 `FORK.md`。
- [x] 2.2 在同目录新增 `progress.ts` 并接入 `command.ts` 两入口；扩展 `test/fork/batch-command.test.ts` 验证首帧、单项等待期间动画和秒数、计数、确认文案、Esc 竞态和剩余报告，验证 RPC custom 不调用工厂时仍确认一次、拒绝不写、同意后有阶段与结果通知，检查无参命令不变；更新 `FORK.md` 操作说明和 `FORK-CHANGELOG.md`。

## 3. 集成验收

- [x] 3.1 用 PI_BIN 包装将实际 tmux 子进程的 PI_CODING_AGENT_DIR、PI_SESSIONS_ARCHIVE_DIR（临时本地目录或纯假远端）、PATH 首位假 rclone、配置和日志固定到独立临时环境；核验 getAgentDir()/sessions、夹具目录、目标和实际命令解析均隔离，否则禁止执行移动或 --all。用隔离临时目录、合成大文件和可控延迟假 rclone，按 pi-plugin-e2e-test 录制并回放 Pi `src/index.ts` 与打包安装（模拟托管包自身无法解析 Pi peer、无 tsx，验证至少一次实际批量归档完成，不只检查注册），覆盖命令及 Ctrl+B、current/all、本地与远端；核对准备取消无写入、执行停止只完成在途树、持续进度与最终文件/请求记录相符，留存录制与验收说明。
- [x] 3.2 在仓库根运行 `pnpm --filter @xzzpig/pi-sessions run typecheck`、`pnpm --filter @xzzpig/pi-sessions test`、`pnpm run audit:fork-divergence`、`pnpm run audit:fork-changelogs`、`pnpm run test:release` 和 `openspec validate optimize-session-batch-archive --strict`，确认通过且未引入未声明的上游分歧。
