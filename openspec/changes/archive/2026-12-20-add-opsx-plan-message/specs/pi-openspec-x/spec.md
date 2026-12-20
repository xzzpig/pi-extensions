# 规划首轮附加消息

## ADDED Requirements

### Requirement: 规划命令附加首轮用户消息

仅 `/opsx:flow plan [--agent] [change-id] [-- <消息>]` SHALL 将第一个由空白或输入边界界定的独立 `--` 作为分隔符。前缀和无分隔符的命令沿用原规则；后缀 SHALL 去掉首尾空白、保留内部原文，空正文 MUST 在流程副作用前拒绝。命令用法和文档 SHALL 说明该语法。系统 SHALL 仅在本次获准的首条规划输入中一次性附上标明来源的用户补充，不单独触发回合、不自动写入需求、不跨请求自动复用。目标选择、准入、权限、确认、排队和去重规则 MUST 保持不变。

#### Scenario: 多行正文不是参数

- **WHEN** 输入 `plan change-a --   "A  B"`，下一行是 `--agent -- 结束` 并带尾部空白
- **THEN** 启动普通规划，首轮用户补充保留双引号、内部双空格、换行和第二行的参数样式文本，不含首尾空白

#### Scenario: 无效输入与原命令

- **WHEN** 提交 `plan --`、分隔符后仅空白、`plan a b -- 提示` 或 `plan a b`
- **THEN** 报用法错误，不选择目标、不启动或暂停流程、不调用模型；没有分隔符的合法旧命令照常运行，其他子命令不新增该语法

#### Scenario: 新建时首轮可见

- **WHEN** 使用普通或 `--agent` 规划，显式指定不存在的合法 ID 或通过选择器新建，并附加消息
- **THEN** 创建前的首次规划输入已含补充，仍按原规则确定 ID、澄清并确认全文；创建绑定后不重发，也不直接将正文写成需求

#### Scenario: 继续和重规划

- **WHEN** 通过显式 ID、当前关联或选择器定位既有变更，获准普通或委托规划，或通过原有重规划检查后转入规划
- **THEN** 本次第一轮规划收到一次用户补充；可排队的普通请求随原输入排队，重规划保留原暂停校验；后续不带消息的请求不自动附带这段正文

#### Scenario: 补齐与未启动请求

- **WHEN** 空闲时对完整计划调用 `plan --agent change-a -- 调整编排`
- **THEN** 获准的补齐只在原输入附上说明，仍只允许调整委托编排；进行中的重复请求不另发正文

#### Scenario: 取消或拒绝不旁路投递

- **WHEN** 取消选择、活动普通规划重复进入、忙碌时请求委托规划或其他原有准入拒绝
- **THEN** 保持原处理结果，不另投递消息或启动回合

### Requirement: 规划附加消息按需查证

独立审查 SHALL 在原只读对话查询范围内以用户发言提供附加正文，不返回启动模板，不扩展历史范围、不新增持久化或回合。

#### Scenario: 只在命令中表达的约束

- **WHEN** 用户仅在新建、普通启动、重规划、委托启动或补齐命令中附加“不支持离线模式”，审查者查询当前讨论中的“离线”
- **THEN** 命中对应用户正文，不含启动说明和令牌；按原条目 ID 查询上下文也只投影该正文

#### Scenario: 无附加正文

- **WHEN** 查询无正文的启动记录或无关自定义消息中的启动模板文字
- **THEN** 不生成虚假的用户发言，仍遵守既有分支快照和历史查询边界

## MODIFIED Requirements

### Requirement: 流程模式参数补全

后续参数 SHALL 仅在 `plan` 或 `implement` 的当前参数以 `-` 开头时，按前缀提供合法的静态模式候选。已有完整模式时 MUST NOT 提供重复或互斥项。`plan` 的合法参数前缀后输入 `-` 时 SHALL 额外提供 `--` 分隔符，进入正文后 MUST NOT 提供参数补全。菜单 SHALL 显示参数名和简短中文用途说明；选择 SHALL 只补全当前参数，保留命令和其余输入，不插入说明。补全 MUST NOT 查询项目数据、补全 change ID 或改变目标；所有位置均不得执行命令、调用 CLI、改变流程或启动模型。

#### Scenario: 按子命令及模式前缀过滤

- **WHEN** 请求 `plan -`、`implement -`、`implement --`、`implement --a` 或 `implement --d` 的候选
- **THEN** plan 提供 `--agent` 和 `--`，implement 的前两种输入提供 `--agent` 和 `--direct`，后两种分别只提供 `--agent`、`--direct`；中文说明区分委托编排规划、附加规划消息、委托实现和当前会话直接实现

#### Scenario: 选择时保留其他输入

- **WHEN** 在 `/opsx:flow implement change-a --` 选择 `--direct`，或将光标置于 `/opsx:flow plan --a change-a` 的 `--a` 末尾并接受补全
- **THEN** 结果分别为 `/opsx:flow implement change-a --direct` 和 `/opsx:flow plan --agent change-a`，不执行命令

#### Scenario: 不适用或已选择模式

- **WHEN** 输入子命令后只有空格、当前参数为 ID 或未知前缀、使用其他子命令，或光标前已有完整模式（含 `plan --agent -`、`implement change-a --direct --` 和 `implement --agent change-a -`）
- **THEN** 不提供模式候选，不改写输入；`plan --agent -` 仅提供分隔符候选

#### Scenario: 分隔符和正文边界

- **WHEN** 输入 `plan change-a -`、`plan --agent change-a -` 或 `plan change-a --agent -`，选择 `--` 后继续输入 `--a`
- **THEN** 三者均可补全分隔符，保留原有参数，正文中的 `--a` 不触发模式或分隔符补全
