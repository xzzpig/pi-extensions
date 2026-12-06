# 提案：修复子代理的 MCP 资源工具选择

## Why

后台子代理声明 `mcp:<server>` 时，会把文档资源解析成 `get_<resource>`；`pi-mcp-adapter` 却注册 `read_<resource>`，导致子代理在首轮模型调用前报缺少工具，即使普通 MCP 工具都可用。操作者不应为了启动子代理而枚举并维护整个服务的普通工具列表。

## What Changes

- 与 `pi-mcp-adapter` 对齐生成的资源工具名称：整服务选择、单资源选择和资源工具过滤均使用 `read_<resource>`；不把普通 MCP 工具的 `get_*` 名称改写成 `read_*`。
- 对齐 `exposeResources` 的生效规则：服务级配置优先于全局 `settings.exposeResources`，两处均未设置时允许选择资源。按生效配置验证元数据缓存。
- 保留严格白名单和启动校验。选择了但未注册的必需工具仍阻止启动，不通过忽略缺失资源或添加 `get_` 别名来掩盖错误。
- 用真实 adapter、后台子会话和本地 stdio 测试服务验证，覆盖普通工具调用、资源读取、关闭资源和缺失必需工具。

## Capabilities

### New Capabilities

- `subagent-mcp-tool-selection`：定义后台子代理如何选择由 `pi-mcp-adapter` 注册的 MCP 工具，以及如何在启动时处理不匹配的注册表。

### Modified Capabilities

无。该契约属于子代理工具授权，不改变扩展加载、上下文注入或 Goal-X 审计代理的专用规格。

## Impact

涉及 `packages/pi-subagents` 的 adapter 路径、资源授权解析和测试。以 `pi-mcp-adapter@7.0.1` 为回归基准；不改 Pi 内置 MCP、adapter 本身、扩展加载机制或 Windows 驱动，不新增运行时依赖。
