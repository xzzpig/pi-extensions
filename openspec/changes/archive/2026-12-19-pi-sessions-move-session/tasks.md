# Tasks

## 1. 只读计划（路径相对 packages/pi-sessions）

- [x] 1.1 在 `src/fork/move/target.ts` 实现参数解析、补全、目标目录身份和主工作树解析，`test/fork/move-target.test.ts` 覆盖空格、home、相对目录、失效目标及无参输入。用临时 Git 仓库和真实 linked worktree 验证从副工作树解析 `$main-worktree` 返回主工作树而非副工作树，并验证在非仓库目录拒绝该目标。
- [x] 1.2 实现 `src/fork/move/plan.ts` 活跃图、两种范围、当前映射、pending 和快照复核；在 `test/fork/move-plan.test.ts` 验证跨目录和嵌套成员、隐藏兄弟、歧义与缺父、状态文件 ENOENT 放行、有效标记读取 EACCES/EIO 在预览或执行时阻止发布/启动/删除，待归档（含不同键同路径、执行前新增，拒绝且保留标记、不发布不删除）、过期行、变更中止、共享计划器根重叠时不读写会话、首次扫描前当前路径被稳定替换为不同 ID 时拒绝、浏览器产物目录中合法 child.jsonl 的单条断链预览与家族不可映射拒绝、rclone 零请求、复用 sidecar-catalog.test.ts 中 alias/real 双父路径夹具验证单条列出两子项、家族三成员；验证带坏行前缀的选中项和子项、首个真值非会话不得跳过、超 4 KiB 嵌套头及非法 parentSession 不误判。
- [x] 1.3 基于 1.2 实现 `src/fork/move/artifacts.ts` 的产物归属与映射；在 `test/fork/move-artifacts.test.ts` 验证新 ID、run 元数据、team_a 与 a 同目录及改名后按完整 ID 归属、混合目录和 `.pi-agent-browser-artifacts/<id>/child.jsonl` 不夹带子会话及不明文件留置提示。

## 2. 发布和交接（依赖 1）

- [x] 2.1 在 `src/fork/move/execute.ts` 实现暂存校验、无覆盖发布、交接前回滚及永久清理。`test/fork/move-execute.test.ts` 验证跨 cwd 家族已有目标成员及其原位产物不被误删、嵌套 forks/run 位置和父引用正确且不增加顶层候选、不可映射拒绝；验证标准 UUID 后缀；跨目录迁移 team_a 到已有 a 及其产物的目录，保留 header ID 和可见性，断言现有 safeCompanions 不返回 a 的产物；用 renamed.jsonl + team_transcript 验证家族保留完整 ID 且目标通过 isSessionName；比对坏行前缀、实际 header 两侧字节及家族父引用、历史字节、ID、父链接和产物，注入冲突、源替换、追加、校验及清理失败，断言残留路径和源保护，无 trash 也可完成。
- [x] 2.2 在 `src/fork/move/relaunch.ts` 实现终端释放、启动、失败恢复和等待退出；接入执行器。`test/fork/move-relaunch.test.ts` 验证历史不启动、历史家族包含当前时打开正确文件、命令及历史家族命中首次预览前已替换的当前文件时无发布、启动或删除，spawn 失败不删源、子进程早退与清理顺序。

## 3. 交互整合（依赖 2）

- [x] 3.1 在 `src/fork/move/{command,ui}.ts` 与 `src/index.ts` 注册命令、最小适配 `test/lifecycle.test.ts` 精确命令清单并保留工具断言；实现共享目录输入、影响预览、范围选择、风险确认和结果通知。
- [x] 3.2 接入 `src/picker.ts` 局部快捷键与 `src/fork/pick-in-tui.ts` 生命周期及关闭；`test/fork/move-ui.test.ts` 覆盖双入口、原 cwd 缺失、归档拒绝、取消无写入、family 仍确认、tree 警告和历史迁移成功通知并关闭、不切换，主动重开后改名来源的特殊 ID 顶层可见且嵌套不提升。集成验证命令和列表（行发布后制造根重叠）均在会话读写前拒绝；以命令或按键前 I/O 为基线，验证取消返回原视图及历史迁移关闭列表不新增归档读写、rclone 请求或 sidecar 重试。

## 4. 交付验证（依赖 3）

- [x] 4.1 更新 `FORK.md`、`FORK-CHANGELOG.md` 记录命令、快捷键、停用旧插件、断链、永久删除和失败处理；若适配 MIT 源码，在 `THIRD_PARTY_NOTICES.md` 保留版权与许可。维护仓库 `subtrees/pi-sessions.json` 的 reapplyOnSync（含 test/lifecycle.test.ts 清单适配）、doNotReintroduce、knownDebt，核对上游接缝。
- [x] 4.2 仓库根运行 `pnpm --filter @xzzpig/pi-sessions run typecheck`、`pnpm --filter @xzzpig/pi-sessions test`、`pnpm run audit:fork-divergence`、`pnpm run audit:fork-changelogs`、`pnpm run test:release`，确认原有目录、归档及删除回归通过。
- [x] 4.3 按 pi-plugin-e2e-test 在隔离临时 agent 和工作树录制真实 Pi TUI（父子进程继承临时 PI_CODING_AGENT_DIR，夹具放在其 `sessions/<cwd-slug>/`，不用扁平 --session-dir）：Ctrl+G 历史迁移后通知并关闭、不切换，主动重开看到迁移结果、当前命令切换 cwd 后可输入、取消不变、启动失败恢复输入，核对磁盘结果。
