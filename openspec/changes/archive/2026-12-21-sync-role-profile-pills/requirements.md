# 同步角色药丸与选择器中的会话 Profile

## 目标与展示约定

- `pi-agent-role` 的 TUI 药丸与 `/role`、`/sandbox-profile`、`/permission-profile` 选择器使用当前会话的 Sandbox 和 Permission 提供方选中的名称，而不是仅显示 Role 最近写入的选择。名称表示已选配置，不保证隔离或权限策略已生效。未选择显示 `none`；Sandbox 禁用但已选时仍显示名称，切换等待期间允许短暂显示候选名，完成或失败回滚后自动刷新为提供方最终返回的名称。不额外维护成功历史或特殊处理并发回滚。
- 调整 `agent-profiles` 中的启动、恢复及底栏可见性约定。Role 内存选择为空不代表提供方没有选择。没有 Agent 时显示角色和两个配置入口；有 Agent 时保留角色，分别仅显示与 Agent 声明不同的配置项。手动覆盖、外部临时切换和清空均按名称比较，恢复一致后隐藏对应项。
- 选择器摘要显示当前名称，列表中存在该项时标记为当前。OPSX 正常注册的 `opsx-explore` 可在 Sandbox 列表中标记。若当前名称不在手动可选范围（例如仅受信任项目定义的 Permission Profile），摘要仍显示名称，不误标 `none`，不扩展可选范围。

## 同步与写入边界

- 使用 Pi 原生 `pi.events`，由 `pi-sandbox` 和 `pi-permission-system` 维护会话级事件接口，Role 消费通知。按会话隔离，启动或恢复时获取已有选择，兼容提供方与 Role 的不同加载顺序；旧版提供方缺少事件时尽力读取已有信息。
- Sandbox 在服务可用和切换结束（包括失败回滚）时发出刷新通知，Role 查询当前会话的 SandboxService。OPSX 切换到 `opsx-explore` 等配置和退出时恢复原配置，药丸与选择器随之更新。
- Permission 提供选择查询请求与响应，遵循权限系统已有的固定选择、环境变量及 Agent 声明解析。若 Role 已清除角色但权限系统仍使用缓存身份选中 `locked`，药丸仍显示 `locked`；不在展示层自行推断身份已失效，也不强求不同启动顺序下提供方的选择相同。收到变更事件立即更新；直接改环境变量而未发事件时，在打开选择器或下一轮 Agent 启动时重读。不轮询、不拦截环境变量写入。
- 展示同步不回写 Role 选择或策略。`/permission-profile` 只修改权限配置，不重新应用 Sandbox 或重写 Agent 身份；`/sandbox-profile` 同理。`/role` 仍整体切换角色及配置。

## 非目标

不改变权限裁决、沙箱隔离、注册表、信任规则或 OPSX 策略；不要求 OPSX 或 Starline 专门适配，不修改用户的 Starline 配置。
