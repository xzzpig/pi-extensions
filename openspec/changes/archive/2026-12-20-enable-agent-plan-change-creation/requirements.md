# 支持通过 plan --agent 新建 OpenSpec change

## 目标与范围

调整 `pi-openspec-x` 现行规格中禁止 `plan --agent` 授权创建 change 的约束。让用户直接从当前讨论开始带委托编排的新规划，无需先执行普通 `plan` 再切换模式。仅对齐普通 `plan` 的新建入口和创建流程。

## 新建入口

- 在有交互界面、没有当前关联时，`/opsx:flow plan --agent` 的选择器提供 `Cancel`、`Create a new change` 和已有未归档 change。即使列表为空，也提供取消和新建，不再因没有未归档 change 而拒绝。取消不创建；仅明确选择新建后，才由助手拟名并准备新 change。
- `/opsx:flow plan --agent <change-id>` 显式指定尚不存在的合法 ID 时，直接按该 ID 准备新建，不打开选择器，不自行改名。指定已有 ID 时仍规划已有 change。
- 选择已有 change 或推断当前关联不构成新建授权；目标失效时不得自动重建。

## 创建与规划

- 复用普通 `plan` 的受限新建流程：从当前对话整理需求，有实质歧义时先澄清；展示需求全文并取得用户明确确认后，才通过 OpenSpec CLI 在项目根创建，写入确认原文到 `requirements.md`。不覆盖或接管同名对象。
- 保留 `--agent` 的空闲要求，忙碌时拒绝，不排队。创建成功并绑定后，在同一模型回合继续受限的 agent 规划，在 `design.md` 准备委托编排，并将委托编排纳入独立审查。无需再执行一次 `plan --agent`。

## 不改变的行为

不改变普通 `plan`、已有 change 的规划、重规划准入、无 UI 规则或实现模式选择。规划不自动启动实现，不创建 Goal-X 实现目标。