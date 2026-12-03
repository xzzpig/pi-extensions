# 5.2 实机验收索引（精简版）

本索引只使用精简版 `e2e.md` 及批准后的退出边界。历史 43 项、另一变更的专用 runner observer 和单独子场景的失败录制均不计为本轮通过。SDK／确定性验证是补充，不替代下列 Pi 1.5.2 录制。详细交互、实际加载入口、机器断言和失败尝试见 [实施记录](../../implementation-slim.md)。

| 场景 | 已复核的行为及主要证据                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1   | [五项命令、Tab 和只读 status](e1-machine.json)，无模型／CLI 增量或目标。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| E2   | [独立项目关闭沙箱拒绝 plan](e2-no-sandbox-independent-machine.json)、[独立项目关闭文件系统隔离](e2-fs-disabled-independent-machine.json)、[独立项目已有审查但无隔离仍拒绝 agent](e2-approved-off-independent-machine.json)；[限时默认 planner → direct](e2-planner-fast-machine.json)、[独立项目同名 planner 用户策略](e2-named-planner-independent-machine.json)、[竞争入口拒绝、取消恢复](e2-e5-agent-boundaries-independent-machine.json)。[会话切换](e2-exit-boundaries-machine.json)确认活进程恢复；[退出后冷开，不继承旧角色与策略](e2-cold-noninheritance-artifact-recheck.json)（与 E6 活跃目标冷开是同一排列）。旧退出诊断按原样保留，不把退出码当作已恢复的证明。                                                                                                                                   |
| E3   | [空闲 plan](e3-idle-plan-independent-machine.json)、[空闲 agent 实现](e3-idle-agent-independent-machine.json)分别核对真实 provider 边界；[忙碌时只入队一条，重复请求不启动](e3-busy-agent-independent-machine.json)，故障的真实 provider 零请求见 E2。按需 CLI 与 `turn_end` 无自动阶段接线分别见 E9 和 `plan-command.test.ts`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| E4   | [限时重审与真实选择器竞态](e4-rereview-timed-machine.json)、[同会话连续两次 ITERATE 后继续独立送审](e4-repeat-review-timed-machine.json)、[工件未齐时的原生 advisory](e4-mid-gap-machine.json)、[空骨架生成规划](e4-empty-plan-generation-machine.json)；[无默认选择](e4-mode-picker-machine.json)、[跨项目拒绝](e4-foreign-review-machine.json)、[同项目跨会话复用](e4-e5-agent-handoff-independent-machine.json)。未审、过期或非 OKAY 不放行；不用旧账本、不写历史 `reviews.md`。无 UI／取消／未选的补充回归为 `implementation-admission.test.ts`。                                                                                                                                                                                                                                                         |
| E5   | [实际 OS 允许／拒绝和恢复](e2-e5-agent-boundaries-independent-machine.json)、[独立项目同名 agent 策略](e5-named-agent-independent-machine.json)；[原生 worker 交付及原生任务工具](e4-e5-agent-handoff-independent-machine.json)、[独立项目的在途部分输出停止](e5-partial-new-machine.json)。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| E6   | [原会话显式恢复](e6-original-independent-machine.json)、[独立项目原生跨会话确认](e6-cross-native-independent-machine.json)、[独立项目隔离不可用的双入口拒绝](e6-policy-independent-machine.json)、[独立实机跨会话接管、原会话运行继续](e6-takeover-independent-machine.json)、[独立项目活跃目标冷开拒绝自动续跑](e6-active-cold-independent-machine.json)、[普通目标原生恢复](e6-ordinary-independent-machine.json)。                                                                                                                                                                                                                                                                                                                                                                                         |
| E8   | 同一版本的 [direct](e8-direct-dual-audit-rerecord-machine.json) 原生内容拒绝、修正后同目标重新独立通过；[agent 独立项目限时双审计新录像](e8-agent-isolated-dual-audit-machine.json)通过；[旧 agent 录像](e8-agent-content-rereview-machine.json)按当时时限保留为 FAIL；原生执行窗口排除未改的旧脏文件。[限时普通目标原生审计](e8-ordinary-fast-machine.json)；[应用直接显示自查提醒](e8-app-delivery-self-check-machine.json)，无追问、无额外模型请求。                                                                                                                                                                                                                                                                                                                                                       |
| E9   | [真实 CLI 超时、重试、补全／status 不等待，原始四字段匹配](e9-slow-query-machine.json)；[技能发现失败重试、等长篡改拒绝](e9-skills-retry-machine.json)。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| E10  | [独立项目多选只停止 A](e10-selective-new-machine.json)、[回滚只停止当前会话，另一会话运行自然完成](e10-other-session-machine.json)、[独立项目重试／跳过](e10-retry-skip-new-machine.json)、[独立项目停止失败后中止](e10-stop-abort-new-machine.json)；[独立项目备份失败不写](e10-backup-refusal-independent-machine.json)、[独立项目缺基线拒绝](e10-no-base-machine.json)、[同一目标缺基线拒绝 → 恢复取基线 → 备份回滚](e10-no-base-then-rollback-machine.json)、[批量停止，未确认关闭时不写，确认后备份回滚（同次独立录像）](e10-batch-good-machine.json)、[独立项目部分写失败保留目标](e10-partial-new-machine.json)、E8 的独立通过后清理与仅提示归档。[新运行出现后拒绝回滚、明确放弃并保留文件归档](e10-late-work-independent-machine.json)。备份后范围变化及再次检查另见 4.4 确定性 SDK／原生 Git 回归。 |

