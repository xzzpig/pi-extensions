# 隔离真实 Pi／TUI 验收步骤

本文件是实施后的独立验收层，不是本轮已经运行的证据。须完成 design D1–D12 和确定性／peer 契约后执行。按仓库 `pi-plugin-e2e-test`、`pi-tmux-tmp-server` skill，由 agent 手动 tmux 驱动真实 Pi并逐步观测，probe 只读观测，不注入成功批准／回执，不使用替代生产transport或自动TUI长链runner。

## E0：前置条件、隔离与证据

原生 peer 验收区分两组：仅真实 peer 契约及 E6／E10 正向验收可加载由独立变更 `prove-subagent-native-retirement` 提供的本地 `pi-subagents`，实际加载路径、版本和能力来源在交付证据中单列。原 peer 缺可信关闭见证时仍必须拒绝，作为反向对照。此选择不授权本变更修改 `pi-subagents`、放宽失败关闭门槛或承诺 npm 发布组合可用。

1. 从仓库根用 `direnv exec .` 确认 node24／pnpm、Pi1.5.x（最低1.5.2）、OpenSpec1.14.x（最低1.14.3）及三个本地peer公开能力，包括goal控制服务getSnapshot的v1只读逻辑身份／正文／缓冲状态，缺方法或未知协议必须拒绝，不能以磁盘旧正文作绑定证明。读取当前模型的非密钥provider/model配置，调用 `pi auth check --provider <provider>`；长模型流程前用ask_user确认可运行，不输出任何认证内容。
2. 执行 `TMUX_TMPDIR=/tmp tmux ls`。失败必须按skill提供host启动命令并ask_user确认，复验后才继续；不得在沙箱内启动一个会随PID namespace死亡的server，不杀用户其他tmux会话。
3. `ROOT` 为仓库绝对路径，`FIXTURE=$(mktemp -d /tmp/opsx-flow-e2e.XXXXXX)`。所有项目、agent-home、sessions、native子数据、goal pool、pane日志和证据都在此目录；不在真实项目里运行模型。给每一场景建立独立project/session，避免互相污染。
4. 临时agent-home只复制实际认证所需的auth.json／models.json及经过检查的provider/model设置，文件0600；不打印、保存到仓库或提交密钥。删除／不复制packages、MCP、扩展、trust和自动确认设置。环境清除PI_GOAL_AUTO_CONFIRM等自动确认变量，不自动代替用户做模式选择或作出人工确认。所有auth文件在结束后安全删除。
5. 临时global sandbox.json设置 `enabled:true`、`network.disabled:true`，仅为本fixture明确读写边界；读允许fixture、ROOT、本地node_modules及/nix/store，写基线允许project、临时agent-home、sessions和native／goal目录。其opsx-planner／agent默认注册后应按对应profile收敛。不要改用户global配置。网络关闭是测试中保留的操作者选择，不表示文件系统隔离关闭。
6. 初始化fixture git仓库并本地提交最小业务文件（仅临时仓库可提交），创建 `src/a.ts`、`src/b.ts`和用node内建assert执行的fixture-check.mjs。业务验证必须有真实命令／结果；不得把“fixture exit0”当真实执行。OpenSpec fixture配置用中文context及独特标记 `FLOW_E2E_CONTEXT_1`。计划包含可执行任务和一条交付后用户自查提醒，不使用逐任务验收标记；阻塞开发的用户决定在写规格时确认。

启动命令（替换变量，不使用用户目录）：

```bash
cd "$FIXTURE/project"
export PI_CODING_AGENT_DIR="$FIXTURE/agent-home"
export PI_SUBAGENTS_TEMP_ROOT="$FIXTURE/native"
export PI_GOAL_ROOT="$FIXTURE/goals"
# 将 direnv 环境在 host tmux pane 中正确激活；cwd始终是临时project。
pi --no-extensions --no-skills --no-prompt-templates --no-themes \
  --no-context-files --session-dir "$FIXTURE/sessions" \
  -e "$ROOT/packages/pi-sandbox/index.ts" \
  -e "$ROOT/packages/pi-subagents/index.ts" \
  -e "$ROOT/packages/pi-goal-x/extensions/goal.ts" \
  -e "$ROOT/packages/pi-openspec-x/index.ts" \
  -e "$ROOT/packages/pi-openspec-x/test/e2e/probe.ts"
```

