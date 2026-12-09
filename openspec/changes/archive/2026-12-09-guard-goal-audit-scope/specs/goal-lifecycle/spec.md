# Goal-X 审计反馈与范围处理

## ADDED Requirements

### Requirement: 审计逐项说明范围依据和证据

系统 SHALL 指示内置审计员逐项区分声称的范围内阻塞、非阻塞建议和待澄清边界。阻塞说明 SHALL 指明已确认的要求或本次改动造成的相关回归，并给出可核查的证据或已约定验证的缺口。任务细化、检查清单、历史反馈和建议修法 MUST NOT 被描述为扩大已确认范围的授权。

#### Scenario: 真实回归与可选重构同时出现

- **WHEN** 审计发现本次改动使原有快捷键失效，同时建议重写键盘分发模块
- **THEN** 审计提示要求分别说明回归依据和非阻塞建议，不把重写描述为必做修法

#### Scenario: 范围问题影响完成裁决

- **WHEN** 无法判断现有目标是否已经满足，且裁决取决于尚未澄清的用户意图
- **THEN** 审计指引要求内置 Auditor 返回 `disapproved` 并以 `[SCOPE_QUESTION]` 陈述具体待决问题，不自行补写要求或提前批准。若问题不影响原范围是否已经满足，则作为非阻塞建议；原要求已核验全部满足时可 `approved`。宿主按既有结构验证处理，不从标签推断或改写裁决

#### Scenario: 缺少约定验证与要求额外覆盖

- **WHEN** 目标要求真实界面验证，但审计仅找到单元测试，检查清单另提示可扩大邻近功能的测试覆盖
- **THEN** 前者可报告为原目标的验证缺口；后者不得仅因出现在清单中就成为交付要求

### Requirement: 主会话审计指引区分返工和授权

系统 SHALL 指示主会话逐项核查审计意见的范围归属与证据，仅对有依据的原范围缺口返工。拟纳入的范围外事项与需用户决定的边界 SHALL 逐项询问；用户明确同意增删或改写交付、验收或任务内容后，执行者 MUST 先按现有流程成功提交调整，再发起独立的任务变更或实施相关文件修改；已同意的任务清单可在该次调整事务内一并生效。既有事务无法表达的调整 MUST 说明限制，不得实施或降低验收。宿主 MUST NOT 将审计分类或结论当作用户授权，也不代替模型做语义裁决。

#### Scenario: 审计器误把范围外事项标成阻塞

- **WHEN** 审计将相关回归和范围外的键盘模块重写都标为阻塞
- **THEN** 主会话收到核对每项依据的指引，只修可证实的范围内回归；拟实施重写时先问用户，未获明确同意不得为该建议修改目标或文件

#### Scenario: 拒绝只有范围外或缺乏依据的意见

- **WHEN** 审计拒绝，但执行者核查后找不到在当前范围内可处理的缺口
- **THEN** 指引执行者向用户说明拒绝和分歧，不自行返工、启动重复审计或宣称完成；该等待指引优先于常规自动续跑。等待期间只解释、只读核查、询问或使用既有暂停工具；被唤起也不得把续跑信号或维持范围当成重审、修改或完成授权

#### Scenario: 原范围已修复后允许再次提交证据

- **WHEN** 主会话看到旧拒绝，但相关有效缺口已有新的修复验证，或用户同意的目标调整已成功提交并验明当前要求已满足
- **THEN** 旧拒绝保持可查但不是未修复声明。既有完成前置条件满足时，主会话可用变化后的证据重新独立请审；没有新依据且用户没有明确要求重审时不得重复提交，普通续跑不等于重审请求。用户明确要求按当前范围重审时仍走现有门禁，不构成批准

#### Scenario: 等待后用户批准一项变更

