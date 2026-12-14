# Tasks

实现顺序固定为 1 → 2 → 3 → 4 → 5 → 6；第 2、3、4 组内部按编号递增。模块级依赖为 `atomic-write` + `io-probe` → `lite-session-info`（含 `hasSessionHeader`）→ `session-catalog`（**两棵树都支持**，
归档树先用轻量扫描）→ 阶段一接线 → `archive-sidecar` → catalog 归档树改为 sidecar 优先 → 生命周期 → `full-text`。验收编号（A1–A14）对应 `proposal.md` 的验收标准表。

## 1. 导入与包适配

- [x] 1.1 以 `git subtree split` 派生分支导入 `packages/pi-sessions`（squash，`upstreamCommit=5f49f02df6aa4fc99d3828e9adea6429b11b3251`、`upstreamPath=packages/pi-sessions`），写 `subtrees/pi-sessions.json` 并设置 `remote.upstream-pi-sessions.pi-ref=main`
- [x] 1.2 完成仓库侧适配：包名 `@xzzpig/pi-sessions`、`pi.changelogPath`、`files` 允许清单、`tsconfig.json`、`versions.json`、根 README 包表、`.prettierignore`、`FORK-CHANGELOG.md`
- [x] 1.3 **SDK 对齐（先于任何基线绿检查）**:
  - 把 `packages/pi-sessions/package.json` 的 devDependencies 从 `catalog:` 改为显式 `1.4.0`，并在 `pnpm-workspace.yaml` 加与 `pi-goal-x` 同形的 `@xzzpig/pi-sessions>` overrides（仓库根 catalog 保持 `1.1.0`）；
  - `pnpm install` 后确认 `packages/pi-sessions/node_modules/@earendil-works/pi-coding-agent/package.json` 的 version 为 `1.4.0`
- [x] 1.4 在上述 1.4.0 环境下跑**上游既有测试**（`pnpm --filter @xzzpig/pi-sessions exec node --test test/*.test.ts`）与 `typecheck`，确认导入基线为绿（此前不得依赖 1.1.0 的结果）；确认 `direnv reload` 接受记录。此步不跑 `test/fork/*`、`test/fork/oracle/*` 与 bench（文件尚不存在）
- [x] 1.5 把 `packages/pi-sessions/.baseline/` 加进 `.gitignore` 与 `.prettierignore`
- [x] 1.6 **基线 oracle 与门禁分离**：新增 fork-only `packages/pi-sessions/scripts/setup-baseline.sh`：
  - 若 `packages/pi-sessions/.baseline` 存在但 `rev-parse HEAD` 不是 `5f49f02df6aa4fc99d3828e9adea6429b11b3251`，或 `git status --porcelain -- packages/pi-sessions` 非空，**直接失败并给出可操作诊断**（`git worktree remove` 后重试），绝不静默复用；
  - 若该提交对象不在本地，先 `git fetch upstream-pi-sessions 5f49f02df6aa4fc99d3828e9adea6429b11b3251`（失败再试完整 URL）；
  - 然后 `git worktree add packages/pi-sessions/.baseline <sha>`；
  - 最后校验从两个 loader 目录向上解析到的 `@earendil-works/pi-coding-agent` 目录与 version 一致且为 `1.4.0`。

加 package 脚本 `test:oracle`（`bash scripts/setup-baseline.sh && node --test test/fork/oracle/*.test.ts`）。默认 `test` 脚本**不含** `test/fork/oracle/`，
所以干净 checkout 上的 `pnpm test` 不需要基线；需要上游对照的用例一律放 `test/fork/oracle/`，由 `test:oracle` 或 `bench` 运行，**不得静默跳过**。bench 同样调用这个脚本，不另写一份准备逻辑。

## 2. 阶段一：轻量会话信息与按需加载

- [x] 2.0 **先建共享身份/归属 helper**（后续任务的依赖）:
  - - 新增 `src/fork/file-identity.ts` —— `sameFile(a, b)`（现存文件 dev/ino 优先，任一侧不存在时回退词法 `resolve()`）、`twinInTree(path, tree)` 与 `safeJoinTarget(dir, name)` 的返回 MUST 区分三种结果，
  - 不能只用布尔：**`missing`**（目标/候选本身不存在——用于父关系匹配与首次归档的缺失目标，MUST 视为可用，**但必须先检查已存在的祖先**：自下而上找到第一个存在的祖先并解析其 `realpath`，若它落在另一棵树或本身是符号链接指向树外，则判为 `unsafe` 而不是 `missing`；
  - 只有祖先链全程安全（或整条链都不存在）才是 `missing`，缺失的祖先目录允许被创建）、**`inside`**（解析后落在指定树内）、**`unsafe`**（解析到另一棵树或是符号链接会话文件——MUST 拒绝）。`test/archive-primitives.test.ts` 的派生夹具故意在归档根不存在时记录归档父路径，`missing` 判成 `unsafe` 会丢掉子会话；
  - - 首次归档也依赖缺失目标可用。本阶段仅以 helper 级夹具验证缺失祖先；既有派生与首次归档生产回归在 2.6a 接线后运行。同时新增 `src/fork/mutation-log.ts`，
  - 契约统一为 `beginMutation()` / `noteWriteIntent(path)` / `recordTouched(path)` / `endMutation() → { touched, performed, partial, mutationUncertain, refusal?, conflicts }`：`performed` 只在**确认的磁盘变化**后为真（`noteWriteIntent` 不置它），
  - `touched` 是全部受影响路径（含 `.superseded-*` 与 trash 目标），`partial` 表示有子项失败，`refusal` 是执行侧拒绝原因。`endMutation()` **只能被调用一次**：由命令包装在 `finally` 里调用，结果同时交给通知与失效两个消费者；
  - 直接调原语的路径自建作用域。测试覆盖：别名同一物理文件、缺失目标、跨树链接、同树归档别名目标被拒。
- [x] 2.1 新增 `src/fork/atomic-write.ts`（`writeFileAtomic`，临时名带 `pid` 与自增序号）与 `src/fork/io-probe.ts`（`noteRead(path, kind, detail?)`，默认空实现；kind 为 `readdir|stat|header|firstEntry|scan|readStart|readBlock`；`firstEntry` 的 detail 必含实际读取 offset/length；每次正文扫描启动发一个 scan、每次实际读取块发 readStart 和完成时 readBlock（两事件均附 request ID，readBlock 附实际 bytesRead，隔离同路径不同请求）；benchmark 的流式扫描次数数 scan，不数 readBlock）。
- [x] 2.2 新增 `src/fork/lite-session-info.ts`:
  - 一次流式扫描，不累积正文；
  - `modified` 逐层复刻上游（`message.timestamp` → `entry.timestamp` → 不贡献；
  - 取 user/assistant 带内容消息的最大值；
  - > 0 才用，否则 header 时间，再否则 mtime）；
  - `firstEntryId` 只由 fork 的 `readFirstEntryId()`（可观测 `{offset,length}` 的有界读取）得到，**全流程不调用 `paths.firstEntryId()`**；
  - `id`/`firstMessage` 在**原始层**可为 `undefined`，记录层再分别回落为文件名派生 id 与 `"(no messages)"` 展示回退；
  - - **可搜索首条文本放到 `SessionRecord.titleText`**（真实文本，无则空串），`allMessagesText` 初始取 `titleText`；`(path,size,mtimeMs)` 缓存 + `{ fresh: true }` 绕过；另导出 `hasSessionHeader(file)`（首 4KB，
  - 要求 `type === "session"` 并返回 `id`）与 `isSessionFile(path)`（`.jsonl` 且在 `sessions/` 或 `sessions-archive/` 的 slug 子目录下，
  - 排除伴生目录与 `subagent-artifacts/`）。测试 `test/fork/lite-session-info.test.ts`：以公开 `SessionManager.listAll(dir)` 为 oracle，除 `allMessagesText`/`firstMessage` 外逐字段相等；
  - - **可列出**夹具含空会话、仅 toolResult、`message.timestamp` 为 0、缺 `message.timestamp` 但 `entry.timestamp` 有效、两级时间均无效、\*\*header `timestamp` 不可解析（oracle 的 `created` 为 Invalid Date，
  - sidecar 存 `null`）**、改名、**空白名称**、**header 缺 id**、超长首条消息、**header 超过 16 KiB（首条 entry 在第二个窗口之外）**、**header 后有空行\*\*、首行畸形、异常行；
  - **另设“拒绝夹具”（无 header 文件）：扫描返回 `undefined`（列表无行在 2.3、sidecar 不写在 3.2 验证）**；空会话 `allMessagesText` 为空串且 `re:^\(no messages\)$` 不命中；
  - **冷重建可中断**：`readLiteSessionInfo({ signal })` 在每个读取块之间检查中止；夹具用**多块 Gated 流**，abort 后断言无新 `readStart`，最多一个在途 `readBlock` 可完成且结果丢弃（`scan` 事件不能当中止证据），且扫描返回中止结果；真实 catalog 不发布行、不写 sidecar 在 3.2 验证；
  - **两种 probe 口径分开**：`scan` 计扫描尝试次数（≤2），`readBlock` 计读取块；
  - **`stats.retainedMessageTextChars ≤ 4096`，且在“很多条中等长度消息”的夹具上同样成立**（只测最大单段会漏掉“把每条都存进数组”的实现）；
  - **两类异常行分开断言**：语法错误的 JSON 行被跳过、其余行仍成行；合法 JSON 但 `type:"message"` 缺 `message` 的文件使扫描**返回 `undefined`**（列表行与 sidecar 的存在性断言在 2.3/3.1 由 catalog/sidecar 就绪后再做）；
  - **`id: 7` 原始层原样透传**（与 `SessionManager.listAll()` 一致）；记录层构造移至 2.3（`record.info.id` 为字符串、`record.rawId` 为 7）；
  - **扫描输出区分 `7` 与 `"7"`**；跨记录去重判断在 2.3；夹具分三组：可列出、被拒绝、可做 sidecar 往返（**本任务只断言扫描层结果**）；
  - - **`content: null` 的拒绝用例**：首条 user 预览正常、随后一条 assistant 的 `content` 为 `null` → 扫描返回 `undefined`（与 `SessionManager.listAll()` 一致；无行/无 sidecar 在 2.3/3.1 断言）；（A4 的列表/sidecar 存在性由 2.3/3.1 断言）`hasSessionHeader` 对无头消息文件返回 false；`isSessionFile` 对 `subagent-artifacts/x_transcript.jsonl` 返回 false。（A4）
