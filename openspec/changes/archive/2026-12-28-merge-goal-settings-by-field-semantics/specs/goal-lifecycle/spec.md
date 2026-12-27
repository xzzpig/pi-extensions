# Spec Delta

## MODIFIED Requirements

### Requirement: Goal-X 支持项目本地配置来源

系统 SHALL 自动读取 `<cwd>/.pi/pi-goal-x-settings.local.json`，对下述五个追加字段按 global → project → local 合并，其他配置按“已有配置项环境变量 > local > project > global > 默认值”解析。local MUST 以当前工作目录定位，不随 `PI_GOAL_SETTINGS_FILE` 改变；既有全局及项目路径覆盖保持原义。未提供 local 时 MUST 按同样字段规则解析 global 与 project 并保持原生命周期行为，不自动创建配置文件。

#### Scenario: 三个文件同时提供不同字段

- **WHEN** global 提供通用设置，project 提供 `auditor.checklistExtra`，local 提供 `auditor.provider` 和 `auditor.model`
- **THEN** 三类字段同时生效，模型选择来自 local，审计清单来自 project，全局其他设置继续生效

#### Scenario: 同一字段存在多层覆盖

- **WHEN** 同一受支持字段在 global、project、local 中均有合法值
- **THEN** 五个追加字段累积三层内容，其他字段使用 local 值；该字段如果已有且提供了有效配置项环境变量，则环境变量值优先

#### Scenario: 全部配置域可本地覆盖

- **WHEN** local 提供合法的任务设置、auditor、Oracle、网络恢复、命令或快捷键配置
- **THEN** 各域均支持三层配置，按字段追加或覆盖，不限制为审计模型专用配置

#### Scenario: 自定义共享配置路径

- **WHEN** `PI_GOAL_SETTINGS_FILE` 指向其他位置的项目配置文件
- **THEN** project 从该路径读取，local 仍从当前工作目录的固定本地文件读取，global 路径规则不变

#### Scenario: 缺少本地文件

- **WHEN** 本地文件不存在
- **THEN** 追加字段合并 global 与 project，其余保持原两层解析，不为缺失文件告警，也不因读取设置创建本地文件

### Requirement: 三层配置延续字段继承语义

系统 SHALL 在已有 schema 与校验规则内按字段继承，只有 `auditor.checklistExtra`、`auditor.evidenceRequests`、`auditor.defaultReads`、`auditor.excludeTools` 和 `networkRecovery.recoverableErrors` SHALL 按 global、project、local 顺序追加，逐字段按校验后文本完全相等去重，保留首次出现顺序（包括层内重复）。缺省或空列表不追加也不清空。其余数组（auditor 下 checklist、tools、mcpDirectTools、extensions、subagentOnlyExtensions、skills、skillPath）整体替换。合法 false、0、覆盖型空数组 SHALL 保持显式覆盖语义；缺省字段继续继承。删除本层字段 SHALL 恢复向低层解析，MUST NOT 引入以 null 清除继承值的新协议。旧别名规范化规则 SHALL 在每个来源内部保持一致。

#### Scenario: 嵌套对象只覆盖一个字段

- **WHEN** project 设置审计清单和模型，local 只设置审计模型
- **THEN** local 模型覆盖 project 模型，但 project 审计清单仍保留

#### Scenario: 数组及假值覆盖

- **WHEN** local 对允许相应取值的非追加字段配置 false、0 或空数组，而低层配置其他合法值
- **THEN** local 值生效；数组不与低层拼接，空数组不会被当成未配置

#### Scenario: 删除后逐层继承

- **WHEN** 用户删除 local 中的模型字段，再删除 project 中同一字段
- **THEN** 首先恢复 project 模型，随后恢复 global 或默认值，未修改其他层内容

#### Scenario: 兼容旧别名

- **WHEN** 不同层使用受支持的旧平面别名与嵌套规范键
- **THEN** 各层先沿用既有别名规则，再应用层级优先级；同层嵌套规范键优先

#### Scenario: 附加项跨层累积

- **WHEN** 同一追加字段三层分别为 ["Aaa","Bbb","Aaa"]、["Bbb","Ccc"]、[]
- **THEN** 生效值为 ["Aaa","Bbb","Ccc"]，错误匹配与工具权限规则不变

#### Scenario: 仅对各输入层校验上限

- **WHEN** 各层分别合法，但去重后审计追加列表超过 32 项或额外可恢复错误超过 20 项
- **THEN** 系统 SHALL 完整使用合并结果，不截断或重新按单层上限拒绝；非法输入仍按原有各层校验处理

## ADDED Requirements

### Requirement: 追加字段展示贡献层且隔离编辑

有效配置报告 SHALL 按字段列出首次贡献至少一条新文本的各层，按合并顺序显示。四个审计追加字段仅报告合并数量，不展开内容；错误列表保持原有内容展示。主菜单不变，既有编辑只写选定层自身配置。

#### Scenario: 重复来源与隔离编辑

- **WHEN** 全局附加检查有 A，项目有 A、B，本地仅有 B，用户修改本地模型
- **THEN** 报告显示附加检查共两项，贡献层为全局、项目，不展开 A、B；本地不写入继承的 A，其他层不变

### Requirement: 目标级审计追加要求

系统 SHALL 在文件配置解析后对现有目标级覆盖中的 checklistExtra 和 evidenceRequests 按同一追加去重及每层独立校验规则合并。其他字段保持覆盖，不扩展目标级字段范围。

#### Scenario: OPSX 完成审计及重审

- **WHEN** 用户配置附加项和说明，OPSX 提供四项检查和专用说明
- **THEN** opsx-reviewer 与面板共享默认或替换的主清单及用户后接 OPSX 的附加项，附加项内部同文仅首次出现；说明仅用 OPSX 版本，重审不累加

#### Scenario: 通用目标证据请求

- **WHEN** 文件解析出证据请求 A、B，目标级请求为 B、C
- **THEN** 该目标实际收到 A、B、C，其他目标不受影响
