# 设计：任务清单确认框的边框算术与宽度来源

## Context

`set_goal_tasks` 的确认框由 `packages/pi-goal-x/extensions/goal-task-confirmation.ts` 的
`showTaskListConfirmationDialog` 渲染，通过 `ctx.ui.custom(factory, { overlay: true,
overlayOptions: { anchor: "center", width: "70%", minWidth: 50, maxHeight: "60%" } })`
打开。框线由 `extensions/widgets/dialog-scaffold.ts` 的 `borderedLine()` /
`horizontalRule()` / `dialogInnerWidth()` 生成。

该文件是上游文件（`tmonk/pi-goal-x` v0.34.1 / `27d9facf49e6`），上游存在同样的两个缺陷。
fork 侧原有唯一接缝是 `requireInteractive`（successor handoff）。

pi 侧的宽度链路：`overlayOptions.width` 决定渲染宽度（`resolveOverlayLayout` 用
`parseSizeValue("70%", termWidth)` 解析，再与 `minWidth: 50` 取大、按可用宽度夹紧），
组件拿到 `render(width)` 就是这个区域宽度；`compositeTuiLine()` 把比区域窄的行**左对齐**
放进 `[col, col + overlayWidth)` 并在右侧补空格。

## Goals / Non-Goals

**Goals：**

- 框宽与宿主 overlay 区域一致，因此随区域居中；每行等宽。
- 底部提示永不把右边框推出框外，且在窄终端下仍保持可读的键位提示。
- 保持全部既有交互契约（默认选中项、键位、`Esc` = 保留当前任务树、正文行数上限、
  `maxHeight`、工作 spinner 暂停）。
- 按 fork 分歧纪律把改动控制在上游文件的最小两处 + fork-only 测试。

**Non-Goals：**

- 不改审计 Escape 弹窗与其它对话框的宽度策略（Escape 弹窗同样使用 64 列上限与 70%
  overlay，但它的 footer 已 `truncateToWidth(..., innerWidth - 2)`，不会溢出）。
- 不引入新的对话框基础设施、滚动或鼠标语义，也不改 pi-tui 的合成策略。
- 不改任务树数据、`GoalService.apply` 合并契约、审计与设置。

## Decisions

**D1：宽度取自 `render(width)`，去掉固定上限。**
选项：保留 64 列上限并手工在 overlay 区域内水平居中（左侧补空格）／跟随 overlay 宽度。
选后者：pi-tui 已经负责区域居中，组件只要铺满区域即天然居中；手工补空格等于把 pi-tui 的
合成结果再猜一遍，且区域缩小时还要重算。实现就是
`dialogInnerWidth(termWidth, termWidth)`（= `width - 2`）。

**D2：底部提示与正文共用同一条截断规则。**
选项：缩短提示文案／提示折成两行／截断到框内。
选截断：`borderedLine()` 的契约是“恰好 innerWidth 个可见列”，折行会让一个逻辑行变成多行、
破坏“每行一个 `borderedLine`”的结构；缩短文案会改变用户可见的键位提示。截断用
`truncateToWidth(dim(footer), max(1, innerWidth - 2), "…")`，与正文、选项标签、说明行一致。

**D3：不动 `borderedLine()`。**
它被 Escape 弹窗与任务清单确认框共用。虽然在该函数内部兜底截断能防未来再犯，但会改变另一
个上游对话框的既有渲染路径（且它的调用方已自行截断），属于超出本次行为的改动面。防御性
截断留给需要时另开变更。

**D4：上游文件两行修改 + fork-only 测试 + `reapplyOnSync` 记录。**
把整个渲染逻辑搬进 fork-only 模块会扩大与上游的差异面，收益不足；这两处修改本身即为最小
接缝。测试放在 fork-only 文件（`tests/fork-goal-confirmation-layout.test.ts`），上游测试
文件不改。改动已登记 `subtrees/pi-goal-x.json` 的 `reapplyOnSync`，并在条目里写明两处需要
在同步后重施的点。

## Risks / Trade-offs

- **[超宽终端上确认框变得更宽]** → 框宽 = overlay 的 70%，与同包其它对话（`goal-tweak-confirmation`）一致；正文行数上限与 `maxHeight` 仍然约束高度。
- **[窄终端下提示被截断，可能看不到完整 `Esc` 文案]** → 截断只在框内宽度不足时发生（本次真机 70 列与 44 列），键位本身不变，`Esc` 在 70 列仍完整可读；这是“边框优先”的取舍，与正文溢出时一致。
- **[上游同步覆盖这两行]** → 记录在 `reapplyOnSync`；同时该修复原则上可上游（纯 bug fix、不含 fork 身份），上游接受后删除本地接缝。
- **[回归风险：其它对话框使用了 `dialogInnerWidth` 默认上限]** → 本次未改 `dialog-scaffold.ts`，Escape 弹窗保持原样；测试只覆盖任务清单确认框。

## Migration Plan

无需迁移：纯渲染修复，无设置、持久化或协议变化。随 `@xzzpig/pi-goal-x` 0.12.11（patch）
发布；回滚只需还原这两处渲染修改。

## Verification（已执行）

- fork-only 单元测试：50 / 80 / 120 三档宽度断言首行宽 = `width`、每行宽相等；修复前失败
  （`width 67 exceeds 50`），修复后通过。相关 8 个测试文件 105 例全过。
- `typecheck` / eslint / prettier / fork 分歧审计（`checked=757 … undeclared=0 stale=0`）。
- 真机 TUI（pi + tmux + asciinema）：130×42 框 91 列、框线列 19..109；70×42 框 50 列、
  10..59（footer 截断）；44×42 框 44 列、0..43（footer 截断）；`Esc` 后工具结果
  `Task list kept unchanged.` 且任务树仍为空。
