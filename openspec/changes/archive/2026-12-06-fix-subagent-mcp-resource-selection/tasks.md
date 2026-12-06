# 实施任务

## 1. 对齐资源授权和配置

- [x] 1.1 将生成资源的规范名对齐为 `read_<resource>`，并使整服务选择、单项选择与资源过滤复用该名称。更新原有资源命名断言，在 fork-only 回归中覆盖 `WINDOWS.md`、资源 include/exclude、单项选择、拒绝旧资源名与保留普通 `get_guide`；运行相关计划器测试。
- [x] 1.2 按 adapter 规则合并跨来源的同名服务并解析全局 `settings.exposeResources`，在校验缓存前应用服务级优先规则。运行解析测试，证明未设置、服务级 `false`、全局 `false` 和服务级 `true` 覆盖均得到预期授权，且超过本地上限或 adapter 声明 TTL、不可复用或哈希不符的缓存都不参与授权或资源过滤。
- [x] 1.3 在 fork 文档说明整服务声明无需修改、单资源选择器及资源过滤需用 `read_`、全局默认可由服务覆盖；用上述测试中的选择器和配置核对示例。按实际源码归属维护 `subtrees/pi-subagents.json` 的重放与非重引入记录；用子树差异审计验证没有新增未声明偏离。

## 2. 验证真实后台子会话

- [x] 2.1 在隔离的 Pi 环境中，用固定版本 `pi-mcp-adapter@7.0.1` 和本地 stdio fixture 生成有效元数据并启动 `async: true` 子代理。断言默认配置下模型可见的工具和两次调用结果；断言服务级关闭及全局继承关闭时工具集只包含普通工具，服务级显式开启能覆盖全局关闭；对同一个默认配置用例记录修复前的缺失注册名与修复后的成功结果。
- [x] 2.2 为本地后台 adapter 路径复用首轮模型调用守卫。用已解析但未注册的负例证明具体注册名可见且模型调用计数为零（包括恢复长历史后尝试的压缩摘要）；显式 npm 扩展和 Pi 内置 MCP 的既有回归通过。运行聚焦测试、`pnpm --filter @xzzpig/pi-subagents run typecheck`、`pnpm run audit:fork-divergence` 和 `openspec validate fix-subagent-mcp-resource-selection --strict`，不将跳过的真实 adapter 回归视为通过。

## 验证记录