- **WHEN** 目标因等待处于暂停，用户随后明确同意其中一项范围变更
- **THEN** 指引用户通过既有 `/goal-tweak` 提交同意项，遵守暂停与预算规则，再开始实施；不得要求模型在暂停状态走仅 active 可用的入口。已有暂停或预算限制的目标不再次要求暂停或改变门禁

#### Scenario: 需要分别决定多个事项

- **WHEN** 两条拟扩范围的事项或真实歧义可分别决定
- **THEN** 逐项提问，不把任一项的同意套用到另一项；仅把已经同意的调整纳入现有目标调整流程，不要求新增逐项事务或单独弹窗

### Requirement: 审计反馈在回放中保留范围边界

系统 SHALL 在即时审计结果、后续上下文、历史或压缩恢复及下一次审计的反馈中一致标明报告不是授权。完整人读报告仍 SHALL 可查。无法明确分类的兼容旧格式 SHALL 标记为未分类意见，不得包装成必须返工；模型反馈分类 MUST NOT 改变既有结构化完成裁决与生命周期。

#### Scenario: 后续上下文重放带建议的拒绝

- **WHEN** 混合报告在后续轮次、压缩恢复或重启后重新呈现，或作为下一次审计参考
- **THEN** 仍区分审计意见与已确认范围，保留可用分类与依据，不把整份报告重新变成必须解决的事项

#### Scenario: 冷恢复保留旧内容但不沿用授权

- **WHEN** 已持久化会话含旧版泛化返工提示，或有效拒绝已落账但没有尽力记录的 `completion_requested`
- **THEN** 原持久化内容不变，新生成的规则明确旧提示与审计报告不授权返工；仍有效的拒绝以其审计结果为依据呈现，不因请求行缺失而消失

#### Scenario: 仅有拒绝反馈变化不改写已发送前缀

- **WHEN** 同一候选版本中，目标身份、已发送历史和配置均未改变，且在现有保留限额内，新的有效审计拒绝进入模型请求
- **THEN** 新反馈追加而不改写已发送的历史和稳定目标规则；工具顺序和已有的显式缓存断点锚定不变。保留的旧反馈不构成当前授权或当前裁决

#### Scenario: 历史分页和长快照不丢失范围提示

- **WHEN** 主会话读取 `get_goal(section="history")` 的任一页，或最终注入快照因长目标、任务和折叠备注超限
- **THEN** 分页在工具显示文本的正文之外标明审计文本只是参考；`details.page.content` 保持可按旧游标无损拼接。含审计反馈的快照保留范围警示与获取完整报告的既有入口，必要时先省略反馈摘录；不因截断把部分意见呈现为完整返工指令

#### Scenario: 旧 Auditor 与旧账本继续可用

- **WHEN** 自定义 Auditor 返回既有 schema-valid 格式，或读取没有分类的账本条目
- **THEN** 实时裁决遵循既有批准和拒绝规则，原报告可查，未分类的意见不是新增要求或自动返工指令

## MODIFIED Requirements

### Requirement: 改造差异与兼容性基线

系统 SHALL 将下列 `D-*` 与 `I-*` 条目作为本次改造的完整行为验收基线。`D-*` 是允许且必须实现的预期差异，`I-*` 是改造后 MUST 保持不变的行为；任何未列入 `D-*` 的可观察行为变化 MUST 视为回归，除非先更新并重新批准本规格。D-17 明确替代旧五阶段、百分比推算及终态补勾要求，并允许统一增加任务级 ID/逐项上报说明；其他要求中“输入不变”的表述不禁止这项统一协议变化，但原有审计要求、证据和信任边界 MUST 保持。D-18 允许统一新增审计范围与逐项说明的提示，以及调整模型可见的结果和回放指引；不改变输入证据、协议与裁决条件。I-01、I-06 校准到现有完成入口的状态语义：其余审计要求中的「保持 active」描述原状态为 active 的常见场景，不要求将已暂停或预算受限的目标激活。审计终态不等于主会话随后显式暂停。

**预期差异：**

