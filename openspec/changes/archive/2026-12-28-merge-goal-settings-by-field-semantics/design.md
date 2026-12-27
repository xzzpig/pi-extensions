# Design

## Context

以下包内路径相对 `packages/pi-goal-x/`。当前 `extensions/goal-settings.ts` 先把 local 覆到 project，再用 resolveLeaf 选择 project 或 global；仅改两层合并会丢失全局值。目标级浅覆盖是第二个丢失点。

## Goals / Non-Goals

统一五字段的有序追加，保留原始稀疏层、校验、缓存边界及单来源接口。不开新 API，不改变命令别名、快捷键、主菜单、权限、匹配、审计生命周期或 OPSX 实现。不引入依赖、配置迁移或独立合并开关。

## Decisions

最终决策：用户后续明确选择只改 Goal-X，取代早期“两者都保留”的讨论。OPSX 的 instructions 覆盖用户说明，只有附加检查合并，不引入说明拼接机制。

1. 在 fork 自有 `extensions/fork-settings-layers.ts` 用完整路径白名单限定四个 auditor 字段 checklistExtra、evidenceRequests、defaultReads、excludeTools 及 networkRecovery.recoverableErrors。内部纯函数接收按顺序的已校验层，用 Set 按原文本逐项首次写入新数组，同时记录有新增的层。只在字段内去重，不改变大小写、不与主清单去重。未提供时沿用原默认值；只有显式空列表时保留空列表。保留通用 mergeSettingsLayers 的替换行为，避免影响其他列表。
2. 在 `extensions/goal-settings.ts` 解析 auditorLeaves 和恢复错误字段时，以 global.layer、projectFile.layer、local.layer 原件调用上述逻辑，不使用已覆盖的 project.layer 作为追加输入。保留 track 既有最高显式来源元数据，确保记录的 value 为合并值。effectiveSettingsReport 仅对此五行从同一快照的三个稀疏层用同一函数计算来源，按 global → project → local 仅列有贡献者，无贡献时标明无贡献；审计沿用 listPresence，错误列表沿用原格式。无需改变公开来源类型。保留缓存副本隔离、锁内目标层写回及原有刷新时机，禁止将合并值作为持久化输入。
3. 在 `extensions/goal-auditor-override.ts` 的 mergeGoalAuditorOverride 对已验证覆盖先沿用浅覆盖，再仅对覆盖中出现的两个追加字段从原 settings 和 override 合并，不能从浅覆盖结果取基底。保留非法/空覆盖原校验及其他键替换。每次从原配置计算，不写注册表或污染其他目标。保持 `extensions/fork-audit-checklist.ts` 的每次审计共享快照，不在提示或面板二次拼接。以 `packages/pi-openspec-x/src/final-gate.ts` 和 `packages/pi-openspec-x/src/implementation-audit.ts` 的现有调用形态验证，无插件间新增运行依赖。

## Risks / Trade-offs

- 每层先独立校验，不对合并值重跑输入校验或截断；审计两类目标可追加项最多 128 条，另外两类 96 条，错误 60 条。可能增加提示长度与读取量；不改变消费者安全检查。
- 空列表无法撤销继承，需改原贡献层；在 `docs/project-local-settings.md`、`docs/dynamic-audit-checklist.md` 、`docs/provider-error-recovery.md` 和 `FORK-CHANGELOG.md` 说明；关闭额外重试必须移除各贡献层的匹配项，20 条只限制单层。回退本变更即可恢复旧合并规则，无文件迁移。
- 遵循 fork 分歧纪律，仅留最小接缝，在仓库 `subtrees/pi-goal-x.json` 同步重放说明与防回归约束；不改上游引用、不引入格式噪声。
