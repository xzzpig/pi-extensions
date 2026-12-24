# 本地全包检查中的 sandbox-runtime 分层

## Why

外层沙箱能运行嵌套 bubblewrap，却可能无法再注册 seccomp 监听器；外网不可达也不意味着本地代理坏了。当前全包检查无法区分这些环境限制与真实回归。

## What Changes

- 为本地 `--pack --check-all` 增加显式参数 `--local-sandbox-checks`，按能力运行支持的 sandbox-runtime 用例，逐项说明缺失覆盖。
- 隔离测试 HOME、SSH 配置及 Bun 进程，适配 NixOS 测试执行路径，保留本地代理与拒绝断言。
- 默认检查和直接测试不降级，CI、发布拒绝新参数。部分成功不可标为完整通过。

## Capabilities

### New Capabilities

- `sandbox-runtime-verification`：全包检查中 sandbox-runtime 的本地能力选择、隔离、报告及严格边界。

### Modified Capabilities

无。现有设备透传与写拒绝诊断不涉及仓库测试入口。

## Impact

影响 `scripts/release.mjs`、仓库测试工具、`docs/automatic-publishing.md` 及必要的 `packages/sandbox-runtime/test/` 接缝。不改生产沙箱、权限、发布产物接口或 CI 的执行方式。