- [x] 2.3 新增 `src/fork/session-catalog.ts`，**两棵树都支持**（归档树本阶段仍用轻量扫描）：按 `(tree, cwdSlug)` 枚举与缓存、按 id/路径去重（活跃优先）、**实现 `archived` 的同 id 孪生隐藏规则**（`hasSessionHeader(twin)` 且 `id` 相同才跳过）、分批 `onProgress` 发布、响应 `AbortSignal`；发布集合只取本次请求键的并集；
  - **`relation` 不缓存，在每次合并时现算**（父路径按 `twinPaths().find(existsSync)` 定权威路径；
  - - **记录里的树外绝对路径照旧直接接受有界 `firstEntryId` 探测**（上游 `relationOf()` 就是这么做的，`twinPaths()` 对树外路径返回自身），只有“经由指到另一棵树的 `.jsonl` 链接解析出来”才按父不存在处理，
  - 再取该路径的 `firstEntryId`）。**本阶段父 `firstEntryId` 只走“已加载同路径记录 → `readFirstEntryId()` 有界读”**（sidecar 到 3.2 才插入），**任何阶段都不调用 `paths.firstEntryId()`**，
  - 否则该分支的读取不会被 `io-probe` 观测。预算断言用 `offset + length ≤ 4 MiB`。测试 `test/fork/session-catalog.test.ts` 用 `io-probe` 断言探测预算；含“有头孪生隐藏 / 无头孪生保留 / 不同 id 保留”三例；
  - **同树重复 raw id（含 `modified` 相同的平局）在冷加载与热缓存下胜出者一致**；
  - **指向活跃树内部的符号链接目录参与活跃树的目录发现，指向树外的链接被跳过**；
  - **slug 内单个 `.jsonl` 符号链接指向另一棵树时，`active` 与 `archived` 都不流式扫描它、它也不进列表**（**本任务只测 catalog 以显式 touched 路径调用时的失效接口**；生产侧的别名删除与跨树孪生断言在 2.6c）；
  - **活跃 slug 是指回归档的符号链接时，归档行不被自己的别名隐藏**；
  - **通过一个树内别名删除后，所有持有该物理路径的 slug 缓存都被失效**。（A2、A3）
  - **picker 记录构造**：`record.info.id` 为 String/fallback，`record.rawId` 为未转换原值；验证 `7` 与 `"7"` 记录去重及搜索，scanner 2.2 不断言记录。
  - **确定性赢家及非普通文件**：A/x→B/z、A/y→B/a 同 ID 与时间，按 realpath 再词法路径精确选 y，冷热一致；FIFO 无写端作为 parent 和 twin，断言无 content open、加载可取消。
  - **根所有权 catalog fixture**：sessions→sessions-archive 时 catalog fail-closed，不枚举被排除根、不读取 JSONL；同根和互为祖先分别验证。真实 Title 放 2.5、真实 Full 放 4.4。
  - **跨 slug 精确胜者**：同 ID/modified 的 sessions/A/x→Z/x 和 sessions/B/x→Y/x，按 slug A 先于 B 选 A（不是按全局 realpath 选 B），冷/热均断言该路径；同 slug 再按 modified、realpath、词法路径。
  - **同 realpath 的词法 tie-break**：同 slug 两个别名文件名 x、y 指向同一 realpath，ID 与 modified 均相等；反转枚举及完成顺序后、冷/暖均精确选词法 x。
- [x] 2.4 `sessions.ts:loadSessions()` 接缝：新增可选 `sources` 选项，**不传时行为与上游一致（两棵树）**，保证 `test/sessions.test.ts` 与既有调用方保持绿；picker 传显式 `sources`。测试：`current → all` 只加载缺少的子目录、`all → current` 无新 `readdir`。（A2、A3）
- [x] 2.5 接线 `commands.ts` 与 picker：TUI 分支不再 await 全量加载即打开 picker，`tab`/`ctrl+t` 触发按需补载，关闭或切换中止加载；
  - - **非 TUI 分支也按 `parseFilterArg()` 推出 `sources`**。**同任务内**把 `renameSession()` 改为返回 `boolean`，并接好“操作结果 → catalog 失效”的连线：`finally` 里 drain `mutation-log` 三档分流（本任务只测**注入日志**的消费侧接口，
  - 生产接线在 2.6a）：`mutationUncertain:true` → 三层保守失效并 bump epoch；否则 `performed: false` → 不失效；`partial: false && touched 非空` → 精确失效（`catalog.forget(touched)` + 只失效受影响的 `(tree, cwdSlug)` 键）；`partial: true` 或 `performed: true && touched 为空` → 按操作前捕获的物理身份反查所有持有该路径的 slug，
  - 对两棵树保守失效。**正文表走同一份日志**（4.3 接线）。**删除（trash/remove）与会话重命名（追加 `session_info`）同样 `recordTouched()`**；本任务只测**消费侧**三档分流的接口（直接注入日志）；删除/重命名的生产接线与端到端断言在 2.6c。同时把 `test/commands.test.ts` 最小异步化（等**加载完成**，
  - 不是只等首批次）。测试：门控多批次下首次挂载渲染发生在加载完成前、中间批次可选中、**`esc` 后被中止的旧请求 `signal.aborted` 为真且不再发布任何批次**、**切换 scope 时同样观测到旧请求 abort**、**挂载后的 picker 显示加载进度**、切换筛选只补载、非 TUI 显式筛选只读对应树、重命名后旧路径记录被失效（**此处用注入的 rename 日志**；真实重命名断言在 2.6c）。（A1、A2）
  - **首帧生产时序**：factory 返回组件并挂载后首次 render 标记，通过微任务才启动 catalog，关闭则取消；即时完成 loader + 延迟宿主 render fixture 断言首 render 先于 loader 开始/结束。
  - **共享失效 consumer 目录例外**：performed partial 且 touched 仅为新 slug 目录时仅失效目标树 rootMembership/新 slug，不失效未变源；有会话文件变化时按物理身份保守失效。注入结果分别验证两种。
  - **根别名真实 Title**：picker 接线后 sessions→sessions-archive 时真实 active Title 显示 fail-closed 提示、无目标枚举或读；不是空结果就算通过。
  - **commands.test.ts mounted harness 迁移**：custom factory 返回后、调用 done 前驱动 rename/delete 输入，不能 await runSessions 后对已关闭 picker 发键；mounted 测试保留原用户可见断言；replacement-context assertion 在 3.5 生产 withSession 接线后验证，记入 seam。
- [x] 2.6a **执行侧的归属/目标防护**（先于所有依赖它的测试）：把 `src/fork/file-identity.ts` 与 `mutation-log.ts` 接进 `archive.ts`（归档与恢复的目标用 `safeJoinTarget()`、twin 用 `twinInTree()`）、**`archive.ts:movableFiles()`/`moveCompanions()` 接受并应用保护列表**（受保护伴生文件使归档/恢复拒绝，
      `refused: "protected"`）、`delete.ts`（候选扩展用 `twinInTree()`、应用同一保护列表、拒绝符号链接会话文件）、**`archive.ts:descendantFiles()` 的 `twinPaths(current)` 匹配也要过 `twinInTree()`**（`sessions/A` → `sessions-archive/B` 时，
      指向 `sessions/A/p.jsonl` 的记录属 B 的父会话，不得被当成 `A/p` 的后代）、以及 **`commands.ts` 通知两处改动（删除前记录的成功 session 集合计数 + 从 `endMutation().refusal` 取拒绝原因映射文案，
      未设置时退回默认）**、**`commands.ts:renameSession()`（`.jsonl` 符号链接拒绝 + `sameFile` 判当前会话 + 两条写路径前的 `twinInTree()` 物理源树重查）与 `rename.ts:renameSessionFile()` 的 **`open()` 之前**只 `noteWriteIntent(file)`（不置 `performed`）、`open()` 返回后与失败 catch 各取一次 `stat`，
      **指纹变化才** `recordTouched(file)`（`open()` 成功但一个字节都没变时不得 `record`）、追加成功也 `recordTouched(file)`、`open()`/追加失败 `markPartial()`；**`pi.setSessionName()` 分支同样按 `stat` 差异判定：追加前 `noteWriteIntent`、SDK 成功写入无论 stat 是否变化都 `recordTouched(file)`，失败则 `mutationUncertain` 保守失效**（Pi 1.4.0 的实现自身会 `appendSessionInfo()`）**及其 `recordTouched()` 生产接线**、`commands.ts:toggleArchive()` 的当前会话判定与 `resolveResumeTarget()`、**三个原语的源路径树归属校验**、**`archive.ts:moveSessionFile()` 经 fork-only `appendIfContinuationDetailed()` 的无头续写分支：`recordTouched(archived)`/`recordTouched(fragment)`，
      `merged-partial` 时不 supersede/不搬片段并 `markPartial()`；**判别式只属于 fork-only 的 `appendIfContinuationDetailed()`**，导出的 `appendIfContinuation()` 维持 `(source,target)=>boolean`（对已追加但收尾失败返回 `true`），
      `test/archive-primitives.test.ts` 不改，**部分结果只通过移动操作与 mutation log 断言，
      不通过布尔导出断言**；**按 entry id 去重的幂等追加**。测试：别名同一物理文件被保护、跨树链接被跳过、同树归档别名目标被拒、**树内 `.jsonl` 链接（含目标指向另一个无关文件的归档位置）被拒绝且未移动任何文件**、**恢复独立创建活跃 slug 也 `recordTouched()`**、**`moveSessionFile()` 创建归档 slug 时同样 `recordTouched(slugDir)`**、**直接调用原语时源路径经目录链接指向另一棵树 → 拒绝且源、目标、sidecar 均未变化**、**目标缺失但祖先不安全（恢复 `sessions-archive/A/x.jsonl` 而 `sessions/A` 指向 `sessions-archive/B` 且 `B/x.jsonl` 不存在）→ 直接恢复拒绝，
      源/目标/sidecar 未变化；安全缺失 slug 作为正对照成功**（**确认侧的同一条断言在 2.6c**，因为 `planFor` 到 2.6b 才存在）**picker 里经 alias 载入的活跃行在 alias 被改指到归档树后重命名 → 拒绝，目标归档文件与其 sidecar 均未改动**、\*\*目标位置已存在的 `.jsonl` 是符号链接（含悬空链接）时被拒绝，
      且链接、指向对象、sidecar 均未被改动\*_、`mutation-log` 记录到 `.superseded-_`目标。 **共享执行前置检查在本任务一次做齐（2.6b 直接复用同一套，
