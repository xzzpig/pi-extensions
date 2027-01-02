# Tasks

以下包内路径相对 `packages/pi-sessions/`，命令在仓库根目录运行。保持原接口规模、四阶段和 M01–M18，已有覆盖直接复用，不另建重复矩阵。

## 1. 契约与载荷交接

- [x] 1.1 在 `src/fork/storage/backend.ts`、`payload.ts` 定义包内契约、引用、能力、计划及结果；在 `test/fork/memory-backend.ts` 用字节数组保存记录，实现无文件属性的测试后端，检查 `SessionContent` 交换 Pi Session JSONL、大小可省略及后端负责生成和复核版本，类型检查确认无须模拟路径、布局或客户端。
- [x] 1.2 在 `src/fork/storage/live-handoff.ts` 提取后端直接复用的 `LiveSessionHandoff` 路径规划、伴生收集、暂存、校验和安装；用 `test/fork/archive-handoff.test.ts` 验证按需打开正文与伴生流、归属校验、安装冲突拒绝和源身份变化保护。
- [x] 1.3 在 `src/fork/storage/handoff.ts` 组合预检和完整变更；在同一测试验证M05 归档确认完整后复核清源、M06 省略 size 且用预制行内空白不同的等价 JSONL 恢复，确认 Pi 加载、Entry 顺序及未知插件字段；覆盖组内冲突零写入、进度、M14 归档中断和恢复安装失败保源、M15 本地清理失败和恢复安装后归档源清理失败均保目标并报告残留。

## 2. 文件系统归档实现

- [x] 2.1 按设计第 4 节在 `src/fork/storage/` 增加文件系统契约和两个适配器；用 `test/fork/archive-filesystem.test.ts` 与 `rclone-client.test.ts` 核对列举、属性、流、错误分类、取消及超时。
- [x] 2.2 实现 `filesystem-backend.ts` 的布局、摘要、核验与本地移动策略，复用本地物理保护；在 `test/fork/filesystem-backend.test.ts` 与 `sidecar-catalog.test.ts` 验证原布局读取、同盘移动、跨盘拒绝、续写合并、硬链接及 inode 保护、内容和共享摘要安全。
- [x] 2.3 接入 `src/fork/storage/remote.ts` 等远端查询与传输策略；用 `remote-catalog.test.ts`、`remote-transfer.test.ts` 验证顶层渐进浏览、伴生按需核验、定向查询、copyto、内容保留及完整性、不覆盖、摘要最后发布、恢复暂存、传输超时及部分失败报告。
- [x] 2.4 在 `src/fork/storage/factory.ts` 集中装配；扩展 `test/fork/storage-config.test.ts` 验证默认和已配置库身份、能力、展示、无效配置不回退及构造时零远端请求。

## 3. 入口迁移

- [x] 3.1 迁移 `src/types.ts`、`src/fork/session-catalog.ts`、`catalog-invalidation.ts` 和 `full-text.ts`；新增 `test/fork/archive-entries.test.ts` 注入内存库，验证 M01 无 size 列表不打开正文、M02 刷新、M03 无 size 全文按需读取、异常行、M11 同 ID 多副本正文不串用、关系候选不丢失，复用 `remote-catalog.test.ts` 核对原 rawId 去重优先级与归档孪生隐藏不变，M18 切库缓存隔离和过期结果不发布，回归 `session-catalog.test.ts` 与 `full-text.test.ts`。
- [x] 3.2 迁移 `src/fork/subtree-plan.ts`、`remote-parent-safety.ts`、`storage/remote-actions.ts` 的范围与关系决策；在入口测试验证 M04 无归档路径时 `findParentCandidates()` 保留原始 parentSession、缺失与 null 差异、跨 cwd 和同 ID 多副本歧义，保护规则、M12 确认后版本变化拒绝操作新版本、关联成员阻塞时无写入，复核现有远端定向查询次数。
- [x] 3.3 按设计第 5 节迁移 TUI、命令、恢复进入、删除和改名入口及相关接缝；在入口测试验证内存库完整归档、恢复、M07 核对 SDK 身份与工作目录后切换、M08 指定侧删除和 M09/M10 改名能力两种结果；复用 Rclone 交互删除回归验证执行时可纳入确认期间新增且符合关系和保护规则的子项，回归 `remote-picker.test.ts` 及归档行不可直接迁移。
- [x] 3.4 迁移 `src/fork/batch-archive/` 协议、工厂交接、关系索引与执行；在 `test/fork/batch-worker.test.ts`、`batch-plan.test.ts` 和 `batch-execute.test.ts` 验证M16 内存库处理函数、生产 worker 从可序列化描述重建并复核目标、固定截止时间、预览零远端访问，确认期间新增子项不得加入，确认后逐树重检、M13 组内冲突零写入、逐树跳过与失败停止。
- [x] 3.5 迁移 `src/fork/remote-shutdown.ts` 和退出调用点；扩展 `test/fork/remote-shutdown.test.ts` 验证 M17 内存库与生产库按执行时配置和实际成员重算、待处理标记及失败报告。

## 4. 集成核验

- [x] 4.1 审计 `packages/pi-sessions/src/` 的归档根、客户端、远端布局和类型分支，移除业务层旧通道，确认仅配置装配与文件实现识别具体介质；核对 `subtrees/pi-sessions.json` 接缝记录并运行 `pnpm run audit:fork-divergence`。
- [x] 4.2 运行 `pnpm --filter @xzzpig/pi-sessions run typecheck` 和 `pnpm --filter @xzzpig/pi-sessions test`，确认三种实现的入口及原有行为回归通过，内存实现未进入生产配置或公共 API。交付报告兼容性回归及三条命令的结果。
