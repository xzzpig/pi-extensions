# Tasks

## 1. 客户端超时边界

- [x] 1.1 在 `packages/pi-sessions/src/fork/rclone/client.ts` 保留客户端显式超时来源，增加 copyto 专用载荷标记，仅为载荷传输 run 关闭隐式截止计时器；传后检查继续使用未合成超时的选项。
- [x] 1.2 在 `packages/pi-sessions/test/fork/rclone-client.test.ts` 通过受控计时器验证无默认载荷截止、普通 copyto 与传后远端 stat 独立保留 120 秒、客户端显式 120000 与单次正值及 0 的优先级，并验证无默认截止时信号仍可取消和回收子进程。

## 2. 归档与恢复接入（依赖 1）

- [x] 2.1 在 `packages/pi-sessions/src/fork/storage/remote.ts` 仅标记双向正文和伴生 copyto，不污染共享选项、摘要和其他调用。
- [x] 2.2 在 `packages/pi-sessions/test/fork/remote-transfer.test.ts` 验证四类载荷与摘要的调用选项、显式超时转发及失败时完整报告和源保留；复核现有批次停止与冲突回归。

## 3. 文档与验证（依赖 2）

- [x] 3.1 更新 `packages/pi-sessions/FORK.md` 与 `packages/pi-sessions/FORK-CHANGELOG.md`，说明豁免边界、rclone 空闲超时和 Esc 等待风险。按 fork 规范核对 `subtrees/pi-sessions.json`，不引入上游文件改动。
- [x] 3.2 在仓库根运行 `pnpm --filter @xzzpig/pi-sessions run typecheck`、`pnpm --filter @xzzpig/pi-sessions test`、`pnpm run audit:fork-divergence`、`pnpm run audit:fork-changelogs`、`pnpm run test:release`；确认全部通过、日志版本顺序与路由及解析符合契约且无新增分歧。不准备版本或发布。
