# 任务

> 本变更的实现在提交 `fix(pi-goal-x): align the task-list confirmation frame and prepare 0.12.11`
> 中先行落地；下列任务按实际执行顺序补记为已完成状态，每项附当时的验证证据。

## 1. 定位与归属确认

- [x] 1.1 从用户截图定位错位行：对报告截图做蓝色框线列扫描，除底部提示行外所有行的右边框在 x≈1014–1016，提示行在 x≈1062–1064（16 px/列，差 3 列）。验证：design.md「Context/Verification」记录的测量与源码对照。
- [x] 1.2 确认弹窗归属并核对上游状态：确认由 `@xzzpig/pi-goal-x` 的 `showTaskListConfirmationDialog` 渲染（非 pi 内核 `ui.select` 兜底），且 `git show 27d9facf49e6:extensions/goal-task-confirmation.ts` 显示上游存在同一 footer 溢出。验证：两端 diff 仅剩 `requireInteractive` 接缝 + 本次两处修改。

## 2. 渲染修复

- [x] 2.1 框宽改为跟随宿主 overlay：`render(width)` 使用 `Math.max(1, width)` 与 `dialogInnerWidth(termWidth, termWidth)`，去掉 64 / 80 列上限。验证：单测三档宽度下 `render(width)[0]` 的 `visibleWidth` 等于 `width`。
- [x] 2.2 底部提示截断到框内：抽出 `footer` 常量并 `truncateToWidth(dim(footer), max(1, innerWidth - 2), "…")`，与正文/选项共用同一规则。验证：窄宽度下每行 `visibleWidth` 相等（含 footer 行）。
- [x] 2.3 记录上游接缝：在 `subtrees/pi-goal-x.json` 的 `reapplyOnSync` 增加一条，写明同步后要重施“按 overlay 宽度渲染 + footer 截断”。验证：`bash .agents/skills/pi-fork-divergence/scripts/audit-fork-divergence.sh pi-goal-x` 报 `undeclared=0 stale=0`。

## 3. 自动化验证

- [x] 3.1 fork-only 回归测试：新增 “task list confirmation follows the overlay width and keeps its frame aligned”（50/80/120 三档，首行宽 = width 且每行等宽）。验证：在修复前代码上该用例失败（`AssertionError: width 67 exceeds 50`），修复后通过。
- [x] 3.2 相关套件与静态检查：`fork-goal-confirmation-layout`、`fork-goal-confirmation-mouse`、`fork-confirmation-alt-host`、`fork-confirmation-host-frame`、`goal-task-tools`、`task-list-overlay`、`goal-task-lifecycle`、`goal-tweak-confirmation` 共 105 例通过；`tsc --noEmit`、eslint、`prettier --check` 无问题。验证：上述命令输出（0 fail / 0 error）。

## 4. 真机 TUI 验证（录制）

- [x] 4.1 隔离启动 `pi --no-extensions … -e packages/pi-goal-x/extensions/goal.ts` 并用 asciinema 录制；让模型依次调用 `create_goal` 与 `set_goal_tasks`，在 130×42 / 70×42 / 44×42 三档测量框线与 footer。验证：130 列为 91 宽、列 19..109；70 列为 50 宽、列 10..59 且 footer 以 `…` 截断；44 列为 44 宽、列 0..43 且 footer 截断；三档内所有行左右边框同列。
- [x] 4.2 交互语义回归：在弹窗上按 `Esc`。验证：工具结果 `Task list kept unchanged.`，随后读取任务树仍为 `0–0/0` 项；录制 `pi-exit=0` 与 `recorder-exit=0`。

## 5. 发布准备

- [x] 5.1 版本与日志：`packages/pi-goal-x/package.json` 与根 `versions.json` 升到 `0.12.11`，`FORK-CHANGELOG.md` 新增 `## [0.12.11] - 2026-12-10` → `### Fork changes`。验证：`pnpm run verify` 输出 `OK pi-goal-x@0.12.11`。
- [x] 5.2 发布门禁：`openspec validate --all`（24 passed）、`pnpm run test:release`（61 pass）、`pnpm run publish:check`（`Pending (1): @xzzpig/pi-goal-x@0.12.11`）、`pnpm run publish:pack --only pi-goal-x`（exit 0，产出 tarball 且 `[package-startup] PASS`）。验证：上述命令输出；本机两处 host 例外（全局 goal 设置泄漏进 `goal-settings` 测试、`pi-subagents` 时序用例在并发全量下超时）已单独核实并登记为 `knownDebt`。

## Workflow follow-up

- 归档本变更：`openspec archive align-goal-task-confirmation-frame`（把本 delta 合入 `openspec/specs/goal-lifecycle/spec.md`）。
- 若上游接受同一修复（纯 bug fix、无 fork 身份），删除本地接缝并从 `reapplyOnSync` 移除对应条目。