| ID   | 改造前                                                                                                  | 改造后（预期差异）                                                                                                                                                                                                                                                                                   | 验证重点                                                                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D-01 | 审计在父 Pi 进程内由独立内存 `AgentSession` 执行                                                        | 审计由 `pi-subagents` 管理的 fresh-context 前台子 Pi 进程执行                                                                                                                                                                                                                                        | 证明请求经过 structured delegation，且父会话历史未复制到 child conversation                                                                                                             |
| D-02 | 审计不依赖 `pi-subagents` extension                                                                     | 启用审计要求兼容的 `pi-subagents` extension 已加载                                                                                                                                                                                                                                                   | 缺失或版本不兼容时快速 fail closed，目标保持原状态且未完成，且无 embedded fallback                                                                                                      |
| D-03 | 审计使用独立内存 settings，retry 固定采用 Pi 默认值并忽略用户主会话设置                                 | 审计子进程读取正常的全局及受信任项目 Pi settings                                                                                                                                                                                                                                                     | 自定义 retry 次数、退避、provider timeout 与 transport 在审计中生效                                                                                                                     |
| D-04 | 资源能力由 `auditorProjectResources` 布尔开关粗粒度控制                                                 | 资源能力由 auditor agent 的 `extensions`、`subagentOnlyExtensions`、`skills` 与继承选项控制                                                                                                                                                                                                          | 默认保持隔离，显式配置的扩展/skill 可用，废弃设置只产生迁移提示                                                                                                                         |
| D-05 | 工具集合硬编码为 `read`、`grep`、`find`、`ls`、`bash` 和内部进度工具                                    | 普通工具由 auditor agent 的严格 allowlist 决定；审计进度与结构化输出工具作为 package-required 内部能力提供                                                                                                                                                                                           | 默认普通工具能力等价；用户可收紧或增加普通/extension tool，但不能因 override 丢失 dashboard 与 verdict 所需的内部协议工具                                                               |
| D-06 | 固定工具白名单无法向审计模型提供 MCP 工具                                                               | 用户可用 `mcp:<server>` 或 `mcp:<server>/<tool>` 精确选择 MCP direct tools                                                                                                                                                                                                                           | 只暴露解析出的 MCP 工具，不隐式授权其他 MCP 服务或普通工具                                                                                                                              |
| D-07 | 审计通过普通文本中的 `<approved/>` / `<disapproved/>` 标记表达裁决                                      | 审计通过 schema-validated `{verdict, report, findings}` 结构化结果表达裁决                                                                                                                                                                                                                           | 文本伪批准、缺失字段和 schema-invalid 结果均不能完成目标                                                                                                                                |
| D-08 | `pi-goal-x` 自动打开 live transcript overlay，并通过 `/goal-audit` 在当前 session 内重开最近 transcript | 删除 goal-owned transcript overlay、`/goal-audit`、内存 transcript 状态及其专用依赖；详细 review 过程统一在 `pi-subagents` Fleet/transcript 视图查看                                                                                                                                                 | 命令和 overlay 不再存在，审计不会自动弹窗；Fleet 可查看 child 原生消息、thinking、工具活动/results 和 retry；动态清单 dashboard/result card 按 `I-17`/`I-18` 保持                       |
| D-09 | 审计复用父会话 `modelRuntime`，包括 runtime-only API key 和动态 provider                                | 子 Pi 使用磁盘认证、环境变量及自身加载的 provider extensions                                                                                                                                                                                                                                         | 存储认证与环境认证可用；runtime-only 父进程覆盖不会被误称为已继承                                                                                                                       |
| D-10 | Esc 通过父进程 `AbortController` 直接中止嵌套 session                                                   | Esc 驻停同一 delegation；用户选择继续时恢复该审计，选择无审计完成时精确取消该 attempt                                                                                                                                                                                                                | 继续使用同一审计员与旁路；绕过仅取消对应 request/owner/node，不影响其他子代理                                                                                                           |
| D-11 | 工具、扩展和模型初始化问题通常汇总为嵌套审计错误                                                        | 子代理 preflight 提供缺失 agent/tool/provider、timeout、budget 等分类错误；对运行时注册 agent 做运行时感知回退（磁盘视图 `missing_agent` 时以 `discoverAgentsWithRuntime` 合并视图解析并校验协议工具），只有真正解析不到才 fail closed，裸 `pi -e` 会话中运行时注册的默认 auditor 正常通过 preflight | 所有非成功状态都 fail closed 且返回可操作诊断；运行时注册的默认 auditor 不再报 `Unknown agent: goal-auditor`                                                                            |
| D-12 | 审计角色和 system prompt 固定在 `pi-goal-x` 代码中，仅 provider/model/thinking 可配置                   | 默认 `goal-auditor` 由 `pi-goal-x` 在 `session_start` 通过 pi-subagents 运行时注册契约注册（定义由代码持有）；用户通过嵌套 `auditor.*` 定义层合并定制，或以 `auditor.agent` 选择完全自定义的 agent                                                                                                   | 默认 agent 无需包内 markdown 即可发现；定义层合并规则生效；既有 provider/model/thinking override 仍可覆盖请求                                                                           |
| D-13 | 用户必须通过 `pi-subagents` 管理工具或手工创建文件才能复制并定制默认 auditor agent                      | 内容定制统一走嵌套 `auditor.*` 设置（提示注入层与定义层）；`/goal-subagent-eject` 命令移除；此前 eject 出的 user/project `goal-auditor.md` 继续以配置 agent 身份生效                                                                                                                                 | 配置注入的各块按固定顺序渲染并转义；`/goal-subagent-eject` 不再注册；存在同名配置 agent 时运行时注册被跳过且审计使用该 agent                                                            |
| D-14 | 提示注入与定义定制能力不存在，审计任务 prompt 完全固定                                                  | 新增提示注入层：`checklist`（整体替换默认清单）、`checklistExtra`、`evidenceRequests`、`strictness`（strict/lenient 注入对应姿态文本）、`instructions`（`<operator_instructions>` 块）、`reportFormat`（报告格式要求），按固定顺序渲染在审计清单之后                                                 | 全部转义后注入；未设置任一字段时无设置与解析后未设置的任务 prompt 字节一致；允许 D-17 统一增加 ID 和逐项进度说明；清单替换后协议尾两行（进度上报与 structured_output 裁决约定）仍然保留 |

