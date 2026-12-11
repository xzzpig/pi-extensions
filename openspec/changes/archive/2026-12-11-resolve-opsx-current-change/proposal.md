# Proposal

## Why

OPSX 已能显示当前会话关联的 change，但从规划到实施、补充委托编排或重规划时，用户仍要手动复制同一个 ID。没有明确关联时，也应让用户在界面中选择，而不是猜测项目里最近的变更。

## What Changes

- 普通 `plan`、`plan --agent`、`implement`（包括已指定实现模式）省略 ID 时，优先使用当前活动流程或当前聚焦目标的可验证项目绑定，并显示实际使用的 change ID。
- 无明确关联时，用 Pi 原生弹窗列出项目未归档的 change；即使只有一个也须显式选择。取消不启动任何操作。无 UI 时使用显式 ID。
- **BREAKING**：裸 `plan` 不再直接新建；已有当前 change 时沿用既有规划路径，否则从弹窗显式选择「新建 change」，继续使用现有的自动拟名、创建和送审流程。
- 显式 ID 仍可用。不储存最近选择，不扩展 `status`、`resume`、`cancel` 的目标选择机制，也不自动变更焦点、策略、实施模式或审查要求。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-openspec-x`：允许在规划与实施入口省略 change ID，定义当前关联判定、无关联时的选择和显式新建契约。

## Impact

- `packages/pi-openspec-x` 的命令解析、当前关联读取、宿主选择界面、规划创建提示、文档及测试。
- 复用现有 OpenSpec CLI、Pi UI 和可选 Goal-X 原生读取能力；不新增依赖、持久数据或公共 peer 接口。
