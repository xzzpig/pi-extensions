# Design

## Context

`packages/pi-sessions/src/fork/batch-archive/command.ts` 在等待 preview/execute 时没有中间 UI。`plan.ts` 同步逐文件读活动信息并建图，对候选逐树 prepare；`execute.ts` 的 verify 反复 scan 全目录。给这些同步调用外包 Promise 或仅在树之间刷新，无法覆盖单个大 JSONL、同步本地归档和摘要生成。

## Goals / Non-Goals

两入口共用可停止、可观测的生命周期；减少扫描及远端重复工作，不削弱整树保护。不改变时间语法、入口门槛、单树后端、归档格式或失败策略；不并行上传、不做持久缓存、传输速率或 ETA，不新增服务。

## Decisions

以下相对路径以 `packages/pi-sessions/src/fork/batch-archive/` 为基准。

### 主线程交互，批次线程串行工作

`command.ts` 保留参数解析、提交时固定截止和最终通知。新增 `progress.ts` 用 ctx.ui.custom 原地绘制，先提交首帧再启动工作。准备面板 → 原有一次 confirm → 执行面板，不嵌套弹窗。若 custom 返回而工厂从未调用（RPC），由同一控制器只启动一次无面板流程，阶段变化用 setStatus（无该能力则 notify），结束清状态并 notify；仍要求 hasUI 和 confirm，绝不因组件已启动后退出而重跑。面板显示动作、单位明确的完成数/已知总数、当前树序号、约 100ms 轮转的动画、按单调时钟每秒变化的处理耗时（确认等待不计）。扫描按目录及文件、执行按树计数；在复核、远端关系查询、目标检查、上传、本地归档边界发事件；同动作高频计数合并到绘制节拍，动作切换和终值及时提交。未知总量只报实数。停止标志与动作分栏，不互相覆盖。所有终态清定时器、监听器，忽略迟到事件，界面销毁按当前阶段请求停止。

新增 `runner.ts` / `worker.mjs` / `worker-entry.ts`，每批次一个 Node worker，预览与执行共用，主线程只传可克隆数据，不传 ctx、回调、客户端或整份索引。以包内相对 URL 定位入口，使用 Node >=22.19 的 module.registerHooks 在 worker 内仅对包内 .ts 源码用 stripTypeScriptTypes（transform）作为 ESM 加载，避免安装在 node_modules 时原生 TS 限制；主线程将 getAgentDir() 结果传入 workerData；注册 resolve 钩子把工作线程依赖图里的 @earendil-works/pi-coding-agent 映射到包内 agent-dir.mjs，仅导出读取 workerData 的 getAgentDir（供 paths.ts、state.ts、storage/config.ts），不加载宿主 UI 或依赖 peer 安装。其余非 Pi 依赖正常解析。不依赖开发用 tsx。验证 Pi 实际加载与打包安装路径；启动失败明示错误，不回退阻塞 UI。

预览只读；Esc 先锁定取消、丢弃迟到的确认请求，结束只读 worker。worker 发候选汇总后等待明确授权；拒绝或无候选立即释放。执行时主线程按树发放一次启动许可，检查停止位后发出许可即视为该树开始；Esc 后不再许可，重复按键幂等，绝不强杀写入中的 worker。树结束回报结果再申请下一棵，最后一棵也可正常完成。停止与失败并发时保留失败详情和真实剩余数。

使用独立 MessageChannel 做同步宿主快照请求：worker 在原 req.current() 和 sameTarget 检查点通过 receiveMessageOnPort + 有界 Atomics.wait 等待主线程返回最新会话路径、目标配置和解析路径，主线程只异步回复并唤醒，不阻塞 TUI。发许可前主线程检查目标与解析路径，漂移则停止并报告，当前及后续均 remaining；许可后复核发现目标或 worker 解析结果不一致则当前 failed、后续 remaining，绝不改投；宿主不可用不得启动写入。worker 订阅 `../mutation-events.ts`，按序回传每个 MutationResult（含部分失败），主线程调用 `../archive-with-mutation.ts` 的 forgetAfterMutation 和 publishMutation 各一次再接受下一树；pending 清理由原后端处理。异常退出报告已知成果和未确定的在途状态，不冒报成功、不重试；正常返回、错误、取消均关闭端口和线程。

### 只复用解析事实，不复用安全结论

`plan.ts` 增加批次私有目录索引：按逻辑路径保存 fingerprint（真实路径、dev、ino、size、mtimeNs、ctimeNs）、父引用、活动来源与时间。首次及变化项走原严格读取、前后指纹校验；读中变化不缓存，按原规则拒绝不稳定树。每次 verify 仍重新安全枚举所在目录、逐项对比，移除消失项、解析新增或修改项，重算父候选、歧义、当前保护和连通分组。只对需要读取的路径失效扫描缓存；不缓存文件正文。与不可变确认快照（root、key、snapshot）比对，保持本地 beforeWrite 和远端异步预检后交接点验证。本地 beforeWrite 在 verify 末尾再经宿主桥读取 current，与此次后端准备的 protect 快照严格比较，不同即抛 Changed、整树跳过，覆盖切换到嵌套伴生或目标的情形，不只比对顶层成员。安全检查所需的 header、伴生文件和后端读取不以活动索引替代。仍有目录遍历和建图成本，换取能发现外部新增子项。

### 分开本地候选和远端写前检查

`plan.ts` 将 prepare 的本地 planSubtree、成员相等和保护校验抽出。预览对两库运行本地检查，不创建 rclone 客户端，不查询远端；本地库保留原实际候选口径。远端确认文案明确本地上限和未核验。`execute.ts` 按原顺序仅对获准树调用 prepare：复核后用 `../remote-parent-safety.ts` 获取最新歧义键：为 ambiguousRemoteParentKeys 增加可选当前树成员范围（非批量调用保持原行为），按 eligibleRemoteParentSlugs 的逻辑和物理别名构造当前树成员可能作为父节点的键，仅对这些键做本地匹配和 listRemoteSessions 的 includeSession 摘要读取与判错。目录列举错误仍失败，不因其他树的同名项提前取摘要或失败。将结果传给 planSubtree，因歧义导致成员不一致按 Changed 整树跳过，不拆分；再走 `../remote-operations.ts` 的 preflightRemoteArchiveSources 和 executeRemoteArchivePlans。消除预览与执行重复查询，不跨树缓存远端安全结论。保留后端最后防冲突检查、保护伴生目录和本地 runArchiveWithResultImpl。目标冲突和查询错误不降级为跳过。停止时沿用 completed/skipped/failed/remaining 与原因详情，未获启动许可的已确认树归 remaining。

## Risks / Trade-offs

远端故障会在确认后才暴露，前树可能已经完成，确认提示和报告需明确。线程隔离增加启动成本和状态同步复杂度，但不需重写同步写入协议；以加载、宿主状态漂移、部分失败和事件传递验证为交付条件。只修改 fork 文件，遵循 `subtrees/pi-sessions.json` 约束。

## 委托编排

必需前置：1.1 先确定事件、许可、宿主桥和索引接口；1.2 消费接口产出可直接调用的批次核心；2.1 接入该核心产出线程生命周期；2.2 依赖 2.1 的协议和终态完成 UI 接线；3.1 在 2.2 后验证集成并更新说明；3.2 最后执行隔离验证和门禁。串行执行，核心回调、共享夹具及真实 Pi/tmux 资源不并行修改或复用。可选将 1.1–1.2、2.1–2.2 各自合批保留上下文，不改变前置产物或验证顺序。
