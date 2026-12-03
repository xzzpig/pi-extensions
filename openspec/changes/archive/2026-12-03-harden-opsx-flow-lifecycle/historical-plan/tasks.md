# 实施任务

> **精简修订中，不可直接 apply。** 用户要求在本变更内重新收敛产品范围。下文是原硬化方案及其历史实施记录，不作为精简目标的新授权或完成证据。已确定的行为以修订后的 `specs/pi-openspec-x/spec.md` 和 `e2e.md` 为准；待确认内容不改实现，也不继承原勾选为新验收。

本清单按真实验证逐项更新，只有已勾选项已验收，未勾选项不得宣称完成。进入apply须有用户明确授权；本文件、CLI的planning-complete或格式通过都不是实施授权。问题编号及具体决策见design.md追踪表，真实运行步骤见e2e.md。以下尚未存在的文件均为明确规划的新文件，不是已交付代码。

## 1. 共享状态与持久化基础

- [x] 1.1 新建 `packages/pi-openspec-x/src/flow-state.ts`，定义 design D1 的 v2 事件、完整流程／run 身份及纯 reducer，分离原生终态和报告状态；验证：新增 `test/flow-state-replay.test.ts` 覆盖成功、失败终态不可复活、重复 eventId、未知任务屏障和新 dispatch 立即失效旧证据。
- [x] 1.2 新建 `src/flow-store.ts` 并调整 `flow-entries.ts`，按当前分支原始序号校验／重放，直接 append 后确认磁盘；验证：同一测试对每个事件前缀、仅 dispatch 中断、append 抛错／磁盘漏写、多失败后成功及重复／迟到回执比较在线与冷重放门控结果完全一致。
- [x] 1.3 实现活动配额、原生运行状态及证据历史的不同生命周期，不以 runs.size 限制累计次数；验证：50 个串行成功任务、每任务失败重试、32 个非终态及第 33 个拒绝、终态后释放、重复事件不重复计数，原生暂停／未知不能误释放。

## 2. 最小公开 peer 接缝

- [x] 2.1 读取 sandbox 的 service、extension 及实际 runtime 配置，新增 fork-only `packages/pi-sandbox/src/fork-policy-snapshot.ts`，在既有 `src/service.ts`／`src/extension.ts` 增加 D2 的 `getPolicySnapshot` 接缝；验证：`test/fork-policy-snapshot.test.ts` 经真实服务覆盖关闭、filesystem.disabled、初始化失败、用户同名覆盖、策略代际、不可变副本和 session 注销，setProfile 不强制开启的既有测试继续通过。
- [x] 2.2 新增 fork-only `packages/pi-goal-x/extensions/goal-workflow-control.ts`，在 `goal-commands.ts::registerGoalCommands` 最小注册已有暂停／恢复handler，peer只校验原生身份／生命周期，不解析opsx私有change标记；验证：`tests/integration/fork-goal-workflow-control.test.ts` 覆盖绑定目标、焦点／revision变化、预算／scheduler拒绝、无目标及注销，普通命令行为不变、消费者拿不到 core／pool、不会选择其他目标。
- [x] 2.3 新增 fork-only `goal-workflow-guard.ts`，在实际fork-only审计编排及 `goal-completion.ts::commitGoalCompletion` 最终事务增加D3前提接缝；验证：`tests/integration/fork-goal-workflow-guard.test.ts` 经真实完成路径覆盖正常审计、disabled、legacy skip、用户 bypass、审计期间失效、predicate抛错／超预算，绑定任务待人工均不完成，普通目标行为保持。
- [x] 2.4 在 opsx `dependencies.ts` 集中公开接缝及既有只读helper facet，消除散落的动态私有状态访问；验证：新增 `test/peer-contracts.test.ts` 对真实本地 peer导出、协议version及缺方法／未知version分类拒绝做契约检查，不访问 `_goalCore` 或直接写peer存储，并证明opsx调用前后的change标记与flow binding校验会拒绝错绑定，不把peer原生身份有效等同于opsx绑定有效；按已批准D3只在既有fork-only控制模块增加冻结逻辑snapshot，覆盖buffered正文变化／磁盘仍旧、ABA、读取不flush、注销及快照缺失／版本未知拒绝，并由opsx调用前后消费逻辑正文核对。

## 3. 安全路径与批准版本

