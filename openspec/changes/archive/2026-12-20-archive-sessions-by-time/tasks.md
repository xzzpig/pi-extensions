## 1. 时间与候选快照

以下包内路径相对 `packages/pi-sessions/`；各组依次进行。

- [x] 1.1 新增 `src/fork/batch-archive/time.ts`、`test/fork/batch-time.test.ts`，用固定时钟验证本地日期、闰日、跨夏令时固定 h/d/w、非法参数和溢出。
- [x] 1.2 在 `src/fork/lite-session-info.ts` 标记内存时间来源，新增 `src/fork/batch-archive/plan.ts` 做全量作用域扫描、同目录整树筛选、当前树保护、磁盘计划与本地/远端预检，生成去重的确认快照。
- [x] 1.3 在 `test/fork/batch-plan.test.ts` 覆盖 current/all、未加载和折叠子项、跨目录与相对父路径、当前子项、截止等值、header 回退、仅 mtime、无效时间、预检拒绝及精确计数。

## 2. 复核与执行

- [x] 2.1 新增 `src/fork/batch-archive/execute.ts`，复核已确认树；在 `src/fork/archive-with-mutation.ts` 增加批量专用最终集合检查。验证新增、移除、重写、替换和新父边不导致越界移动，目标变更不重定向。
- [x] 2.2 在执行器接入 `src/fork/remote-operations.ts` 的预检和 prepared 执行，保留两端 mutation 清理、部分完成报告和首个失败树后的停止边界。
- [x] 2.3 在 `test/fork/batch-execute.test.ts` 用临时本地库和模拟 rclone 验证变化跳过、后续正常树继续、无新增候选、本地伴生与 sidecar、远端部分失败详情、四类计数和未启动树无写入。另用 `src/fork/guard-probe.ts` 的 `setGuardProbe` 在一次 `companion-before-move` 注入错误，验证本地 JSONL 全部移完但 mutation.partial 时仍计该树失败、下一树未尝试且无写入；用例结束恢复探针。

## 3. 共享交互与交付检查

- [x] 3.1 新增 `src/fork/batch-archive/command.ts`，经 `src/index.ts` 最小接缝接入 `/archive`；在 `src/fork/pick-in-tui.ts` 接入 Ctrl+B 和状态限制，共用时间、预览、确认和报告。
- [x] 3.2 在 `test/fork/batch-command.test.ts` 验证无参兼容、非法参数无 pending、列表限制与退出清理、相同范围两入口预览一致、确认仅一次、空结果/取消/无交互不移动。
- [x] 3.3 更新 `FORK.md` 的语法、快捷键、占用限制和部分失败说明；更新仓库根 `subtrees/pi-sessions.json` 的 reapplyOnSync、doNotReintroduce，核对 knownDebt，不引入无关上游差异。
- [x] 3.4 从仓库根运行 `pnpm --filter @xzzpig/pi-sessions run typecheck`、`pnpm --filter @xzzpig/pi-sessions test`、`pnpm run audit:fork-divergence` 和 `openspec validate archive-sessions-by-time --strict`，确认通过。