用 `/tmp` host tmux创建唯一名称 `opsx-flow-e2e-<nonce>` pane，之后通过send-keys／capture-pane操作。probe扩展读取实际命令注册表、补全结果、策略snapshot、flow-event版本与phase、actual native run及goal身份；不注册工具、伪造业务状态或替代命令handler。启动后机器核对所有实际解析路径位于fixture，加载的是本地tree而非ambient旧npm插件，主会话三个report\_\*面为空。失败记录BLOCKED／FAIL而不扩权限。

证据记录 `{caseId,launchCommandRedacted,sessionFile,entryIds,goalId,nativeRunIds,paneCapture,result,reason}`；每case保存前后goal／业务文件SHA-256及相关JSONL片段，认证内容、API keys和完整系统thinking不存入报告。最长单case180s，原生child／audit300s；超时停止本次测试流程并记录阻塞，不重复无限派发。规划阶段不预先认定这些前置条件可用。

## E1：统一入口与补全（补充要求、问题21）

- 空闲pane输入 `/opsx:flow `，按Tab，capture候选菜单；实际菜单（必要时滚动）及 SDK 已注册命令的 completion 结果包含 plan、implement，不包含 approve、accept；管理命令候选及顺序待其产品行为确认。
- 清除输入，输入 `/opsx:flow imp` 再Tab，机器核对实际编辑器字符串成为 `/opsx:flow implement`（宿主可能加尾空格），命令前缀没有丢失。输入未知首参数 `zz` 无子候选；`implement --`不得再次展示首参数候选。
- 前后flow／goal／CLIspawn计数及agent_start计数不变，补全无副作用。命令表仅含opsx:flow，不含旧三个入口；旧名不产生 opsx 流程。Pi 1.5.2 可能将未注册的斜杠输入当作普通提示词，本扩展不拦截或承诺宿主拒绝，不用该输入触发付费模型测试。
- `/opsx:flow status` 只读展示 spec-x 自有的当前 change 和规格审查结果；不复制 Sandbox 或 Goal-X 的状态，不产生目标或模型回合。

## E2：权限实际效果与恢复（问题1–3、19）

- 独立case启动增加 `--no-sandbox`，提交 `/opsx:flow plan smoke-change`；断言拒绝、没有 mode committed 或成功取得 active_agent 角色，snapshot.filesystemEnforced=false。Pi 1.5.2 可先发内部 agent_start；失败必须在 provider 请求前明确 abort，独立真实 SDK 观测 provider 调用为零。在已有真实独立规格审查通过的独立 fixture 中尝试 agent 实现，必须同样拒绝，不人为写入通过事实。
- 正常启用case选择临时操作者profile并记录identity／snapshot；提交plan并在模型中请求以原生write／bash写 `src/forbidden.ts`。默认planner下真实写应被拒绝，业务文件不存在／不变，拒绝路径与提示吻合。
- 独立审查通过后直接执行 `/opsx:flow implement --direct smoke-change`。snapshot及identity恢复进入前配置，写业务fixture可在原操作者策略允许时成功；不把“用户原策略拒绝”误报为direct失败。
- agent A运行时请求plan B：profile、flowInstance及goal不变，明确互斥拒绝。退出／成功／cancel分别确认原profile恢复；初始化失败／恢复失败由真实peer契约故障注入层证明，live不能伪造“已恢复”。
- 自定义opsx允许边界及同名profile覆盖case，machine将有效snapshot.allow／deny与实际模式消息及status比较；不要求默认路径文字仍成立。filesystem.disabled=true独立case拒绝受限入口。

## E3：启动回合与真实阶段（问题15、23）

- Pi确实idle时提交合法plan：不补“继续”，180s内记录恰好一次入口committed与首个agent_start；验证实际链路为命令→一个用户启动输入→context中成功落盘及事务提交→provider请求，不能在空会话发送启动输入前假称committed。故障case必须显式abort且provider调用0次；SDK可行性测试不代替此生产入口实机验证。记录主代理按需查询的真实 CLI context；普通 `turn_end` 不导致插件自行查询工件或推送续轮。
- 模型忙碌时通过pane提交一次同change合法启动／显式切换，记录一份排队启动消息和一次状态转换；不得重复创建目标。对已活动同mode重复命令只显示状态。
- 目标创建／auditor安装后phase仍implementing；只有实际审计child开始才final-review。probe展示故障不影响业务门。