- [x] 3.1 新建 `src/change-paths.ts`，替换 `changeDirPath`、tasks读取、plan／implement／rollback及父侧gate的任意路径拼接；验证：`test/change-paths.test.ts` 枚举 D5 ID格式、../、绝对路径、反斜线、空字节、长ID、openspec祖先／change／目标文件链接及目录替换，拒绝后外部fixture字节不变、无越界新文件。
- [x] 3.2 调整 `plan-review.ts` ledger／reviews写入为安全路径串行事务，projection原子替换并确认权威append；验证：故障注入mkdir、append、projection和身份改变，未确认记录不授予批准，无半投影被当事实，正常append及人读投影保留。
- [x] 3.3 新建 `src/plan-revision.ts`，按 D6摘要 proposal／design／specs／规范化tasks及人工标记；验证：`test/plan-revision.test.ts` 证明文本／任务契约／human标记修改改变hash，勾选及reviews／账本不改变hash，读取中变化、缺文件、超预算及链接拒绝。
- [x] 3.4 调整 `plan-gate.ts`、`plan-review.ts`、`approval-gate.ts` 将审查／批准绑定当前实例、revision及轮次，UI展示范围／风险／差异；验证：批准后修改、REJECT／ITERATE／新OKAY、其他change／branch／实例及UI期间变化均不能复用旧批准，非UI无flag保持pending、用户正式命令决定可记录但不启动实施。 完整review必须使用派发前pin的hash／轮次，拒绝报告后补绑；中途gap保持独立持久化advisory来源，不要求未齐全的完整摘要、不能满足review／approval。

## 4. 模式事务与流程互斥

- [x] 4.1 新建 `src/mode-transaction.ts` 并接入 `mode.ts`，使用真实策略快照、原身份／profile租约和回滚，拒绝无实际隔离；验证：`test/mode-transaction.test.ts` 对关闭／失败／未知状态、身份append失败、恢复失败及snapshot代际变化断言不启动执行、不强制开启沙箱。
- [x] 4.2 统一 plan／implement 入口互斥及批准后同change转场，agent继承最初操作者基线、direct先恢复；验证：现有 `test/plan-command.test.ts`、`test/implement-command.test.ts` 与新事务测试覆盖实现A拒绝计划B、计划A拒绝其他change、plan→agent→退出、plan→direct、重复入口不重启、原用户限制保留。
- [x] 4.3 将成功、异常、exit／cancel、tree／shutdown全部接入同一清理，用户改profile不被覆盖；验证：故障注入无假 mode_exited，cleanup-failed可重试；目标已完成但清理失败分别显示两个事实，不改用户新profile或删除goal／工作树。

## 5. 子运行证据与分支恢复

- [x] 5.1 重构 `child-report-ingestion.ts` 原生归一化，消费实际foreground根字段／details及async v3 status，精确映射dispatch／native run／index／attempt；验证：`test/peer-contracts.test.ts` 与 ingestion测试经过真实peer结果包装，缺identity不猜唯一pending、不默认index0，workflow兄弟不能替代、失败root无子证据拒绝。
- [x] 5.2 在 `child-report-reader.ts` 补完整attempt尾部及最新报告调用核对；验证：report后error／aborted、非零退出码、isError工具结果、未闭合工具、缺终止尾、后续无效报告及旧attempt都不能ready，当前成功规范记录可接受。
- [x] 5.3 将完成事件、tool_result及 `refreshForCompletion` 接入 D1，主动核对所属status／session并执行有界预算和代际；验证：乱序回调、通知先到、成功位置晚到、终态冲突、持久化失败和迟到读取不复活失败、不写新branch，展示进度失败不改变gate。
- [x] 5.4 调整 `index.ts`、`rebindImplementFlow`、`rebindPlanFlow`、`flow-recovery.ts` 清理 seen-leaf捷径／旧tracker／缓存，只读重建当前branch；验证：A→B→A、agent/direct双向、空branch、旧v1记录、同change新实例、await期间焦点／branch切换均正确阻塞或恢复，无自动选goal／启动／审批／profile获取。

## 6. 任务增量、归属和明确验证

- [x] 6.1 新建 `src/task-evidence.ts`，实现 D8 的本次写任务基线、有界内容对象、产物manifest和安全对象引用，worker派发／direct start前采集；验证：`test/task-evidence.test.ts` 对dirty tracked、untracked、删除、二进制、缺基线／对象、对象hash变化、链接和预算执行检查，不改变git index／stash，不扫描其他sessions。
- [x] 6.2 在objective／worker提示中声明同工作树尽量串行／并行优先隔离，由主代理控制，不新增硬启动拦截或pi-subagents修改；验证：提示与状态测试不宣称硬互斥，实际root／重叠attempt可观察，前台／后台／workflow／重试的归属不明均在完成时阻塞，而不是仅因脚本不透明就拒绝派发。
- [x] 6.3 调整 `dispatch-gate.ts`、`worker-dispatch.ts` 采用本次增量及scope-unresolved，移除漏报allow+warning及缺diff时自用report的回退；验证：前序任务差异不混入下一任务、同文件本次before/after、未声明源文件block、有限精确噪声排除、用户同期／未知差异block，实际产物任务的dist/.pi文件不被通配排除。
- [x] 6.4 在 `report-tools.ts`／reader增加 D8 verification结果与真实工具配对核验，保留selfVerification展示，更新worker提示；验证：command-only、空结果、明确false／环境阻塞、虚报exit0、错toolCall／artifact及实际失败均block，当前真实验证成功可通过，schema及child-only工具隔离保持。

