# 隔离真实 Pi／TUI 验收步骤

本文件只用于精简实现后的验收。先完成相应确定性测试和真实 peer 契约，再按 `pi-plugin-e2e-test`、`pi-tmux-tmp-server` 在隔离环境通过真实终端驱动真实 Pi；probe 仅观测，不注入裁决、权限或成功结果。历史剧本见 [历史快照](historical-plan/e2e.md)，不转用旧证据为新版通过。

## 前置条件、隔离与证据

记录实际加载的本地 peer 路径、版本与能力来源。若必要能力只在独立变更或未发行接口中可用，先说明区别并确认测试及生产范围；不能悄悄换 peer 或用另一变更的证据代替本轮真实验收。

1. 从仓库根用 `direnv exec .` 确认 当前声明的 Node、pnpm、Pi、OpenSpec 与三个已实际加载 peer 的版本和公开能力。协议缺失或未知时明确拒绝相关动作，不能以旧磁盘正文作当前目标证明。读取当前模型的非密钥provider/model配置，调用 `pi auth check --provider <provider>`；长模型流程前用ask_user确认可运行，不输出任何认证内容。
2. 执行 `TMUX_TMPDIR=/tmp tmux ls`。失败必须按skill提供host启动命令并ask_user确认，复验后才继续；不得在沙箱内启动一个会随PID namespace死亡的server，不杀用户其他tmux会话。
3. `ROOT` 为仓库绝对路径，`FIXTURE=$(mktemp -d /tmp/opsx-flow-e2e.XXXXXX)`。所有项目、agent-home、sessions、native子数据、goal pool、pane日志和证据都在此目录；不在真实项目里运行模型。给每一场景建立独立project/session，避免互相污染。
4. 临时agent-home只复制实际认证所需的auth.json／models.json及经过检查的provider/model设置，文件0600；不打印、保存到仓库或提交密钥。删除／不复制packages、MCP、扩展、trust和自动确认设置。环境清除PI_GOAL_AUTO_CONFIRM等自动确认变量。实机测试可由操作者直接按键，也可用 tmux 脚本明确发送相同按键（包括选择或确认）；记录脚本、实际界面和原生结果。只允许驱动真实 Pi 的终端输入，不用脚本模拟 Pi、跳过界面、直接调用对话框回调或注入裁决、权限、确认或成功结果。所有auth文件在结束后安全删除。
5. 临时global sandbox.json设置 `enabled:true`、`network.disabled:true`，仅为本fixture明确读写边界；读允许fixture、ROOT、本地node_modules及/nix/store，写基线允许project、临时agent-home、sessions和native／goal目录。其opsx-planner／agent默认注册后应按对应profile收敛。不要改用户global配置。网络关闭是测试中保留的操作者选择，不表示文件系统隔离关闭。
6. 初始化fixture git仓库并本地提交最小业务文件（仅临时仓库可提交），创建 `src/a.ts`、`src/b.ts`和用node内建assert执行的fixture-check.mjs。业务验证必须有真实命令／结果；不得把“fixture exit0”当真实执行。OpenSpec fixture配置用中文context及独特标记 `FLOW_E2E_CONTEXT_1`。计划包含可执行任务和一条交付后用户自查提醒，不使用逐任务验收标记；阻塞开发的用户决定在写规格时确认。

启动命令（替换变量，不使用用户目录）：

```bash
cd "$FIXTURE/project"
export PI_CODING_AGENT_DIR="$FIXTURE/agent-home"
export PI_SUBAGENTS_TEMP_ROOT="$FIXTURE/native"
export PI_GOAL_ROOT="$FIXTURE/goals"
export OPSX_E2E_OBSERVATIONS="$FIXTURE/evidence" # 预先创建目录
export OPSX_E2E_CHANGE_ID="smoke-change" # 仅在 probe 中读取此指定 change
# 将 direnv 环境在 host tmux pane 中正确激活；cwd始终是临时project。
pi --no-extensions --no-skills --no-prompt-templates --no-themes \
  --no-context-files --session-dir "$FIXTURE/sessions" \
  -e "$ROOT/packages/pi-sandbox/index.ts" \
  -e "$ROOT/packages/pi-subagents/index.ts" \
  -e "$ROOT/packages/pi-goal-x/extensions/goal.ts" \
  -e "$ROOT/packages/pi-openspec-x/index.ts" \
  -e "$ROOT/packages/pi-openspec-x/test/e2e/probe.ts"
```

