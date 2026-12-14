# Proposal

## Why

`pi-sessions` 在打开 `/sessions` 时会先等待全部会话加载完成，并且无论归档筛选是什么都同时扫描活跃树与归档树；归档会话仍然通过 `SessionManager.listAll()` 逐行完整解析 JSONL，而 Pi 的 `SessionInfo` 构建过程会把每条用户/助手消息文本拼成 `allMessagesText`。在"存在大量长会话、部分 JSONL 达数百 MB"的实际使用下，这段开销既是打开列表的卡顿来源，也是每次打开 picker 都要重新支付的固定成本，归档因此无法真正起到"降低会话列表加载开销"的作用。

本次 fork 的第一、第二阶段针对这一条链路：先让列表按需、渐进地出现，再把归档会话的列表信息落到每个会话自己的 sidecar 元数据文件上，最后把全文搜索改为按需触发。多实例并发状态、跨实例占用检测与跨 cwd 派生会话属于后续阶段，本次不涉及。

**A4/A11 ID 域边界**：支持并原样往返 JSON 标量 ID（含 boolean、显式 null 与缺失）；非字符串或 null 的 `parentSession`（不含缺失）以及非有限数、对象或数组 ID 尽管 SDK 可能列出，fork 拒绝且不写 sidecar，为有意的兼容差异，oracle 排除并独立测试与记录。

## What Changes

- **渐进式打开与按需加载。** `/sessions` 先打开 picker，再在后台分批填充列表；加载只覆盖当前 `scope` 与归档筛选真正需要的目录树（`active` 不扫归档、`archived` 不扫活跃、`all` 两者都扫）。切换筛选或作用域时只补载缺失的部分，已加载的数据不重复读取。沿用现有的进度显示、批次回调与 `AbortController` 取消机制。
- **浏览不再构建消息正文。** 活跃会话列表改为一次"只统计、不累积文本"的流式扫描（`messageCount`、最后一条 `session_info` 名称、首条用户消息、最后活动时间），不再生成 `allMessagesText`；结果按 `(路径, size, mtime)` 在进程内缓存。
- **归档会话使用 per-session sidecar 元数据。** 归档时在 `<session>.jsonl` 旁写 `<session>.meta.json`，记录构建列表所需的字段（id、name、cwd、parentSessionPath、firstEntryId、firstMessage、created、modified、archivedAt、messageCount、JSONL 的 size 与 mtime）；归档视图优先读取 sidecar，**完全不读 JSONL**。sidecar 不保存聊天正文。
- **兼容与自愈。** 旧归档首次访问时按需生成 sidecar，并沿用旧 `sessions-archive/index.json` 里的 `archivedAt`；sidecar 缺失、损坏或与 JSONL 的 size/mtime 不一致时只重建该会话。归档状态仍然只由 JSONL 所在目录决定。归档、恢复、重命名、删除与归档冲突处理同步维护对应 sidecar。`index.json` 降级为只读的旧数据来源，不再写入。
- **全文搜索按需加载。** 浏览、排序、展开父子树只用已有元数据；默认搜索范围是名称、会话 id、工作目录与首条消息。`ctrl+f` 打开全文搜索后才对当前作用域内的 JSONL 做可取消、可渐进显示结果的正文扫描，关闭即释放。模糊、短语、`re:` 正则三种查询语法保持不变。
- **fork 接缝最小化。** 新逻辑放在 fork-only 模块，上游文件只保留导入与调用接缝；上游文件保持字节稳定，并按 `pi-fork-divergence` 纪律登记 `reapplyOnSync` / `doNotReintroduce` / `knownDebt`。

## Capabilities

### New Capabilities

- `session-catalog`：会话目录的加载、列表元数据与搜索契约——按需/渐进加载、归档 sidecar 元数据及其兼容自愈、浏览时不读取完整消息正文、按需全文搜索，以及本包作为上游 fork 的接缝与字节稳定要求。

### Modified Capabilities

无。`openspec/specs/` 现有能力域中没有覆盖会话浏览与归档列表的能力，本次新建同域 capability 承载它。

## 验收标准

以下每项都必须由可重复执行的证据支撑，不接受"由代码推断"：

- **编号**：验收项
  - 证据
- **----**：----------------------------------------------------
  ***
- **A1**：picker 在全量加载完成前出现、可操作、可取消
  - 多批次门控夹具：断言 picker 的**首次挂载渲染**发生在加载完成前（不只看 `custom()` 被调用）、挂载后**显示加载进度**、中间批次时已有可选中行；**`esc` 与切换 scope 后被中止的旧请求 `signal.aborted` 为真、不再发布任何批次、且无迟到回调与错误提示**
