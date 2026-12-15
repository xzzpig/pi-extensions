# 从主会话分叉计划审查答复分支

## Why

长会话中，OPSX 将系统提示与历史消息序列化后按 256 KiB 一刀切，超过限制就丢弃上下文，直到 Reviewer 提问才报告无法答复。此次两个失败回合仅已完成消息就分别达到 767859 和 809785 字节；手工重建会话还改变了模型请求前缀，不利于缓存复用。

## What Changes

- 保持 Reviewer 独立，仅在需要模型答复时，从送审时主会话的已完成边界 Fork 一个只读 Supervisor，同次审查继续使用该分支。
- 移除 OPSX 自行截取、复制历史和固定字节门槛。继承宿主有效上下文，职责、送审材料和问题追加在后，尽量复用主会话请求缓存。
- 保持原审查调用、确定性对话查询和裁决门禁；明确区分分叉、运行环境和上下文容量问题。验证真实请求前缀及缓存用量，不以 Fork 成功冒充缓存命中。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-openspec-x`：修改计划审查监督问答的上下文来源、生命周期及隔离要求。

## Impact

主要涉及 `packages/pi-openspec-x/src/plan-review-supervisor.ts`、`src/plan-review-tool.ts`、原生 SDK 测试和说明。优先复用 pi-subagents 公开 Fork 能力，不让 Reviewer 继承主会话，不改变 Goal-X 审计、需求弹窗或目标焦点逻辑。

## 方案 A 补充

首次实验发现系统提示和工具声明差异显著降低首次分叉的缓存收益。按用户选择，要求模型看到的公共前缀一致，实际执行层禁止所有工具，改用严格结构化的最终文本答复，不再声明专用答复工具。