| D-15 | 审计监督问题唤醒主模型并可能使审计员 detach、原 audit 提前失败 | 当前精确 audit 的监督问题由隔离只读旁路答复，完成工具保持阻塞，审计员不 detach，真正终态与协调记录在原工具结果中一次性返回 | 主模型回合数为零、detach 为零、同一 child、唯一终态、无效/未解决答复 fail closed、记录与独立 usage 回流，最终真实 Pi/TUI + tmux + 真实 provider E2E |
| D-16 | 原 fork 对审计台账写入采用尽力记录，失败不阻止完成 | 采用上游 fail-closed：审计开始、跳过或结果记录无法写入时目标保持未完成；请求与用量记录仍尽力写入 | 分别注入开始、跳过、结果和请求写入失败，验证持久化错误与目标状态 |

| D-17 | 固定五阶段、百分比推算及终态自动补勾 | 改为实际生效清单快照与逐项状态；紧凑汇总、展开完整清单；检查项状态不新增完成门槛，未上报项不补勾；旧进度仍可显示但不驱动条目 | 清单一致性、状态及 ID 校验、attempt 隔离、空/长清单、旧 auditor、挂起/继续、verdict 独立 |

| D-18 | 审计自由文本及泛化返工指令可能混淆实施范围 | 内置 Auditor 逐项给出范围依据；主会话逐项核对，只处理原范围缺口，扩范围先询问并按既有流程调整目标；即时反馈及回放不得将报告包装成返工授权 | `guard-goal-audit-scope` 的审计提示与兼容格式测试、历史分页与超限快照和冷重启回归、真实主会话逐项同意与调整顺序、真实 Auditor 分类及证据验证；保留 D-07 和 I-05/I-06 |