- **A2**：`active` 不扫归档、`archived` 不扫活跃、`all` 合并
  - 同树重复 raw id（含 `modified` 平局，先按 slug 名称升序，再在同 slug 内按 modified 降序、realpath 升序和词法绝对路径升序断平）的胜出者按声明规则确定且冷热一致（不进 oracle 门禁）； 按路径 I/O 计数（`src/fork/io-probe.ts`，含首条 entry 的 `{offset,length}`）：三种筛选 × 两种 scope 逐一断言——被排除的树零 `readdir`、零流式扫描；孪生目录不枚举；`offset + length ≤ 4 MiB`；`all` 与上游比较 `path,rawId,name,messageCount,parentSessionPath,relation,created` 与标题，`archived` 按独立规则断言；**符号链接按树分别处理**：活跃树跟随树内目录链接、树外链接跳过；孪生探测须落在活跃树内；**归档目标 slug 必须是真实目录，同树归档别名目标被拒绝**
- **A3**：切回已加载作用域不重复枚举与读取
  - 同上计数：`current → all → current` 第二次无新 `readdir`、无流式扫描；**`all → current → all` 不重读根目录**；变更后仅失效受影响目录；**归档到新归档 slug 后只重读一次归档根并仅枚举该 slug；活跃树只重枚举被搬走的源 slug**；**删除 cwd A 的父会话后，cwd B 已缓存子会话的关系自愈且不重扫**
- **A4**：浏览阶段不构建消息正文（含“只取元数据”的可执行证明）
  - 以公开 `SessionManager.listAll(dir)` 为 oracle，在**原始层**比较，除 `allMessagesText`/`firstMessage`（`≤ 4096` 字符截断）外逐字段相等——**`modified` 必须逐值相等**（Pi 1.4.0 的 `getMessageActivityTime()` 本就只取带 `content` 的 user/assistant，不是差异）；
    - 夹具覆盖 `message.timestamp` 为 0、缺 `message.timestamp` 但 `entry.timestamp` 有效、两级时间均无效、仅 toolResult、无 header 文件、空会话、空白名称、**header 缺 id**、改名、超长首条消息、首行畸形、异常行；
    - **后续消息 `content` 为 `null`（首条 user 预览正常）时与 SDK 一样整会话被拒**；
    - \*\*`stats.retainedMessageTextChars ≤ 4096`（字符数；
    - 含“很多条中等长度消息”的夹具）\*\*；
    - **空会话不被 `re:^\(no messages\)$` 误命中，而首条消息恰为该文本的会话仍命中**
- **A5**：已有 sidecar 的数百 MB 归档会话零流式扫描
  - 夹具为**实测大小 ≥ 200 MB** 且带有效 sidecar 的归档会话；按路径计数断言零流式扫描与零首条 entry 读取；行为探测（换成非法 JSON 并恢复 size/mtime，行仍正确）；**两条父路径同时存在且首条 entry id 不同时关系与基线 loader 的同一夹具结果一致**；**父 sidecar 缺 `firstEntryId` 时：请求内重建、请求外仅限有界读取且不扫被排除的树**；**raw id 相等/都缺失/都空串/一侧缺失 四种孪生边界**；**header > 16 KiB 时两个事实分别断言：两侧有界探测都返回 `undefined`，且两侧公开 loader 的 `relation` 都是 `fork`**
- **A6**：sidecar 缺失/损坏/字段非法/过期只重建该会话
  - 单元测试：四种情况各重建一条，按路径计数证明其他会话未被扫描
- **A7**：旧 `index.json` 的 `archivedAt` 仅在可信任时沿用
  - 单元测试：`id` 匹配且 `archivedAt` 不早于 JSONL mtime 时取旧索引值；**`id` 缺失、`id` 不同、`archivedAt` 早于 mtime 三种均不采用**（回退 `modified`）；`index.json` 全程未被修改
- **A8**：归档/重命名/恢复/删除后 sidecar 一致
  - 链式测试：每步断言 sidecar 内容与 fingerprint，且 `index.json` 未被修改；覆盖无头尾巴合并、`.superseded` 冲突成功与清除失败、派生会话归档、直接删除归档副本、恢复孤儿后同路径重归档、预热缓存 + 同 `size`/`mtime` 替换、旧 index 条目 + 新写入后重归档 + 写失败、无新写入往返的两种结果、仅 header 文件重命名；**并发只针对 `writeSidecar`（两个不同路径），不跑两次完整归档**（那会触发本阶段不修的 `clearPending()` 竞态）