不得重写）**：递归伴生 preflight（含伴生目录本身与每个子路径的`readContainment`）、raw-ID 感知的后代发现、raw-ID 感知的删除候选扩展、raw-ID 感知的 `resolveResumeTarget()`。**顺序硬约束**：归档/恢复先按受保护规则排除受保护的会话分支（保留 A13 既有的受保护后代测试语义），
      再对**剩余操作集**的伴生文件做整体拒绝检查——确认与执行都用这个先排除后整体检查的顺序；
  - **选中身份绑定与别名映射生产实现**：捕获选中源 realpath/dev/ino，确认及写入前重验，变化拒绝；归档以物理源 slug 建目标，后代匹配物理父身份。`0` 为列表不去重且变更不联动的非有效身份。
  - **受保护空目标**：目标保护检查独立于 raw-ID 孪生身份；归档父恢复时，缺失但受保护的活跃子路径使该子分支被计划与执行共同排除，沿用 `test/archive.test.ts:156–169`。
  - **发布后、提示前的身份防护**：从已发布 SessionRecord 捕获 realpath/dev/ino；执行键、打开确认/改名提示前及写入前均对比该记录身份，不得以提示时首次捕获的身份覆盖。真实 picker 发布 alias→A 后在按键之前改为 alias→B，删除及重命名均拒绝，A、B 与 sidecar 不变。
  - **父指针解析及 SDK 打开保护生产接线**：共享 resolver 将安全的 live 目录别名父路径映射到物理 slug twin，供 catalog 与 `sessions.ts:findParent()` 使用；在 Enter/rename 任何变更前拒绝非字符串或缺失 header ID 的 SDK 不可打开行；记录 sessions.ts findParent seam。
  - **生产 partial-trash 接线**：`delete.ts` 的 `trash()` 返回 false 后逐输入检查实际消失路径并 recordTouched，已发生变化后 fallback remove 抛错时 markPartial；2.6c 验证 touched/performed/partial，4.4 再验证 Full，无变化控制不失效。
  - **恢复与文件链接**：live `.jsonl` 文件链接 Enter 拒绝且不调用 SDK；目标 slug 的目录链接无论是否同树均拒绝。直接执行覆盖 `sessions/A→sessions/B` 且目标缺失，断言源目标及 sidecar 不变（确认断言在 2.6c）；安全缺失 slug 可恢复。
  - **partial trash 结果接线**：对确认移走的输入去重加入原形 `DeleteResult.deleted` 并跳过 fallback；真实 picker 两会话一条 trash 移走另一条 fallback 失败时通知 1，log 与 deleted/failed 一致。
  - **伴生发现前校验**：共享 preflight 在调用 findCompanions/readdir 或打开 `_meta.json` 之前校验 `subagent-artifacts` 目录及候选元数据的物理归属；逃逸时拒绝。fixture 断言外部目录零 readdir、零内容读取、零变更。
  - **preflight 非普通文件**：后代 sibling JSONL 与伴生 `_meta.json` 内容打开之前确认普通文件，FIFO 非选中项不打开；真实确认回归在 2.6c（planFor 接线之后）验证。
  - **身份感知 pending**：删除实现按被删文件物理身份或已验证相等真值 raw ID 决定 clearPending，不按 basename；原有 actual-pending 删除清理测试保持。
  - **占用 FIFO 冲突目标**：预检先确认目标普通文件，后续才可解析续写/删 sidecar；无写端 FIFO 目标直接归档有界拒绝，零 content open，所有文件不变。
  - **续写歧义保护**：archive 含无 ID 消息及 m1，tail 含不同的无 ID 消息 parent=m1；初次与重试保守拒绝且双方不变、消息无损。重复 ID 同理，不得 supersede 或删片段。
  - **跨文件同 ID 验证**：不同内容同 m2 保守拒绝且两 JSONL/sidecar 不变；完全相同 m2 是 append 成功 unlink 失败后的可验证重试，去重只留一份并移除片段。
  - **执行内容级拒绝**：同 header/链的窗口外冲突 entry 由原语拒绝、双方不变；计划比较留到 2.6c。
  - **prompt 前身份回调**：picker.ts rename 提示前调用 commands 绑定的已发布身份校验；记录 Decision 9 与 reapplyOnSync。mutation result 包含 conflicts，后代冲突与 moved 非空时通知冲突及真实 session 数。
  - **resume handoff 身份检查生产接线**：`runSessions()` 在 custom 返回旧记录后、restore 或 ctx.switchSession 前调用共享已发布身份验证；真实 picker 测试在 handoff 时将目录 alias 从 A 重指同树有效字符串 ID 的 B，断言不 switch、不 restore、两个文件不变。
  - **安全伴生发现生产接线**：先校验目录再枚举，对每个候选先校验树归属及普通文件再读；planning 和 execution/moveCompanions 共用该守卫实现，不能再次调用未守卫的原 finder。FIFO metadata 在本阶段实际执行零 content open；真实 disk confirmation 在 2.6c；原有 descendantFiles 与首次归档 fixtures 在接线后跑。
  - **活动 rename 不确定写**：SDK 在调用中写入不同有效字节、恢复原 inode/size/mtime 后 throw；标记 mutationUncertain 且三层缓存保守失效。真正未调用 SDK 的预检失败不失效。
  - **根 guard 在所有入口**：archive/restore/delete 及 shutdown 在任何枚举/读/写前调用共享根所有权 guard；planSubtree 的接线在 2.6b；sessions→archive 时直接原语/shutdown 拒绝、零枚举/内容读且 JSONL/sidecar 不变。
  - **有界计划/执行 probe 竞态**：统一经非阻塞 nofollow fd + fstat/实际树归属校验，缺能力拒绝；gated 替换候选为无写端 FIFO 或改指祖先，确认有界返回且替换目标零内容读。
  - **删除前会话分类**：生产操作按发现时的文件类型、session/companion 角色及物理身份保存成功集合；通知计数和等价比较使用成功 session 集合，不能删除后靠后缀过滤。`x.jsonl.jsonl` 加伴生目录 `x.jsonl` 两者都删、通知只计 1。
  - **普通 session 不能误作 companion**：x.jsonl.jsonl 旁的 x.jsonl 若为独立普通 session，删除或归档前者不得操作后者；同名 companion 目录则可处理并仅统计一条 session。
  - **硬链接身份**：sameFile 对现存普通文件按 dev/ino；真实 picker 当前 session 的硬链接 archive deferred、rename 走当前 session、delete 拒绝，别名缓存一起失效。
  - **成功 SDK 写入**：setSessionName/appendSessionInfo 成功必须 touched 实际 live inode，即使 size/mtime 未变；stage 3.5/4.4 验证热 live 三层与 log。toggleArchive 在 deferred 确认后写 pending 前重验双根 guard。
- [x] 2.6b 再接 `src/fork/subtree-plan.ts`（`planSubtree(recordPath, kind, protect, currentSessionPath)`）：按操作类型实现与执行相同的规则，
      返回 `ok{sessions,twins,paths}` / `refused{reason}`（含 `invalid-destination`）/ `deferred`；允许对选中文件所在目录做一次 `readdir` + header 探测 + `existsSync`，
      不流式扫描。`PickerState` 新增可选 `planFor(record, kind)`（默认仍用已加载记录的 `descendantCount()`，因此 `test/picker.test.ts` 不变），`pickInTui()` 注入磁盘实现；注入后拒绝理由与数字一律以它为准；`state.loading` 为真时拒绝。
  - **兼容既有命令测试**：授权修改 `test/commands.test.ts:126–135`，同时建立真实归档和活跃文件且 header 真值 raw ID 严格相同，再验证恢复目标；记录到 Decision 9 与 `reapplyOnSync`，不以显示 ID 作为身份凭证。
  - **plan 根 guard 接线**：本任务的 planSubtree 在任何枚举前调用 2.6a 共用所有权 guard；重叠根确认拒绝。
- [x] 2.6c **计划↔执行等价测试**（在 2.6a/2.6b 之后）：恢复与删除给出不同结果；跨 cwd 已加载子会话不误拒；`plan.paths` 与操作实际处理的会话文件集合（删除前记录的 session 分类与物理身份集合、归档/恢复映回物理源）相等；`.superseded-*` 与伴生 `*_transcript.jsonl` 不计入；受保护的伴生文件使计划与操作都拒绝且不计入；经别名选中当前会话时确认行为 `deferred` 且 `deferArchive()` 真的记下 pending、文件未移动；确认后磁盘变化时通知报告真实数量；驱动真实 picker 断言确认行文字；加载中拒绝；**符号链接 `.jsonl` 被选中时在确认为 `invalid-destination` 且执行时同样拒绝、不写 pending；而经目录别名选中当前会话仍正常 `deferred` 并记下 pending**（两种情形在确认与执行各断言一次）；**共享前置检查确实在前**：确认与执行两侧都调用 **2.6a 已实现**的那一套（受保护分支先排除、伴生整体拒绝后置）， **同树目标链接确认**：`sessions/A→sessions/B` 且 B/x 缺失，确认与执行都拒绝，源目标和 sidecar 不变。 **FIFO 真实确认**：两个 no-writer FIFO 邻居和 metadata fixture 经 disk planFor 有界返回且零 content open。 **计划与执行内容级例外**：完全重放及窗口外冲突两 fixture 计划均 ok；前者执行处理片段，后者保留双方并在 primitive result 记录内容冲突，不断言集合相等；通知在 3.4 shutdown 测。 **A14 歧义 ID**：窗口外缺失、空或重复 ID 的有效链 fixture 计划候选但执行拒绝，双方不变并在 result 记录冲突；通知在 3.4 shutdown 测，不要求集合相等。 **物理 twin 候选**：live alias→real 与 archive/real/x 同真值 ID，确认数量为 2，执行删除两文件且其他不动；比较物理来源。 **提示前 refusal**：真实 picker 的 archiveSelected/deleteSelected 对 invalid-destination 或 live-exists 显示计划具体原因、不展示确认数量、不执行操作。 **当前上下文区分**：同 path/kind/protect，传真实 currentSessionPath 则 deferred，非当前保护根则 refused:protected；计划及执行各验证。 **torn 计划例外**：2.6c 只断言有界计划候选；执行拒绝在 3.4 原语落地后验证，真实 shutdown 提示亦在 3.4；不适用集合相等。 **硬链接集合**：live 与 archive 双 pathname 同 inode，计划与实际均以规范 pathname + dev/ino 比较，不压缩为单 inode；确认和通知数 2，逐一断言两路径被删。 **deferred 根重验**：确认打开后让 archive 根指向 sessions，保持选中身份；确认拒绝且 pending 不变。 **gated 计划确认**：2.6a 的 FIFO 替换与祖先重定向 fixture 在真实 disk planFor 接线后重跑，确认有界且替换目标零读取。
      不允许 `moveCompanions()` 在 JSONL 已移动之后才拦，也**不允许在本任务重新实现一遍规则**；**确认与执行的拒绝原因一致**：2.6a 里“祖先不安全”的同一夹具，
      在确认侧得到 `refused: invalid-destination`、执行侧 log 的 `refusal` 也是 `invalid-destination`；**执行拒绝原因进入通知**：确认后把选中路径换成符号链接，真实 picker 执行时拒绝并显示 `invalid-destination` 对应文案（不是“当前会话”或“活跃副本已存在”），
      且没有任何文件被移动或删除；**删除通知只报会话数**：真实 picker 删除一条带 `subagent-artifacts/*_transcript.jsonl` 的会话，
      断言两者都被删、通知只报 1 条会话；**重命名：`.jsonl` 是符号链接时被拒绝且未写穿；经目录别名选中当前会话时走 `setSessionName()` 而不是 `renameSessionFile()`**；**重命名的两条失败路径（legacy 重写成功后追加失败、`open()` 首写失败已截断）在热 catalog 下不沿用旧元数据与旧关系**；**当前会话经目录别名选中、宿主 stub 真的执行 `appendSessionInfo()` 时，
      同 range reload 后名称被刷新**（证明该分支也记了 mutation，不会被当成 no-op）；**伴生目录逃逸托管树**：`subagent-artifacts/` 指向外部目录，delete/archive/restore 的确认与执行都拒绝，外部文件未被触碰；**受保护伴生文件是操作前置检查**：父会话 + 派生会话 + 派生会话伴生目录里的一个受保护文件，
      delete/archive/restore 三条路径的**确认与执行都拒绝 `protected`**，且父、所有派生、全部伴生文件都未移动（`findCompanions()` 自身枚举目录并打开候选 metadata，因此必须在每次读之前逐级校验；`moveCompanions()` 在 JSONL 移动之后才跑，所以检查必须前置）；**删除与重命名端到端：被触碰的 slug 目录键失效并重枚举，
      而同一 slug 内未被触碰的文件仍保留摘要**（正文的保留与陈旧命中见 4.4，因为正文表 4.2 才存在）；**跨树孪生父会话不被当作后代处理**；**不同 raw id 的对应路径不构成后代关系**：`sessions/A/x.jsonl`（ID L）与 `sessions-archive/A/x.jsonl`（ID A）并存时，
      header 指向 A 的活跃子会话既不在计划的 `paths` 里、也没有被执行删除；**两边 raw id 都有效且不同 → 不是孪生**：删除活跃文件后归档文件仍在；**恢复该归档行被拒绝并提示目标已被另一会话占用**，真实 picker/命令断言选中的是归档文件、**没有切到活跃文件**、两个文件都未被改动；**经别名删除后，
      持有该物理路径的所有 slug 的目录缓存都被失效**（生产者是 2.6a；正文表的同类断言在 4.4，因为正文表 4.2 才存在）。（A14）

## 3. 阶段二：归档 sidecar 元数据

- [x] 3.1 新增 `src/fork/archive-sidecar.ts`:
  - - 读写 `<session>.meta.json`、按 Decision 4 四条判据校验（version/必需字段与类型/**`firstEntryId` 必需**/可选字段为 string|null/`firstMessage` 为 string 或 **`null`（无用户消息）**且 ≤4096/日期可解析/stat 指纹）、单会话重建、从旧 `index.json` 取 `archivedAt`（\*\*id 存在且匹配，
  - 且 `archivedAt` 不早于 JSONL mtime**）、忽略无同名 JSONL 的孤儿、**两次 `stat` 不一致时不落盘\*\*；
  - - 提供 `rebuildSidecar(path, { archivedAt })`。测试 `test/fork/archive-sidecar.test.ts`：**扫描→sidecar→再读的**归档树内的文件别名 `A/y.jsonl → B/x.jsonl`：只产生 `B/x.meta.json`，不存在 `A/y.meta.json`，
  - 且读写都落在物理路径上**（**冷重开不认证旧元数据的断言放在 3.2\*\*，因为 3.1 阶段归档列表还是 lite 扫描，不经过 sidecar，在那里断言无法证明 sidecar 路径正确）；
  - **不稳定扫描的两种情况分开断言**：首次扫描期间变化但重试后稳定 → MUST 写出 sidecar；两次连续不稳定 → 行可见但无 sidecar；
  - **header id 原值入 sidecar**（`string \| number \| boolean \| null`）：`id: 7` 存 `7`、`id: "7"` 存 `"7"`，冷热都能还原且**不靠读 JSONL 反推类型**；
  - **`record.id` 一律是字符串**（`String(rawId)`，`search.ts` 会对它调字符串方法），`record.rawId` 保留原值供身份判定；
  - **`7` 与 `"7"` 不是同一身份**（孪生/去重严格比较 `rawId`）；
  - **暖路径的记录/Title 断言放到 3.2 及之后**；
  - - \*\*`modified` 为 `Invalid Date`（如 `message.timestamp: 8640000000000001`）时 sidecar 存 `null`，往返后仍为 `null`，且该 sidecar 判定有效、不触发重扫；在没有可信旧 `index.json` 条目时 `archivedAt` 为该 JSONL 的 mtime（ISO 形式）而非 `null`，
  - 整份 sidecar 有效\*\*；往返覆盖 2.2 的全部“可列出”夹具\*\*（含 `created` 为 `null` 的情形）；
  - **“拒绝夹具”不参与往返，并断言不产生 sidecar**；缺失/损坏/字段非法（含 `name: 42`、**缺少 `firstEntryId`**）/指纹过期/旧归档迁移/孤儿各一例；旧条目无 id、id 不同、`archivedAt` 早于 mtime 三种均不采用；含“两次扫描期间持续追加”的夹具；按路径计数证明只碰目标会话；全程断言 `index.json` 未被修改。（A6、A7）
  - **A14 物理身份生产回归**：确认中将 `sessions/alias` 从树内 A 重定向至树内 B，真实删除及重命名均拒绝，B 及其 sidecar 不变；独立用例成功归档 `alias/x.jsonl` 和其记录 real 父路径的子会话，断言落在 physical slug、关系仍可解析，比较器以操作前物理身份而非词法路径作集合相等断言。
