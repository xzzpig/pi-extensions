# Tasks

## 1. 目标解析

- [x] 1.1 在 `packages/pi-sessions/src/fork/move/target.ts` 提取 Git NUL 记录读取，保留主工作树逻辑，按完整本地分支唯一匹配并复用目录验证；失败不得回退或迁移。
- [x] 1.2 在 `packages/pi-sessions/test/fork/move-target.test.ts` 用临时仓库和记录样例验证主树与 main 分离、含斜杠分支、空格目录、bare/detached、空值、无匹配、重复、失效目录、非仓库及 `./` 字面路径。

## 2. 补全与入口（依赖 1）

- [x] 2.1 在 `target.ts` 分离命令参数包装和原始目标补全，`ui.ts` 使用后者，验证对话框 `--family $worktree:fe` 和 ` $worktree:fe` 不查 Git、`$` + Tab 提供全部候选；实现按需查询和前缀过滤，保留 `--family`、静态别名和普通路径；在上述测试中验证空输入及普通目录无 Git 查询、分支过滤和查询失败降级。
- [x] 2.2 修改 `packages/pi-sessions/src/fork/move/command.ts`，以每次 session_start 的 ctx.cwd 驱动注册命令补全。用进程 cwd 为仓库 A、运行时切换至分支不同的仓库 B 验证注册命令（含 --family）及 Ctrl+G 只列 B 的分支且预览均指向 B 的对应工作树，在 `packages/pi-sessions/test/fork/move-entry.test.ts` 验证命令及 Ctrl+G 的补全、当前 cwd 解析、历史原目录缺失、正确预览和失败不进入迁移。

- [x] 2.3 在 `packages/pi-sessions/test/fork/move-ui.test.ts` 为两处直接调用 `registerMove` 的替身补上 `on`，确保家族预选和非交互拒绝测试仍能注册并执行，不在生产代码添加兼容分支。

## 3. 交付验证（依赖 2）

- [x] 3.1 更新 `packages/pi-sessions/FORK.md`，说明命令沿用原生触发、菜单关闭可用 `$w` 和 `$m`，验证 Tab 接受命令或 `--family` 后的原生前缀过滤及参数保留；说明两个入口、选择器与主树差异、补全、失败和字面路径示例。
- [x] 3.2 从仓库根运行 `pnpm --filter @xzzpig/pi-sessions run typecheck`、`pnpm --filter @xzzpig/pi-sessions test` 和 `pnpm run audit:fork-divergence`，确认均通过。
