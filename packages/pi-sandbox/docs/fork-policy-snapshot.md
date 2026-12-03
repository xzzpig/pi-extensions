# 会话有效策略快照（fork）

`getSandboxService(sessionId).getPolicySnapshot()` 返回冻结的 v1 副本：

- `sessionId` 与单调 `generation` 标识会话和有效策略代际。
- `selectedProfile` 只是选择，不表示隔离已开启。
- `initialized` 同时要求真实 manager 初始化完成、扩展启用／初始化状态有效、无进行中的重置或初始化、无初始化／更新失败。
- `filesystemEnforced` 还要求实际已应用配置未设置 `filesystem.disabled`。
- `writeBoundary.allowWrite`／`denyWrite` 来自 manager 的公开 `getFsWriteConfig()`（含平台默认路径与运行时 glob 处理），不是重新读取磁盘配置的预测值；数组和外层对象均冻结。
- 初始化错误仅返回不含原始配置／凭据的通用诊断。快照不提供网络或认证配置。

读取不选择 profile、不启用沙箱、不更新代际。有效 profile 选择及 manager 初始化／更新／重置会更新代际；注销后注册查询不可用，已持有的服务 getter 也拒绝继续读取。已经取得的不可变值仅是历史副本，不是跨会话授权凭证。

`setProfile` 原语义不变：关闭时可记录合法选择并返回隔离未生效警告，但不会强制开启；无快照方法或未知协议版本的服务不能作为“隔离有效”的证明。

契约测试组合了真实 SDK 会话、真实服务注册表、真实 sandbox manager 和底层生命周期测试；初始化失败另有显式故障注入。它们不替代真实 Pi/TUI 的越界写拒绝验收。行为契约见 OpenSpec `agent-profiles` 与变更 `harden-opsx-flow-lifecycle`。

未初始化时边界数组为空，不能当作授权决定；`filesystem.disabled` 生效时写入边界反映运行时不施加文件系统限制，但 `filesystemEnforced` 仍为 false。消费者必须先核对会话、协议和有效隔离标志。刷新失败后，资源清理不再只依赖已被清零的 initialized 展示状态，shutdown 仍重置拥有的 runtime。

OpenSpec 调用方用实际快照展示 `/opsx:flow` 的 plan、implement 和 status，配置白名单只代表请求，不能盖过实际 deny 或同名用户 profile。direct 保留操作者策略，并不等于关闭隔离。候选版本不替代 v1 接口验证；没有经过验证的有效快照时，不把 profile 名称当作放行证据。