- [x] 3.2 catalog 归档树改为 sidecar 优先：归档行改读 sidecar；父 `firstEntryId` 在“已加载同路径记录”与 `readFirstEntryId()` 之间插入“权威父路径的 sidecar”一级，`firstEntryId: null` 视为已知空值、不回退读 JSONL，**字段缺失时：属于本次请求则重建，
      不在请求内则回退有界读取而不扫被排除的树**。测试：**记录层：header 缺 id 的会话在活跃扫描与有效 sidecar 两条路径下，普通词与短语搜索都不抛错**；
  - **不传 `sources` 与显式传 `sources` 两条调用都覆盖，且默认调用的等价断言排除“归档日期迁移”**（上游直接用 index 日期、fork 按 A7 拒绝不可信条目），两种调用各自断言同一预期 `archivedAt`；有头/无头/不同 id 三种孪生；
  - **两条父路径同时存在且首条 entry id 不同**时关系与基线 loader 在同一夹具上的结果一致（不调用私有 `relationOf()`）；
  - **header > 16 KiB 时：独立断言有界探测返回 `undefined`，并另断言公开 loader 的 `relation` 为 `fork`（两侧 firstEntryId 均缺失时上游即返回 `fork`）**；
  - **header 后有空行时两侧都取到同一条 entry id，关系一致**；
  - **父 sidecar 显式 null vs 字段缺失（请求内/请求外）**；
  - - **构造一个实测大小 ≥ 200 MB 的归档会话并先生成有效 sidecar，随后清空模块级 lite 缓存（`clearLiteCache()`）或换新进程**（否则生成 sidecar 时留下的 `(path,size,mtimeMs)` 缓存会让门禁在根本没读 sidecar 的情况下也通过），
  - 在其上断言**该路径只出现 `stat`（指纹校验）而没有任何 `header`/`firstEntry`/`stream` 读取**，并断言行字段正确（证明数据来自 sidecar）；再做\*\*非法 JSON 行为探测：改字节后 MUST 把指纹恢复成原值，丢弃先前 catalog 并再次清空 lite 缓存（或换新进程），
  - 冷查询断言既返回正确行、又零 JSONL 内容读取\*\*（否则会命中上一次列出的缓存快照而“通过”）；sidecar 有效的归档父会话不在已加载集合时关系仍正确；`io-probe` 断言首条 entry 读取 `offset + length ≤ 4 MiB`；`test/sessions.test.ts` 无需修改（它的两条 index 相关断言在新的 sidecar 路径下仍成立）。“与上游一致”的关系断言放在 `test/fork/oracle/`（由 `test:oracle` 运行），
  - 用 1.6 的基线 loader 跑同一夹具后比对**结果行**（不是调用私有 `relationOf()`）。（A5） **首条 entry 跨 16 KiB 边界且窗口含多字节 UTF-8**：两侧有界探测都返回 `undefined`、公开 loader 两侧都是 `fork`（解码长度判据，不是字节判据）；
  - **父路径归属的两种夹具分开**：parent 记录为 `sessions/B/p.jsonl` 而 `B` 是链接到外部目录（视为父不可用 → 关系 **`subagent`**，fork-only 覆盖）；parent 直接记录成仓库外绝对路径且与子会话首条 entry id 相等（按上游读取 → 关系 **`fork`**，进等价 oracle）；
  - **长首行（>4 KiB）的 `unknown` 不当作缺失**：活跃与归档两侧各一个超长首行且 ID 不同时，删除不把对应归档文件算进计划也不删除它，恢复选中归档行不切到活跃文件；
  - **链接策略按三类分别断言**：slug 目录链接不被归档枚举；`.jsonl` 文件链接解析在本树内 → 作为只读别名列出并走 `realpath` 的 sidecar；解析到另一棵树 → 不列出、不扫描（另有 3.2b 的孪生探测断言）；
  - **归档文件别名的冷重开**：断言 `A/y.jsonl → B/x.jsonl` 通过 `B/x.meta.json` 命中且零 JSONL 内容读取。（**同指纹替换后不认证旧元数据的断言移到 3.5**——替换要清除目标 sidecar，那是 3.4 才引入的原语。）
  - **生产 catalog 混合 slug 自愈与取消验收（A1/A5/A6）**：在同一 slug 预置多个归档分别缺失、损坏、字段非法及指纹过期的 sidecar，加有效邻居；逐个构造场景通过真实 catalog 列表，按路径分别断言仅问题文件 scan/write，其余无扫描写入。用多块 gated 冷重建在真实 picker 关闭或切范围中 abort，断言 abort 后无新 `readStart`，最多一个在途 readBlock 可完成并丢弃、无该文件行发布和 sidecar 写入；保留同步关闭原语测试。
  - **raw ID 往返**：缺失 header ID 与显式 `id:null` 均纳入 SDK oracle，分别验证冷扫描和有效 sidecar 冷重开后原始值 `undefined`/`null`，以及不触碰 JSONL；sidecar 必需 `idPresent`。
  - **ID 域边界**：`id:true` 与 SDK 比较原值，冷扫描及有效 sidecar 冷重开均保留 boolean 且 Title 可搜索；`false` 不按 ID 去重。对象/数组 ID 是有意兼容差异：拒绝行且不写 sidecar，加入 FORK.md，A4/A11 oracle 排除。
  - **parentSession 域及打开安全**：`parentSession:42` 对照 SDK 列出、fork 冷扫描与冷重开均拒绝且不写 sidecar；归档行 ID 为 true、7、null、缺失时真实 Enter 和 rename 均提示拒绝，JSONL/sidecar 字节不变。
  - **alias 形式 parent 回归**：生产归档 `alias→real` 的父子会话，子 header 分别记录 alias 与 real 父路径；重开 catalog 后 relation 正确且树均嵌套于父节点。
  - **sidecar 组合与 Date 水合**：匹配指纹但 `idPresent:false,id:7` 无效，单文件重建；超范围 modified 的 null 经真实 catalog 冷重开水合为 Invalid Date，sort/render 成功，与 SDK 冷值同为 NaN 且 JSONL 零读取。
  - **操作校验长 header**：真实 picker 中合法字符串 ID 长 header (>4 KiB) 和 SDK 可打开的前导畸形行分别 Enter 和 rename 成功；非字符串 ID 仍拒绝，列表孪生 probe 仍 ≤4 KiB。
  - **-0 sidecar**：SDK 冷值、scanner 和有效 sidecar 冷重开均 `Object.is(id,-0)`；编码 required `idNegativeZero`，非法 flag 组合重建且 fingerprint 命中不能掩盖。Title 记录在此验证 `record.info.id`。
  - **metadata 链接 I/O**：sidecar 和 index 分别链接到 live JSONL，真实 catalog 记录系统 open/read，链接目标零内容读取且归档行自愈。literal `id:1e400` fixture：SDK 原值 Infinity，fork 冷扫描/重开拒绝、不写 sidecar。
  - **EOF header 孪生**：短的完整合法 header 在 EOF 无换行时正常解析，live/archive 同真值 ID 时 archived 隐藏且 resume 可按身份到 live；另测超过 4KiB 未到 EOF 返回 unknown，保留归档。
  - **双父选择**：all 内 child 指向归档父，活跃 twin 同 ID 但不同 firstEntryId，归档行隐藏；relation 使用磁盘记录路径的归档父，findParent 嵌套到当前 map 里的活跃 twin。
  - **直接候选 FIFO**：真实 catalog 同一 slug 放无写端 FIFO `stuck.jsonl` 与普通邻居，FIFO 在 content open 前因非普通文件被跳过，零 content open，请求有界完成并返回邻居。
  - **relative external parent oracle**：parent 字符串是解析到外部普通文件的相对路径，child 与 parent 首 entry ID 相等；基线/fork 均为 fork，纳入 symlink-free parity。
  - **在途 rebuild 身份**：gated 冷扫描在 alias→B 已打开后重指同指纹不同 inode/name/ID 的 C；校验 fd 与当前路径身份及 sidecar 目标，丢弃 B 摘要，不得以 C 名义写或发布。
  - **无 fd-path capability**：模拟缺 fd-path，普通稳定归档缺 sidecar 时跳过并提示，不读 JSONL；仅 metadata fd 归属能力独立可用时现有安全 sidecar 可显示；metadata 能力也缺失则跳过该行并提示，Full 拒绝留给 4.4。
  - **身份/指纹分支**：同 inode 连续两次扫描期间 append，最终行可见、无 sidecar；pending 入队断言在 3.2d；同指纹 alias 换 inode 则不写不发布。
  - **宿主能力负例**：无安全打开标志时需扫描的行被跳过且提示，不阻塞；仅缺 fd-path 时无 sidecar 的归档零 JSONL 读取、不新写 sidecar 并提示，仅 metadata fd 归属能力独立可用时现有安全 sidecar 显示，metadata 能力也缺失则不显示；Full 拒绝另在 4.4 测。
  - **Title 祖先移动竞态**：gated active 扫描在路径验证后将目标目录移入 archive 并将旧路径设为链接，读取前 fd 归属检查拒绝；断言被排除目标零内容读取。缺 fd-path 宿主跳过需扫描行并提示，仅 metadata fd 归属能力可用时现有安全 sidecar 可列出，否则跳过并提示。
  - **缺 fd-path 的孪生与父 probe**：有效 archive sidecar + active twin + active parent，JSONL 内容 open/read 均为零；归档行可见，未有安全父 sidecar 时 relation 为 subagent，并提示降级。
  - **新进程撕裂尾**：独立 seed 稳定、EOF 未终止的非法末行；新进程冷 catalog 行可见但无有效 sidecar，修复后才允许写，不能依赖同进程故障标记。
  - **metadata 验证/open 竞态**：gated 在校验后将 sidecar/index 替换为 live JSONL 链接或将祖先重定向至 live；生产 catalog 通过 nofollow fd、fstat 和 fd 归属拒绝，目标零内容读取，缺绑定能力时不读取。
  - **metadata 能力组合与 index**：分别注入 M=true/J=false（只安全 sidecar 行可显示）及 M=false/J=false（不打开 metadata/JSONL，行跳过提示）；旧 index 迁移从已认证同一 fd 解析，禁止调用 state.ts 裸路径 readIndex。
  - **非普通 parent 安全例外**：存在的目录 parent、header-only child 在上游为 fork，fork 不打开目录、视为不可用并为 subagent；从 A2/A11 parity cohort 排除并单独断言。
  - **冷重试稳定但不可认证**：gated 首次扫描期间变化、第二次稳定但 EOF 非法未终止；真实 catalog 行可见无有效 sidecar，修复后下一次扫描才写。
  - **sidecar 安装竞态**：扫描 B/x 后、安装前将 B 路径重指同 fingerprint 不同 inode/name/ID 的 C；生产 writer 用 pinned 认证目录 fd、安全相对 temp 与安装，C sidecar 不变且不能认证 B 摘要；无安全目录绑定能力则不写。
  - **安装失败分类**：身份稳定且 JSONL 可安全读时，注入普通 sidecar install I/O 失败或无安全安装能力，行仍显示、不写 sidecar；普通 I/O 故障静默，缺安全安装能力一次提示；pending 入队在 3.2d 验证；目录 retarget/身份丢失则不发布。
  - **安装后身份竞态**：final precheck 后、sidecar rename 前以同 size/mtime 不同 inode C 替换 B/x；sidecar 指纹含 dev/ino，postcheck 拒绝并尝试删刚安装项；包括 cleanup 失败和新进程冷重开，旧摘要不得认证为 C。缺 dev/ino 的旧 sidecar 无效重建。
  - **热 sidecar 批次**：sidecar reader 接线后的真实 picker，多批有效 sidecar 每批至多 32 行后 host `setImmediate` yield，等待真实 host scheduled timer 帧完成并观察中间结果后才投递 Esc/scope change（不能由测试在进度 callback 手动 render），完成前取消且无后续发布。
  - **硬链接 sidecar**：A/x 与 B/y 同 inode，冷开各自拥有路径 sidecar；此处仅断言独立路径 sidecar 及冷读；生产写入撤销和同指纹冷读在 3.5 钩子后验证。
  - **实际 readdir 竞态**：真实 active catalog 批准 live slug 后、枚举前重指 archive；以 pinned 目录 fd 验证实际 readdir 目标，archive 目录零实际 readdir。
  - **能力 D/M/J**：D=true M=true J=false 冷目录安全枚举并显示有效 sidecar；D=false 即使 M=true 不得枚举、须提示。
  - **旧 index 跨类型 ID**：当前 numeric 7、旧 index 同路径 string "7" 且 archivedAt 晚于 mtime，必须拒绝迁移并回退 modified/mtime，index 字节不变；真实 string "7" 对照允许迁移。
  - **pinned fd 被迁移目录**：真实目录 fd 已 pin 后、最终 fd-path 校验之前将目录移至被排除树；验证校验拒绝且该目录零实际 readdir，不以词法重定向 fixture 代替。
