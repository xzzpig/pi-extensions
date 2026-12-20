# OPSX 规划首轮附加消息

## Why

当前规划命令只接受模式和变更 ID。另发补充消息时，助手可能已经开始规划，无法保证第一轮看到约束。

## What Changes

- 支持 `/opsx:flow plan [--agent] [change-id] -- <消息>`，使用独立分隔符保留正文格式。
- 将用户补充随获准的首条规划输入一次投递，不改变选择、确认、排队或补齐权限。
- 独立审查可在既有只读对话范围内查证用户正文，启动模板仍不可见。
- 在 `plan -` 提供分隔符补全，更新用法与示例。

## Capabilities

### New Capabilities

无新增能力域。

### Modified Capabilities

- `pi-openspec-x`：增加规划附加消息契约，调整流程模式参数补全候选。

## Impact

涉及 `packages/pi-openspec-x/` 的命令解析与补全、新建和既有规划输入、重规划转交、测试及 README。不改变其他命令、宿主接口、持久化格式或依赖。