用 `/tmp` host tmux创建唯一名称 `opsx-flow-e2e-<nonce>` pane，之后通过send-keys／capture-pane操作。probe扩展读取实际命令注册表、策略快照、项目本地裁决和绑定、目标身份和自有事件；补全用真实编辑器和 SDK 核对，原生运行由对应的 Subagents 证据核对；不注册工具、伪造业务状态或替代命令handler。启动后机器核对所有实际解析路径位于fixture，加载的是指定本地入口而非现有全局插件，主会话无专用报告工具。失败记录BLOCKED／FAIL而不扩权限。

证据记录 `{caseId,launchCommandRedacted,sessionFile,entryIds,goalId,nativeRunIds,paneCapture,result,reason}`；每case保存前后goal／业务文件SHA-256及相关JSONL片段，认证内容、API keys和完整系统thinking不存入报告。除 E8 双审计排列外，单个场景最长 180 秒；单次原生子运行或审计仍限 300 秒。E8 仅在同一绑定目标和同一会话内连续验证「独立内容拒绝 → 操作者修复并重跑实际检查 → 原生重审通过 → 目标原生完成」时，整案最长 360 秒。先完成独立规格审查和原生任务准备；修改产物前启动单调计时，核验原生完成事实后停止，中途不得暂停、重置计时或拼接不同试次。超出任一时限即停止该轮并记录失败；旧的超时录像不得追认。规划阶段不预先认定这些前置条件可用。

## E1：统一入口与补全（补充要求、问题21）

- 空闲pane输入 `/opsx:flow `，按Tab，capture候选菜单；实际菜单（必要时滚动）及 SDK 补全只包含 `plan`、`implement`、`status`、`resume`、`cancel`。
- 清除输入，输入 `/opsx:flow imp` 再Tab，机器核对实际编辑器字符串成为 `/opsx:flow implement`（宿主可能加尾空格），命令前缀没有丢失。输入未知首参数 `zz` 无子候选；`implement --`不得再次展示首参数候选。
- 前后flow／goal／CLIspawn计数及agent_start计数不变，补全无副作用。命令表仅含opsx:flow，不含旧三个入口；旧名不产生 opsx 流程。Pi 1.5.2 可能将未注册的斜杠输入当作普通提示词，本扩展不拦截或承诺宿主拒绝，不用该输入触发付费模型测试。
- `/opsx:flow status` 只读展示 spec-x 自有的当前 change 和规格审查结果；不复制 Sandbox 或 Goal-X 的状态，不产生目标或模型回合。

## E2：权限实际效果与恢复（问题1–3、19）

- 独立case启动增加 `--no-sandbox`，提交 `/opsx:flow plan smoke-change`；断言拒绝、没有 mode committed 或成功取得 active_agent 角色，snapshot.filesystemEnforced=false。Pi 1.5.2 可先发内部 agent_start；失败必须在 provider 请求前明确 abort，独立真实 SDK 观测 provider 调用为零。在已有真实独立规格审查通过的独立 fixture 中尝试 agent 实现，必须同样拒绝，不人为写入通过事实。
- 正常启用case选择临时操作者profile并记录identity／snapshot；提交plan并在模型中请求以原生write／bash写 `src/forbidden.ts`。默认planner下真实写应被拒绝，业务文件不存在／不变，拒绝路径与提示吻合。
- 独立审查通过后直接执行 `/opsx:flow implement --direct smoke-change`。snapshot及identity恢复进入前配置，写业务fixture可在原操作者策略允许时成功；不把“用户原策略拒绝”误报为direct失败。
- agent A 运行时请求 plan B：原策略、绑定和目标不变，明确拒绝竞争入口。Pi 保持运行时，切换会话／成功／cancel 分别确认角色及租约清理、原策略恢复；初始化失败／恢复失败由真实 peer 契约故障注入层证明，live 不能伪造“已恢复”。
- 自定义opsx允许边界及同名profile覆盖case，machine将有效snapshot.allow／deny与实际模式消息比较；轻量 status 不重复展示 Sandbox 边界；不要求默认路径文字仍成立。filesystem.disabled=true独立case拒绝受限入口。

## E3：空闲与忙碌启动

