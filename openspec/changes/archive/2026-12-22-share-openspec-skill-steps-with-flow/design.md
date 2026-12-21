# Design

## Context

插件下列路径相对 `packages/pi-openspec-x/`。现有 `src/skills.ts` 生成五个 Skill；Flow 有多条不同的投递路径。独立 propose 可自行创建，apply 可要求逐项标记，均不适合作为已绑定流程的无条件指令。

## Goals / Non-Goals

**Goals:** 在模型需要执行对应阶段前提供同源、无冲突的方法正文；保持现有授权与会话语义。

**Non-Goals:** 不改 Skill 发现、缓存冻结、CLI 版本策略、独立调用行为、角色、resume 或持久化协议；不保证模型执行、不新增工具拦截或自动查询。无新依赖或迁移。

## Decisions

### 1. 复用步骤而非解析文件

在已打包的 `src/skills.ts` 将三个 SKILL_BODIES 中的方法提取为按语义命名的英文步骤片段与小型纯渲染函数，供独立和 Flow 两种组合直接引用。将单句里可共用的操作与控制语句拆开（如读取工件与勾选任务），命令参数按目标渲染。共用调查、依赖、逐件生成、读取、冲突及验证等原文；只在不同上下文选择不同控制片段。独立侧保留现有编号、触发描述、schema 提示、guardrails 与行为，archive/sync 不动。Flow 不复制 frontmatter、静态 schema 示例或独立转交语句。使用实际绑定 ID，动态补充路径可指代当前已绑定变更。无需读取缓存、加载同名项目文件或新增 CLI 调用。拒绝全文加覆盖提示（矛盾仍在）和复制另一套摘要（会漂移）。

### 2. 入口与阶段选择

- `src/flow-explore.ts`：两条入口保持原启动身份、主题、策略确认和清理。仅在 before_agent_start 确认本次探索成功的返回处，用单个 message 取代 systemPrompt 返回值。使用 Pi 原生 custom 消息（customType 为 `pi-openspec-x/explore-instructions`，display 为 false），不复用作为用户主题的 explore-input。正文开头明确仅适用于本次探索及工具往返，到本轮结束即失效、不可用于后续请求；其后完整保留当前非目标、验收、禁令原文、转 plan 和共用探索步骤，包括先查列表、按需查规格与状态、无根仅讨论。不得修改主题、系统选项、工具或技能，不另发回合或排队。
- `src/plan-create.ts`：在 START 受控提示中组合 propose 的问题理解和 list 调查，缺根停止，不生成建目录命令，保留显式 ID 和用户附言。仅成功绑定后工具结果经 `src/plan-entry.ts` 取得完整规划合同。
- `src/plan-flow.ts`：在 renderPlanModeContract 中替换按需查询句，沿用需求优先、审查、不得实施。读取 status --change … --json 的 applyRequires 和 requires 传递依赖，按序只处理所需新增或修订项；逐件执行 openspec instructions <artifact> --change … --json，重读依赖，依输出路径、模板和规则写入，不复制约束文本，逐件刷新状态。requirements.md 即便在 schema 中也不允许直接写；与受控范围或路径冲突时停止说明。普通已有计划和 replan 沿用 plan-entry 的合同追加。完整合同限定：若本轮仅补编排则只对 design 适用。renderDelegationPlanningInstructions 复用限定到 design 的方法，覆盖已有活动计划的 supplement（不依赖历史合同），工件不全则按完整规划继续。保持原有临时/成功后提交的消息时机与审查条件。
- `src/implementation-entry.ts`：把首次 instructions 中任务执行和模式约束抽为可复用执行段，组合 apply 的 status、instructions apply --change … --json、读盘、阻塞、验证、再查 status 步骤。限定在原生目标和任务确认后执行；外部指令只在已审范围内有效，不能改写需求、授权额外操作或用 CLI 进度代替 Goal-X。direct 按序执行，agent 传递相关规则、ID、范围、依赖及验证给 worker，主会话核验，不自行写源码或执行写项目的检查。冲突停止协商；归档提示仍等独立审计通过。保留首次启动原样的目标和任务 JSON，方法置于载荷外。
- 显式 implement 交接不经过首次 instructions。在同文件成功确认 successor、激活 lease 的同步分支，向该主会话追加执行段（pi.sendMessage，triggerTurn: false），使用继承模式和绑定 ID，不含创建目标或设置任务段，不改 objective、审核摘要、任务和普通 resume。交接取消、未确认时不投递。用宿主测试核对首个后继执行请求，不能仅断言 UI 通知。

## Risks / Trade-offs

- Pi 1.5.2 的 before_agent_start 返回 systemPrompt 会强制替换请求头；返回 message 由宿主在触发主题后追加并纳入历史，模型侧按 user 上下文处理。显示隐藏不等于不发送。禁令不再依赖 system 角色，保留 Sandbox 和工具拦截；提示本身不提供强制执行保证。保留一次说明会占用少量历史空间，但临时插入再删除会破坏后续前缀。结束、失败清理均不重写已提交历史，未启动的输入不预写说明。Plan/Implement 维持现有增量投递。
- 在 `test/plan-create-sdk.test.ts` 将原 system 专属断言替换为作用域、原禁令及方法在同一条新增消息的断言。保留空会话首主题、取消聚焦路径、失败后同文重试的覆盖。另设 Pi 1.5.2 本地 provider 长会话用例：先用多轮普通对话形成至少 16 KiB 可辨识历史，再跑普通基准请求、探索、至少一次工具结果续请求、退出后普通请求。固定模型和工具，禁用压缩及动态干扰；深拷贝每次 streamSimple 的实际输入，逐次断言上一请求 messages 等于下一请求的等长前缀，system 全文与工具声明（含顺序）一致，冻结 Skill 描述未变。核对会话分支仅新增一条专用说明、原主题不变、退出后仍在原位且不重新套用，策略恢复。检查内容而非仅计长度或查关键词。该测试隔离 OPSX 影响，不承诺远端命中率。
- 提示不能保证遵循；验收看实际模型上下文的必要操作与禁止语义，而非要求真实模型调用 CLI。重点回归补充编排、交接及失败路径，避免只测渲染器。