- [x] 3.2b 孪生 id 边界：raw id 两侧**严格相等**（跳过归档行）、两侧都缺失（保留）、两侧都为空串（保留）、一侧有值一侧缺失（保留）四种夹具，**另加数值 vs 数值相等（`7` 与 `7` → 归档行被抑制）与数值 vs 字符串不等（`7` 与 `"7"` → 两行都保留）**，均在冷加载与有效 sidecar 热加载两条路径上断言（抑制判据是 `rawId` 严格相等，
      不要求是字符串）；另加**首行超过 4KB 的合法 header 孪生**：返回 `unknown` → 保留归档行，且探测不读超过 4KB；**`sessions/A` 是指向 `sessions-archive/B` 的符号链接时**：显示层探测 `A` 的孪生不得读取 `B/x.jsonl` 内容且归档行保留。（变更层的同类断言见 2.6a 与 3.4，因为防护在那之前已就位。）
- [x] 3.2c 重新打开的 I/O：预热后新建 catalog 重开，断言①未变化的活跃会话不重解析②有效 sidecar 的归档会话不解析③删除 sidecar 或让指纹过期的归档会话被重建一次。
- [x] 3.2d 未落盘重试：构造“扫描期间文件在变”与“sidecar 写入失败”两种情形，断言行仍可见且记入 `pendingWrites`；**同一 picker 内切走再切回**：只对该文件重新扫描并补写，不重新枚举目录、不扫其它文件；**暖重试同样是两次扫描预算**：构造一个在第一次重扫时仍在变、第二次重扫时已稳定的待写文件，
      断言第二次稳定后写出 sidecar 并把它移出 `pendingWrites`（不是只扫一次就放弃）；仍不稳定则保留在队列；**重新打开 picker**：按设计新建 catalog 并重新枚举，断言行内容正确（不断言零枚举）。补写成功后行内容更新。
  - **lite cache 重开身份回归**：alias→A 预热后关闭，指向同 size/mtime 不同名称和 ID 的 B；新 catalog 重开扫描 B 并发布 B 的摘要与物理身份，不得以 A 摘要授权 B 操作。缓存命中同时校验扫描时与当前 realpath/dev/ino。
  - **pending 稳定但不可认证**：同一 picker 重试稳定的未终止非法尾行，行保留但 pending 不出队、无 sidecar；修复后再入队扫描稳定且可认证才写并出队。
  - **pending retry retarget**：3.2d 接入 pendingWrites 后，gated pending scan 打开 alias→B 再重指同指纹不同 inode/name/ID 的 C，不写 sidecar、不发布 B 摘要到 C。
  - **pending 入队**：3.2 两次同 inode append 不稳定 fixture 在 3.2d 接线后复跑，断言其入 pending，重试稳定可认证时出队写入。
  - **安装失败 pending**：3.2 的普通 I/O 安装失败 fixture 在 3.2d 接入 pending 后复跑，断言入队、修复能力后成功出队；通知只在不支持安全安装能力时一次提示。
- [x] 3.3 筛选矩阵回归 `test/fork/filter-matrix.test.ts`:
  - 两棵树都有内容时对 **`active`/`archived`/`all` × `current`/`all`** 六种组合逐一断言，且 `all` 结果与 1.6 的基线 loader 在同一夹具上的结果比对（fork 取 `record.rawId`，基线取原始未经字符串化的 `info.id`；覆盖数值/字符串及缺失/null）；
  - 该对照用例放 `test/fork/oracle/`——被排除的树零 `readdir`、零流式扫描，允许的探测与设计表逐条对齐。`all` 与上游默认路径结果一致；
  - **`archived` 按 Decision 5 的四条规则独立断言，不以与上游等价作为门禁**（含“同 basename 不同 id 保留”“无头尾巴保留”两个夹具）。（A2）
  - **raw ID 零值与比较器**：冷加载、有效 sidecar 热加载及适用基线分别断言数值 `0` 与 `0` 在 all/archived 中不按 ID 隐藏；矩阵比较读取 `record.rawId`，不得从已字符串化或文件名回填的 `record.info.id` 反推。
- [x] 3.3b 缓存失效粒度（**全部为注入结果层断言**，真实操作版在 3.4）：对归档/恢复/重命名/删除的返回结果注入后，断言只有受影响目录对应的 `(tree, cwdSlug)` 键被重新枚举，其它已缓存目录零新 `readdir`、零流式扫描；**跨 cwd 关系自愈**——删除 cwd A 的父会话后，
      cwd B 已缓存的子会话在下一次合并时由 `fork` 变为 `subagent`，
      且不重新枚举 cwd B；**`all → current → all` 无新根 `readdir`**（根目录与 slug 目录分别计数）；**源 slug 变空但目录仍在时不重读活跃根**；**归档到一个此前不存在的归档 slug**：`all` 只重读一次**归档**根目录并仅枚举该新 slug，
      **活跃树**只重新枚举被搬走的源 slug（不是整棵树），其余已缓存 slug 零新 `readdir`、零流式扫描。（A3）
