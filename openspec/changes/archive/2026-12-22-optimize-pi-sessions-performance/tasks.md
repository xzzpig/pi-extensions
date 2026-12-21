# 实施任务

以下路径相对 `packages/pi-sessions/`，命令从仓库根目录运行。先完成第 1 组；第 2、3、4 组分别以其为基础，第 5 组依赖分行和列表，第 6 组依赖列表和 Full。所有验证使用隔离的临时会话和模拟远端。

## 1. 建立可比的工作量基线

- [x] 1.1 执行 `.agents/skills/pi-fork-divergence/scripts/audit-fork-divergence.sh --inventory pi-sessions`，核对仓库根 `subtrees/pi-sessions.json`，确认新增逻辑、文档和测试使用 fork-only 路径，标明必要接缝。
- [x] 1.2 在 `src/fork/io-probe.ts` 和 `bench/workload.bench.ts` 添加设计表中的可选计数与确定性夹具；在优化前记录各路径的工作量、输出和顺序，复跑相同夹具验证计数可比，未启用探针时不收集记录。按 `FORK.md` 新增的基准说明运行 `pnpm --filter @xzzpig/pi-sessions exec node --import tsx bench/workload.bench.ts`，确认不依赖真实远端、宿主会话或固定耗时。

## 2. 批次关系索引

- [x] 2.1 在 `src/fork/batch-archive/relation-index.ts` 与 `plan.ts` 建立分区成员表、多值候选、反向依赖和分组，沿用 `src/fork/parent-candidates.ts` 的严格匹配及歧义回退；扩展 `test/fork/batch-plan.test.ts`，对照完整判定验证独立树、同父、别名、孪生、环和歧义下的成员顺序、理由、匹配及分组计数。
- [x] 2.2 在 `plan.ts`、`execute.ts` 接入变化检测、受影响分量刷新和按根查询，保留所有逐树复核与后端预检；在 `test/fork/batch-execute.test.ts` 验证新增、移除、改写、同名替换、关系依赖改指、当前会话与目标变化、成功移除和部分失败，稳定树不重建且确认范围不扩大。
- [x] 2.3 确保索引随结束、拒绝、取消和异常释放；用 `test/fork/batch-worker.test.ts`、`test/fork/batch-command.test.ts` 和基准验证两个入口、本地与模拟 rclone 预览零远端请求、逐树复核、进度、停止和结果分类保持，工作量低于基线。同步修正 `FORK.md` 批次复核说明，明确每轮核实目录、指纹和关系依赖，只重算受影响的关系和分组。

## 3. 超长 JSONL

- [x] 3.1 新建 `src/fork/jsonl-lines.ts` 并接入 `src/fork/lite-session-info.ts` 同步和异步读取；在 `test/fork/lite-session-info.test.ts` 验证跨块 UTF-8、空行、CRLF、完整无换行尾行、撕裂尾行和提前拒绝，配合 `test/fork/archive-sidecar.test.ts` 核验认证语义和线性检查量。同步接入 `src/fork/safe-read.ts` 的 `readSdkHeaderId`；扩展 `test/fork/progressive-picker.test.ts` 中打开、改名夹具到多块长头和损坏前缀，验证原首值判定和提前返回。
- [x] 3.2 接入 `src/fork/full-text.ts` 的本地和远端读取；在 `test/fork/full-text-store.test.ts` 和 `test/fork/full-text.test.ts` 比对长行查询、跨块取消、读取失败、资源释放和原正文输出，运行长行基准确认不重复扫描前缀。

## 4. 渐进加载与 Picker

- [x] 4.1 在 `src/fork/session-catalog.ts` 合并交互本地发布，接入 `src/fork/pick-in-tui.ts` 的帧等待和取消；扩展 `test/fork/progressive-picker.test.ts`、`test/fork/session-catalog.test.ts`，用受控时钟验证真实首批、慢批等待、阶段切换、缓存回放、失败和关闭；比较累计合并量下降，最终去重、关系与排序一致。
- [x] 4.2 新建 `src/fork/picker-rows.ts`，在 `src/picker-state.ts` 加最小接缝，复用现有筛选和排序，按视图失效；在 `test/fork/picker-rows.test.ts` 验证光标与重绘不新增建树或评分，输入、展开、排序、筛选、记录和正文变化及时生效，选择与错误正则结果不变。依接缝实际差异更新仓库根 `subtrees/pi-sessions.json` 并核对清单与字节审计。
- [x] 4.3 在 `test/fork/remote-picker.test.ts` 比对混合范围的本地优先、远端扫描提示、逐目录 0/N 与每批最多十条即时展示；验证取消后无旧帧覆盖，加载期间操作保护不变。