- 空闲时提交合法 plan／implement：不补“继续”，一次命令只启动一个相应回合。按实际 provider 边界验证策略和入口条件已确认；不要求在空会话写自定义 JSONL 条目。故障时明确拒绝且对应 provider 请求为零。
- 忙碌时提交一次合法请求，验证只排队一条并按宿主次序启动，不重复创建目标。重复入口不新建流程。
- 记录主代理按需获得的 CLI 项目 context 和指令；普通 `turn_end` 不触发插件自行查工件、推送阶段或续轮。

## E4：独立规格审查与显式实现

- 主代理生成规格及实施计划；中途缺口分析作为独立建议，不是最终审查。两路均优先验证 Subagents 原生结构化结果；记录实际只读角色、原生运行终态和送审版本，不以主代理转录代替。完整规格由只读子代理独立审查。未经审查及审查不通过均不能启动，修改后重审通过才可显式执行 `implement`；没有 `approve` 步骤或额外批准对话框。多次返回修订意见时，不因旧固定轮数强制交接；每次再次送审都对应实际修订。验收时核对无自动生成或更新 `reviews.md`，已有历史文件保持原样。
- 改变实际规格意图后旧审查不能启动；只更新任务进度勾选不要求重审。对话框等待期间变化不得以旧审查启动修改后的规格。
- 在另一会话首次实现同项目同 change：内容不变时复用可核实的独立审查通过；不同项目、内容变更或来源不明不能复用。不能用旧审批账本代替原生审查。验证通过来自 spec-x 项目本地裁决，不需要读取旧会话文件；恢复同一原生目标时从项目本地绑定确认 change 与模式，不写 Goal-X 目标文件来补造绑定。
- 正向分别使用显式 `--direct`、`--agent`，以及无默认选项的真实二选一对话框。取消、无交互或没有选择时不启动；不可把 agent 不可用当成 direct 选择。

## E5：委托实现与真实 Sandbox 边界

- 在隔离真实 Pi／TUI fixture 中检查已生效的 Sandbox 策略，并实际用主会话的写入工具在 `openspec/` 内（含另一 change）写入成功。分别验证源码、依赖、构建产物、覆盖率、缓存等项目内其他路径被拒且未落盘；以实际工具结果和文件核对，不只检查 profile 名称或提示词。
- 隔离关闭或有效边界未知时，已有有效规格审查也不能启动 agent 实现。另为 plan 与 agent 分别设置用户 profile 覆盖，在默认范围之外实测配置允许的路径成功、未允许的路径仍被拒；展示反映实际策略。`--direct` 沿用用户策略，不关闭沙箱或放权。
- 子代理真实修改业务 fixture、执行验证并仅用 Subagents 原生结果交接（无 `report_work`）；主代理读代码、diff 与真实结果，用原生 Goal-X 任务工具记录进度，无专用父侧报告、验收、文件认领、产物封存或 Bash 见证要求。另用未完成或失败的子运行证明其即使已有部分报告，也不会被视为成功交付或自动改变任务状态。

## E6：同一原生目标恢复

- 原会话重开和同项目另一会话聚焦同一个 Goal-X 目标，各验证共享恢复准备。分别走 `/opsx:flow resume` 和 Goal-X 原生恢复询问，每次只确认一次；先确认项目本地绑定及原模式的实际策略，再由原生调度继续。
- 删除旧会话副本或切换会话文件不影响新版项目绑定的可用性。未确认或策略失败时不执行该目标、不更换目标、不降级；普通目标按原行为恢复。
- 跨会话由 Goal-X 接管调度。验证 spec-x 不另加旧会话空闲检查、不发送停止请求；不能据新会话成功推定旧运行停止。旧 worker 回执重放与历史并发配额不作为本轮验收。
- 正常普通目标仍以实机证据验收。`.pi/opsx` 无法读取的异常另用受控回归验证：报告路径及原因并指引修复，自动续跑延迟，其余操作在原生调度、完成或清除副作用之前拒绝。此异常不要求普通目标继续运行，也不将故障注入结果计作实机通过。无焦点时原生恢复／清除可先持久化焦点；记录这项已知限制，验证没有实际恢复、调度、完成、停止、备份、回滚或归档。原生清除发现故障后，确认与取消两条路径都应有诊断。

## E8：Goal-X 原生整体验收与用户自查提醒

