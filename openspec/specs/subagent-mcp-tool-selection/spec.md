# subagent-mcp-tool-selection Specification

## Purpose

定义本地后台子代理如何从 `pi-mcp-adapter` 提供的服务选择普通工具与资源读取工具，使声明的授权与子会话实际注册的工具一致，同时保留可验证的启动前白名单。

## Requirements

### Requirement: 生成的资源工具使用 adapter 的名称

后台子代理通过 `pi-mcp-adapter` 使用 `mcp:<server>` 或 `mcp:<server>/<tool>` 时，系统 SHALL 以 adapter 的 `read_<resource>` 基础名处理生成的资源工具，并以 adapter 的服务前缀规则得到注册名。资源工具 MUST 遵守 `includeTools` 和 `excludeTools`；普通 MCP 工具的名称 MUST NOT 因本规则被改写，也不为生成的资源工具提供旧 `get_` 别名。

#### Scenario: 整服务选择可调用普通工具和文档资源

- **WHEN** 后台子代理选择 `mcp:fixture`，该服务提供普通工具 `get_guide` 和资源 `WINDOWS.md`，资源可见且使用默认服务前缀
- **THEN** 子代理正常启动，可分别调用 `fixture_get_guide` 和 `fixture_read_windows_md`，不会要求 `fixture_get_windows_md`

#### Scenario: 单独选择资源读取工具

- **WHEN** 子代理仅声明 `mcp:fixture/read_windows_md` 且 adapter 允许该资源
- **THEN** 子代理只获得该选择对应的资源读取工具，不因此获得同服务的普通工具

#### Scenario: 资源工具经过包含和排除规则

- **WHEN** 服务的 `includeTools` 匹配多个 `read_*` 资源工具且 `excludeTools` 排除其中一个资源的注册名
- **THEN** 整服务选择仅授权符合包含规则且未被排除的资源工具

### Requirement: 资源可见性遵循有效配置

系统 SHALL 使用服务级 `exposeResources`；服务未设置时 SHALL 使用 adapter 的全局 `settings.exposeResources`；两者均未设置时 SHALL 默认允许资源。系统 MUST NOT 为有效配置已关闭的服务授权生成的资源工具，也不得因此排除符合规则的普通工具。

#### Scenario: 服务关闭资源

- **WHEN** 服务配置 `exposeResources: false` 且提供普通工具和文档资源
- **THEN** 整服务选择能启动子代理并只授予符合规则的普通工具；显式选择该服务的资源工具不得授权

#### Scenario: 全局关闭资源，服务可以显式覆盖

- **WHEN** 全局 `settings.exposeResources` 为 `false`，一个服务未设置该字段，另一个服务显式设置 `exposeResources: true`
- **THEN** 前者的整服务选择只授予符合规则的普通工具，后者也授予符合规则的资源读取工具；不得仅因继承默认值而拒绝 adapter 为生效配置生成的有效元数据

### Requirement: 必需工具未注册时仍拒绝启动

系统 MUST 在首轮模型调用前验证最终白名单中的必需工具已在子会话注册。解析成功但缺失的 MCP 工具 MUST 以其预期注册名报告，并阻止该子代理正常启动；系统不得静默丢弃缺失项或扩大授权范围。

#### Scenario: 解析成功但子会话未注册工具

- **WHEN** 一个已解析且仍在子会话白名单中的必需 MCP 工具没有注册
- **THEN** 子代理报告缺失的注册名，且不发起首轮模型调用