- [x] 3.4 生命周期接缝（归档/恢复/删除 + 冲突）：实现"目标位置复用不变量"——归档移动前先清除目标路径残留的 sidecar（目标由 `safeJoinTarget()` 计算，非法则拒绝）；每个改名步骤都 `recordTouched()`；归档移动后写 sidecar（含派生会话真实名称，
      **写入前先 `forgetScanCache(path)` 并强制 `fresh` 扫描**——不得依赖 picker 的 `catalog`，因为 `session_shutdown` 会直接调 `archiveSessionFile()`）；
  - - **扫描缓存的失效只在确认磁盘变化之后**（`performed: true`，或 `partial` 的保守分支），且落在三个原语内部而不是只在 `commands.ts`——否则 `resolveResumeTarget()` 走的恢复路径会带进陈旧摘要。\*\*操作前只捕获源/目标的物理身份，
  - 不得预清扫描缓存**：一次在第一次改名之前就失败的操作（磁盘未变）必须让未变化的活跃摘要继续命中缓存；恢复后删 sidecar；删除归档 JSONL 时删 sidecar；`moveSessionFile()` 冲突时先清除目标 sidecar 再改名旧 JSONL（`.superseded-*` 也 `recordTouched()`）；恢复/删除的目标计算同样用 `twinInTree()`。**所有 sidecar 工作必须早于 `clearPending()`\*\*，
  - 并在接缝处把 `clearPending()` 包进 try/catch（只吞 pending 写入错误）。移除 `archive.ts`/`delete.ts` 的 `readIndex()`/`writeIndex()` 调用与 import。测试 `test/fork/lifecycle-sidecar.test.ts`：归档/恢复/删除各自成功与 sidecar I/O 失败两条路径；无头尾巴合并；`.superseded` 冲突成功；
  - **冲突清除失败时移动不完成**；
  - **恢复删 sidecar 失败留下孤儿后重新归档同一路径，新文件不会拿到孤儿元数据**；
  - **恢复目标所在的活跃目录里预置残留 `.meta.json`，恢复后它被忽略且归档列表不受影响**；
  - **预热缓存 + 同 `size`/`mtime` 替换**：成功时新 sidecar 内容正确，写失败时下次迁移也不命中旧摘要；
  - **旧 index 条目 + 新写入后重归档 + sidecar 写失败 → 不继承旧 `archivedAt`**；
  - - **恢复后无新写入再归档：sidecar 写成功→本次归档时间，写失败且有可信旧条目→沿用旧值（已接受例外）**；两个进程并发**对两个不同会话路径调用 `writeSidecar`**（直接测 sidecar 并发，不跑两次完整 `archiveSessionFile()`——后者会连带触发 `clearPending()` 的全局读写，那是本阶段明确不修的竞态，
  - 不能让它把 sidecar 测试变成不确定）；另加一条：`clearPending()` 抛错时移动仍算成功、sidecar 仍已写对（记录为阶段三待修）；
  - **缓存命中时不校验磁盘**：预热一条有效 sidecar，从外部删掉它，在**同一 picker** 里切走再切回 → 不重新枚举、不校验、不重扫、也不补写该 sidecar（快照语义）；只有**新开 catalog** 才触发单会话重建；
  - **预热目录 + 操作中途抛错**：按统一决策表区分无变化保留、目录独变只失效目标和文件变化保守失效，禁止无条件失效；
  - - **预热别名 + 同指纹替换**：先让 `sessions/alias/x.jsonl`（指向 `sessions/real/x.jsonl`）进扫描缓存，**同指纹替换必须由生产路径产生，步骤固定为**：(1) 活跃 `sessions/real/x.jsonl` 有内容 C1，
  - `sessions/alias` 是指向 `real` 的目录链接；(2) **预热共享同一份被测量缓存**：对**同一个 `SessionCatalog` 实例**分别以 `real` 与 `alias` 两个 cwd 各发一次 `current` 请求（`pickInTui()` 的 `ctx.cwd` 固定，picker 造不出第二个 current slug），
  - 断言两个 scan-cache 键都已填充后，通过真实 mutation producer 返回的同一份 log 调用该 SessionCatalog 的生产失效 consumer（与 picker 所用同一函数），再执行后续查询；不得在测试里手动清 cache；(3) 用**受保护的归档**把 `x.jsonl` 移入 `sessions-archive/real/`；(4) 另建一个 live `sessions/real/x.jsonl`，
  - 内容 C2 且 `size`/`mtimeMs` 与 C1 **完全相同**；(5) 再次**受保护归档**它到已被占用的 `sessions-archive/real/x.jsonl` → 走冲突分支（旧文件改名 `.superseded-*`，新文件落位）；(6) **先断言归档槽位里 C2 那一行的摘要正确**（此刻 C2 在归档树，活跃树没有它）；再用生产的恢复把 C2 放回活跃槽位，
  - 断言两个活跃路径都拿到 C2 的摘要；
  - **旧正文与旧名称不再命中的断言归 4.4**；
  - **不得**由 harness 直接 `fs.renameSync()`，也**不得**清缓存来“修正”——那样测不到身份失效。部分失败用例明确：第 5 步的 `.superseded-*` 改名已完成、最后一步落位改名抛错。**经别名触发一次中途抛错的部分失败，断言两棵树里持有该物理路径的所有 slug 目录缓存都被清**（正文表见 4.4）；
  - **“返回非空 `moved` 但 `partial` 为真”的部分应用（派生项 `.superseded-*` 后最终改名失败）同样触发保守失效**（目录缓存与扫描缓存；正文表见 4.4）；
  - **续写不得清除目标 sidecar，但成功后必须原子刷新**：种一份**只在 sidecar 里存在 `archivedAt`**（无旧 index）的归档 + 链式 live 尾片段；(a) `merged` → sidecar 被原子重写为新指纹且 `archivedAt` 保留；(b) `merged-partial` → 同上并 `partial`；(c) `merged-no-bytes` → sidecar 完全不动、归档日期不变、冷重开对该 JSONL 内容零读取；
  - **无头续写分支**：目录键被失效（正文断言在 4.4）；
  - **`appendFileSync` 先写入一条完整有效尾 entry 再抛错**（磁盘已变）同样归 `merged-partial`：正式归档仍可列出、未被改名、live 尾片段仍在、log 标部分变更，解除故障后重试不重复该 entry；
  - **写完整对象但未写结尾换行即抛错**：重试结束后**在任何 SDK reopen 与 rename 之前**断言归档文件以 `\n` 结尾、片段已删除（`loadEntriesFromFile()` 会自动补换行，所以只在改名之后检查无法证明重试修好了终止符）；
  - **本任务只断言到重试结束为止**（终止符存在、片段已删除、不重复 entry）；改名后的 sidecar 计数校验归 3.5——重命名后的 sidecar 重建在 3.5 才接线，在 3.4 靠重新列表触发自愈测到的是 3.2 的迁移路径；
  - **写入任何字节前抛错**归 `merged-no-bytes`：不 supersede、不搬片段、`partial: true` 而 `performed: false`（该夹具只有这一个预期；`merged-partial` 专指已写入字节的情形，两者不同夹具）；
  - **重命名的 `stat` 差异判据三条（`open()` 前只有 `noteWriteIntent`，不得 `recordTouched`）**：fork 预检失败且尚未调用 SDK → `performed:false` 且缓存保留；SDK 首次 header 读抛错 → `performed:false, mutationUncertain:true` 且失效；legacy 重写成功后追加失败 → `performed: true`、缓存失效；`open()` 已截断后失败 → 同上；
  - **追加成功但 `unlinkSync` 抛错时（经移动操作与 mutation log 断言，不通过布尔导出）：正式归档 MUST 仍可列出且包含刚追加的条目、未被改名成 `.superseded-*`、片段未被搬入，结果为部分失败；解除故障后重试一次，每个尾条目恰好出现一次、片段被删除、sidecar 的 `messageCount` 为最终条数**；
  - **生产归档到一个此前不存在的归档 slug 后 `all` 重载的完整计数**（两棵根成员表都已预热）：归档根枚举 1 次、只枚举新归档 slug 与被搬走的活跃 slug，活跃根 0 次、其它 slug 0 次；
  - **恢复到真实 slug `sessions/real`（`sessions/alias` → `sessions/real` 且两侧缓存为空）后，`current` 在 `alias` slug 上能看到刚恢复的会话，且无关 slug 未被重新枚举**；
  - **活跃根成员表已缓存时，恢复创建了一个新的活跃 slug 却在第一次改名失败 → 下一次 `all` MUST 重读活跃根**（恢复侧也有自己的 `mkdirSync` 记录点）；
  - **目标归档 slug 原先不存在、`mkdirSync` 成功后第一次改名抛错**：磁盘成员已变化 → 下一次 `all` 只重读归档根并仅枚举该 slug，不重读活跃根；
  - **对照夹具**（`mkdirSync` 失败）则两棵根缓存都保持；
  - **不经 picker 的同指纹恢复**（预热扫描缓存 → `restoreSessionFile()` 把另一个同 `size`/`mtime` 的文件放回同名路径 → 新建 catalog 必须返回新内容）；
  - **不经 picker 直接调用 `archiveSessionFile()`（模拟 `session_shutdown`）时，sidecar 仍正确写入且扫描缓存被清**；每步断言 `index.json` 未被修改。（A8）
  - **续写连续 unlink 故障**：目标已有全部 entry 且结尾有换行，连续两次 unlink 失败，再成功重试；第二次无变化为 `merged-no-bytes`、`partial:true/performed:false`，有效 sidecar 不动，禁止 supersede/移动片段；最终每条 entry 只出现一次。
  - **sidecar 已删后首次 rename 失败**：旧 archivedAt 仅在 sidecar，注入首次 rename 抛错，断言 performed/partial、相关缓存失效、两 JSONL 未变与冷重建日期按可信 index/modified/mtime 回退。
  - **生产原语 no-change 回归**：预热活跃会话，归档到已存在的空目标 slug，在首次 rename 前注入失败且磁盘未变；新 catalog 重开仍命中 lite cache，无流式重扫。
  - **pending 非孪生回归**：live L 已 pending、同 basename archive A（raw ID 不同）删除后 live 与 pending 保留；删除真实 pending 会话仍清理。
  - **无变化及仅 unlink 重试**：生产续写零字节失败与重复 unlink 失败断言 directory/lite 缓存不失效（Full 与 epoch 断言在 4.4）；第三次只删 fragment 成功则记录 fragment、performed:true，目标 sidecar 原字节及 archivedAt 保持。实际删 sidecar/创建 slug 的 partial 则失效。
  - **恢复 legacy 重写安全**：旧固定 temp 为指向外部文件的 symlink，restore 使用独占安全临时文件，外部字节不变，live JSONL 是普通文件；更新 archive seam。
  - **续写撕裂行生产故障**：append 写完 m2 和部分 m3 抛错，log 标部分变化并保留 fragment，旧 sidecar 不能认证；修复前冷开生产 catalog 断言行可见、无有效新 sidecar，即使指纹稳定也不认证；重试前识别末行无效，拒绝不截断、不 supersede、不 unlink，m2 已归档且 m3 留在 fragment。模拟用户修复尾行后重试，m2/m3 各一份、fragment 安全删除、最终 sidecar 指纹和计数正确。
  - **撕裂尾的生产命令通知**：在 3.4 撕裂故障后 arm pending 并调用已注册 session_shutdown handler（不是选不可列出的 fragment 或 archive 行 ctrl+a）；handler 获得真实 mutation result 的 conflict 并调用 ctx.ui.notify，断言 detailed continuation 分支确实运行、双方字节不变、用户收到冲突/手工修复提示，不能只测原语。
  - **shutdown 生产接线**：实现 `src/index.ts:session_shutdown` 消费原语返回的真实 mutation result conflicts 并 ctx.ui.notify，再运行本任务的 arm-pending torn-tail handler 回归；此 seam 在 Decision 9/reapplyOnSync。
  - **shutdown 单次结果接线**：新增内部 runArchiveWithResult 获取唯一 drain 的 mutationResult 并供真实 session_shutdown 通知，保留公开 archiveSessionFile 的 string[] 返回；独立于 4.2 picker 订阅。2.6c 只验证计划/原语，实际 handler 通知在此验证。
  - **可达冲突通知**：3.4 shutdown 接线后对 2.6c 的窗口外同 ID 内容冲突与无/重复 ID 两类 root fragment fixture 分别 arm pending、调用真实 session_shutdown handler，断言实际冲突通知与双方文件未变。
  - **硬链接续写组合**：archive A/x、B/y 硬链接且各有有效 sidecar 和仅 sidecar 日期；合法 tail 分别测试成功 append 与零字节失败。先保存各自日期并撤销所有 sidecar；零字节因撤销仍 performed/partial 且失效，尽力恢复各自认证，失败 pending；成功后各自按原日期重建。非硬链接零字节 no-op fixture 保持不变。
  - **硬链接续写部分撤销**：A/x 与 B/y 两 sidecar，第一份撤销成功第二份失败；不得 append 或删除 fragment，mutation result 记录已删除 sidecar、performed/partial 为真并失效。
  - **混合树硬链接续写**：archive/A/x 与 live/B/y 同 inode，headerless live/A/x 独立片段，唯一 archive sidecar 撤销失败则文件和 fragment 不变；成功则追加、按原日期刷新并记录 log。
  - **lossless continuation 对比**：同 ID entry 在探测窗口外仅分别包含 JSON 数字 9007199254740992/9007199254740993，生产 shutdown 按原始行字节判冲突，保留两文件并提示；完全逐字节相同 replay 仍幂等。
  - **authoritative pending key**：真实 shutdown SDK ID 与管理文件 basename 派生 ID 不同，另为 basename arm 不同 pending；内部 archive 通过 handler 捕获 key，完成重试只清 SDK ID 的项，另一个保持。
- [x] 3.5 重命名时的 sidecar 重建：先保存 archivedAt 并删除旧 sidecar（删除失败拒绝修改），成功后调用 `rebuildSidecar(path, { archivedAt: 旧值 })` 原子重写；重写失败保持旧 sidecar 不存在，picker 用新名称即时更新内存记录。测试：重建成功时 `archivedAt` 不变且 `name` 为新值、下次加载直接读 sidecar 不再扫描；
  - **JSONL 追加成功但 sidecar 重写失败**时，旧 sidecar 已在 SDK 写前删除 → **开一个全新 catalog（冷重载）**重新列出并重建，得到新名称；`archivedAt` 按文档回落（指纹过期的旧 sidecar 不提供该值 → 可信旧 index → `modified`），且**绝不返回旧名称**；
  - - **只有 header 的归档文件重命名后 `firstEntryId` 与关系仍正确**；SDK 写前 sidecar 删除失败则拒绝重命名；删除成功后 SDK 失败时记录 sidecar 已删并失效缓存。 **归档文件别名的同指纹替换**：经生产冲突路径（含 3.4 的 sidecar 清除）对 `B/x.jsonl` 做同 `size`/`mtimeMs` 替换，冷重开后 `A` 侧不认证旧名称与旧 id，
  - 且只存在 `B/x.meta.json`。 **续写修复的收尾断言（3.4 已测到重试结束为止）**：解除故障后重试 → 再重命名一次 → 断言每个尾条目恰好一份、新名称正确、sidecar 的 `messageCount` 为最终条数（SDK reopen 会自动补换行，所以“终止符已修好”这条必须留在 3.4 的 pre-reopen 断言里，不能只在这里看结果）。
  - **归档 rename 同指纹失败**：重命名前删除旧 sidecar（保存日期，删除失败则拒绝修改）；让 legacy rewrite 后 size/mtime 等于原值，再令 sidecar 新写失败；冷 catalog 必须返回新名称且旧 sidecar 不存在。
  - **硬链接写入口**：归档 rename 与 live 硬链接 `pi.setSessionName()` 均在 SDK 写前调用共享 inode sidecar guard；两 archive + live 共享 inode、预热两 sidecar 后经 live 做同指纹 SDK 写，新 catalog 冷开两 archive 均非旧名。
  - **resume 硬链接 SDK 写保护**：在 resolveResumeTarget 调用 restore 之前及最终 switchSession 之前均接线共享 inode sidecar 撤销 guard；live/archive 同 inode 且无尾换行，注入撤销失败，真实 picker 不调用 SDK switch、两条路径字节与 sidecar 均不变。
  - **Enter 先于 restore 的 guard**：真实 picker 选中两条共享 inode 的 archive 之一、live 目标不存在；注入另一 archive sidecar 撤销失败，断言被选 archive 路径仍在、两 JSONL 字节不变、未创建 live、SDK switch 未调用且显示拒绝。
  - **热 live 同指纹写**：live 硬链接 SDK 成功同 inode/size/mtime 写后，log 明确含 live inode，热 live catalog/lite 刷新名称；4.4 接入后检查 Full。
  - **resume 单次 mutation 作用域**：resume 包围 pre-restore guard、restore、SDK switch 且 finally 唯一 drain；真实 picker 两 sidecar 首删后第二删失败，不 restore/switch、JSONL 字节不变，唯一 result 记录已删除路径和 performed/partial；SDK throw/取消亦广播。
  - **嵌套 shutdown result**：resume 已 touched 后 switch 触发真实 session_shutdown，内外独立 operation context 各唯一 drain；触发归档及冲突两例，3.5 验证 context 隔离和通知各一次且路径/冲突归属正确；生产 picker 失效消费者恰好一次留到 4.4 接线后。
  - **resume await 中 alias retarget**：传入已校验 canonical 路径；before-switch await 期间 alias 指向 B，SDK 不打开、不改写、不切换 B；另测 live 无末尾换行、cwd prompt 取消，SDK 修复写入记 touched/uncertain 并失效。记录 canonical 路径本身并发替换无法由 path-only SDK 原子防护的限制。
  - **resume 成功后的有效通知上下文**：跨 cwd replacement 不加载接收端 pi-sessions；switchSession 使用 withSession 获得 next ctx、使旧 ctx.ui 失效，finally 单次 drain 后经有效 next 通知，真实 result 各消费一次、通知恰好一次，无 stale-context 异常。
  - **直接 rename guard**：直接调用 renameSessionFile 的归档文件关联 sidecar 撤销失败时不得调用 SDK open，JSONL 不变；command scope 复用、直接调用 scope 自建，均只 drain 一次。
  - **shutdown pending 保留**：registered session_shutdown 对已 arm pending 的 root fragment 先触发 partial/no-bytes，pending 与 fragment 保留并提示；不重新 arm，解除故障再调 handler，成功消费 fragment 后才清 pending。
