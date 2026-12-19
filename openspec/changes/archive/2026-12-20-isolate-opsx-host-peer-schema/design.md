# Design

## Context

`packages/pi-openspec-x/scripts/host-peer-contracts.mjs` 为 `test` 和 `typecheck` 共享子进程环境。`PI_CODING_AGENT_DIR` 决定缓存位置，但 `src/requirements-schema.ts` 用 `XDG_DATA_HOME` 或用户默认目录定位入口。`test/plan-create-sdk.test.ts` 的用例级覆盖不能保护初始化及其他用例。

## Goals / Non-Goals

目标是在进程边界隔离两类路径，并在现有拒绝分支说明冲突。非目标：修改项目级冲突、改变托管识别规则、迁移或清理既有链接、增加确认选项、处理工具拦截。无需新建长期测试套件。

## Decisions

1. 在脚本现有 `try` 内创建 `temp/xdg-data`，在展开 `process.env` 后显式设置 `childEnv.XDG_DATA_HOME` 为该目录的绝对路径。两个模式沿用同一 `spawnSync` 和 `finally`，不写父进程环境。只靠用例覆盖会留下启动窗口，改写整个 HOME 则会无谓影响 SDK 发现。
2. 保留 `packages/pi-openspec-x/src/requirements-schema.ts` 中 `prepareSchema` 现有 `lstatSync`、`readlinkSync` 与当前缓存归属判断。只在原用户级冲突抛错处分行附加入口绝对路径和类型，保留“同名 Schema”原因。用已有元数据分别标注文件、目录或其他对象。对链接展示原始目标，用 `statSync(link)` 跟随入口而非按工作目录解析目标，兼容相对路径；成功标注目标存在，ENOENT 或 ENOTDIR 标注目标不存在，权限、循环等其他错误显示无法判断及错误码。路径按字符串转义控制字符。不能以 `existsSync` 的否定结果断言断链，也不能从路径推断授权。
3. `packages/pi-openspec-x/src/plan-create.ts` 的 `invokeCreation` 已把错误文本交给 `ctx.ui.confirm`，复用现有标题与继续/取消分支，不另建弹窗。诊断位于缓存写入前，无清理、重试或自动修复。

## Risks / Trade-offs

- 诊断后目标可能改变 → 状态仅描述检查时刻，不驱动写入。旧断链仍需用户自行处理。
- 用例自行设置数据目录可能掩盖脚本错误 → 在子进程入口检查实际环境而非仅看用例通过；验证时以临时 HOME 和临时调用者数据目录代替真实数据。