- **A9**：正文中段命中，且未开启全文搜索时不读正文
  - picker 级门控集成测试（非仅 helper）：Full 结果在扫描完成前就可见、迟到批次被纳入、切换范围/关闭时中止且旧结果被丢弃；**同指纹替换 + 操作中途抛错后旧正文不再命中（按 slug 清表）**；**切换范围后正文表清空**；**同指纹替换不命中旧正文**；**变更操作 forgetText + bump epoch，在途结果按 epoch 丢弃**；**absence 仅在 catalog 报告该 range 加载完成后才裁剪**；**未变化文件在迟到批次中保留且不重扫**；**Title 模式下按路径计数断言除冷启动元数据外无额外流式扫描**；两条启用路径（`ctrl+f` 与 `app.tools.expand`/`ctrl+o`）**在已有标题命中时也能开启 Full**，并模拟宿主消费 `ctrl+f` 后 `ctrl+o` 仍可用
- **A10**：两种模式的语义一致（非命中集合相等）
  - 对照测试：解析/非法正则/排序层级一致；**Full 的正文语料与基线 loader 逐字一致（对照放 `test/fork/oracle/`，由 `test:oracle` 运行）**；受控语料下短语中段命中仅 Full 命中；`re:` 锚定差异显式记录为预期差异
- **A11**：改动前后对照可复现
  - 正向 Full benchmark 要求支持 O_NONBLOCK/O_NOFOLLOW 且可查询 fd 路径的 Linux `/proc/self/fd` 环境；不支持宿主单独验证显式拒绝，不能充当正向证据。双侧等价阶段（`first-batch`/`complete`/`repeat`）两侧各用独立根目录；
    - fork-only 阶段（`archive-sidecar`/`archive-migrate`/`full-text`）只跑 fork；每个 scope 使用独立根；
    - `first-batch`/`complete`/`archive-migrate` 断言流式扫描计数 > 0；
    - `archive-sidecar` **仅对归档树 sidecar 有效路径**断言为 0（活跃树仍会扫描；
    - 测量前 MUST 清空 lite 缓存）；
    - `full-text` 用目录加载后的`readBlock.bytesRead` 的正字节差值证明正文读取（零字节 EOF 不计），且 `active` + Full 时归档树差值为 0；
    - `repeat` 复用上一 phase 的根；
    - **`current` 与 `all` 各真跑一次（不只跑 `all` 再过滤），并有一次真实的 fork `active` 运行**；
    - **`first-batch` 计时到“第一个含 ≥1 条记录的 progress 事件”为止，等价性只比较完成态结果**；
    - 基线 worktree 需同时校验 `HEAD` 与 `status --porcelain -- packages/pi-sessions` 为空；
    - 一条根目命令 `node packages/pi-sessions/bench/session-load.bench.ts`：每个 phase 用 `seedPhase` 独立生成夹具、**先基线后 fork**（fork 会写 sidecar，故重新 seed）、两侧都注册 `onProgress`、进程内比较并非零退出；
    - **`current` 与 `all` 两种 scope**；
    - 启动时从两个 loader 目录向上走查 `package.json` 校验 SDK 目录与版本（**不用 `createRequire().resolve()`**）；
    - 两侧各用独立根目录（保证冷），`path`/`parentSessionPath` 按**相对根目录的相对路径**比较，其余字段逐值比较；
    - 门禁为集合相等（`path`（相对路径）,`rawId`,`name`,`messageCount`,`parentSessionPath`（相对路径）,`relation`,`created`,标题；
    - `created` 的 NaN/`null` 两侧归一）+ 仅 sidecar 有效会话零流式扫描（测量前 MUST 清空 lite 缓存或换新进程，并断言行字段正确）+ **等价 cohort 显式排除含 slug 目录链接或 `.jsonl` 文件链接的夹具**（上游 `listAll()` 会跟随、fork 只接受真实目录，必然不同；
    - 这些夹具单独断言 fork 预期）+ `active` 投影相等 + `offset + length ≤ 4 MiB`
- **A12**：fork 纪律
  - `audit-fork-divergence.sh pi-sessions` 输出 `checked` 非零、`undeclared=0`、`stale=0`；`--inventory` 的 `modified` 列表与设计接缝表逐条一致（**含导入时已改动的 `package.json`**；**接缝表已把 `archive.ts`/`delete.ts`/`picker-state.ts`/`picker.ts` 的变更生产点、归属/伴生守卫、`planFor` 与加载守卫列全**，因此审计不会因“表里没写”而误报）；`FORK.md` 在 `files` 允许清单内并出现在打包产物中