## 7. 正式人工验收与共同完成门

- [x] 7.1 在 `tasks-md.ts`、`objective.ts`、`task-sync.ts` 解析并保留human标记和人工条件，新建 `src/human-acceptance.ts` 的持久化状态；验证：`test/human-acceptance.test.ts` 对标记解析／标题清理、自动检查→awaiting、拒绝／通过／失效／冷恢复及scope确认不等于human通过做断言，不更改goal-x TaskStatus枚举。
- [x] 7.2 将agent和direct的单项／批量task complete、同步以及goal整体guard统一检查当前验收／产物身份，真实转换后才发布完成；验证：agent/direct 的明确纯人工任务无自动通过也可等待但不自动完成，缺少条件／产物或归属未明保持阻塞；混合任务不继承此例外。混合 direct 验证仅认可批准计划的指定命令和同版产物，覆盖无关成功命令、失败重试、旧尝试、改版及冷恢复。实际goal任务工具与D3 guard矩阵证明未验收／stale／直接tick／关闭或绕过审计不能完成，普通goal不受影响，批量任一失败全拒绝。
- [x] 7.3 接入待人工时的精确goal暂停、用户accept决定和产物变化撤销；验证：等待不自主空转，accept不自动tick／resume、询问中变化拒绝，已complete任务后产物变化阻塞整体但不私自重开不可变任务。

## 8. 唯一命令与补全

- [x] 8.1 新建 `src/flow-command.ts`，从原三个命令模块提取handler／事件接线，按 D4仅注册opsx:flow及九子命令；验证：`test/flow-command.test.ts` 经实际SDK命令表断言旧入口／别名不存在、语法／flags／重复副作用正确，plan／implement／rollback原功能经新入口保持。回滚包含默认及外部 goalsRoot 实际备份路径、活动／变化拒绝及先确认备份和旧证据失效再写工作树。
- [ ] 8.2 实现status／resume／exit／cancel的绑定目标控制、精确停止已验证归属的后台运行、前台等待原生终态及清理，不自动选goal／clear／rollback；验证：控制服务实际结果、焦点冲突、前台未结束、后台停止未确认或脚本工作流终态不可核验时保持cancel-requested且无新派发或权限释放、无关run不变、paused可resume／cancelled不可resume、活动child退出拒绝以及重复cancel幂等。独立审计须先持久化精确请求预留再派发；真实 SDK／peer 验证写入失败、取消先落盘均不发送请求，先预留时没有原生终态则不得释放。
- [x] 8.3 实现approve／accept与accept --scope用户操作，UI摘要及非UI显式决定，scope逐项绑定当前manifest；验证：无flag无UI不批准、模型上报不能成为用户决定、分类／reason缺失拒绝、runtime超白名单拒绝、任务归属与human决定不互相替代。
- [x] 8.4 新建 `src/flow-command-completion.ts` 并接到 RegisteredCommand.getArgumentCompletions，按 D4空／单token前缀补全；验证：`test/flow-command-completion.test.ts` 断言九项顺序及value/label、imp匹配、zz为null、后续参数为null、纯函数无CLI／写入／回合副作用，再按E1实机Tab验收。
- [x] 8.5 plan／implement使用唯一真实用户启动输入，在模型请求前context边界确认消息落盘并提交事务，失败显式abort；resume仅由scheduler启动；验证：真实SDK及生产handler测试证明单一输入、提交先于provider、失败provider调用0次，并覆盖忙碌时意图只匹配本次排队输入；E3验证空闲无需“继续”、忙碌不重复投递。

## 9. CLI、缓存与提示一致性

