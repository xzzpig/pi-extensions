# Spec Delta

## MODIFIED Requirements

### Requirement: 统一流程命令与子命令补全

插件 SHALL 只注册 `/opsx:flow` 作为增强流程入口，提供 `explore`、`plan`、`implement`、`status`、`resume`、`cancel`；不提供独立 `approve`、`accept`、`exit` 或 `rollback`。MUST NOT 注册旧 plan／implement／rollback slash 命令或别名。无参数 SHALL 展示当前状态及用法；无效参数 MUST 在副作用前拒绝。第一参数 SHALL 通过 Pi 原生命令补全提供固定子命令候选、标签及前缀过滤；无匹配返回无候选，不能执行命令、调用 CLI、改变流程或启动模型。成功启动规划或实现时，插件 SHALL 在空闲会话主动启动一个模型回合。面向已解析的既有变更的普通 `plan` 与 `implement` 在忙碌时按宿主队列投递且不重复启动；`plan --agent` 的空闲约束与显式新建规划的条件分别见对应要求。管理查询 SHALL 只读，resume／cancel 必须核对所属流程；cancel 按绑定目标的原生清除确认处理，不自动回滚。

#### Scenario: 统一入口代替旧命令

- **WHEN** 插件加载并查询命令注册表
- **THEN** 有且仅有 opsx:flow 流程入口，首参数补全只提供 explore、plan、implement、status、resume、cancel；不注册旧入口或保留已移除子命令

#### Scenario: 空前缀与部分前缀补全

- **WHEN** 在真实 TUI 输入 `/opsx:flow` 后接一个空格或 `/opsx:flow imp` 并触发 Tab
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

## ADDED Requirements

### Requirement: 流程模式参数补全

后续参数 SHALL 仅在 `plan` 或 `implement` 的当前参数以 `-` 开头时，按前缀提供合法的静态模式候选。已有完整模式时 MUST NOT 提供重复或互斥项。菜单 SHALL 显示参数名和简短中文用途说明；选择 SHALL 只补全当前参数，保留命令和其余输入，不插入说明。补全 MUST NOT 查询项目数据、补全 change ID 或改变目标；所有位置均不得执行命令、调用 CLI、改变流程或启动模型。

#### Scenario: 按子命令及模式前缀过滤

- **WHEN** 请求 `plan -`、`implement -`、`implement --`、`implement --a` 或 `implement --d` 的候选
- **THEN** plan 仅提供 `--agent`，implement 的前两种输入提供 `--agent` 和 `--direct`，后两种分别只提供 `--agent`、`--direct`；中文说明区分委托编排规划、委托实现和当前会话直接实现

#### Scenario: 选择时保留其他输入

- **WHEN** 在 `/opsx:flow implement change-a --` 选择 `--direct`，或将光标置于 `/opsx:flow plan --a change-a` 的 `--a` 末尾并接受补全
- **THEN** 结果分别为 `/opsx:flow implement change-a --direct` 和 `/opsx:flow plan --agent change-a`，不执行命令

#### Scenario: 不适用或已选择模式

- **WHEN** 输入子命令后只有空格、当前参数为 ID 或未知前缀、使用其他子命令，或光标前已有完整模式（含 `plan --agent -`、`implement change-a --direct --` 和 `implement --agent change-a -`）
- **THEN** 不提供模式候选，不改写输入