- [x] 3.6 链式回归 `test/fork/lifecycle-sidecar.test.ts`：归档 → 重命名 → 恢复 → 删除全链（在 3.5 之后才可写），断言每步的 sidecar 内容、fingerprint 与 `index.json` 不变。（A8）
- [x] 3.7 更新被有意取代的上游测试断言：`test/archive.test.ts`、`test/delete.test.ts` 的 index 断言改为 sidecar 断言 + `index.json` 未被修改；其余用例不改；同步登记进 `reapplyOnSync`。（A13）

## 4. 阶段二：按需全文搜索

- [x] 4.1 `picker-state.ts` 增加 `fullText` 与 `toggleFullText()`；`picker.ts` 显示 `Text: Title | Full`，实现两条**与命中数量无关**的等价开关:
  - `ctrl+f`，以及 `app.tools.expand` 键位（默认 `ctrl+o`，`keybindings.matches()` 匹配，可重绑定、不被 alt-screen 监听消费）；
  - 查询清空时自动退出并释放。测试：状态切换、标题栏文本、两条入口都能在“已有标题命中”时开启 Full、`ctrl+f` 优先于搜索框 `cursorRight`、**仅测试按键及状态分发；真实 host 消费后 Full 开启和正文释放放在 4.4**。
    **宿主消费 `ctrl+f` 后的可用性**：`ctrl+f` 被 alt-screen 消费时宿主搜索浮层拿到焦点，`ctrl+o` 到不了 picker。按键路由状态测试，真实 Full 在 4.4 按 `ctrl+f` → `esc` → `ctrl+o` 集成验证；`FORK.md` 键位表记录这一操作序列。
- [x] 4.2 新增 `src/fork/full-text.ts`：正文存在 `Map<path, { size, mtimeMs, realpath, dev, ino, text }>` 里，**不挂到 `SessionInfo` 上**；每次 catalog 发布仅当缓存身份、发布身份、当前 fd 身份及 path/size/mtime 均匹配时把命中正文贴到新的 `info`（未命中且 Full 开启则提交扫描），指纹不匹配或路径消失的表项丢弃；
  - **range 变化（scope/filter 切换、关闭 picker、清空查询）清空整张表**，同 range 重新发布才复用；
  - **变更操作调 `forgetText(paths)` 并 bump mutation epoch，在途扫描带旧 epoch 的结果丢弃**；
  - **absence 只在 catalog 报告当前 range 全部键加载完成后才可裁剪**；
  - - **同树重复 raw id 的胜出者在冷加载与热缓存下一致**（该用例不进 oracle 门禁）。按当前 `(scope, archiveFilter)` 展开语料并发流式读取，独立 `textController` 与单调 `fullTextToken`；迟到批次增量启动、不重复已完成路径；进入/退出 Full 均**替换 `info` 对象**（不原地修改），
  - 退出时把 `allMessagesText` 恢复为 **`record.titleText`**（真实首条用户文本或空串，**不从 `info.firstMessage` 反推**）。
  - **生产安全打开接线**：在 full-text 扫描中实现非阻塞 nofollow fd、读取前 fstat 和打开 fd 实际归属校验，平台无法验证则显式拒绝 Full 并提示；逐块重验归属，见 Decision 7。
  - **进程内 primitive mutation 通知**：将 session_shutdown 直接 archive 原语的实际单次 mutation result 分发给活跃 picker 的既有 consumer；picker 关闭解绑，无 picker 原语仍独立工作，不涉跨实例。
- [x] 4.3 生产接线：`commands.ts:pickInTui()` 把 `fullText` 开关、查询清空、迟到批次、切换 scope/filter、关闭 picker 接到全文扫描生命周期（独立 `textController`、单调 `token`、`record.titleText` 恢复）；
  - **把每个变更操作（归档/恢复/删除/重命名）的源与目标路径接到 `forgetText(paths)` + bump epoch**；
  - - **drain 同一份 `mutation-log` 并先判 `performed`**：`mutationUncertain:true` → 保守清正文并 bump epoch；否则 `performed: false` → 不动正文（no-op 必须保留已完成的正文）；仅新建目标目录被触碰时不清未变源 Full；其余 `partial: true` 或 `performed: true && touched 为空` → 按 slug `forgetTextUnder(slugs)` 清整张正文表；否则只清 `touched` 对应条目。**warm Full 回归**：被拒绝的或 no-op 的操作之后，
  - 已完成的正文仍在缓存里且不触发重扫。
- [x] 4.4 picker 级门控集成测试 `test/fork/full-text.test.ts`：Full 结果在扫描完成前可见、迟到 catalog 批次被纳入、切换 scope/filter 与关闭时中止且旧 token 结果被丢弃、关闭后不触发任何搜索也能释放正文（断言 `allMessagesText` 与对象身份均回退，且回退值为 `record.titleText`）； **Full 同树别名重定向回归**：发布 alias→A，改指 B（同 size/mtime、独有正文），开启 Full 后 B 的正文不得命中 A 行；读取前与发布结果前校验捕获的 realpath/dev/ino，不要求 catalog 重扫。 **Full 实际读取取消**：多块 gated Full 扫描中分别关闭 Full、切范围；abort 后该请求无新 `readStart`，最多一个在途 readBlock 可完成并丢弃 且无迟到结果；仅关闭 Full 时目录加载继续。 **current 文件别名 I/O**：current(A) 可读取所选 A/y→同树 B/x 的 Full 正文但绝不枚举 B；改指跨树后通过任一路径均零内容读。 **Full 热命中身份**：预热 alias 指向旧 inode 的正文，重指同树同指纹新 inode 后改名普通兄弟触发同范围 reload；旧正文不得附给新行，未改变兄弟仍复用正文；条目存并比对 realpath/dev/ino。 **验证后打开前的 retarget**：gated 将 alias 改指跨树目标；open 已批准物理路径并 fstat 匹配后才读，断言被排除文件零内容 read。 **物理目标 FIFO 竞态**：验证后、open 前将物理目标换为无写端 FIFO；以 O_NONBLOCK/O_NOFOLLOW 打开并在首读前 fstat，生产 Full 有界结束，零 content read、无迟到结果。 **平台及独立行**：支持安全打开的宿主验证正文命中与 FIFO 安全；缺标志时显式拒绝并提示。current(A)+all 中无效 alias 指向的 archive 目标若也作为独立范围内行发布，可由独立行读取命中，但不代表无效 alias 读取。 **无变化 Full**：3.4 零字节失败与重复 unlink 失败不清 Full 或 bump epoch；**祖先迁移竞态**：验证与 open 间将目录移到归档树并将原路径改为指向它的链接，断言拒绝且 excluded 目标零读取。 **无 fd-path Full 拒绝**：在 4.2/4.3 生产路径接线后验证 capability-negative 宿主明确提示并拒绝。 **catalog-only abort**：目录与 Full 均在途时仅 abort catalog 请求，Full 的 signal 不被中止，同一 range 最终发布正文命中；分别验证与关闭 Full、切范围不同。 **真实 picker 清空查询**：Full 读在途时擦除非空查询，断言退出到 Title、正文表清空、无迟到结果，而独立 catalog 加载不被中止。 **并发取消**：同 range 两个 scanId 各有一个在途 read，取消后允许各自完成一次并丢弃，整个 range 无新 readStart/无迟到发布。 **rename 三层失效**：active SDK 同指纹写后 throw → uncertain 清 Full 并 bump epoch；仅 SDK 前无副作用预检失败保留正文和 epoch。 **可达续写 fixture**：真实 picker 先 Full 预热 archive 正文并断言 cache 命中，再通过 session_shutdown 的真实 archiveSessionFile(fragment) 调用触发 detailed 合并，验证该分支被调用且真实 mutation result 到达同一 picker consumer；零字节无变化保留正文，实际追加/部分失败按决策失效。 **current rename inside-SDK**：host stub 在 setSessionName 内立即 throw 时为 mutationUncertain 并失效 Full/bump epoch；SDK 前无副作用预检失败才保留。 **根别名真实 Full**：Full 已接线的 picker 在 sessions→archive 时显式拒绝并提示、目标零枚举零内容读；不能用 Full 按键无效果或空结果充数。 **Full 目录独变例外**：已存在空 slug、首次 rename 前失败无变化时保留全部缓存/epoch；新建 slug 后首次 rename 失败只刷新目标根/slug，不清未变化来源正文；实际文件变化 partial 才按物理身份保守清。 **成功同指纹 live 写**：3.5 生产写 fixture 预热 Full，assert touched live inode 后旧正文不复用。 **嵌套 shutdown 生产失效投递**：3.5 的 resume/shutdown 两个真实 operation ID 只验证隔离与通知；另用仍挂载的独立真实 picker 或生产共享 consumer 验证原语 result 投递一次，关闭的 initiating picker 不接收。
  - **切换 scope/filter 后整张正文表为空（不只是记录上的字段被复原），而同 range 重新发布仍复用已完成正文**；
  - **同指纹替换（冲突）后旧正文不被命中**；
  - **同 range 变更发生在扫描在途时，带旧 epoch 的结果被丢弃**；
  - **未变化文件在迟到批次里到达时保留正文且不重扫**；
  - **预热别名的正文在真实路径被同指纹替换后不再命中**；
  - **经别名触发的中途抛错（`moved: []`）后两侧 slug 的正文表条目都被清**；
  - **部分应用（非空 `moved` + `partial`）后同样被清且在途结果被丢弃**；
  - **经别名删除后，持有该物理路径的所有 slug 的正文表条目都被清**；
  - **同 slug 内未被触碰的文件在一次删除/重命名后仍保留正文**；
  - **3.4 的同指纹替换在冷重开后旧正文不再命中**；
  - **只读别名参与 Full**：`current(A)` + `archived` 下 `sessions-archive/A/y.jsonl → B/x.jsonl` 必须能被搜到（词只出现在 `B/x.jsonl` 中段），证明 Full 用的是读侧判据而非变更判据；
  - **扫描时物理归属**：先让一条树内活跃别名进目录缓存，再把它改指到归档树，然后开启 `active` + Full，断言对归档目标的流式读取为 0、其正文不产生命中；
  - **同 range 双别名**：用不带 raw id 的 `all` 夹具让 `real` 与 `alias` 两条词法路径同时发布（有 raw id 会被去重），先断言两个 Entry 的正文都已预热，再做生产变更；
  - **当前会话重命名分支的失败**：经目录别名选中当前会话，注入“写入 `session_info` 后抛错”→ `performed: true`、`partial: true`、正文被失效；对照组“SDK 调用之前的预检拒绝”→ `performed: false, mutationUncertain:false`、正文保留；进入 SDK 后抛错即 uncertain 并失效；
  - **手动关闭 Full（查询非空、两个 loader 都还在飞）**：断言正文表为空、迟到的正文结果被丢弃、目录加载**不**被中止；随后在同一 range 重新开启 Full MUST NOT 复用已释放的正文（必须重新扫描）；
  - **批量 trash 部分成功**：预热 picker → `trash()` 只搬走一个 JSONL 并返回 `false` → 兜底 `remove()` 抛错，断言被搬走的路径进日志、`performed`/`partial` 均为真、该行与 Full 命中消失；
  - **无变化对照**不失效缓存；
  - **无头续写在预热过的 picker 里触发后正文被失效**，含 **append 成功但 `unlinkSync` 抛错**（断言 `partial` 为真、正文条目被清、下次 Full 不再返回陈旧内容，**同时该行仍然可列出**）；
  - **注入“同指纹替换 + 操作中途抛错”，断言旧正文不再命中**；
  - **sidecar 加载的空会话与“首条消息恰为 `(no messages)`”的会话在 Title 与退出 Full 后都仍可区分**；
  - **Title 模式下按路径计数断言除冷启动元数据外无额外流式扫描**；
  - **Full 模式下对被当前筛选排除的树零正文扫描**；
  - **Full 的正文语料与基线 loader 逐字一致**（该对照放 `test/fork/oracle/full-text-corpus.test.ts`，由 `test:oracle` 运行，不进默认 `test`）；
  - **早期得到的正文命中在同 scope 重新发布（rename/归档/删除后的 reload）与后续迟到批次之后仍然在**，而同一路径的新文件不会继承旧正文。（A9）