## E4：独立规格审查与显式实现

- 主代理生成规格及实施计划；中途缺口分析作为独立建议，不是最终审查。两路均优先验证 Subagents 原生结构化结果；记录实际只读角色、原生运行终态和送审版本，不以主代理转录代替。完整规格由只读子代理独立审查。未经审查及审查不通过均不能启动，修改后重审通过才可显式执行 `implement`；没有 `approve` 步骤或额外批准对话框。 多次返回修订意见时，不因旧固定轮数强制交接；每次再次送审都对应实际修订。验收时核对无自动生成或更新 `reviews.md`，已有历史文件保持原样。
- 改变实际规格意图后旧审查不能启动；只更新任务进度勾选不要求重审。对话框等待期间变化不得以旧审查启动修改后的规格。
- 在另一会话首次实现同项目同 change：内容不变时复用可核实的独立审查通过；不同项目、内容变更或来源不明不能复用。不能用旧审批账本代替原生审查。 验证通过来自 spec-x 项目本地裁决，不需要读取旧会话文件；恢复同一原生目标时从项目本地绑定确认 change 与模式，不写 Goal-X 目标文件来补造绑定。
- 正向分别使用显式 `--direct`、`--agent`，以及无默认选项的真实二选一对话框。取消、无交互或没有选择时不启动；不可把 agent 不可用当成 direct 选择。

## E5：委托实现与真实 Sandbox 边界

- 在隔离真实 Pi／TUI fixture 中检查已生效的 Sandbox 策略，并实际用主会话的写入工具在 `openspec/` 内（含另一 change）写入成功。分别验证源码、依赖、构建产物、覆盖率、缓存等项目内其他路径被拒且未落盘；以实际工具结果和文件核对，不只检查 profile 名称或提示词。
- 隔离关闭或有效边界未知时，已有有效规格审查也不能启动 agent 实现。另为 plan 与 agent 分别设置用户 profile 覆盖，在默认范围之外实测配置允许的路径成功、未允许的路径仍被拒；展示反映实际策略。`--direct` 沿用用户策略，不关闭沙箱或放权。
- 子代理真实修改业务 fixture、执行验证并仅用 Subagents 原生结果交接（无 `report_work`）；主代理读代码、diff 与真实结果，用原生 Goal-X 任务工具记录进度，无专用父侧报告、验收、文件认领、产物封存或 Bash 见证要求。另用未完成或失败的子运行证明其即使已有部分报告，也不会被视为成功交付或自动改变任务状态。

## E6：中断、成功重试与分支（恢复范围待确认）

共享恢复入口验收：原会话重开及同一项目的另一会话聚焦同一已有目标；分别用薄 `/opsx:flow resume` 和会话重开的原生 Goal-X 恢复询问恢复；只确认一次，须先确认原模式的实际策略，再由 Goal-X 继续原目标。失败不运行、不更换目标、不降级。普通目标的原有恢复语义保持不变。 跨会话时按原生调度规则接管，不因 spec-x 自行判断旧会话是否空闲而拒绝，也不向旧会话发送停止请求。

下列历史恢复排列暂不作为新契约；保留场景记录，等待用户确定子运行处理范围。

- 同任务已有真实成功证据后再次派发worker，在probe看到新dispatch且尚无native-terminal／receipt时关闭本次Pi；不停止／杀其他进程。以相同隔离目录、精确session文件重新启动。
- 冷恢复没有自动模型回合、焦点切换或profile获取；当前任务旧receipt不可用。resume显式取得新租约与已有goal绑定，不能创建替代goal；中断child须按实际原生status确认，不能假定已停止。
- 失败后成功重试并重启：最新成功仍有效，旧失败／迟到回调不能覆盖。逐落盘断点完整排列由reducer／持久化测试层实现。
- 真实 `/tree` 切换fixture分支A(agent)→B(direct)→A；记录各branch实际flow／goal／profile和epoch，旧tracker／审批／回执不串用。切换后的恢复只读，执行需要显式resume；不能靠命令文字假装已切branch。

## E7：并发、资源与恢复边界待确认

