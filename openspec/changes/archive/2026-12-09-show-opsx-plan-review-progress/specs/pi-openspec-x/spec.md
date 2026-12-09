## MODIFIED Requirements

### Requirement: 流程可观测界面

spec-x SHALL 精简展示自身独有的信息，例如当前 change；不重复展示由角色／Sandbox／Goal-X 已提供的模式、有效 profile、任务进度及最终审计状态。保留轻量只读 `/opsx:flow status`；没有 Starline 时也可查当前 change 及规格审查结果。不因查询启动模型、改变权限或复制其他插件看板。其他复杂明细仍可通过 Starline pill 按需展开，不为展示另建完成或取证状态。审查进度只用于展示，不作为裁决或实施授权的依据。

#### Scenario: 审查进度与裁决可见

- **WHEN** 通过 `opsx_review_spec` 启动完整计划审查
- **THEN** 审查 MUST 保持前台运行，主界面 SHALL 在工具卡片中显示当前 change、已用时间和审查活动；原生运行上报当前工具时 SHALL 显示工具名称
- **AND** 默认视图不展示审查员输出，展开时 SHALL 显示有界的最近输出；原工具调用仅以该次运行的最终结果结束，成功时显示正式裁决
- **AND** 用户 SHALL 能在 Subagents Fleet 中打开该运行的原生记录，查看消息、工具调用及输出；记录保持原有 Subagents 留存规则，不写入 OpenSpec 规划工件，也不作为新增的裁决来源

#### Scenario: 压缩后状态恢复

- **WHEN** 增强流程进行中会话发生压缩
- **THEN** 压缩不改变项目本地裁决或目标绑定；不要求重放会话来恢复展示快照
