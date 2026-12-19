# Proposal

## Why

用户可以执行 `plan --agent` 和 `implement --direct`，但输入短横线后找不到这些选项。仅在用户开始输入选项时提示，既能解释模式区别，又不打扰手输 change ID。

## What Changes

保留首参数的六个子命令。仅在 plan、implement 的合法模式参数位置按短横线前缀提示，提供简短中文说明；选择时保留已有参数。空格不触发模式提示。不查询项目、不补全 ID、不改变执行行为。

## Capabilities

### Modified Capabilities

- `pi-openspec-x`：修改“统一流程命令与子命令补全”，把六项限制明确为首参数限制，规定模式候选及替换行为。

## Impact

仅涉及 `packages/pi-openspec-x/` 的补全函数、测试和 README。沿用已有 Pi 补全接口，无新依赖、配置、持久状态或迁移。
