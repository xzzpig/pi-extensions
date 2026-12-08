# 规格差量

## MODIFIED Requirements

### Requirement: /opsx:plan 深度计划流程

`/opsx:flow plan <change-id>` SHALL 创建并撰写增强计划。成功进入计划态前 MUST 确认所选策略的文件系统隔离已实际建立；关闭、失败或未知状态 MUST 拒绝进入并说明处理办法，不得擅自开启沙箱。计划写入 MUST 受实际生效的 Sandbox profile 限制；默认项目内只写整个 `openspec/`，用户配置可覆盖默认边界。提示与状态展示应反映实际有效策略，不把默认范围说成硬限制。计划内容 SHALL 保持 decision-complete：精确路径、完整依赖、明确禁止事项、可验证的完成条件；会阻塞实现的用户决定须在编写规格时确认；规格可另外列出交付后的用户自查提醒，提醒不作为任务完成或最终审计条件。主代理 SHALL 按需从 OpenSpec CLI 查询工件状态、项目 context、instruction、rules 与模板，不由插件订阅模型轮末来自动查询、推送工件指令或续轮；CLI 失败不得冒充现场指令。缺口分析子代理 SHALL 保持只读，其发现 MUST 吸收进计划产物。

#### Scenario: 计划态写权限收敛

- **WHEN** 主 agent 使用默认 planner 策略处于计划态并尝试写 `openspec/` 之外的文件
- **THEN** 写操作被 Sandbox 拒绝；有用户覆盖时按有效策略执行，提示与其一致。关闭隔离、边界无法确认均不得进入 plan

#### Scenario: 缺口分析被吸收

- **WHEN** 计划写作中派发缺口分析子 agent 且其报告了缺口
- **THEN** 后续计划产物体现对这些缺口的修正，缺口分析子 agent 自身未修改任何文件

#### Scenario: 中途差距分析保持独立建议

- **WHEN** 必要计划文件尚未齐全，当前流程记录已成功接收的原生差距分析报告
- **THEN** 持久化可恢复的建议及来源，允许继续补齐计划；不冒充完整计划版本、不满足完整规格审查、不授权实现

#### Scenario: 策略刷新后继续已有规划和送审

- **WHEN** 用户在同一会话、分支和已进入的同一规划中继续工作或送审；Sandbox 策略代际已变化，但仍使用预期的规划 profile，且能确认实际文件系统隔离有效
- **THEN** MUST NOT 仅因策略代际变化而拒绝继续规划、启动审查或接收当前审查的结果；实际写入仍由 Sandbox 按当前策略限制，送审版本和裁决归属检查不变

#### Scenario: 当前规划条件失效时不放行送审

- **WHEN** 继续已有规划或送审时，当前会话、分支或规划归属不再匹配、规划 profile 已切换，或无法确认实际文件系统隔离
- **THEN** MUST 拒绝继续该规划或启动新审查，说明原因；审查已在途时，MUST NOT 接收失效上下文的裁决。不自动切换 profile 或恢复旧流程

### Requirement: 统一流程命令与子命令补全

插件 SHALL 只注册 `/opsx:flow` 作为增强流程入口，提供 `explore`、`plan`、`implement`、`status`、`resume`、`cancel`；不提供独立 `approve`、`accept`、`exit` 或 `rollback`。MUST NOT 注册旧 plan／implement／rollback slash 命令或别名。无参数 SHALL 展示当前状态及用法；无效参数 MUST 在副作用前拒绝。第一参数 SHALL 通过 Pi 原生命令补全提供固定子命令候选、标签及前缀过滤；无匹配返回无候选，不能执行命令、调用 CLI、改变流程或启动模型。成功启动规划或实现时，插件 SHALL 在空闲会话主动启动一个模型回合。面向既有变更的普通 `plan <change-id>` 与 `implement` 在忙碌时按宿主队列投递且不重复启动；`plan --agent` 的空闲约束与无 ID 规划的创建条件分别见对应要求。管理查询 SHALL 只读，resume／cancel 必须核对所属流程；cancel 按绑定目标的原生清除确认处理，不自动回滚。

#### Scenario: 统一入口代替旧命令

- **WHEN** 插件加载并查询命令注册表
- **THEN** 有且仅有 opsx:flow 流程入口，补全只提供 explore、plan、implement、status、resume、cancel；不注册旧入口或保留已移除子命令

#### Scenario: 空前缀与部分前缀补全

- **WHEN** 在真实 TUI 输入 `/opsx:flow ` 或 `/opsx:flow imp` 并触发 Tab
- **THEN** 前者提供当前可用的子命令，后者仅匹配 implement；选择后保留入口和空格，补全本身不产生任何流程／目标／CLI／模型副作用

#### Scenario: 无匹配或已进入其他参数

- **WHEN** 请求首参数未知前缀或已完整输入子命令及后续参数
- **THEN** 不返回错误位置的子命令候选，不破坏已输入参数

#### Scenario: 空闲与忙碌启动

- **WHEN** 用户分别在空闲和模型忙碌时成功进入既有变更的普通规划或实现
- **THEN** 空闲时无需再说“继续”就启动一轮；忙碌时恰好投递一次启动指令，不重复创建流程或回合

#### Scenario: 策略刷新后再次执行同一 change 的普通 plan

- **WHEN** 同一会话和分支已有同一 change 的规划，Sandbox 策略代际变化后用户再次执行普通 `/opsx:flow plan <change-id>`
- **THEN** SHALL 展示既有规划状态，MUST NOT 仅因旧租约不匹配报拒绝、误走新规划入口或重复启动模型回合；如果实际策略不再满足继续条件，说明限制，不把查询视为恢复或重新取得策略

#### Scenario: 策略失配时仍可查询规划状态

- **WHEN** 当前会话和分支仍有对应规划，但它的旧策略租约与 Sandbox 当前策略不匹配，用户执行 `/opsx:flow status` 或无参数的 `/opsx:flow`
- **THEN** 仍 SHALL 展示可确认的变更和审查状态；若当前规划不能继续，说明限制，不把它显示为可执行。查询 MUST NOT 切换策略、恢复流程或启动模型回合；不得借用其他会话或分支的规划状态
