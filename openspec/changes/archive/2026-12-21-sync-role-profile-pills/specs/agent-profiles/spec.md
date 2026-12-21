# Spec Delta

## MODIFIED Requirements

### Requirement: 角色切换命令

主会话 SHALL 提供三个图形化切换命令：`/role`（agent 角色面板）、`/sandbox-profile`（sandbox profile 单选）、`/permission-profile`（permission profile 单选）。所有命令在 TUI 模式下 MUST 渲染可导航的选择器：`j`/`k`/`↑`/`↓` 导航、`Enter` 确认、`Esc` 取消。`/role` 面板 MUST 列出所有可发现的 agent（含其他插件运行时注册的 agent），并为每个 agent 显示其声明的 sandbox 与 permission profile 徽章；所有选择器 MUST 提供 `none` 清除选项。`/role` 无参调用 MUST 显示当前角色状态（当前 agent 名与提供方选中的 profile，或 none）。

#### Scenario: 通过面板切换 agent

- **WHEN** 用户在 TUI 模式下执行 `/role` 并选择一个 agent
- **THEN** 选择器关闭，该 agent 成为当前主会话角色，所有配置广播立即执行

#### Scenario: 通过面板清除角色

- **WHEN** 用户在 `/role` 面板中选择 `none`
- **THEN** 当前 agent 角色被清除，agent 身份与其声明的 profile 失效，底部恢复三个入口，按提供方选择显示仍保留的显式配置

#### Scenario: 单独切换 sandbox profile

- **WHEN** 用户执行 `/sandbox-profile` 并从列出的全局注册表 profile 中选择一项
- **THEN** 该 profile 作为显式 sandbox profile 应用到主会话，不重写当前 agent 身份或 Permission 选择

#### Scenario: 单独切换 permission profile

- **WHEN** 用户执行 `/permission-profile` 并从列出的全局注册表 profile 中选择一项
- **THEN** 该 profile 作为显式 permission profile 应用到主会话，不重写当前 agent 身份或 Sandbox 选择

### Requirement: 内存态角色与优先级

主会话角色状态 MUST 为内存态（session-scoped）：重启 Pi 后自动回到 none，不写回任何配置文件。角色状态由三个可空字段组成：agent 名、显式 sandbox profile、显式 permission profile。角色主动应用配置时的优先级 MUST 为：显式设置 > agent 文件声明 > 无。切换 agent MUST 重置所有显式覆盖（完整换装语义）：agent 声明成为唯一来源。

#### Scenario: 显式设置覆盖 agent 声明

- **WHEN** 当前角色为某 agent（其声明 sandbox profile `A`），用户随后单独切换 sandbox profile 为 `B`
- **THEN** 主会话 sandbox 生效 profile 为 `B`（显式覆盖 agent 声明）

#### Scenario: 切换 agent 重置显式覆盖

- **WHEN** 用户已单独设置 sandbox profile `B`，随后通过 `/role` 切换到声明 sandbox profile `C` 的另一个 agent
- **THEN** 显式设置被清除，主会话 sandbox 生效 profile 为 `C`

#### Scenario: 重启后回到 none

- **WHEN** Pi 进程重启并再次启动同一会话目录
- **THEN** Role 内存选择为空（none），TUI 发布三个入口，配置名称取自当前提供方。没有外部选择时三个入口均为 none，沿用默认策略合并；不为显示 none 清除外部选择

### Requirement: 底部状态栏可见性

所有 TUI MUST 在会话开始或恢复及选择改变后按当前角色和会话提供方选中的名称发布独立状态。每项仅包含类别图标与名称，空值显示 `none`。有 agent 时 MUST 发布角色，分别比较每项所选名称与 Agent 声明，仅移除相同项（包括双方都为空），不相同则显示实际选择；无 agent 时 MUST 发布角色、沙箱、权限三项。不得附加统计、文字标签或运行警告，既有异常通知不变。headless（print/json）MUST NOT 渲染。装饰性失败 MUST 被隔离，不影响会话、命令和广播。

#### Scenario: 展示当前 agent

