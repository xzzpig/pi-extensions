# Proposal

## Why

探索通常需要连续追问，但当前一次回答结束就释放探索策略，导致同一话题的第二条消息不再受探索约束。

## What Changes

- **BREAKING**：普通追问默认继续探索；结束回答或按 Esc 不再退出。空闲时重复输入探索主题按续问处理。
- 切换到其他 Sandbox profile 可主动退出；用户可直接调用规划、实现、恢复和取消命令，按实际结果交接。保留模型工作流限制。
- 沿用规划的会话边界，不新增退出命令或磁盘状态。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-openspec-x`：修改统一探索入口及共享工作流指令的逐轮投递与退出约定。

## Impact

涉及 `packages/pi-openspec-x/` 的探索状态、命令分派、Sandbox 策略交接、提示注入、文档和回归测试。复用现有 Pi 与 Sandbox 接口，不改变 Plan、Implement 自身生命周期。
