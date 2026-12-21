# Proposal

## Why

Flow 自行维护阶段提示，模型可能跳过独立 Skill 已明确的项目调查、逐工件指令或 apply 核对。直接拼接全文又会引入自行建变更、重复选择目标和不同任务记账规则。

## What Changes

- 让 Explore、Plan、Implement 主会话自动收到与插件生成 Skill 同源的适用步骤，而非靠模型选择读取。
- 按当前阶段替换与 OPSX 控制冲突的步骤，保留审批、隔离、委派与审计，不增加执行门禁。
- 修复长会话进入 Explore 时改写请求头的问题。探索说明改为随主题追加一次、仅本轮生效的历史消息，退出不删除，避免 OPSX 破坏已有请求前缀。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-openspec-x`: 明确三个入口的主会话应收到的工作方法及与独立 Skill 的复用边界。

## Impact

仅涉及 `packages/pi-openspec-x` 的 Skill 生成、主会话指令及对应测试。不改变命令语法、项目数据、其他插件或独立 Skill 行为。
