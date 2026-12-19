# Proposal

## Why

沙箱原生状态较长且不能直接选配置。用户希望自行隐藏它后，仍能从底部快速查看选择并打开现有面板。

## What Changes

- **BREAKING** 所有 TUI 用图标和名称替代原文字摘要。无角色时即使全空也发布三个入口；有角色时只保留角色入口。
- 有 Starline API 时自动绑定三个选择器，无需配置命令映射。沿用已有通知，不新增隔离状态监控。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `agent-profiles`：更新底部状态栏可见性、清除角色与重启场景，定义可选点击行为。

## Impact

仅涉及 `packages/pi-agent-role` 的状态、选择器接入、测试和使用说明。Starline 为可选集成，不修改宿主、沙箱、权限系统或用户配置。原先依赖空状态隐藏的布局会多出三个入口，已有 `role` 点击映射将让位于注册动作。
