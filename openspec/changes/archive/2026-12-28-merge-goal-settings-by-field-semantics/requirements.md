# Goal-X 按字段用途合并分层配置

## 目标和范围

只修改 `pi-goal-x` 的业务代码，使不同来源的附加要求可以共存，特别是 OPSX 触发 Goal-X 最终审计时不再丢失用户的 `auditor.checklistExtra`。沿用 `pi-openspec-x` 现有调用方式，不新增 API、配置语法、清空协议或 OPSX 特判。不改变规划阶段审查或审计生命周期。

## 配置合并规则

按全局 → 项目共享 → 项目本地的顺序，以下五个字段分别追加：`auditor.checklistExtra`、`auditor.evidenceRequests`、`auditor.defaultReads`、`auditor.excludeTools`、`networkRecovery.recoverableErrors`。各字段按现有校验后的文本完全相等稳定去重，保留首次出现的位置。缺省或 `[]` 不追加、不清空此前内容。例如三层分别为 `["A", "B"]`、`["B", "C"]`、`[]` 时，结果为 `["A", "B", "C"]`。

保持各输入层现有校验和条数限制（审计列表 32 项、额外可恢复错误 20 项）；合并去重后即使超过单层上限也保留全部结果。保持工具权限约束和错误匹配规则不变。

以下七个 `auditor` 数组继续整体覆盖：`checklist`、`tools`、`mcpDirectTools`、`extensions`、`subagentOnlyExtensions`、`skills`、`skillPath`。合法空数组仍可覆盖为空。非数组字段包括 `instructions` 保持原有覆盖语义。

## 目标级覆盖与 OPSX 最终审计

在有效配置之后，现有 per-goal override 对支持的 `checklistExtra` 和 `evidenceRequests` 使用相同的追加及稳定去重规则，不扩大支持字段范围。其他字段保持既有语义。OPSX 继续使用专用 `opsx-reviewer`，其 `instructions` 覆盖用户说明，不拼接。最终清单为默认或用户替换的主清单，加上用户各层附加项，再追加 OPSX 四项检查，附加项按上述规则去重。审计员与 Dashboard 使用同一份生效清单，重审不重复累加。

## 设置展示与编辑

不改 `/goal-settings` 主菜单，不新增数组编辑入口。仅更新有效配置报告，按字段列出贡献层；四个审计列表只显示合并后数量，不展开正文，额外可恢复错误列表沿用现有内容展示。不要求逐项标注来源。现有编辑只写入当前选定层自己的配置，不将继承的条目复制到该层。