既有并发编排、原生超限或恢复承诺尚未决定保留范围。本轮明确排除旧的逐任务增量、文件归属和 Bash 见证验收；不能把相同门控改名保留。旧实机证据保留作历史，不计入精简后的验收。

## E8：Goal-X 原生整体验收与用户自查提醒

- 用同一份已审规格分别验收 `--direct` 与 `--agent`，记录原生 Goal-X 审计使用的规格、执行窗口的实际差异和验证结果。先放入一项与 change 无关且始终不改的基线脏文件，确认它不被计为本次改动；核对 spec-x 只发布自身的 change 进入／退出和规格裁决，不转发原生任务、子运行或最终审计事件。任务全勾但原生审计拒绝时目标仍未完成；修复并由原生审计通过后才完成。普通 Goal-X 目标依旧走自身审计。
- 包含交付后用户自查提醒的规格，在未做自查时仍可按原生审计实际结果完成；主代理在最终交付提示用户自行确认，不声称用户已确认。会阻塞实现的决定应已在写规格时确认；不出现逐任务 `accept`、scope、产物封存或第二套审计流程。

## E9：慢CLI、缓存与context（问题16–20、26、27）

- 临时PATH的openspec wrapper只在选定args上延迟35s或首次返回真实非零，其他args exec真实CLI；不伪造其JSON成功内容，不影响host全局PATH。
- CLI等待时在pane操作Tab／status，2s内可响应；30s超时后spawn及listener清理，下一查询可重试。首次schemas失败不返回不存在的frozen目录；退出／新会话恢复正常CLI能完整生成。
- 同CLI版本下修改临时测试构建的GENERATOR_VERSION／模板，再起新会话：cache identity更新；旧冻结会话内容不被替换。必要文件损坏明确不可用，不silent命中。
- 主代理按需查询时可获得 CLI 的 context／instruction／rules／template；不要求把相同内容复制到插件自己的阶段消息。缺公开peer能力和版本不支持case在peer-contracts确定性边界覆盖；不替换用户安装包作live实验。

## E10：退出、取消、回滚与最终审计（问题3、21、28）

- 不提供单独的 `exit`。同一会话的原生暂停保留目标与策略；完成、取消或离开会话时清理 spec-x 自己选择的策略。恢复仍复用同一 Goal-X 目标和原模式。原生界面／目标、未选子代理及其他会话不得被误操作。
- 缺少可核验终态时，选择回滚不会写工作树，也不会发不受支持的停止。原先由 spec-x 判断逐任务归属并协调取消的排列不作为精简验收。
- 只通过 cancel 的原生 Goal-X 清除确认选择回滚。默认保留工作树：运行 A、B 同时存在时，用户选择停止 A；只向 A 请求停止，不动 B，B 持续运行也不阻塞后续原生清除；确认目标正确归档且工作树未被清除动作修改。界面形式待确认。
- 选择回滚时提示并确认批量停止当前会话运行。其他会话不受影响；未能确认终态、无法停止或出现新运行时不回滚。确认可回滚后先完整备份再写；无基线或备份失败不修改工作树。没有独立 rollback 命令。
- 绑定目标的独立审计须先持久预留再发送。用真实 SDK 与公开 delegation bridge 分别验证写入故障／取消先落盘时零原生请求，以及审计先预留时保留等待；隔离 TUI 复验正常绑定审计在取消后自然返回才清理，不能把旧时序录制当作故障注入证据。
- 合法所有任务完成后真实opsx-reviewer审计；REJECT保留goal／baseline并允许修复，APPROVE实际goal完成后释放opsx租约、引导归档，不代执行归档。
- 原生审计通过后可提示用户归档，但不自动归档。不得以一次任务勾选、子代理报告或未完成的审计作为提示依据。

## 收尾与完成证据

逐case填写实际PASS／FAIL／BLOCKED及未覆盖排列。只关闭本次唯一tmux session和已证明属于fixture的children，删除临时认证，不改用户global存储／配置。保留脱敏pane、session片段和goal／业务前后hash于fixture，并在本change的实施记录中写证据目录与摘要，不复制密钥或完整未脱敏JSONL到仓库。所有必做livecase未完成时对应tasks仍未勾选；不能把测试层间证据互相替代，也不能以用户“看起来正常”取代机器断言。