- **A13**：既有测试与上游对照全绿（含被有意取代的断言）
  - `test/archive.test.ts`/`test/delete.test.ts` 的 index 断言改为 sidecar 断言；`test/sessions.test.ts` **无需修改**（其 index 相关断言在新路径下仍成立）；`test/commands.test.ts` 最小异步化并将恢复目标夹具改为真实且 ID 匹配的归档/活跃文件；`test/picker.test.ts` 靠 `planFor` 默认值与 `titleText?`/`rawId?` 可选字段保持不变；`test/fork/*`、**`test:oracle`（含 `test/fork/oracle/`）**、`typecheck`、`prettier --check .` 全绿；不得因缺基线而跳过对照；**重新打开的 I/O 三态（未变化活跃 / 有效 sidecar / 被删 sidecar）**
    **A14 集合等价例外**：执行阶段需要完整正文才能识别的续写 entry 内容冲突、ID 缺失/为空/重复或目标尾部撕裂，即使文件未变化且 I/O 成功，计划 MAY 提供候选数，执行 MUST 拒绝、保留双方并通知冲突；不作为集合相等案例。

- **A14**：确认范围取自实际集合
  - `plan.paths` 与操作实际处理的**会话文件**集合（删除前经普通文件检查及角色分类的成功 session 集合 过滤、归档/恢复经 `twinPaths()` 映回源）在文件未变且 I/O 成功时完全相等；`.superseded-*` 与伴生 `*_transcript.jsonl` 不计入；**受保护的伴生文件在 delete、archive、restore 三条路径上都使计划与操作一致拒绝且不计入（每类操作一组夹具）会话数**；**经别名选中当前会话时确认行给 `deferred`、`deferArchive()` 真的记下 pending 且文件未移动**；**确认后磁盘变化时通知报告真实数量**；注入后拒绝理由不再由已加载记录另行判定；同一行的恢复与删除给出各自结果；驱动真实 picker 断言隐藏子会话的确认行文字；加载中 `ctrl+d`/`ctrl+a` 被拒

## 显式非目标

- 不做多实例并发状态管理：`pendingArchive` 仍是全局读-改-写，`state.ts:writeJsonAtomic()` 的固定 `.tmp` 名本次不改。归档元数据不再经过全局索引是 sidecar 布局的副产物，不是本阶段的目标。
- 不做跨实例会话占用检测，归档/删除仍只保护当前实例正在写的会话。
- 不改变 `descendantFiles()` 的单目录派生发现逻辑，跨 cwd 派生会话仍不会随父会话归档。
- 不引入持久化全文索引、数据库、后台 daemon、定时轮询或文件监听。
- 不重构 TUI 布局，不新增配置项。

## 后续阶段（不在本次范围）

- 阶段三：并发状态管理（`state.ts` 的读-改-写与固定临时文件名、`pendingArchive` 的 per-session 状态）。
- 阶段四：会话占用检测、跨 cwd 派生会话归档。

两阶段各自独立立 change，本 change 完成后不保留半成品开关。

## 交付后可选自检

<!-- opsx:post-delivery-self-check -->

以下为用户可选的验证步骤，不构成验收门槛：在真实终端跑一次 `/sessions`（`active`/`archived`/`all` 三种筛选各一次），主观确认 picker 先出现、归档视图响应、`ctrl+f` 后能搜到会话中段正文。该项只记录主观感受，不以响应时间作为通过标准，也不替代 A1–A14 的自动化证据。

## Impact

- 影响 `packages/pi-sessions`：新增 fork-only 模块（会话目录加载、轻量 `SessionInfo` 扫描、归档 sidecar 读写、全文正文加载、原子写入、I/O 计数探针）与 fork 文档 `FORK.md`，`src/sessions.ts`、`src/archive.ts`、`src/delete.ts`、`src/commands.ts`、`src/picker-state.ts`、`src/picker.ts` 保留最小接缝；`src/search.ts` 无需改动（正文文本由记录对象自身携带）。
- 磁盘布局新增 `sessions-archive/<cwd-slug>/<session>.meta.json`；不改变 Pi 原始会话文件格式，不改动 `parentSession` 路径。
- 不新增运行时依赖、数据库、FTS、后台 daemon、定时轮询或文件监听；不修改 Pi 核心；不新增配置项。
- `pi-sessions` 是上游 subtree fork，本次改动须通过 `audit-fork-divergence.sh pi-sessions` 与 fork 变更日志审计，并更新 `subtrees/pi-sessions.json`。
- 已知保留的限制（写入 README）：活跃会话仍需一次线性扫描（无正文提取）；`pendingArchive` 仍是全局读-改-写；不检测其他 Pi 实例是否正在使用某会话；跨 cwd 的派生会话仍不会随父会话归档。
