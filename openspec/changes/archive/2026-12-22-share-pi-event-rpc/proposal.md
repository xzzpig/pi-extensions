# Proposal

## Why

OPSX 和 Starline 各自维护相同的 Subagents 请求协议，OPSX 与 Goal-X 又重复实现委派事件身份过滤和监听清理。将可复用部分从业务流程中分离，避免各插件分别处理响应竞态与资源释放。

## What Changes

- 新增私有共享库，提供单次事件请求、类型化 RPC 两端和显式释放的关联订阅。
- 两个 v1 调用方共享请求实现；两个委派流程只共享订阅和身份过滤，不改变任务控制。
- 随三个消费插件分发，不新增安装项，不改现有服务端和事件协议。

## Capabilities

### New Capabilities

- `pi-event-rpc`：Pi 插件间请求、类型化应答、关联订阅及独立分发。

### Modified Capabilities

无。现有规划审查、目标审计和状态栏行为不变。

## Impact

新增 `packages/pi-rpc`，接入 `packages/pi-openspec-x`、`packages/pi-starline` 和 `packages/pi-goal-x`。调整工作区依赖、打包和发布校验，维护两个上游派生包的差异记录。无需同步更新 pi-subagents。
