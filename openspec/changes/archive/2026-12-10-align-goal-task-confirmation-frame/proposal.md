# 提案：任务清单确认框等宽边框与宽度来源

## Why

`set_goal_tasks` 的任务清单确认框（“Task list confirmation”）在真实终端里框线不齐：底部提示行的右边框比其它行多出 3 列，整个框还明显窄于宿主 overlay 区域并贴在左侧。用户设置目标时看到的就是这个确认框，观感上像是界面坏了。

根因有两处：底部提示行是弹窗里唯一没有截断的内容（63 列 + 2 列内边距 > 62 列内宽），而框宽被上游代码钉在 64 列（另有 80 列上限），与宿主 `overlayOptions.width = "70%"` 不一致；pi-tui 会把比 overlay 区域窄的行左对齐放进该区域，于是框贴左、右侧留白。

## What Changes

- 任务清单确认框的渲染宽度改为跟随宿主 overlay 宽度（`render(width)` 的入参），不再使用固定的 64 / 80 列上限；框因此随 overlay 区域在终端居中。
- 底部提示行按与正文相同的规则截断到框内宽度（超出以 `…` 结尾），右边框不再溢出框外；每一行（顶/底边框、分隔线、正文、选项、说明、footer）宽度一致。
- 交互语义不变：默认选中 “Confirm task list”，`↑`/`↓` 循环，`Enter` 确认，`Esc` = 保留当前任务树；正文最多 16 行，`maxHeight: "60%"`、暂停工作 spinner、`setWorkingVisible` 恢复均保持原样。
- 该文件是上游文件（`tmonk/pi-goal-x` v0.34.1），同样的问题存在于上游；本次按 fork 分歧纪律只做两行实质修改，登记到 `subtrees/pi-goal-x.json` 的 `reapplyOnSync`，测试放在 fork-only 文件。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `goal-lifecycle`: 新增任务清单确认框的边框与宽度要求（每行等宽、框宽跟随宿主 overlay、footer 超宽截断），并明确选项、默认值、键位与“保留当前任务树”的行为不变。

## Impact

- 代码：`packages/pi-goal-x/extensions/goal-task-confirmation.ts`（`showTaskListConfirmationDialog` 的 `render`），以及 fork-only 测试 `packages/pi-goal-x/tests/fork-goal-confirmation-layout.test.ts`。
- 元数据：`subtrees/pi-goal-x.json` 的 `reapplyOnSync` 增加一条，记录该上游文件接缝。
- 发布：随 `@xzzpig/pi-goal-x` 0.12.11（patch）发布，`FORK-CHANGELOG.md` 记录该修复。
- 不影响：任务树数据、`GoalService.apply` 的合并契约、审计、设置、`Esc` 弹窗与其它对话框的宽度策略、pi 运行时 / pi-tui。