**必须保持不变：**

| ID   | 改造前必须保留的功能/行为                                                                                                 | 改造后保证                                                                                                                             | 验证重点                                                                                                 |
| ---- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| I-01 | `active`、`paused`、`budget_limited` 是既有完成入口允许的状态；只有通过生命周期、运行归属和任务完成等原有 gate 才启动审计 | SHALL 保持既有前置 gate 与错误结果；`blocked` 和 `complete` 不准入                                                                     | 覆盖三种可准入状态与前置条件失败，未满足 gate 不派发审计                                                 |
| I-02 | 全局 auditor disabled 和兼容的 per-goal `skipAuditor` 会跳过审计并记录原因                                                | SHALL 保持两条 audit-skipped 完成路径及 ledger 原因                                                                                    | 两种禁用来源都不启动 child，且仍可完成目标                                                               |
| I-03 | 审计输入包含目标、任务树、验证契约、详细摘要、近期 ledger evidence；`completion_summary` 仅是 untrusted claim             | SHALL 传递同等语义的显式输入，且 MUST NOT 把执行者声明当作证据                                                                         | task payload 内容与 trust 标记可断言                                                                     |
| I-04 | 审计不读取或写入父会话历史，默认不继承项目 context、skills 或扩展                                                         | 默认 auditor agent SHALL 保持独立上下文与资源隔离                                                                                      | fresh context 且默认 agent inheritance 均关闭                                                            |
| I-05 | 只有审计明确批准才能进入正常完成事务                                                                                      | 只有 schema-valid `approved` SHALL 完成目标                                                                                            | approved report 被记录并进入同一 commit path                                                             |
| I-06 | 审计拒绝或运行错误保持目标未完成，保留原状态，并把反馈返回执行者                                                          | SHALL 保持该事务结果与可重试行为；执行者后续经既有工具发起暂停是另一事务                                                               | 分别断言 `active`、`paused`、`budget_limited` 在拒绝或错误结束时未变更状态、未完成或归档；另验证显式暂停 |
| I-07 | ledger 记录完成请求、审计开始与唯一终态                                                                                   | SHALL 保持审计事件顺序、verdict 语义和单一终态；关键记录写入失败按 D-16 阻止完成，完成请求尽力记录                                     | approved、disapproved、error、skip 和写入失败各分支均断言 ledger                                         |
| I-08 | completion focus token、stale-operation 检查、单一完成事务、stop marker 和 deferred archival 防止并发错误完成             | SHALL 保持事务边界，不允许 child 直接修改 goal 或 ledger                                                                               | stale focus 不提交；成功仍由原完成事务写入和延迟归档                                                     |
| I-09 | Esc 后用户可选择无审计完成或继续处理审计                                                                                  | SHALL 保留无审计完成与继续同一审计两个选择；取消本身不批准目标                                                                         | 只有明确 bypass 才完成；继续审计复用原 child 与 attempt                                                  |
| I-10 | 临时错误重试耗尽、明确拒绝或审计错误后不会自动重新发起整个 review                                                         | SHALL 仍要求后续重新调用 `update_goal({status:"complete"})`                                                                            | 单次请求只产生一个 logical audit attempt，失败后可手动重试                                               |
| I-11 | `pi-goal-x` 的 provider/model/thinkingLevel 设置可选择审计模型与 thinking                                                 | SHALL 映射为 delegation request override                                                                                               | 有配置时精确覆盖，无配置时使用 agent/default model                                                       |
| I-12 | 用户能看到审计开始、运行进度、批准/拒绝/错误结果和 auditor label                                                          | SHALL 保持这些状态可观察，允许文案和 transcript 来源按 `D-08` 变化                                                                     | UI/model events 覆盖 started、running、approved、rejected、error                                         |
| I-13 | 默认不会向审计模型暴露 `edit`、`write`、goal/task 管理工具；`bash` 仍不是强制只读沙箱                                     | SHALL 保持默认普通工具安全边界且继续如实说明 `bash` 风险                                                                               | 默认 registry 断言禁用 mutation/control tools，文档不宣称沙箱                                            |
| I-14 | progress/transcript observer 异常不会改变审计控制流或 verdict                                                             | SHALL 保持展示层故障隔离                                                                                                               | 注入 observer 异常后审计结果不变且监听器被清理                                                           |
| I-15 | 审计批准报告进入完成输出；拒绝报告成为后续执行者可见反馈                                                                  | SHALL 保持 report 的用户可见性和后续工作输入语义                                                                                       | completion report 与 rejection message 均包含结构化 report/findings                                      |
| I-16 | 中止或结束后不会留下当前审计的 AbortSignal listener、动画 timer 或可继续发事件的 session 订阅                             | SHALL 对 delegation listeners、timeout 和取消关联资源提供同等清理保证                                                                  | success、reject、error、timeout、cancel 均验证资源清理                                                   |
| I-17 | 固定五阶段与百分比推算状态                                                                                                | SHALL 按 D-17 改为实际生效清单、逐项上报状态与紧凑汇总/展开明细；保留 auditor identity、elapsed time 和工具诊断                        | 默认/替换/附加清单、逐项状态、长列表滚动、终态不补勾与 verdict 分离                                      |
| I-18 | 审计结束后短暂显示 `APPROVED`、`CHANGES REQUIRED` 或 `ERROR` result card，随后恢复正常 goal dashboard；拒绝不会关闭目标   | SHALL 保持三类 result card、findings 摘要、约 6 秒恢复和目标状态语义                                                                   | approved/disapproved/error 卡片与 timer 清理后正常 dashboard 均通过测试                                  |
| I-19 | 未配置提示注入字段时的审计任务 prompt                                                                                     | SHALL 保持无设置与解析后未设置两种输入逐字节相等；D-17 和 D-18 允许统一增加清单 ID、逐项上报及范围说明，不要求与改造前 prompt 字节相等 | 比较两种未设置输入，核验审计要求和信任边界未变                                                           |
| I-20 | 进度上报与结构化裁决协议尾                                                                                                | SHALL 在任何清单替换或注入组合下保留进度工具与 structured_output 裁决约定；进度支持逐项状态及旧 label/percentage                       | 空清单、清单替换、工具剔除、旧协议兼容与 preflight                                                       |
| I-21 | 此前 `/goal-subagent-eject` 产出的 user/project 作用域 `goal-auditor.md`                                                  | SHALL 继续被发现并生效；运行时注册在检测到同名配置 agent 时 MUST 跳过且不产生告警副作用                                                | 存在 user/project 同名 md 时注册跳过、审计解析到该 agent                                                 |

#### Scenario: 实现全部预期差异

- **WHEN** 候选实现按兼容性基线执行自动化与必要的人工验证
- **THEN** 每个 `D-*` 条目都表现为表中定义的改造后行为，且不存在 embedded auditor 执行路径

#### Scenario: 保持全部兼容行为

- **WHEN** 候选实现执行 approved、disapproved、error、skip、cancel、stale-focus 和 retry-exhausted 基线用例
- **THEN** 每个 `I-*` 条目都保持表中定义的结果、状态、事件和可观察反馈

#### Scenario: 检测未声明的行为变化

- **WHEN** 验证发现改造后的可观察行为与改造前不同且该差异没有对应 `D-*` 条目
- **THEN** 验证 MUST 失败，并在继续实现前更新和重新评审本规格或修复该回归
