## MODIFIED Requirements

### Requirement: 流程可观测界面

spec-x SHALL 精简展示自身独有的信息，例如当前 change；不重复展示由角色／Sandbox／Goal-X 已提供的模式、有效 profile、任务进度及最终审计状态。保留轻量只读 `/opsx:flow status`；没有 Starline 时也可查当前 change 及规格审查结果。不因查询启动模型、改变权限或复制其他插件看板。当前会话的 change 与短状态 SHALL 通过 Starline 底栏标签常驻展示，详情按需展开，不为展示另建完成或取证状态。审查进度只用于展示，不作为裁决或实施授权的依据。

#### Scenario: 审查进度与裁决可见

- **WHEN** 通过 `opsx_review_spec` 启动完整计划审查
- **THEN** 审查 MUST 保持前台运行，主界面 SHALL 在工具卡片中显示当前 change、已用时间和审查活动；原生运行上报当前工具时 SHALL 显示工具名称
- **AND** 默认视图不展示审查员输出，展开时 SHALL 显示有界的最近输出；原工具调用仅以该次运行的最终结果结束，成功时显示正式裁决
- **AND** 用户 SHALL 能在 Subagents Fleet 中打开该运行的原生记录，查看消息、工具调用及输出；记录保持原有 Subagents 留存规则，不写入 OpenSpec 规划工件，也不作为新增的裁决来源

#### Scenario: 压缩后状态恢复

- **WHEN** 增强流程进行中会话发生压缩
- **THEN** 压缩不改变项目本地裁决或目标绑定；不要求重放会话来恢复展示快照

#### Scenario: 底栏仅显示当前会话关联的 change

- **WHEN** Starline 已启用该状态段，且当前上下文存在明确关联（当前会话和分支的 OPSX 流程，或当前聚焦目标的本项目 OPSX 绑定）
- **THEN** 底栏 SHALL 显示一个 OPSX 标签，包含 change 标识和简短状态；可确认正在规划、完整审查或实施时 SHALL 区分这些阶段，只有绑定但没有活动流程时 MUST NOT 显示为正在实施
- **AND** 默认标签宽度下无需点击即可区分阶段；长 change ID 可缩短，详情保留完整 ID
- **AND** 完整审查成功、失败或取消后 SHALL 不再显示「审查中」；有当前版本裁决时可展示其简短状态，不把中途缺口分析当成正式裁决

#### Scenario: 点击查看当前状态而不操作流程

- **WHEN** 用户点击 OPSX 标签
- **THEN** SHALL 展示该会话当前的完整 change ID、流程阶段、当前规格版本的审查裁决状态和可确认的阻塞原因（若有）
- **AND** 打开详情时 SHALL 重新读取当前状态；规格实质变化、裁决读取失败或无法确认适用于当前版本时 MUST NOT 展示为当前审查通过
- **AND** 点击或关闭详情 MUST NOT 启动模型、改变目标或策略、写入裁决或推进流程

#### Scenario: 上下文变化或没有 Starline

- **WHEN** 会话切换、分支切换或焦点变化（含手动聚焦、取消聚焦）使当前关联改变或消失
- **THEN** SHALL 更新为当前关联或隐藏标签，并关闭不再适用的详情；迟到的展示更新 MUST NOT 把旧 change 带到当前上下文
- **AND** 无可确认关联时 MUST NOT 自动选取项目中最近的 change；Starline 或所需展示能力不可用时，`/opsx:flow status` SHALL 仍可独立使用