- [x] 4.5 搜索语义对照测试：解析、非法正则、排序层级在两种模式下一致；受控语料下短语中段命中仅 Full 命中；`re:` 锚定等预期差异显式断言。（A10）

## 5. 性能证据与文档

- [x] 5.1 新增 `packages/pi-sessions/bench/session-load.bench.ts`（无 `--tree`，自己跑两侧）：**基线 worktree 放 `packages/pi-sessions/.baseline`**；启动时先跑 `scripts/setup-baseline.sh`，
      并从两个 loader 目录**向上走查 `package.json`** 比对真实目录与 version，**不是 1.4.0 或不一致即失败**。阶段矩阵：双侧等价阶段（`first-batch`/`complete`/`repeat`）两侧各用一个独立根目录；
  - **每个 scope（`current`、`all`）都真正各跑一次**（不能只跑 `all` 再过滤），`path`/`parentSessionPath` 按**相对各自根的相对路径**比较、其余字段逐值比较；
  - **另需一次真实的 fork `active` 运行**（归档筛选 = 活跃）以支撑 `active` 投影门禁；
  - - **`first-batch` 的计时终点定义为“第一个含 ≥1 条记录的 progress 事件”**（两侧同一里程碑；空批次不算），**等价性比较只用完成态结果**，
  - 因为两侧的批处理划分不必相同；fork-only 阶段（`archive-sidecar`/`archive-migrate`/`full-text`）**只跑 fork、不跑基线；每个 scope 独立根**。冷度：`first-batch`/`complete`/`archive-migrate`/`full-text` 用新根 + `forgetScanCache()` 并断言流式扫描计数 > 0；`archive-sidecar` 用新根 + **清空 lite 缓存**，
  - 并仅对归档树 sidecar 有效路径断言流式扫描计数 = 0（活跃树仍会扫描），同时断言这些行的字段正确（证明读的是 sidecar 而非缓存）；`full-text` 以目录加载后的所选 JSONL `readBlock.bytesRead` 的选中路径增量总字节 > 0（0 字节 EOF 不计），不可只数 scan 尝试，且 `active` + Full 时归档树差值为 0；`repeat` 复用上一 phase 的根（有意热）；基线侧无 probe，
  - 仅为前提记录。`archive-sidecar` 夹具包含**实测 ≥ 200 MB 且带有效 sidecar** 的会话。（A11）
- [x] 5.2 新增 fork-only `packages/pi-sessions/FORK.md`:
  - - sidecar 布局与字段表、有效性判据与强制重建、旧 `index.json` 的迁移与降级影响、`ctrl+f` 与 `app.tools.expand`(默认 `ctrl+o`) 两条全文入口与 `ctrl+f` 键位冲突、非 TUI 不支持渐进与全文、确认范围取自磁盘、以及仍存在的限制（活跃会话仍需线性扫描、`pendingArchive` 并发、无跨实例占用检测、跨 cwd 派生会话、同 id 异名副本去重收窄）。`FORK.md` 的限制清单 MUST 逐条镜像 design.md 的“规划评审边界与已接受的残余风险 → 已接受”九条，
  - 而不是重新表述。同时把 `FORK.md` 加入 `package.json` 的 `files` 允许清单；
  - 最小修改上游 `README.md`：将手工检查中 index.json 新增/删除要求明确标为 upstream-only 并指向 `FORK.md` 的 sidecar 替代检查；记录 seam。
- [x] 5.3 定稿 `FORK-CHANGELOG.md` 与 `subtrees/pi-sessions.json`：删除其中已过时的 `search.ts` 接缝条目；
  - - \*\*补齐 runSessions 返回后身份验证、renameSession 的 pre-SDK sidecar 撤销/post-rename rebuild 与 rename.ts 对应钩子到 reapplyOnSync；补齐 index.ts session_shutdown 的根 guard 与 conflicts 通知；commands.ts 的 withSession replacement ctx 跨 cwd 交接 接缝；补齐 picker 首 render 启动微任务及 archiveSelected/deleteSelected 计划拒绝通知调用点；补齐 `commands.ts:deleteSession()` 实际计数/拒绝通知、`types.ts` 的 rawId 与发布身份字段和 `sessions.ts:findParent()` resolver 接缝条目；明确 `archive.ts` 的 appendIfContinuation wrapper / moveSessionFile detailed 委派及 package.json 的 test:oracle/setup-baseline 接缝；新增 `rename.ts` 接缝条目（`open()` 前只 `noteWriteIntent`；`open()` 后与失败 catch 各取一次 `stat`，
  - 指纹变化才 `recordTouched`；追加成功也 `recordTouched`；失败 `markPartial`）**；补上 `package.json`（导入改名 + `changelogPath` + `files`）、`sources` 选项、`commands.ts`（补载/全文/`renameSession` 返回值/加载守卫）、`picker` 两处、`README` 标记 index 检查 upstream-only，更正 Enter 同名切换、删除及并发归档写 index 的行为段落并指向 FORK.md与两个上游测试文件的断言改动；`reapplyOnSync`/`doNotReintroduce`/`knownDebt` 与最终 diff 一致。 **`knownDebt` MUST 收录 design.md“已接受的残余风险”里属于代码行为的条目**：符号链接会话只读（能力收窄）、`clearPending()` 并发（阶段 3）、恢复后再归档复用旧 `archivedAt`。**`firstEntryId` 没有分歧，
  - 不得列为 debt\*\*（Decision 3 与已接受条目 4 已统一）。纯文档性的条目不进 `knownDebt`。

## 6. 整体验证

- [x] 6.1 运行 `pnpm --filter @xzzpig/pi-sessions run typecheck`、`pnpm --filter @xzzpig/pi-sessions test`、**`pnpm --filter @xzzpig/pi-sessions run test:oracle`**、`pnpm exec prettier --check .`。（A13）
  - **fork-only Prettier gate**：`pnpm exec prettier --ignore-path /dev/null --check 'packages/pi-sessions/src/fork/**/*.ts' 'packages/pi-sessions/test/fork/**/*.ts' 'packages/pi-sessions/bench/**/*.ts' packages/pi-sessions/FORK.md packages/pi-sessions/FORK-CHANGELOG.md`；通过显式路径包含新文件，排除 upstream 与 `.baseline`；只在相关文件按任务创建后运行。
  - **正向套件宿主前置（A13）**：运行默认 test、oracle 和正向性能前验证 Linux 安全 O_NONBLOCK/O_NOFOLLOW 及可用 fd 物理归属验证；缺能力的 refusal/跳过 fixtures 独立执行，但不能作为默认正向 suite、A13 或 Full benchmark 通过证据。
  - **root Prettier 前置**：执行 `pnpm exec prettier --write openspec/changes/session-catalog/proposal.md openspec/changes/session-catalog/design.md openspec/changes/session-catalog/tasks.md openspec/changes/session-catalog/specs/session-catalog/spec.md`，再执行 root `pnpm exec prettier --check .`；不得以 fork-only 检查代替。计划 review 前也将相同四文件 canonical format。
- [x] 6.2 运行 `.agents/skills/pi-fork-divergence/scripts/audit-fork-divergence.sh pi-sessions`（要求 `checked` 非零、`undeclared=0`、`deleted=0`
  - `stale=0`）与 `--inventory pi-sessions`（`modified`列表必须与设计接缝表逐条一致，含 `package.json`）、`pnpm run audit:fork-identity`、`pnpm run audit:fork-changelogs`、`pnpm run test:release`。（A12）
  - **接缝级证据**：除 inventory 文件名与 deleted=0 外，核查 Decision 9、`reapplyOnSync` 与实际 diff 的调用点逐条对应，尤其 `sessions.ts:findParent()` 的共享 resolver；仅文件列表相等不算通过。
- [x] 6.3 打包验证：`pnpm run publish:pack`（或等价 pack）确认 `FORK.md`、`FORK-CHANGELOG.md`、`README.md`、`LICENSE`、`THIRD_PARTY_NOTICES.md`、`src/` 都在产物中。
- [x] 6.4 用记录的上游提交跑两侧 benchmark 并按门禁断言:
  - 先跑 `bash packages/pi-sessions/scripts/setup-baseline.sh`（幂等；
  - 首次运行、提交对象缺失、目录 revision 不对都由脚本自己处理；
  - - 脚本按**自身位置**解析出绝对的 worktree 路径，并 `git -C <worktree 根>` 做 `status` 检查，因此从仓库根或包目录调用都指向同一份基线），再跑 `node packages/pi-sessions/bench/session-load.bench.ts`。本任务不自己 `git worktree add`，
  - 否则缺对象时没有 fetch 回退。门禁：`archive-migrate` 的正计数只针对 seed 出的**归档**路径，并断言其 sidecar 已生成且有效；
  - 双侧等价阶段的集合相等（`path`/`parentSessionPath` 用**相对各自根的相对路径**，其余字段逐值比较）与 `active` 投影相等；
  - `archive-sidecar` 先清空 lite 缓存，再仅对**归档树 sidecar 有效路径**零流式扫描且行字段正确，夹具含**实测 ≥ 200 MB 且带有效 sidecar** 的会话；
  - `full-text` 用目录加载后的计数差值证明正文读取，且 `active` + Full 时归档树差值为 0；
  - 首条 entry `offset + length ≤ 4 MiB`；
  - 两侧 SDK 解析一致且为 `1.4.0`。
  - **每次 scope 独立冷度门禁**：`first-batch`/`complete` 的每一 `(phase,side,scope)` 都独立 seed；fork 每次清模块 cache、分别对每个预期扫描的路径检查 scan > 0；repeat 复用同侧同 scope 的 complete 根及缓存，不得借其他 scope 的计数满足。
  - **Full benchmark 宿主前置**：Linux 环境具备 O_NONBLOCK/O_NOFOLLOW 和可用 `/proc/self/fd` 归属验证才跑并作为正向 Full 证据；不支持宿主仅验证显式拒绝，不能满足正向门禁。
- [x] 6.5 汇总性能对照表、测试输出与审计结果；确认未改动 Pi 核心、未新增依赖与配置项、既有归档文件仍可直接使用；确认安全能力充分时非 TUI 路径兼容，缺 fd-path 时真实 `runSessions` select/print fallback fixture（live + 无 sidecar 旧 archive）提示且零禁止内容读取，不要求展示无法安全读取的行；确认 `/undo`、`/archive` 延迟归档语义未变。
