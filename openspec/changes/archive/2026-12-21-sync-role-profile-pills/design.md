# Design

## Context

`openspec/specs/agent-profiles/spec.md` 的原底栏契约只投影内存选择。`packages/pi-openspec-x/src/research-policy.ts` 和 `mode-transaction.ts` 直接调用服务，所以不能用 Role 命令执行次数推断当前名称。权限系统还可能固定启动选择或使用 Agent 声明。工作区已有未提交的候选修改，实施时逐项核对、复用并补缺，不把候选实现当作验收依据，不重置工作区。

## Goals / Non-Goals

- 提供方负责选中名称，Role 负责展示与显式操作；同一会话的两个配置通道独立。
- 不把名称解释为策略有效性，不更改任何裁决、注册表、信任门、OPSX 流程或 Starline 设置。不引入定时器、环境拦截器、跨插件硬依赖或第二套订阅框架。

## Decisions

### 会话和事件时序

使用 `pi.events` 而不是 OPSX 特例。事件均带非空字符串 `sessionId`，不传策略内容。TUI Role 在启动时绑定监听，再查询；提供方就绪主动发布，覆盖相反的加载顺序。恢复时重新绑定，关闭时释放会话监听并作废旧上下文；若使用扩展级监听，则只转发到当前绑定。忽略无 ID、格式错误、非当前会话和关闭后消息。每次绑定有独立代次，异步读取以各通道最新请求为准，提交前核对绑定与代次；不得用较晚返回的 Sandbox 读取覆盖较新的 Permission 通知。事件处理只更新投影，不能触发命令或循环请求。

### Sandbox：通知后查询

`packages/pi-sandbox/src/extension.ts` 仅向 `src/fork-policy-snapshot.ts` 的 publish 传入发射器。在服务入表后、当前注册的 setProfile 调用结束时（包括失败回滚）发布 `pi-sandbox:profile-changed:v1`，载荷 `{sessionId}`。它只是重读通知，不表示成功。包装层在 finally 通知，过期发布者不通知，隔离发射异常并保留原结果、异常和失败关闭处理。`packages/pi-agent-role/src/sandbox-service.ts` 按 ID 读取现有 getProfile()，区分明确 undefined 与缺少读取能力，Role 命令结束也重读。等待期间允许看到预写候选，结束后不需下一次交互即对齐最新读数。普通回滚显示原名；重叠失败也以服务最终返回为准，不增加稳定值接口、历史记录或并发调度。

### Permission：提供方查询与通知

`packages/pi-permission-system/src/policy/profile-scope.ts` 沿用既有选择分支返回所选名称；`permission-manager.ts` 在解析缓存中保留名称，提供只读 getter。沿用已固定的启动选择（含固定为空）或实时环境输入及现有受信任项目 Agent、全局 Agent 回退，不能从最终规则反推名称。使用与当前会话权限解析一致的 Agent 上下文，读取不写身份、修改缓存键或改变裁决。

`src/index.ts` 在现有生命周期接入 `src/fork-profile-events.ts`。TUI 启动完成且固定选择已处理后及收到同会话 `pi-permission-system:profile-request:v1` `{sessionId}` 时，即使同值也用 `pi-permission-system:profile-changed:v1` `{sessionId, profile: string | undefined}` 回答，显式保留空值字段。在 `before_agent_start` 等待 `agentPrep.handle` 完成后再重读，保留其原始返回与异常。`src/handlers/before-agent-start.ts` 已调用 `session.resolveAgentName` 处理当轮系统提示；事件桥使用只读 getter，按权限提供方已有顺序读取当前有效身份条目，否则使用 `src/session/permission-session.ts` 的 lastKnownActiveAgentName。即使最近条目为 null，若权限系统仍按旧缓存选择 locked，显示 locked，不自行作废缓存。若当轮提示解析出新身份，使用更新后的缓存；查询不调用会修改身份的解析器。两种启动顺序均同步各自提供方的结果，不要求缓存相同。变化则发布。Role 在启动、恢复、任一选择器打开前和本地写入完成后请求；Pi 同步监听直接答复，通知只更新 Permission 项。直接改环境不会自行产生事件，不承诺两个边界之间发现静默写入。停用时取消绑定；不影响原生命周期返回值。

### 展示和命令

`packages/pi-agent-role/src/extension.ts` 分开保留 RoleSelection、Agent 声明和观察值；从 `discovery.ts` 的候选字段 `sandboxProfile`、`permissionProfile` 正确映射声明。无服务或旧提供方不响应时，Sandbox 尽力读已有 getter，否则用角色配置；Permission 读现有非空环境选择，否则用已知角色配置。已答复的空选择不能被默认值替换。缺少事件时只承诺能主动读取的信息。可选读取和 UI 失败均不阻断命令。

`src/state.ts` 用当前选择与声明逐项比较，隐藏项以 undefined 撤回，保留原状态键、图标和点击动作。三个面板打开前获取同一投影，`src/ui.ts` 的摘要和当前圆点使用该投影，不把导航光标当作已选。已打开时收到变更则刷新摘要和标记，不改变光标或确认选择；关闭后停止重绘。只从现有注册表构造可选项；若注册表可用但为空而有外部选择，仍给出当前名称和既有 none 清除入口，不把外部名称变成可选项；服务缺失或读取失败沿用不可用通知。

`src/broadcast.ts` 按操作分派。选择或清除角色沿用完整广播和显式覆盖规则；单改或清除某项只写该项，清除覆盖仍按角色声明回退，不追加 active_agent。取消及只读刷新无写入。保留既有警告和失败处理。

## Risks / Trade-offs

- 两个 fork 的维护成本由最小接入点、fork 专属文件及 `subtrees/pi-sandbox.json`、`subtrees/pi-permission-system.json` 的重放说明承担。各包独立升级，先升级提供方即可为旧 Role 保持原行为；旧提供方不能保证外部变更实时同步。
- 环境是进程级输入，事件隔离不改变它的作用域；由权限系统解析固定值，不采信其他会话事件。失败回滚后的原名称不表示旧隔离仍有效，沿用原失败关闭语义。