- **WHEN** 选择 worker 后显式覆盖一项或外部临时切换，使该项不同于声明，另一项一致
- **THEN** 显示 `👤 worker` 与差异项；清空已声明项时显示该项 none，恢复声明值后再次隐藏

#### Scenario: none 不展示

- **WHEN** 清除当前 agent 后角色为 none
- **THEN** 不展示先前的 agent 名称，但保留 `👤 none` 和两个配置入口

#### Scenario: 空选择与手动配置

- **WHEN** 新建或恢复会话时角色与提供方选择均为空
- **THEN** 发布 `👤 none`、`🛡️ none`、`🔑 none`
- **WHEN** 未选择 agent，手动选择 strict 和 locked
- **THEN** 发布 `👤 none`、`🛡️ strict`、`🔑 locked`，清除某项后仅该项回到 none

#### Scenario: headless 跳过

- **WHEN** 会话以 print 或 json 模式运行且切换角色
- **THEN** 不产生状态栏渲染，广播与命令结果不受影响

#### Scenario: 状态发布失败

- **WHEN** 设置状态抛错
- **THEN** 命令和广播仍按原流程完成

## ADDED Requirements

### Requirement: 会话配置选择同步

提供方与 Role MUST 使用 Pi 原生事件按 sessionId 同步选中名称。Role SHALL 在 TUI 启动、恢复和打开任一选择器时读取当前选择，收到同会话变更通知立即刷新，不得将观察结果写回角色、身份或策略。先启动的消费者能接收后发布的状态，后启动的消费者能主动读取。旧提供方无事件时 SHALL 尽力使用已有读取能力，不要求轮询。

#### Scenario: Sandbox 注册与切换

- **WHEN** Sandbox 服务发布，或 setProfile 调用结束（含清空、拒绝和失败回滚）
- **THEN** 发布 `pi-sandbox:profile-changed:v1` 携带 sessionId，仅提示重新读取，不代表成功。Role 查询该会话 getProfile()，OPSX 选中 opsx-explore 时显示该名，退出恢复后显示恢复值或按 Agent 规则隐藏

#### Scenario: 选中不等于执行

- **WHEN** Sandbox 关闭但成功记录名称，或切换失败回滚
- **THEN** 显示提供方最终返回的名称；沿用已有警告与失败处理，不声称隔离有效

#### Scenario: 外部切换中途打开面板

- **WHEN** 外部从 dev 尝试切换到 B，刷新等待中打开配置选择器，随后失败且提供方恢复 dev
- **THEN** 等待期间可短暂显示 B，结束后药丸、摘要和当前标记自动回到 dev，无需后续交互；不自行纠正提供方并发回滚结果

#### Scenario: Permission 提供方响应

- **WHEN** TUI 权限提供方就绪、接到本会话 `pi-permission-system:profile-request:v1` 或发现选择改变
- **THEN** 通过 `pi-permission-system:profile-changed:v1` 返回 sessionId 与 profile（未选为 undefined），使用与权限解析相同的固定选择、环境和 Agent 声明优先级，不发送规则

#### Scenario: 角色清除不替代权限系统的选择

- **WHEN** Role 已清除 Agent，但权限提供方仍通过缓存身份选中 locked
- **THEN** 显示 👤 none 和 🔑 locked，不从角色为空推导出权限为空；当提供方按新一轮提示解析出其他配置时跟随更新

#### Scenario: 静默环境更新

- **WHEN** 直接修改权限环境选择，未发事件
- **THEN** 下一次打开任意选择器或启动下一轮 Agent 时重读；固定选择仍按权限系统既有行为解析，不拦截环境写入

#### Scenario: 选择器与列表边界

- **WHEN** 打开任意角色或配置选择器
- **THEN** 当前摘要显示提供方选中的名称，即使药丸因一致而隐藏；配置列表标记对应选项，包括正常注册的 opsx-explore。已选名称不在可选范围时只在摘要显示，不增补选项，不标记 none；真正未选才标记 none

#### Scenario: 会话隔离

- **WHEN** 其他会话发出通知，或上一会话的异步查询在切换后才返回
- **THEN** 不得改变当前会话显示或选择
