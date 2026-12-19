# Design

## Context

以下路径除 `subtrees/` 外均相对 `packages/pi-sessions/`。`src/index.ts` 的 `/archive` 目前忽略参数。`src/fork/pick-in-tui.ts` 已有自定义组件退出与移动操作回调。列表会渐进加载、隐藏行并回退到文件时间，不能直接用可见行筛选。`src/fork/subtree-plan.ts` 的 `planSubtree` 会排除受保护分支，本功能却要排除其整树。`src/fork/archive-with-mutation.ts` 写前还会重新发现子项。

## Goals / Non-Goals

**Goals:** 两入口共享一次性截止时间、磁盘快照与确认，按完整活跃树串行执行，复用现有归档后端。

**Non-Goals:** 不改变无参命令、`archive_session`、单行 Ctrl+A、恢复或列表排序；不增加后台任务、手动多选、跨实例锁、持久计划、失败重试或回滚。不重新定义伴生文件传输规则。

## Decisions

1. **入口与时间。** 新增 `src/fork/batch-archive/command.ts`、`time.ts`。`src/index.ts` 仅导入并委派，空白参数调用原 `deferArchive`；否则按空白切分，必须是时间及可选尾部 `--all`。日期逐字段构造本地零点并回读验证，避免自动进位；时长仅十进制正整数和 h/d/w，检查安全整数和结果 Date 有效性。命令进入或列表提交时注入一次 now；预览展示含时区的截止时间。非法输入提示语法后结束。
2. **列表生命周期。** 在 `src/fork/pick-in-tui.ts` 已有 `onMove(data)` 普通输入分发点先匹配 Ctrl+B，不占用对话框或确认态按键；优先检查加载、active、空搜索、非仅命名，否则提示并消费按键。捕获 current/all 后走 `finish(null)` 取消在途加载、解除订阅，待 `ctx.ui.custom` 返回再用 `ctx.ui.input` 收时间并调用共享流程，不嵌套 UI 或触发恢复。列表只传时间，不解析标志。取消回到命令行。无 UI 不进入批量操作。用 FORK.md 说明快捷键，不再修改上游 picker。
3. **扫描与来源。** 新增 `src/fork/batch-archive/plan.ts`。沿用 `src/fork/session-catalog.ts` 的活跃目录解析、受保护枚举与 `src/fork/lite-session-info.ts` 读取；current 限定 ctx.cwd 对应目录，all 枚举所有受管活跃目录。等待完整扫描，不依赖缓存视图、归档摘要或正文搜索。Lite 解析产生内存标识区分消息、header 和 mtime 分支，保持原 modified 及 sidecar 格式；mtime 分支、非有限时间或不可读成员不能入选。以目录内现有 `descendantFiles` 相同的父路径、孪生、相对路径及远端 `ambiguousRemoteParentKeys` 规则建图，先取未裁剪的活跃连通树，再按全树判定。没有活跃父项的独立活跃分支按自身为根；跨目录不连带。环、重叠、关系无法安全判定的组不猜测移动。先按物理身份检查当前文件，再筛时间；不对落选树的子项重试。对无法完整枚举的目录报错，不展示残缺批次。
4. **确认快照。** 每个合格根用 `planSubtree` 做磁盘预检，带当前路径保护及根身份；只有 ok 且路径与完整树相等才纳入。远端再按 `src/fork/remote-operations.ts` 的 `preflightRemoteArchiveSources` 预检。拒绝项显示原因而非计入候选；配置或后端预检异常中止预览。按目录及根路径稳定排序，保存目标库、作用域、截止、根、成员路径和父边、实体身份(realPath/dev/ino)、size、mtime、ctime 及活动时间。只对非空集合用 `ctx.ui.confirm` 展示这些范围的汇总、树和成员总数、其他实例占用提示；否则报告无匹配及跳过原因。预览不执行移动、不登记 pending。
5. **防止扩大范围。** 新增 `src/fork/batch-archive/execute.ts`。只遍历确认快照；每根执行前重新读取所在目录的关系、成员与最新时间（绕过旧扫描缓存），检查当前路径、目标配置和磁盘计划。比较整棵树而非只查根，发现新增父子、删除、身份或指纹变化、保护变化则跳过；不因无关树变化跳过。目标配置变化停止使用旧计划，剩余未启动树报告未尝试。配置、I/O 或后端错误按失败停止，不作为普通变化吞掉。
6. **单树适配。** 本地复用 `src/fork/archive-with-mutation.ts` 的 `runArchiveWithResultImpl`，仅在 fork 内扩展可选批量校验参数，在重新发现 sessionFiles 和预检后、首次移动前对最终路径集合及身份指纹再比较，不符以独立的未写入变化结果返回。避免仅传根身份导致额外成员被移动。远端复用复核后的 prepared plans，核对完整源集合及指纹，再交给 `executeRemoteArchivePlans`，不重新扩展子树；按现有 mutation 作用域在 finally 结束并失效缓存。两端保留 pending 清理、伴生文件、摘要、配置及冲突策略。单树内不改原有继续或停止策略。
7. **结果。** 以树为单位区分完成、跳过（含筛选与复核原因）、失败、未尝试。异常、写入拒绝、mutation 部分完成或实际移动会话集合不符均计失败，停止调度后续树。报告失败根和已有详细错误，保留远端已完成、保留、残留、缺失、未确认和未尝试路径及手动处置提示，不将树内部分成果计为整树成功。未确认的新增树不属于该批次。

## Risks / Trade-offs

- 逐树磁盘计划、复核和远端预检可能重复遍历大目录；先按目录建图筛时间，只对合格根预检，串行换取明确的停止边界。无新增常驻索引。
- 复核以会话 JSONL、树关系和已配置目标为界，伴生项沿用后端检查。无法排除最后检查后的并发写入或其他实例静默占用，不承诺文件系统事务。确认提示和文档均说明。
- 所有新增逻辑与测试留在 fork-only 文件。仓库根 `subtrees/pi-sessions.json` 记录命令接缝重放与禁止恢复忽略参数行为，核对 knownDebt 和基线字节；无数据迁移，移除入口不会撤销已经完成的归档。