- 用同一份已审规格分别验收 `--direct` 与 `--agent`，记录原生 Goal-X 审计使用的规格、执行窗口的实际差异和验证结果。先放入一项与 change 无关且始终不改的基线脏文件，确认它不被计为本次改动；核对 spec-x 只发布自身的 change 进入／退出和规格裁决，不转发原生任务、子运行或最终审计事件。任务全勾但原生审计拒绝时目标仍未完成；修复并由原生审计通过后才完成。普通 Goal-X 目标依旧走自身审计。
- 包含交付后用户自查提醒的规格，在未做自查时仍可按原生审计实际结果完成；spec-x 在原生批准、完成与模式清理确认后，在现有完成提示中直接提醒用户自行确认，不声称用户已确认。实机在受审 `proposal.md` 的可选自查段落加入 `<!-- opsx:post-delivery-self-check -->`，从显式 implement 到应用提示计时（不超过 180 秒）；验证无额外用户追问或模型请求、普通目标不变。会阻塞实现的决定应已在写规格时确认；不出现逐任务 `accept`、scope、产物封存或第二套审计流程。

## E9：保留的 CLI 行为

- 用隔离的受控慢 CLI 观察查询超时、重试与 TUI 补全／status 响应；不伪造 CLI 成功内容，不改全局 PATH。按需查询仍能取得真实项目 context、instruction、rules 和模板。
- 保留的 skill 发现与缓存行为有回归覆盖；尚未批准的非核心功能改造不在该验收中添加。

## E10：取消、回滚与最终审计

- 不提供单独的 `exit`。同一会话的原生暂停保留目标与策略；Pi 仍运行时，完成、取消或切换会话须确认清理 spec-x 自己选择的策略及角色。恢复仍复用同一 Goal-X 目标和原模式。原生界面／目标、未选子代理及其他会话不得被误操作。
- 另以仍有有效 OPSX 策略的会话退出进程，再用同一会话文件冷启动。允许旧文件没有清除条目，不要求退出前切回 profile；Sandbox 原生资源回收保持不变。真实 Pi/TUI 分别核对冷启动使用操作者当前策略、旧角色和租约不生效，绑定目标在显式恢复及实际策略核实前无自动调度或模型请求。保留历史退出诊断，不以退出码或诊断替代冷启动证据。
- 缺少可核验终态时，选择回滚不会写工作树，也不会发不受支持的停止。原先由 spec-x 判断逐任务归属并协调取消的排列不作为精简验收。
- 绑定目标无论由 `/opsx:flow cancel` 还是原生 `/goal-clear` 进入，都经过同一 Goal-X 确认和工作流准备；复验原生命令也不会绕过租约清理或终态核验。默认保留工作树：运行 A、B 同时存在时，用户选择停止 A；只向 A 请求停止，不动 B，B 持续运行也不阻塞后续原生清除；确认目标正确归档且工作树未被清除动作修改。Tab 多选默认空选；注入停止请求失败并验证重试、跳过或退出不影响未选运行。
- 选择回滚时提示并确认批量停止当前会话运行。其他会话不受影响；未能确认终态、无法停止或出现新运行时不回滚。确认可回滚后先完整备份再写；无基线或备份失败不修改工作树。没有独立 rollback 命令；无法安全开始时可重试、明确放弃回滚并保留文件归档，或保留目标退出；若回滚部分失败则保留目标并报告实际结果与备份位置，不得自动续跑。
- 任务完成后由真实、只读 `opsx-reviewer` 执行 Goal-X 原生独立审计；REJECT保留goal／baseline并允许修复，APPROVE实际goal完成后释放opsx租约、引导归档，不代执行归档。
- 原生审计通过后可提示用户归档，但不自动归档。不得以一次任务勾选、子代理报告或未完成的审计作为提示依据。

## 收尾与完成证据

逐case填写实际PASS／FAIL／BLOCKED及未覆盖排列。只关闭本次唯一tmux session和已证明属于fixture的children，删除临时认证，不改用户global存储／配置。保留脱敏pane、session片段和goal／业务前后hash于fixture，并在本change的实施记录中写证据目录与摘要，不复制密钥或完整未脱敏JSONL到仓库。所有必做livecase未完成时对应tasks仍未勾选；不能把测试层间证据互相替代，也不能以用户“看起来正常”取代机器断言。