- [x] 9.1 将 `cli.ts` 改为spawn Promise API、30s／4MiB限额、AbortSignal及1s终止升级，增加进行中查询合并与代际取消；验证：`test/cli-async.test.ts` 使用真实临时CLI进程及短注入timeout证明事件循环心跳可继续、输出超限／abort／timeout无句柄泄漏、失败允许重试、不同cwd／epoch不共享。
- [x] 9.2 同步 `skills.ts`、`discover.ts`、plan fetch调用等Promise接口，按 D10生成器摘要、临时目录原子落盘、成功后freeze及完整性复验；验证：`test/skills-retry.test.ts` 覆盖首次schemas／写文件失败后重试、同CLI模板升级的新会话、当前冻结稳定、文件损坏拒绝、并发生成不暴露半缓存，既有缺CLI降级保持。
- [x] 9.3 在 `plan-flow.ts` 全量保留context／instruction／rules／template，配置统一传profile／目标／status，修改阶段注入与真阶段事件；验证：plan-flow／config／progress测试对独特context标记和自定义／同名有效边界断言一致，安装auditor不提前final-review，append-only前缀保持。

## 10. 文档、依赖与回归判别力

- [x] 10.1 更新根README、opsxREADME／CHANGELOG／manifest描述、角色提示／生成骨架和peer fork-only文档，说明新入口、正式验收、普通存储保护边界与真实CLI支持系列；验证：活跃文档／生产提示仅使用统一入口，旧名称只出现明确迁移说明，生成文本不再宣称提取官方skill原文，goal-x README布局及archive保持。
- [x] 10.2 按 D10收窄opsx peer系列及公开能力version要求，用pnpm机械更新lock，不升包版本／versions.json；验证：安装／typecheck和peer-contracts通过，旧已发布peer缺新能力明确拒绝，manifest版本与versions仍一致，不宣称新npm组合已发布。
- [x] 10.3 为失败复活、dispatch屏障、重放下标、branch提前返回、累计配额、command-only、漏报、冻结时机、context遗漏、补全缺失逐项停用修复做判别力检查后恢复；验证：记录每项真实失败输出及恢复后通过，不把现在编码旧错误语义的rebind测试保留成预期。

## 11. 确定性集成、fork审计与打包边界

- [x] 11.1 运行opsx完整typecheck／test、sandbox check／test、goal-x typecheck／新fork测试和既有completion／task／integration回归，保留真实输出；验证：命令退出0，在线／重放逐前缀不变量、普通goal／direct、原report工具隔离和最终独立审计均有机器断言，基线531不代替新增场景。
- [x] 11.2 按fork-divergence inventory分类维护 `subtrees/pi-sandbox.json`／`pi-goal-x.json` 的实际接缝及债务，格式只作用本包和fork-only新文件；验证：`pnpm run audit:fork-divergence`退出0且checked非零／undeclared=0、无新增未解释noise，`direnv reload`通过，所有修改／新增文件列入实施报告。
- [x] 11.3 执行本change严格校验和包内容dry-run，确认新生产模块／子入口在files内、测试及认证不入包；验证：`openspec validate harden-opsx-flow-lifecycle --strict`及限定prettier检查退出0，pack清单满足要求；不提交、发布、归档或全局安装。

## 12. 隔离真实 Pi／TUI 验收

- [x] 12.1 按e2e.md E0准备独立fixture、认证检查、实际peer能力与host tmux复验，扩展 `test/e2e/probe.ts` 为只读观测；验证：实际解析的agent／goal／sessions／native路径全部在fixture，ambient旧扩展不存在、主报告面为空，缺条件诚实BLOCKED，probe不注册业务工具／伪造证据。
- [x] 12.2 手动tmux执行E1–E4及E9，覆盖真实Tab补全、实际隔离／恢复、空闲／忙碌启动、批准变化、CLI慢／失败重试／模板缓存与context；验证：每case保存脱敏pane＋session／snapshot机器断言，未做项保持未勾选，不用mock替代实际权限或TUI。
- [ ] 12.3 手动tmux执行E5–E8及E10，覆盖报告后中止、冷恢复／分支、并发编排／增量、agent/direct正式人工验收及最终审计／退出／取消／回滚；验证：实际goal／task／v2事件和业务文件hash符合oracle，取消后的同回合专用派发在原生启动前被拒绝，不透明工作流在旧回合启动前被拒，同一旧回合原生子项 resume 被拒、只读查询仍成功、新普通派发实际启动，活动内联工作流仍在终态前保留租约，后续人工回合不受影响；独立核对普通目标的取消命令窗口字节及完整窗口原生记账边界。50次配额仅用已标明的确定性层，不冒称实机50次。
- [ ] 12.4 汇总所有问题编号及补全的确定性／peer／live实际证据，停止仅本fixture的pane／children并删除临时认证；验证：28项+补全均有结果／证据路径，未满足必做live项为BLOCKED，用户全局配置／目标未改；完成后只交付结果，不自动归档／发布。
