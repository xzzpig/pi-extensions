# Tasks

以下路径相对 `packages/pi-sessions/`，命令在仓库根目录执行。

## 1. 共享校验和非批量路径

- [ ] 1.1 在 src/fork/storage/remote-catalog.ts 整理父关系专用的浅列举与摘要检查，复用 remote-companion-check.ts。在 test/fork/remote-catalog.test.ts 用模拟请求日志验证仅顶层列举、只读重合摘要、声明文件逐项 stat，缺失、大小不符或不可核实时阻断；确认普通浏览、恢复与删除原测试通过。

## 2. 批量定点查询

- [ ] 2.1 基于 1.1 在 src/fork/storage/remote-catalog.ts 增加按候选键查询的路径，src/fork/remote-parent-safety.ts 按 members 分流并保留别名与去重。在 test/fork/batch-execute.test.ts 将草稿中每树一次列举的断言改为无项目清单请求；验证空候选、无匹配、逻辑与物理别名、无关树不提前查询和歧义跳过。
- [ ] 2.2 在 test/fork/batch-execute.test.ts 将依赖 lsjson 列举钩子的替换、当前会话保护用例改为父关系 stat 阶段触发，与目标预检探针分开；验证正文明确缺失可进入预检，摘要异常、伴生异常、网络失败或超时均阻止当前树写入并保留后续未尝试计数，目标冲突仍停止。

## 3. 超时与集成验收

- [ ] 3.1 在 src/fork/rclone/client.ts 完成固定超时标签；test/fork/rclone-client.test.ts 覆盖三种标签、默认 120000ms、显式时限、不重试、脱敏与进程回收，确认载荷时限行为未变。
- [ ] 3.2 更新 FORK.md 区分两种查询范围和超时提示；对照模拟命令日志核实文档，执行 `pnpm --filter @xzzpig/pi-sessions run typecheck`、`env -u PI_SESSIONS_ARCHIVE_DIR pnpm --filter @xzzpig/pi-sessions test` 和 `pnpm run audit:fork-divergence`，均须通过。
