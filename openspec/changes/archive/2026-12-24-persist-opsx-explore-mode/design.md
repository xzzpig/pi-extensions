# Design

## Context

路径相对 `packages/pi-openspec-x/`。当前 `src/flow-explore.ts` 在 agent_settled、waitForIdle 和下一普通输入三处清理；`src/flow-command.ts` 在分派与选择返回时拒绝探索中切换。仅删除一处清理不足以持续探索。新建规划的 `src/plan-create.ts` 也用 opsx-explore，不能由 profile 名推导模式。

## Goals / Non-Goals

**Goals:** 让每次追问有明确约束，用户可以直接切换流程，失败保留探索。可观察结果见 specs/pi-openspec-x/spec.md。

**Non-Goals:** 不修改宿主调度、在途回答的中断或排队行为、独立 Skill、Goal-X 规则、Sandbox 授权或其他模式生命周期；不新增持久化、命令或依赖。

## Decisions

1. 在 flow-explore.ts 复用按会话存储的 entry，以实例身份防止过期异步清理。区分启动中、已进入、交接中；保留首次输入截获、认证、焦点确认、取消聚焦专用消息及首请求前隔离检查。仅对未成功启动的条目执行启动兜底释放；成功后 agent_settled 和 idle 不释放。在 input 钩子对已进入探索的普通用户输入先读 Goal-X 焦点，有焦点即提示先取消聚焦并返回 handled，不排队、不启动运行、不用 abort 模拟拒绝；不拦截 slash 命令及已识别的正式流程输入。按触发来源区分运行：由 Goal-X 原生 checkpoint 自定义消息启动的运行不属于探索，保留会话探索状态，before_agent_start、context 及工具守卫仅对探索运行施加探索约束，不对原生续跑检查探索焦点、注入说明、拦截工具或中止；按宿主运行边界清除来源标识。不得仅凭有焦点将普通输入视为原生续跑。空闲重复命令投递前重读焦点；无焦点走普通消息，有焦点复用 confirmUnfocus、已持有策略校验及专用消息，仅有效确认后投递一次，不重新 acquire；取消或失效不投递、不清空原探索。before_agent_start 对活动探索逐轮复验焦点与策略并在消息后附一条本轮有效的共用说明，不改历史或系统提示，tool_call 继续检查 FLOW_TOOLS 与实际隔离。退出后历史说明自然过期。
   对同一运行内的 followUp/steer，在 context 钩子按实际进入模型请求的新增用户消息处理，不按入队时机或正文猜测。用运行内消息顺序和已处理位置关联 before_agent_start 已附说明的首输入，识别后续新增用户消息；首次消费前复验策略和焦点，失败中止请求。为每条未覆盖的探索输入在其后插入一条冻结说明；context 返回的是请求副本，后续工具往返及退出后对仍在历史中的这些消息按原位置重放相同投影，不再次累加，压缩移除的消息不重建。正式流程启动输入按交接方已有投递标识与实际归属排除，不因同样经过 followUp 而套用探索说明。
