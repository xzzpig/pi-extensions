# Design

## Context

以下路径相对 `packages/pi-openspec-x/`。`src/flow-command.ts` 已 await 两条 planNew 路径。`src/plan-create.ts` 目前持有一次性 permit，`src/plan-entry.ts` 在批准后才获取规划事务。`src/agents.ts` 的前台 SDK 子会话与宿主同进程，后台 runner 可独立运行，两者均加载同一个 `src/sandbox-profiles.ts`，其 Bash 检查只接受 Worker。

## Goals / Non-Goals

将文件访问决定交给实际 Sandbox，保留流程及角色边界。不解析 Bash，不把所有扩展授予子代理，不改变已有 change、plan --agent、Explore 的目标取消聚焦逻辑、Worker 默认 Profile、审批与裁决。外部系统副作用不属于文件沙箱保证。

## Decisions

### 主会话：临时策略与单次授权分开

- 从 `src/flow-explore.ts` 抽取策略选择、复验、恢复及流程工具集合到 `src/research-policy.ts`，不复用 Explore 的消息身份和命令入口。复用现有公开 service、`readAppliedSandboxPolicy` 和 `sandboxBashRegistered`；确认会话、实际隔离、无启动错误、预期 Profile 和 Bash 来源。默认 allowWrite 为空，不以列表必须为空作为准入条件。沿用原生临时目录、用户同名配置和会话授权，不重写配置。
- `src/plan-create.ts` 异步登记待启动 permit，记录原策略，发送 START 前选中并验证探索策略；异步返回复核请求身份、项目、空闲和流程冲突，启动钩子复验 token、分支与策略。失败提示并终止。调研中每次工具调用复验，移除 CREATION_READ_TOOLS；沿用 Explore 的流程禁用集合，仅为当前创建工具例外，显式禁止提前更新需求。提示词说明可用沙箱查询及不得手工创建。用户拒绝并要求修改时保持原隔离与重新提交能力。
- 全文批准后再次核实 permit 与隔离，先同步切到交接态，拒绝其他模型工具；按会话和调用 ID 用 Pi 的 tool_execution_start/end 记录实际生命周期（不依赖后置阻断时缺失的 tool_result），排除创建请求自身；若仍有并行调研则不切换，退回调研并允许结束后重新申请，不在工具内等待；关闭时清除遗留记录。先恢复原策略，再调用现有 createInRun，使规划事务保存正确的恢复目标。交接态仅放行匹配父调用 ID、精确命令且通过 assertPolicy 的内部 Bash；这是创建授权绑定，不是 Shell 只读分析。激活后沿用现有 Goal 限制、requirements 保护与同回合规划，探索清理不再碰规划租约。
- 发送失败、非匹配输入、分支/会话变化、结束与取消共用幂等清理。先使旧授权失效，未结束的调研禁止继续使用已恢复权限；在工具结束或会话停稳后恢复，按原会话 service、permit 所有者和策略版本判断，不覆盖外部切换。恢复失败明确报错并停止交接；CLI 已建但激活失败沿用已有显式重试提示。不能只删白名单，否则会在原会话可写策略下执行。

### 子代理：声明策略，不重复执法

- `src/agents.ts` 的三个只读定义在原工具中直接增加 bash，保留 read-only、原有隔离设置、最终审计进度扩展及共用子入口。`src/agent-prompts.ts` 明确仅用于调研。Worker 工具不变。
- `src/sandbox-profiles.ts` 保留 Profile 注册，删除子入口的整个 Worker tool_call 检查，不新增任何角色校验。Worker 默认 denyWrite 仍含 openspec，Reviewer 默认 allowWrite 为空；同名配置优先。不为加载失败设计额外状态工具、命令代理、动态激活或跨进程保障。底层若未执行隔离，OPSX 不提供第二道文件系统防线。
- 前台共享进程，后台可独立运行。子入口初始化仅注册默认定义；以子会话 `session_start` 的 `ctx.cwd` 调用 `loadOpsxConfig({cwd:ctx.cwd})` 注册项目定义，不能使用宿主 cwd 读取项目配置。若 Sandbox 已先完成选择，使用该会话公开服务重新应用已选的 OPSX Profile，使注册顺序不影响配置；若尚未选择，由后续原生启动加载。注册与应用紧邻，勿跨异步等待混入其他项目定义。用户同名定义仍由 Sandbox 优先解析，不读取或复核执行边界。保留原生加载错误处理。
- `src/native-plan-review.ts` 的 decodeTerminal 对失败附带可用的有界文本 terminal.error，保留超时、取消分类，不将错误解释成结构化结果。最终审计沿用 Goal-X 的原生结果；只有取消信号时不推断原因，不增加通信通道。

## Risks / Trade-offs

显式允许项目写入的配置可让 Bash 获得实际写权限，Worker 的同名覆盖也不再被 OPSX 拦截。README 提醒需要原限制的用户保留默认 Worker 定义或显式拒写 openspec/。不改变主会话需求文件单独保护。无需数据迁移，回滚本包恢复旧行为。
