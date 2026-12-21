# Tasks

以下包内路径相对 `packages/pi-sessions/`。按组顺序实施。

## 1. 分离目录读取模式

- [x] 1.1 在 `src/fork/storage/remote-catalog.ts`、`src/fork/session-catalog.ts` 增加 picker 专用顶层读取和扫描、计数通知，保留默认严格模式、顶层校验和快照隔离。
- [x] 1.2 在 `test/fork/remote-catalog.test.ts` 用可暂停的 rclone 替身检查请求顺序、有效 JSONL 计数、空目录、孤立摘要、摘要损坏和正文大小冲突。验证普通浏览无递归、无伴生请求、无正文读取，严格调用仍识别深层缺件。

## 2. 渐进展示

- [x] 2.1 在 `src/fork/pick-in-tui.ts` 启用交互配置，接入现有帧等待、取消和进度；在 `src/picker.ts` 最小接入扫描与未核验文案，保持标题检索和选择键不变；异常行只渲染文件名及原因，去掉右侧字段和徽标。
- [x] 2.2 在 `test/fork/remote-picker.test.ts` 逐帧验证 current、all、混合视图：列表阻塞时有提示、无行时首个 cat 前已渲染 0/N、超过 10 项分批显示、换目录重新计数、活跃行可用；整批均为隐藏孪生时，下一目录或完成前也能看到每批进度及 N/N。在真实渲染帧断言同批有伴生与无伴生摘要的标记差异，以及顶层异常和按需异常均无虚构条数、年龄或其他附加字段。覆盖 active 零远端请求、取消及缓存回放。

## 3. 操作门禁和状态回写

- [x] 3.1 实现 `src/fork/storage/remote-companion-check.ts` 与 `src/fork/session-catalog.ts` 的快照结果投影，区分通过、明确异常、无法确认和取消。验证路径、大小、缺件、未知大小、网络失败、无伴生和重试。
- [x] 3.2 在 `src/fork/pick-in-tui.ts` 的打开、恢复及删除入口接入门禁，按 design 交互上下文在 `src/commands.ts`、`src/fork/resume.ts` 传递 Enter 来源，经 toggleArchive、`src/fork/remote-operations.ts` 和 `src/fork/delete-with-mutation.ts` 两条执行链回传专用失败，保留原报告及部分变更处理。在 `src/fork/storage/remote-catalog.ts` 保留严格清单伴生异常的原摘要身份，在 `src/fork/storage/remote-actions.ts` 过滤前分类，仅交互路径新增门禁，保留原严格预检和确认并补足所有实际目标的伴生大小证据，执行时重新核验。区分专用核验失败与 stale-plan，失败留在 picker 并刷新异常行。核对异步操作取消和重复输入。
- [x] 3.3 在 `src/fork/full-text.ts` 正文流前接入门禁，联动 picker 更新、缓存清理与旧请求隔离，保持其余条目渐进搜索。
- [x] 3.4 扩展 `test/fork/remote-picker.test.ts` 和 `test/fork/remote-catalog.test.ts`，逐入口验证通过后才执行、失败不读取或变更、异常只显示文件名及原因、网络错误可重试。验证 Ctrl+A/D 缺件后异步稳定且切回缓存仍异常、无确认框，stale-plan 仍刷新；在 `test/fork/remote-transfer.test.ts` 覆盖删除与恢复父行无伴生、子项（含确认后新增）清单大小未知时补 stat，仍未知则无删除、无恢复、不报缺件，匹配时正常继续。用仍有其它属性但大小未知的夹具对照 TUI Enter 与非交互恢复，后者不增加请求或限制。逐步驱动 Ctrl+A/D 确认后缺件、大小变化、补 stat 明确异常及网络失败，经真实包装链等待稳定，无写入、异常在缓存切回后保持或网络失败可重试；正文消失、摘要替换仍刷新，部分完成保留报告。覆盖后续批次和缓存不复活异常、切换范围及关闭 Full 时取消、迟到结果无效。另在 `test/fork/remote-picker.test.ts` 同范围同快照下暂停某行 Full 伴生核验，由 Ctrl+A 或 Ctrl+D 先确认该行缺件，再释放先前 Full 的成功结果；断言不启动正文读取、不恢复摘要，切回缓存仍异常。

- [x] 3.5 在 `src/fork/storage/remote-actions.ts` 内先核对当前身份再判定 Ctrl+A/D 缺件，传递确认集合并在过滤前对照当前关系。在 `src/fork/storage/remote.ts` 将匹配身份的必需 metadata 不存在和首次写入前 snapshotRemoteSource 的伴生异常在包装前回传。
- [x] 3.6 在 `test/fork/remote-picker.test.ts` 验证两种操作：计划前正文及旧伴生同时消失、摘要替换且旧伴生消失均刷新；已确认同身份同关系子项缺件或大小变化（清单直接确认和补 stat 两路）均整树零写入、报告子项且缓存持续异常；真正移走或改关系按当前范围。覆盖归属检查才报 metadata 缺失，以及恢复重建计划通过后首次传输前 stat 才发现缺件或大小变化，验证零写入、原报告保留、异步稳定及切回缓存后仍异常。Ctrl+A 完整链使用三个伴生文件中第二个缺失的夹具，第三个仍在原 report.unconfirmed；在 `src/fork/remote-operations.ts` 的 recordRemoteRestoreProgress 前区分交互只读失败，断言未检查项不产生 touched/uncertain 或快照失效，并对照真实部分写入仍按原规则失效。

## 4. 说明和回归

- [x] 4.1 更新 `FORK.md`、`FORK-CHANGELOG.md` 和仓库根 `subtrees/pi-sessions.json` 的 reapplyOnSync、doNotReintroduce 及适用的 knownDebt，记录最小接缝和按需核验代价。
- [x] 4.2 从仓库根运行 `pnpm --filter @xzzpig/pi-sessions run typecheck`、`pnpm --filter @xzzpig/pi-sessions test`、`pnpm run audit:fork-divergence`、`pnpm run audit:fork-changelogs`、`pnpm run test:release` 和 `pnpm exec prettier --check .`，要求全部通过，确认本地、非交互及远端严格操作未退化。