2. 通过 pi-sandbox:profile-changed:v1 按 sessionId 重读真实选择，事件本身不表示退出；在请求、工具及命令边界复核。用户异名选择只移除探索状态，不调用恢复；同名刷新仍验证实际策略。隔离不可证实时阻止未受保护的探索并提示。保留切会话及 Fork 清理，按 src/plan-entry.ts 在 session_tree 失效、session_shutdown 清理，不从历史重建。复用 src/research-policy.ts 的按名归还和告警，不撤销会话授权。
3. 在 src/index.ts 接线，flow-command.ts 两处互斥检查改为仅防启动冲突及过期选择。只对用户命令开放交接；选择、校验和纯状态查询期间不退出。通过内部回调把实际提交结果传回探索控制器，不以通知文本、Promise 正常返回或 profile 变化推断成功。src/plan-entry.ts 在规划激活、src/implementation-entry.ts 在实现或重规划实际进入及 resume 成功、src/project-flow-cancel.ts 在 didArchive 为真时确认交接。原流程只读回显、取消确认及启动失败不提交。新建规划在 src/plan-create.ts 将一次性调研许可与原探索条目关联，暂挂普通探索注入，仅由现有许可校验放行匹配的调研及受控创建，不能放行其他流程工具。投递不是成功；仅在 src/plan-entry.ts 完成绑定并激活时提交退出。未批准、启动失败、CLI 失败或只有骨架时，在许可最终释放路径（不含中间重试）或 plan-create.ts 的 context 因新增普通输入使许可失效时（以先到者为准）按第 4 项恢复原探索，确保下一输入适用正确策略。利用 index.ts 中先注册 plan-create、后注册探索 context 处理器的顺序（调整现有注册顺序），失效时先撤销并移除许可、等待幂等释放与探索恢复，再由探索处理器投影该次输入，不能等到 idle；旧许可不得继续阻断探索工具。
4. 在目标流程即将取得策略前标记交接，保存探索条目及原 profile，先按现有规则归还临时策略，让接管者保存正确的前置值，避免后续恢复到无主探索策略。区分本次内部策略写入和外部选择；交接期间仍限制旧探索工具，不向目标启动消息注入探索指令。成功时在目标首个请求前解除探索拦截，不再写 profile；cancel 无接管者时归还策略。resume 在原生恢复调度前处理：在 implementation-entry.ts 的恢复准备钩子内，已绑定 direct 复用审计的提前成功返回前也须归还探索策略并确认原操作者 profile，否则拒绝恢复；不依赖再次 acquire 或 activate。原生恢复成功提交退出，拒绝按下述规则回退。若目标拒绝或失败，待其清理完毕后仅在同一会话、分支、原条目且无用户改选时重新取得并验证探索策略，保留原归还目标。恢复失败明确告警并阻止无保护探索。不引入等待回答结束的门槛，目标原有忙碌检查照常执行。

5. 嵌套两层一起退出时直接归还操作者，不经过中间 profile。在 flow-explore.ts 首次 acquire 前通过 index.ts 向 plan-entry.ts 查询同会话同分支受限事务，仅在 hasValidLease() 且实际选择、代际、身份与租约完全吻合时保存事务实例、owner、原 expectedPolicy 和 baselinePolicy；探索写入成功后记录对应探索条目和生效代际。此一次性关联仅用于共同退出，不更新旧租约或恢复执行资格。取消归档前释放、切会话、树和关闭统一从 plan-entry.ts 的 release 在计算 keepSelection 前调用联合清理；探索侧离开钩子先到时也走同一协调入口，不独自恢复中间 profile。单独退出探索而底层不退出仍按决策 2。
   联合清理同步核对事务、租约快照、上下文及仍由该探索条目持有的实际 opsx-explore 选择和代际；仅已验证同名刷新可更新探索侧快照，异名改选立即作废。匹配时直接 setProfile(lease.baselinePolicy.selectedProfile)，复读验证生效，消费归还记录，禁止随后再写中间值。针对归还后的真实新代际调用 src/mode-transaction.ts 现有 keepSelectionOffer 和 release({keepSelection,...}) 释放旧租约并按原规则处理身份，不再走旧代际 restore；不放宽 matches 或归属检查。真实用户改选走原保留路径；归还失败不宣称成功，沿用现有清理失败处理。两个入口共享同一次清理结果。取消失败仍按决策 4 恢复探索，若底层已释放以实际归还后的选择为基线。

## Risks / Trade-offs

- 同名策略及异步通知可能误判交接：只以入口持有的条目与实际操作结果为准，覆盖新建规划同名接管、失败恢复和手动改选。
- 每轮增加一条提示的上下文开销换取明确的单轮作用域；工具往返不重复注入。通过 SDK 请求记录检查前缀和退出后行为。