- **修复前，同一默认用例：** 从 `f22006962d` 的未修改源码构建，启动真实 Pi 1.6.0 + adapter 7.0.1。子代理转录报告 `Resolved MCP direct tools missing from the child registry: fixture_get_windows_md.`；固定响应 provider 实际只看见 `fixture_get_guide`。基线日志是 `/tmp/fork-mcp-resource-baseline.log`，诊断原文在 `/tmp/fork-mcp-resource-smoke-C02T3c/sessions/subagent-artifacts/`。
- **修复后，真实回归 14/14：** 默认配置实际调用 `fixture_get_guide` 和 `fixture_read_windows_md`，分别得到 `FIXTURE_GUIDE_CONTENT` 和 `FIXTURE_WINDOWS_CONTENT`。服务级关闭和全局继承关闭只得到普通工具；服务显式开启覆盖全局关闭；单资源选择只得到资源工具。负例只从子进程的 adapter 注册中移除资源，后台运行以缺少 `fixture_read_windows_md` 失败，provider 调用计数为零。日志是 `/tmp/fork-mcp-resource-final-mixed.log`，新会话负例状态文件是 `/tmp/fork-mcp-resource-smoke-ccQtqv/run.json`。
- **资源过滤反例：** `fixture-mcp` 的旧编码前缀排除 `fixture_2d_mcp_read_*`，以及 `fixture` 的包含规则 `get_guide` + `mcp_read_*`，修补过滤前两例都因虚假缺失资源而阻止启动（`/tmp/fork-mcp-resource-filters-red.log`）。修补后两例均启动，并且只调用普通工具，返回 `FIXTURE_GUIDE_CONTENT`。聚焦测试也验证了其他服务的当前拼写优先于旧资源别名。
- **TTL 与缓存目录：** 使用 stdio 服务返回 TTL，由真实 adapter 写入缓存。对同一份缓存分别比较 adapter 注册结果与子代理计划：两份目录都新鲜时选择普通工具和资源；未选中服务过期后，它的旧目录不能遮蔽资源排除规则，结果只剩普通工具；选中服务也过期后，不再授权任何工具。聚焦回归同时检查哈希不符、本地七天上限、较短 TTL、零 TTL、私有条目和发现失败。
- **实际哈希失配：** 对同一份真实 adapter 生成的新鲜缓存，只修改 `openUi`。旁路服务设为 `false` 后只保留普通工具；选中服务设为 `false` 后不授权任何工具；显式 `true` 保持原缓存有效。修复前实测旁路配置仍错误保留资源（`/tmp/fork-mcp-resource-hash-red.log`），修复后两端解出的工具集一致。另逐项比较了 stdio、HTTP 和 socket 配置的实际 adapter 哈希。
- **跨来源的生效配置：** 在全局配置禁用资源、项目配置重复 `command` 和 `args` 但不覆写资源设置时，真实 adapter 与计划器都拒绝实际开启资源的缓存，且都接受实际关闭资源的缓存并只选择普通工具。项目显式改为开启时，关闭资源的缓存再次失效。修复前相反的结果见 `/tmp/fork-mcp-resource-layer-red.log`；两份缓存由同一真实 stdio fixture 分别发现生成。
- **配置模式：** 同一项目 `.mcp.json` 关闭资源：普通模式接受关闭缓存并拒绝开启缓存；exclusive 模式接受开启缓存并拒绝关闭缓存。两端均在同一组真实缓存上验证，修复前 exclusive 仍拒绝有效开启缓存的日志见 `/tmp/fork-mcp-resource-exclusive-red.log`。真实 exclusive 后台子会话也实际调用两个工具并取得两份内容。
- **共享配置与 JSONC：** 对照同一组真实 adapter 缓存，分别通过 `.agents/mcp.json`、`.agents/mcp/mcp.json` 和带 BOM、注释及末尾逗号的 adapter 配置关闭资源。三种来源均接受关闭缓存并只授予普通工具，同时拒绝开启缓存；旧实现拒绝第一种有效配置，见 `/tmp/fork-mcp-resource-sources-red.log`。
- **实际工作目录：** 同一份真实缓存中，子目录的 `.mcp.json` 关闭资源时，真实 adapter 和计划器都接受关闭缓存、拒绝开启缓存。未显式开启上级发现时不使用项目根配置；用户级 `ancestorConfigRoots` 明确允许后才读取上级配置。实际从子目录启动后台子会话也只调用普通工具；修复前拒绝有效缓存的日志见 `/tmp/fork-mcp-resource-cwd-red.log`。
- **恢复长历史的负例：** 真实 fork 后台子会话保留长历史，`compaction.log` 证明到达 Pi 的压缩准备。修复前固定 provider 收到一次摘要请求（`/tmp/fork-mcp-resource-compaction-red.log`）；修复后仍报告 `fixture_read_windows_md` 缺失，且摘要和正常轮次总调用次数为零（`/tmp/fork-mcp-resource-smoke-4goSJs/`）。
- **混合必需工具清单：** 真实 adapter 正常注册两个工具，同时声明一个未注册的 `unregistered_local_tool`，且无显式 npm 扩展。修复前新会话发起正常模型调用，恢复长历史的会话发起摘要调用（`/tmp/fork-mcp-resource-mixed-red.log`）；修复后分别在 `/tmp/fork-mcp-resource-smoke-IwvUyq/` 和 `/tmp/fork-mcp-resource-smoke-Ih92nE/` 报出缺失名，provider 调用均为零。
- **其余门禁：** 聚焦测试 76/76（含显式 npm 扩展启动与恢复，日志 `/tmp/fork-mcp-resource-mixed-focused.log`）；原生 Pi 内置 MCP 回归 6/6（日志 `/tmp/fork-mcp-resource-mixed-builtin.log`）；类型检查、fork 差异审计（`pi-subagents: checked=1060 ... undeclared=0 stale=0`）、OpenSpec 严格校验与文档格式检查均通过。

复跑真实用例：先构建 `@xzzpig/pi-components`（`run build`）和 `@xzzpig/pi-subagents`（`run build:pkg`），将 `PI_SUBAGENTS_NATIVE_PI_ROOT` 指向 Pi npm 包目录、`PI_SUBAGENTS_MCP_ADAPTER_ROOT` 指向隔离安装的 `pi-mcp-adapter@7.0.1` 包目录，运行 `direnv exec . node --test packages/pi-subagents/test/smoke/fork-mcp-resource.test.ts`。设 `PI_SUBAGENTS_KEEP_MCP_SMOKE=1` 可保留每个隔离运行的日志。