[录制与门禁原件哈希](artifact-recheck.json)是本机可复核的索引。脱敏摘要保存在仓库；不提交录制、完整会话或凭据。类型、全套回归、fork 审计及打包记录与实机测试分列于 [5.1 门禁日志](integration-gates.json)。OpenSpec 清单完成不等于独立目标审计通过。

收尾复核：36 份索引中的 59 个原件引用全部匹配 SHA-256，其中 41 份为有终端输出的 asciicast v2（含明确标注的历史观察或前置录制，不将它们当成通过）。最终宿主检查只余原有 `host` tmux；本批夹具目录无凭据文件，无以夹具为工作目录的活动 Pi／Node／录制器进程。较早失败的 `run-OwL7pg` 残留 Pi 进程只在核实完整父子链和没有子运行后终止，不计为有效录制。核验日志在 `/tmp/opsx-slim-final-docs.kRe5pH/`。未终态历史记录不补造关闭证明。

复审整改后的新增原件见 [实机失败路径复验](audit-remediation-live-machine.json)：跨会话未恢复时拒绝原生完成、冷开损坏绑定时调度提出但无实际续跑、保留操作者新策略且先清自有角色再归档。两份独立录制及回放退出均为 0。旧索引的 59 个原件计数仅对应原批次；新增原件的哈希单列，不把未聚焦的冷开尝试计作通过。当前整改的两段 typecheck、普通 1081 项、宿主 107 项、fork 审计及 46 项打包清单的复核入口见 [实施记录](../../implementation-slim.md#复审整改无内存绑定的原生完成自动续跑与取消顺序)。

再复审新增 [E4 从 CLI 空骨架起草和独立审查](e4-empty-plan-generation-machine.json) 与 [E10 原生 `/goal-clear` 保留新操作者策略](e10-native-clear-machine.json)。两份新录像及回放退出均为 0；[E10 回滚准备中启动真实新运行，明确放弃后只归档](e10-late-work-abandon-rollback-machine.json) 也独立通过，未发停止请求、未写备份且业务字节不变。

租约与归属复审补充：[同名 profile 重应用后的原生清除](e10-same-profile-machine.json)、[双绑定目标下两条取消入口都在工作区动作前拒绝](e10-foreign-clear-machine.json)与[本轮最终门禁](ownership-reaudit-gates.json)。新增原件各有独立 SHA-256，本节不沿用早期 Goal-X 任务完成时点作为验证证明。

本轮复审：[E2 仅更换角色后的活进程会话切换](e2-role-only-session-switch-machine.json)补齐角色与策略所有权分别变化的对照。E8 direct 的历史拒绝→修复→通过录制至少耗时 228.921 秒，按现行 180 秒整案时限标为 FAIL，不计为合格的 E8 direct 时限证据；待独立重录。

[E8 direct 限时重录](e8-direct-timed-timeout-machine.json)在 180 秒内得到真实首次拒绝并已修复发起重审，但时限内未得到第二裁决，单独记作失败；不替代合格整案。

E8 direct 的当前通过证据是 [同一目标双审计重录](e8-direct-dual-audit-rerecord-machine.json)：单调计时 145.362 秒，真实检查失败／修复成功，独立内容拒绝／原生重审通过且目标原生完成。旧录像与 180 秒超时重录仍为失败记录；不拼接取得通过。当前窗口的录制、审计运行、会话、账本和计时日志各自有哈希索引。

最新补证：[E4 工件未齐的真实原生 gap 建议](e4-mid-gap-machine.json)在缺 design/spec/tasks 时成功写下带来源的 advisory，冷开仍可读取；补齐且 CLI strict 通过之后，仍无独立 OKAY、无实现派发或目标。整案 54.540 秒，两份各自独立回放通过。[E8 agent 的 157.341 秒录制](e8-agent-dual-audit-rerecord-machine.json)行为与时序有效，但共用 direct 的项目，已排除；以独立项目重录替代。

最新复审核对：旧的交付后自查和 E4 组合重审录制超过 180 秒；上一轮 E8 agent 计时本身有效，但与 direct 共用项目。三份记录分别保留为不合格证据，不用于复勾 5.2。

补录：[agent 独立项目重录](e8-agent-isolated-dual-audit-machine.json)在自己的 Git 项目中获得同一规格版本的独立 OKAY、绑定独立目标和会话；两次原生独立审计分别用时 34.123／99.454 秒，整案 142.632 秒。新 [E4 和 E8 自查失败记录](timed-rerecord-failures.json)保留原件与实际时间，其中自查只认助手交付提醒，不以审计文本替代。随后以两份新鲜录制补齐，见下段。

本轮最终补证：[E4](e4-rereview-timed-machine.json)从启动 plan 到有效 direct 绑定不足 99 秒，实际 REJECT 拒绝实现，修订后实际 OKAY，选择期间改变设计仍拒绝，仅勾选进度后按同一有效版本绑定；工件未齐的 gap 继续用独立的 54.540 秒场景。[E8 自查](e8-delivery-self-check-timed-machine.json)从显式实现到父会话主代理实际提醒不足 144 秒，只有一次独立原生审计，由原生批准后完成且未执行自查；未使用 360 秒例外。恢复检查了 [最新验收与失败记录的原件](final-timed-artifact-recheck.json)，并以两个实际本地绑定的 `projectRoot` 确认 direct／agent 双审计物理项目、会话、目标分别独立。

最近独立审计：认可独立项目的两个双审计排列。5.2 已重开：默认 planner → direct 和普通目标审计的旧录像分别用时 340.789 秒和至少 186.813 秒；交付提醒必须随正常交付发出，不能在完成后追问；当时独立审计把脚本按键排除；操作者随后澄清，仅排除模拟 Pi 或绕过界面的测试，不排除通过 tmux 驱动真实选择器。

本轮补录：默认 planner 的真实越界 Bash 被内核拒绝，独立审查后 direct 恢复操作者实际策略并可真实写入，整案 103.032 秒；普通未绑定目标使用 `goal-auditor` 原生审计，完成用时 61.405 秒，无 OPSX 绑定、角色或策略变化。两项旧超时录像仍留档、不计通过。新的[无追问自查试次](e8-automatic-delivery-timeout-machine.json)原生完成，但 180 秒内未出现主代理交付摘要，没有再发提示词，不计通过。E4 启动、原生裁决、真实选择器及拒绝均有记录，按澄清复核合格。

用户确认改为应用提示后，[E8 新实机录像](e8-app-delivery-self-check-machine.json)在 71.701 秒内完成原生审计、清理及直接显示提示：无后续用户消息、助手消息或 provider 请求；独立回放与机器断言均通过。旧的 180 秒失败或追问录像只保留为反例。原件重核同时包含 E2 限时策略切换、E4 实际 TUI 选择、普通目标限时原生审计及[提醒变更后的全套门禁](app-self-check-gates.json)。

最新独立审计接受 E8 应用直显、独立双审计、E2／E4 和普通目标补录；5.2 因 E5／E10 项目隔离及回滚组合缺口重新打开。旧 E10 缺基线→回滚组合从首次确认到归档至少 276.870 秒，保留为失败；与 E5 部分输出停止、E10 选择性停止和部分回滚均共用项目，不能计作独立场景。正向回滚必须在真实本会话运行仍活跃时进入确认，经选择批量停止并观察原生终态后，才验证完整备份与实际回滚。

E10 首次批量停止后[未取得可信终态](e10-batch-close-unconfirmed-machine.json)，安全阻断；再次重录取得终态但未完成备份回滚。选择性停止独立试次已产生归档文件，但未在归档时取得未选运行继续的完整证据；[两次限时失败](e10-isolated-retry-failures.json)均不计合格。5.2 仍然未完成。

以宿主正常 Esc 结束预备模型回合，不替换通知系统，再从真实选择器驱动补录。[批量停止回滚](e10-batch-good-machine.json)在 6.879 秒完成；运行中确认批量停止，初次终态不明不写；原生 `processTerminal=observed` 后选择重查，观察备份和实际恢复，Git HEAD／索引不变。[仅选 A](e10-selective-new-machine.json)在 71.787 秒确认 A 原生停止，目标已归档时 B 仍在运行，B 后来自然关闭；无回滚备份。两份录制各有独立项目、原生会话、实际界面回放和机器断言。

操作者确认：**每个独立排列使用新项目**。同一排列内部要求连续的步骤（例如恢复同一目标、停止后复核再回滚）仍使用该排列自己的项目。对全部引用按原始会话头做了[跨录像项目根排查](project-root-overlap-recheck.json)。命中多个记录的项目须逐项区分辅助原件、同一连续排列和独立排列；在判定或独立重录前，不以这些历史记录作为 5.2 通过依据。本轮五个独立 E5/E10 项目互不重叠。

停止失败分支也已换成各自独立的项目：[重试／跳过](e10-retry-skip-new-machine.json)在 75.238 秒内确认重试项停止、跳过项在目标归档时仍运行并随后自然结束；[中止](e10-stop-abort-new-machine.json)在 65.121 秒内确认目标保留、未归档，原生运行自然结束。两次都经真实终端操作，工作区未回滚，录制独立回放通过。旧版同项目录像保留为历史资料，不计作这两项通过。

以下历史尝试不计合格：三个独立尝试分别因[等待错误的通知](e10-continuous-timeout-machine.json)、[第二次原生确认未出现](e10-continuous-second-timeout-machine.json)、[续行中的任务列表确认未处理](e10-continuous-third-timeout-machine.json)到达 180 秒上限，均停止。缺基线单独拒绝与有在途运行时批量停止后回滚是已通过的两个独立排列，不拼接为同一组合。

[旧实机证据隔离核对](isolation-review.md)区分了仅历史原件、超时反例与主表中仍用到的共享项目引用。表中的行为观察不代表这些共享项目都通过了隔离验收。

连续组合现已有[独立同目标实机重录](e10-no-base-then-rollback-machine.json)，从首次请求清除前到回滚归档确认共 3.886 秒。首轮因无基线拒绝，保留绑定目标及文件；显式恢复后观察 Goal-X 原生基线落盘，以真实终端 Escape 暂停模型回合；同一目标重新进原生确认，完整备份受测改动，再回滚归档。Git HEAD、索引及无关文件不变。第四次试次中模型[恢复后提前完成目标](e10-continuous-fourth-timeout-machine.json)，未走回滚，保留为 FAIL。新录像不沿用 276.870 秒旧组合或拼接其他排列。其他共享项目的独立排列仍按照隔离核对逐项整理。

E2 两个隔离关闭入口用各自的新 Git 项目重录：`--no-sandbox` 与 `filesystem.disabled=true` 均在 provider 请求前拒绝。运行时 provider 钩子计数为零，规范会话中的终止消息为 aborted 且零 token，无 OPSX 角色或模式提交、无目标，业务文件校验不变。两份录制及独立回放正常退出，旧共享项目记录不再用作这两个入口的合格证据。E10 新运行竞态独立录制仅取得项目本地 OKAY；交互期间宿主 tmux server 消失，没有完整录制退出或取消行为，不计通过，临时凭据已移除。

宿主 tmux 恢复后，E10 用新项目补录了[回滚准备期间出现新运行](e10-late-work-independent-machine.json)。两条基线 peer 原生运行在确认前确实并存；仍尝试确认旧列表时被拒，没有备份、停止请求或工作树写入。明确选择保留文件后才归档同一目标，两条运行自然结束并取得关闭证明，整案 74.204 秒。先前宿主断开的录像不计通过。

E6 两项共享项目旧录像已由新 Git 项目替代：[原会话冷开和显式恢复](e6-original-independent-machine.json)保持原目标，恢复前无新助手消息或检查点，首个 agent_start 已核实 opsx-agent 文件策略；随后真实 Escape 暂停验证回合。[普通目标原生恢复对照](e6-ordinary-independent-machine.json)观察到原生恢复及模型回复，没有 OPSX 绑定、角色或策略切换。第二会话接管、在途运行和失效策略排列另核对，不把本轮证据替代那些排列。

E6 策略拒绝在独立 Git 项目内补录：真实 agent 入口先创建绑定目标并暂停，冷开关闭沙箱后依次用 OPSX 命令与原生恢复询问，均因无法核实文件隔离而拒绝。同一目标保持暂停，原生目标账本逐字节不变，未产生续行检查点或模型回合；双录像回放及机器断言通过。

E6 活跃目标冷开已独立补录（整案 71.327 秒）。目标在重启前由原生 Goal-X 持久化为 active／autoContinue／ready（额度未用）；准备期的临时延迟监听器没有加载到冷开进程。冷开收到原生调度邀约，但显式恢复前无 provider 调用、检查点或 OPSX 租约。恢复同一目标后，按序取得有效隔离、记录检查点并发出首个 provider 请求。终端 Escape 随后暂停，业务文件未改，双录像及机器断言通过。

E6 并发接管独立重录 62.765 秒：同一个新 Git 项目内两个不同 Pi 会话，目标和项目本地绑定均不变；目的会话恢复前后，源会话 worker 均为 running。目的会话先取得有效策略，再原生续行；源 worker 未收到停止请求，自然结束并取得关闭证明，完成消息只落到源会话。首轮因源会话在目的会话聚焦后更新原生目标版本而[正确拒绝陈旧操作](e6-takeover-conflict-machine.json)，该次不计合格；独立重录把源准备步骤放在目的聚焦之前，不改策略或门控。

E6 原生确认正向排列已在独立项目补录（整案 5.593 秒）：先在另一会话聚焦同一绑定目标，临时将旧会话文件移出发现路径，再从真实 `/resume` 选择器打开目的会话并确认一次原生恢复。目的会话先确认有效的 agent 策略，之后才写检查点并发出首个 provider 请求。旧会话原字节恢复，目标与绑定未重建，业务文件未改，录制及机器断言通过。

E3 三个排列以独立 Git 项目补录。空闲 plan（1.285 秒）在首次请求时确认 planner 策略确已生效并且只收到一个启动输入，随后用真实 Escape 结束；该排列不证明规格审查通过。空闲 agent 实现（2.798 秒）仅一次启动回合并建立一个目标绑定；忙碌 agent 实现（41.869 秒）在真实 `sleep 32` 执行中提交请求，先观察排队，重复请求明确被拒，Bash 结果先于唯一实现输入，首个实现 provider 请求已使用有效 agent 策略。三份录制独立回放、机器断言及凭据清理均通过；[两次未完成的空闲 plan 尝试](e3-idle-plan-failed-attempts.json)不计通过。

E10 连续回滚原件复核：原始录制、会话、时间线、目标账本和备份哈希仍一致。早期记录引用的 `/tmp` 通用断言脚本后来被其他排列更新，哈希已不同。保留原收据不改写，并以当前断言对原数据重新执行，生成[单列的复核收据](e10-continuous-artifact-recheck.json)；除断言脚本引用外，其余字段与原收据一致。这是对 3.886 秒独立录制的复核，不是新录制，也未追认旧超时组合。

E2 退出后冷开复用 E6 活跃绑定目标的同一独立录制。原始快照确认重开时生效策略与操作者基线一致、旧角色已清理；直到显式恢复、隔离获确认才发出首个 provider 请求。该记录不声称旧进程退出前已恢复策略。另列 [E2/E5 四次未完成的独立试次](e2-e5-agent-boundaries-independent-attempts.json)：已观察到真实五处路径拒绝、两处允许和原生归档实物，但未在同次限时排列中核实取消后的实际写入，不把片段拼接为通过。

E2/E5 权限矩阵、竞争入口与取消恢复的同次独立项目重录通过（单调计时 80.819 秒）。真实独立 OKAY 后绑定 agent 目标；竞争 plan 被拒；主会话 Bash 实际只在 openspec 内写入两处探针，五处越界写被内核拒绝且未落盘。使用真实界面保留文件取消，角色先清除、同一目标以原生归档文件确认、没有备份回滚；操作者策略逐字段恢复（不要求相同代际），随后同一会话新的原生 Bash 可在源码目录写入独立恢复探针。业务文件未变；此前四次不合格试次仍单列。

同名 planner／agent 配置各用独立项目试测。真实 Bash 与实际策略快照、模式正文一致：自定义允许路径成功，显式文件拒写为 `Permission denied`，仅被插件提名但未被操作者策略允许的目录为 `Read-only file system`。首轮驱动误把两种拒写文案视为相同；复跑虽验证实际边界，`status` 输入仍停留在编辑器，且 planner 录制未正常退出。[四次试次单列](e2-e5-named-profile-independent-attempts.json)，不标为整个同名策略排列通过。

同名策略重录通过：[planner](e2-named-planner-independent-machine.json) 9.171 秒、[agent](e5-named-agent-independent-machine.json) 91.241 秒，分别使用独立 Git 根和 Pi 会话。实际 Bash 验证操作者同名配置覆盖插件提名、显式文件拒绝优先，模式正文逐字对应有效策略；两次 `status` 均实际显示变更及裁决、不重复打印权限、不发起模型请求。两份录制、回放和机器断言通过；先前未执行 status 的试次原样保留。

E2 已有独立 OKAY、随后关闭实际隔离拒绝 agent 的排列已在独立项目重录。先由真实原生只读审查写入 OKAY，再在同一项目的另一 Pi 会话使用 `--no-sandbox` 启动并显式请求 agent：原裁决字节不变，明确中止、零 provider 请求、零模式提交、无角色取得和目标绑定。全案 66.949 秒，两个会话各自录制及回放通过；不把此负向场景当作 E4／E5 原生交接的正向补录。

E4/E5 跨会话复用与原生 worker 交接的独立项目重录通过（单调计时 92.778 秒）。源会话真实原生 OKAY 后退出，原会话文件在第二会话实施期间移出；第二区独立 Pi 会话在相同项目内用原裁决绑定新 agent 目标，不重新审查。首次实现 provider 已核实隔离。确认原生任务列表并显式恢复后，worker 实际写入 `src/a.ts`、运行检查，以原生结果返回；主会话随后读取文件、核对 diff、实际复验后只用 `update_goal_task` 完成 1.1。原裁决与源会话字节不变，未使用旧报告工具，未提出整目标完成（E8 独立验收）。[首轮暂停目标无法写入任务进度](e4-e5-agent-handoff-paused-attempt.json)保留为失败，不计合格。

E10 最后两条共享项目引用也已从主表移除。备份拒绝在[独立项目](e10-backup-refusal-independent-machine.json)复验：原生基线有效，真实备份目录权限使 mkdir 返回 EACCES，选择保留目标并中止，HEAD、索引和受测改动均不变，目录权限复原，单调计时 74.932 秒、独立回放通过。未确认关闭的拒绝直接由同一次批量停止录像的 `wait-refusal` 阶段核对：停止受理后尚无可用终态时工作树未改、无备份，确认 `observed` 后重查才备份并回滚；不是用另一场景拼接。

### 最新独立审计意见复核

- **缺基线拒绝 → 同一目标回滚**：[独立连续录像](e10-no-base-then-rollback-machine.json)为 3.886 秒，[原件与断言复跑](e10-continuous-artifact-recheck.json)独立签收；276.870 秒旧录制排除。
- **不同场景的项目隔离**：E5 的[部分输出停止](e5-partial-new-machine.json)，E10 的[选择性停止](e10-selective-new-machine.json)、[缺基线拒绝](e10-no-base-machine.json)、[部分写入失败](e10-partial-new-machine.json)均只以新独立项目计入。主表的[最终原件复核](final-main-index-recheck.json)依据原始会话头，零模型且无会话文件的场景依据实际录制启动器的工作目录。当轮 41 条主表证据对应 40 个独立项目；E2/E6 的冷开只算同一连续排列，不是两个独立用例。复核 524 项索引哈希和录制正常退出，未将任何失败旧录制改判为通过。
- **活动运行批量停止 → 原生终态 → 回滚**：[同一真实 TUI 录像](e10-batch-good-machine.json)用时 6.879 秒。用户确认时运行仍活跃；第一次检查未证实关闭，不写、不备份；原生 `observed` 后重查才创建完整备份、恢复工作树、归档目标，HEAD 和索引不变。

本轮先重核证据再确认当前 OpenSpec 5.2，早期 Goal-X 里程碑勾选仅是历史状态。独立完成审计仍是单独门禁。

### 最新两条独立审计补录

- E4 在新的独立项目中，真实审查顺序为 `ITERATE → ITERATE → OKAY`，132.088 秒。两次不通过后实现均被拒；操作者每次实际修订 `design.md`，第三次仍可经原生审查。三次均保留版本、独立运行、子会话结构化裁决、父工具结果及本地记录。未启动实现、未创建目标、未生成 `reviews.md`。[首轮未达到受控前置状态](e4-repeat-review-precondition-failure.json)不计合格。
- E10 在同一新的独立项目内并行运行两个真正独立的 Pi 会话。A 从原生 `/goal-clear` 选择回滚，停止确认只列 A 的原生运行。A 的关闭得到 `observed` 后才创建备份并归档；归档时 B 的独立运行仍在进行，随后自然成功结束并取得 `observed`。停与成通知只发各自所属会话，B 无停止请求；备份内容、还原后字节、HEAD 和索引均经核对。全案 73.466 秒，双录制、回放及清理通过。

上方[主表原件复核](final-main-index-recheck.json)已包含这两条。

## 项目绑定存储故障的验收边界

操作者确认：正常无绑定仍按普通 Goal-X 路径运行；存储异常导致归属无法判断时，spec-x 直接报告路径和原因并指引修复，自动续跑延迟，其余动作在相应副作用前拒绝。普通目标在故障期间也可能暂时受阻。无焦点的原生恢复与清除在检查前可先记录焦点，这是操作者明确接受的唯一例外，不算真正恢复或清除。已发现的清除故障不因取消确认而隐藏。受控 `EACCES` 回归和实机矩阵分开记录，详见[整改说明](../../implementation-slim.md#再审计整改项目绑定记录不可读)。E6 普通目标恢复和 E8 普通目标审计仍用上表正常存储下的真实录制，不为故障回归新增 TUI 通过条目。