## 5. Full 搜索调度与已验证投影

- [x] 5.1 新建 `src/fork/full-text-queue.ts`，在 `src/fork/pick-in-tui.ts` 按数据增量入队、按游标补位；在 `test/fork/full-text.test.ts` 验证并发上限、队列访问量下降、查询变化不重扫、暂时缺席的远端引用回放和重复胜者变更。
- [x] 5.2 在 `src/fork/full-text.ts` 分离分片复核与纯内存投影，替换 `pick-in-tui.ts` 所有绘制及加载投影入口；扩展 `test/fork/full-text-store.test.ts` 和 `test/fork/full-text.test.ts`，证明热投影不打开文件、待核验仅按标题匹配、同指纹替换和别名改指不使用旧正文，失败、失效和迟到任务不回填。
- [x] 5.3 在 `src/fork/picker-rows.ts` 和 `src/fork/pick-in-tui.ts` 保持待复核选中路径，按需添加最小选择及输入接缝并同步接缝记录。在 `test/fork/full-text.test.ts` 挂载 Picker，选中仅正文命中的 A，阻塞复核至目录完成且已绘制标题命中 B 或空列表；确认不显示旧正文，放行后无干预恢复 A，主动选 B、改变查询或校验失败不抢回选择。
- [x] 5.4 验证目录取消与 Full 取消相互独立、切换范围及退出清理正文和行缓存，集成复跑 Full 基准；在 `FORK.md` 说明待校验时标题仍可匹配及正文稍后出现，对照现有查询和按键说明确认无需新增操作。

## 6. 远端摘要重开复用

- [x] 6.1 在 `src/fork/storage/browse-summary-cache.ts`、`src/fork/storage/remote-catalog.ts` 和 `src/fork/session-catalog.ts` 接入仅交互浏览的进程缓存及复用标记；用 `test/fork/remote-catalog.test.ts` 注入时钟和模拟请求，验证五分钟前、正好五分钟、不续期、目标隔离、属性缺失或变化、正文冲突、异常、重开重新枚举与有效项零重复摘要请求。非交互及严格预检不命中。
- [x] 6.2 接入 `src/fork/mutation-log.ts` 与 `src/fork/batch-archive/runner.ts` 的失效处理；在 `test/fork/remote-picker.test.ts`、`test/fork/batch-worker.test.ts` 覆盖 Picker 关闭期间变更、部分或不确定写入、删除后重建、取消与迟到请求，不得重新填入失效记录。
- [x] 6.3 在 `src/fork/pick-in-tui.ts`、`src/fork/full-text.ts` 接入使用前新鲜比对，核对 `src/fork/storage/remote-actions.ts` 计划与执行严格检查；以 `test/fork/remote-picker.test.ts` 和 `test/fork/remote-transfer.test.ts` 覆盖 Enter、Full、恢复、删除、确认后变化、同指纹覆盖、网络失败和伴生异常，验证实际使用复用摘要时比对失败不得据旧结果读写；另验证仅从严格清单发现的子项确认后只改名、其余原有检查通过时不新增拒绝，合法子树变化仍按真实范围处理。
- [x] 6.4 在 `FORK.md` 写明重开例外、有效期与使用前比对；对照模拟远端基准确认减少的是重开摘要请求，首次打开、顶层检查和进度无退化。

## 7. 集成验证

- [x] 7.1 在隔离环境运行 `env -u PI_SESSIONS_ARCHIVE_DIR pnpm --filter @xzzpig/pi-sessions test`、`pnpm --filter @xzzpig/pi-sessions run typecheck`，确认既有及新增用例和类型检查通过。
- [x] 7.2 清除外部归档配置后运行 `pnpm --filter @xzzpig/pi-sessions bench --only fork` 和第 1 组工作量基准，对照设计表逐项核对结果一致性与工作量下降；耗时只报告。运行 `.agents/skills/pi-fork-divergence/scripts/audit-fork-divergence.sh pi-sessions`，确认 checked 非零、undeclared 与 stale 为零，未引入无关上游改动。
