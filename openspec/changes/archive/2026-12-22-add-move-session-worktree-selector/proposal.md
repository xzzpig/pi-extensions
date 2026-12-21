# Proposal

## Why

用户知道分支名，却往往不记得对应工作树的绝对路径。主工作树别名不能定位其他分支。

## What Changes

- `/move-session` 与 `/sessions` Ctrl+G 共用 `$worktree:<分支>` 解析及按需补全。
- **BREAKING**：裸 `$worktree:` 前缀保留给选择器；同名目录改用 `./` 前缀。原 `$main-worktree` 含义不变。

## Capabilities

### Modified Capabilities

- `session-relocation`：在现有目标选择阶段新增按已检出分支定位的能力。

## Impact

涉及 `packages/pi-sessions/src/fork/move/target.ts` 及两个入口的补全、fork 测试和 `FORK.md`。沿用 Git CLI，不增加依赖，不改变会话格式、预览或执行流程。
