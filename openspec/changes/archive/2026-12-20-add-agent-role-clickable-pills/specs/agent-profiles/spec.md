## MODIFIED Requirements

### Requirement: 角色切换命令

主会话 SHALL 提供三个图形化切换命令：`/role`（agent 角色面板）、`/sandbox-profile`（sandbox profile 单选）、`/permission-profile`（permission profile 单选）。所有命令在 TUI 模式下 MUST 渲染可导航的选择器：`j`/`k`/`↑`/`↓` 导航、`Enter` 确认、`Esc` 取消。`/role` 面板 MUST 列出所有可发现的 agent（含其他插件运行时注册的 agent），并为每个 agent 显示其声明的 sandbox 与 permission profile 徽章；所有选择器 MUST 提供 `none` 清除选项。`/role` 无参调用 MUST 显示当前角色状态（当前 agent 名与已生效的 profile，或 none）。

#### Scenario: 通过面板切换 agent

- **WHEN** 用户在 TUI 模式下执行 `/role` 并选择一个 agent
- **THEN** 选择器关闭，该 agent 成为当前主会话角色，所有配置广播立即执行

#### Scenario: 通过面板清除角色

- **WHEN** 用户在 `/role` 面板中选择 `none`
- **THEN** 当前 agent 角色被清除，agent 身份与其声明的 profile 失效，底部恢复三个入口，按现有选择显示仍保留的显式配置

#### Scenario: 单独切换 sandbox profile

- **WHEN** 用户执行 `/sandbox-profile` 并从列出的全局注册表 profile 中选择一项
- **THEN** 该 profile 作为显式 sandbox profile 应用到主会话，不影响当前 agent 身份

#### Scenario: 单独切换 permission profile

- **WHEN** 用户执行 `/permission-profile` 并从列出的全局注册表 profile 中选择一项
- **THEN** 该 profile 作为显式 permission profile 应用到主会话，不影响当前 agent 身份

### Requirement: 内存态角色与优先级

主会话角色状态 MUST 为内存态（session-scoped）：重启 Pi 后自动回到 none，不写回任何配置文件。角色状态由三个可空字段组成：agent 名、显式 sandbox profile、显式 permission profile。生效配置的优先级 MUST 为：显式设置 > agent 文件声明 > 无。切换 agent MUST 重置所有显式覆盖（完整换装语义）：agent 声明成为唯一来源。

#### Scenario: 显式设置覆盖 agent 声明

- **WHEN** 当前角色为某 agent（其声明 sandbox profile `A`），用户随后单独切换 sandbox profile 为 `B`
- **THEN** 主会话 sandbox 生效 profile 为 `B`（显式覆盖 agent 声明）

#### Scenario: 切换 agent 重置显式覆盖

- **WHEN** 用户已单独设置 sandbox profile `B`，随后通过 `/role` 切换到声明 sandbox profile `C` 的另一个 agent
- **THEN** 显式设置被清除，主会话 sandbox 生效 profile 为 `C`

#### Scenario: 重启后回到 none

- **WHEN** Pi 进程重启并再次启动同一会话目录
- **THEN** 角色状态为空（none），TUI 展示三个 none 入口，权限与沙箱策略回到默认合并结果

### Requirement: 底部状态栏可见性

所有 TUI MUST 在会话开始或恢复及选择改变后按当前内存选择发布独立状态。每项仅包含类别图标与名称，空值显示 `none`。有 agent 时 MUST 仅发布角色并移除两个配置状态；无 agent 时 MUST 发布角色、沙箱、权限三项。不得附加统计、文字标签或运行警告，既有异常通知不变。headless（print/json）MUST NOT 渲染。装饰性失败 MUST 被隔离，不影响会话、命令和广播。

#### Scenario: 展示当前 agent

- **WHEN** 选择 worker 后又显式覆盖配置
- **THEN** 仍只有 `👤 worker`，不展示配置细节

#### Scenario: none 不展示

- **WHEN** 清除当前 agent 后角色为 none
- **THEN** 不展示先前的 agent 名称，但保留 `👤 none` 和两个配置入口

#### Scenario: 空选择与手动配置

- **WHEN** 新建或恢复会话时选择为空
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

### Requirement: 角色状态点击入口

TUI 中有 Starline 药丸 API 时插件 MUST 自动注册三个动作，优先于同键命令映射，直接打开对应无参命令的选择器，不增加中间菜单。点击本身 MUST NOT 修改选择；确认、清除、取消和不可用通知沿用原命令。插件 MUST 使用独立于原生 sandbox 的键，不修改用户配置。

#### Scenario: 入口映射

- **WHEN** 用户分别点击可见的角色、沙箱或权限入口，包括 none
- **THEN** 分别进入 /role、/sandbox-profile 或 /permission-profile 的无参流程，取消不改变选择，确认后刷新显示

#### Scenario: 隐藏原生沙箱

- **WHEN** 用户仅将原生 sandbox 状态设为 off 且未选择角色
- **THEN** 新沙箱入口仍可见可点击，无需配置点击命令

#### Scenario: 可选集成不可用

- **WHEN** 无 Starline API 或动作注册失败
- **THEN** TUI 仍发布相同状态，原命令仍可用，不要求点击能力
