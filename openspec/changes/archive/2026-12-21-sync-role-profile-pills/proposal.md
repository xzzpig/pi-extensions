# Proposal

## Why

OPSX 通过 SandboxService 切换和恢复配置，没经过 Role 的本地选择。只显示本地选择会让用户看到旧名称，单改权限时还可能把临时沙箱改回去。

## What Changes

- **BREAKING**：替换“有 Agent 一律隐藏配置、空角色启动一律三个 none”的展示约定。按提供方所选名称显示，与 Agent 声明一致的项才隐藏。
- 三个选择器使用同一当前摘要；不扩展手动列表，不把选中名称当作执行保证。
- 两个提供方通过会话级 Pi 事件同步，兼容不同加载顺序。Sandbox 切换完成后按服务最终读数刷新；Permission 按提供方实际使用的身份显示，包括仍在使用的缓存身份。单项命令只写该项，观察不回写。

## Capabilities

### New Capabilities

无独立新增能力。

### Modified Capabilities

- `agent-profiles`：更新命令、内存态和底栏约定，增加提供方选择同步协议。

## Impact

涉及 `packages/pi-agent-role`、`packages/pi-sandbox`、`packages/pi-permission-system`，后两者的事件接入需要随上游同步维护。无新运行依赖，无 OPSX、Starline 或用户配置迁移；不改变策略裁决、隔离和信任规则。
