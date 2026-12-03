# 回滚存储路径实现

既有 fork-only `extensions/goal-change-rollback.ts` 复用目标存储的 `resolveGoalPath`，使目录创建、后续写入和返回结果使用同一逻辑路径映射。不增加上游接缝、参数或新的存储解析器。覆盖默认根和独立外部存储的补丁、报告路径及备份失败行为。
