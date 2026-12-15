# 以用户确认的需求约束 OPSX 规划

## Why

Planner 可能把“失败就报错”写成“跨重启恢复”，Reviewer 再沿着错误前提要求补齐更多机制。需要让两者都能区分用户确认的行为与模型提出的实现方案。

## What Changes

- 新建前先澄清并确认需求全文；既有变更首次缺少需求文件时补确认。后续局部修改在用户批准整批差异后才落盘。
- 对使用包内置 `spec-driven` 的 OPSX 新建流程，按需安装用户级 `opsx-spec-driven`，使 CLI 识别 `requirements → proposal` 依赖。不迁移已有变更，不派生自定义工作流。其他环境须提供对应 Schema。
- **BREAKING**：OPSX 完整送审版本包含 `requirements.md`，原四类工件的旧裁决不能授权新版。新建工具须取得用户确认；规划和实施阶段限制模型直接改写需求。
- 完整审查以需求文件和已有契约为据，按需只读查证相关对话。结构化发现区分工程阻塞、待决、越界和可选建议；遇到范围膨胀或反复卡点时由用户决定下一步。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-openspec-x`：需求确认、编辑保护、版本绑定、独立审查与复审交互。

## Impact

主要涉及 `packages/pi-openspec-x` 的规划入口、工具与界面、Sandbox 策略、审查子会话和实现准入。复用 Pi、Sandbox 和 Subagents，不改通用 OpenSpec CLI 模板，不新增审查角色。范围以同目录 [requirements.md](requirements.md) 为准。
