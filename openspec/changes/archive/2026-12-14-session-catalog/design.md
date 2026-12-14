# Design

## Context

现状（`packages/pi-sessions` 上游 `0.2.0`，SDK 由仓库解析为 `@earendil-works/pi-coding-agent` 1.1.0）：

- `commands.ts:runSessions()` 先 `await loadSessions("current", ctx.cwd)`，拿到完整列表后才 `ctx.ui.custom()` 打开 picker；渐进进度只在 picker 内部的 `reload()` 里存在。
- `sessions.ts:loadSessions()` 无论筛选是什么都先 `SessionManager.listAll()`（活跃）再遍历 `sessions-archive/` 每个子目录（归档），合成一个数组交给 `toRecords()` 去重排序。
- 归档会话同样走 `SessionManager.listAll(dir)` → `buildSessionInfo()`：逐行 `JSON.parse`，把每条 user/assistant 消息文本 push 进 `allMessages`，最后 `join(" ")` 成 `allMessagesText`。`buildSessionInfo()` 是私有函数，公开入口只有 `SessionManager.list/listAll`。
- `state.ts` 把归档元数据集中写在 `sessions-archive/index.json`，`archive.ts`/`delete.ts` 读-改-写维护它。
- `search.ts:messageText()` 读 `info.allMessagesText`；其 `textCache` 是 `WeakMap<SessionInfo, …>`，键是对象本身。
- `paths.ts:readHeader()` 只返回 `id/cwd/parentSession` 三个字段，**不返回 `type`**，且对任何可解析的 JSON 对象都返回真值。
- `commands.ts:renameSession()` 捕获异常后返回 `void`。
- `archiveSessionFile()` / `restoreSessionFile()` / `deleteSessionFile()` 都是**同步**函数。

约束：不改 Pi 核心、不改会话文件格式、不引入依赖/数据库/daemon/文件监听、不新增配置项、保持对既有归档的兼容。

## Goals / Non-Goals

**Goals:**

- `/sessions` 立即打开，列表分批出现；加载范围严格由归档筛选与作用域决定。
- 归档会话在 sidecar 有效时，构建该行**不流式读取它自己的 JSONL**。
- 浏览阶段不构建任何会话的消息正文。
- 归档、恢复、重命名、删除、冲突处理之后 sidecar 与文件保持一致。
- fork 逻辑集中在 fork-only 模块；未改动的上游文件与记录的 subtree 基线字节一致。

**Non-Goals:**

- 不做多实例并发状态管理（`pendingArchive` 仍是全局读-改-写，`writeJsonAtomic()` 的固定 `.tmp` 名本次不改）。
- 不做跨实例会话占用检测，不改 `descendantFiles()` 的单目录派生发现逻辑。
- 不做持久化全文索引、SQLite、FTS、后台预解析或定时任务。
- 不改变 picker 视觉设计与既有键位语义。
- 不优化 `undo.ts`。

## Decisions

### 1. 新增 fork-only 会话目录模块，`loadSessions()` 退化为薄接缝

新增 `src/fork/session-catalog.ts`，负责枚举目录、构建记录、去重、解析 `relation`、缓存与分批发布。`sessions.ts:loadSessions()` 保留原签名与默认行为。

**分阶段兼容**：`LoadSessionsOptions` 增加可选 `sources?: readonly ("live"|"archive")[]`，默认 `["live","archive"]`。**`loadSessions` 始终走新 catalog**——所谓“兼容”指**行级结果**（同一批会话、同样的显示字段，除 Decision 3 声明的两处差异），不是“保留旧实现”。因此：

- `test/sessions.test.ts` **不需要修改**：它的一条断言是“corrupt index 时只校验行数”，另一条是“活跃行不得继承孪生的 index 日期”，两者在新的 sidecar 路径下仍然成立。归档日期回退的可执行覆盖放在 `test/fork/archive-sidecar.test.ts`；
- 3.4 停写 `index.json` 不影响任何调用方，因为兼容层的 `archiveDate` 已经改由 sidecar 提供；
- 3.2 的测试要同时覆盖“不传 `sources`”与“显式传 `sources`”两条调用。

**catalog 从一开始就支持两棵树**：归档树在阶段一用轻量扫描列出，阶段三再换成 sidecar 优先。这样 picker 切到显式 `sources` 时 `archived`/`all` 已经是完整功能，不存在"只有活跃树却先切 picker"的中间态。

**阶段一的父 `firstEntryId` 回退**：`archive-sidecar.ts` 在阶段三才存在，所以阶段一的关系解析只用“已加载记录 → `readFirstEntryId()` 有界读”。阶段三才把“父的 sidecar”插到两者之间，且只改变读取来源、不改变结果。

**目录枚举必须绑定物理目录**：验证后不能以词法 slug 路径重新 readdir；安全打开已验证目录 fd（nofollow/nonblock，fstat 和 fd-path 校验所需树归属）并从该 fd 枚举；不支持则 fail closed。gated 生产 active load 在批准 slug 与枚举间将它重指 archive，记录实际 fd 归属/readdir，断言 archive 目录零实际 readdir，不靠词法事件或事后 JSONL 校验。

**deferred 执行重验根**：toggleArchive 的 deferArchive/setPending 快路径也必须在确认后、写 pending 前重新调用两树所有权 guard；计划时通过不足以授权执行。fixture 打开 deferred 确认后令 archive 根指向 sessions（选中身份未变），确认必须拒绝、pending 字节不变。

**成功 SDK 写必须记录 live inode**：不论 SDK 写后 stat 指纹是否变化，成功 `setSessionName` / `appendSessionInfo` 都记录受影响 live JSONL 物理身份为 touched 并失效热目录、lite、Full；预删 archive sidecar 的记录不能代替 live JSONL touch。同指纹成功 SDK 写 fixture 检查 mutation log 含 live inode，热 live catalog/lite/Full 不得保留旧名称/正文。

**根目录物理所有权前置**：枚举或读取任何会话内容之前分别安全解析 sessions 和 sessions-archive 两个根（缺失根按已存在祖先解析潜在位置）；两者真实路径相同、互为祖先、不可安全确定或存在跨树根符号链接时，两棵树都 fail-closed，显示具体能力/配置错误，不读取或枚举任何一棵。fixture 将 sessions 链接至 sessions-archive，真实 active Title 与 Full 不枚举 archive root、零 JSONL 内容读取并提示。

**跨 picker 的 lite cache 物理身份键**：扫描缓存命中要求词法路径、size、mtimeMs 以及扫描时的 realpath/dev/ino 全部相同；重新 stat 和 realpath 后任一身份不符即丢弃并重新扫描。发布记录的身份必须与生成摘要时记录的同一身份一致，不能先命中旧摘要再绑定新目标。fixture：alias→A 预热后关闭，重指同指纹但名称/ID 不同的 B，重开必须展示 B；不能拿 A 元数据授权变更 B。

**热批次必须让出宿主事件循环**：每处理一个有界批次（例如至多 32 行）发布进度后用可取消的 `setImmediate` 等 host yield 再处理下一批，不以 microtask 连续冲刷；非空且有多批的有效 sidecar fixture 驱动真实 picker，必须观察中间渲染、在完成前送达 Esc/scope switch 并断言无后续发布。首帧之后即时单批结束不需人为延迟。

**resume 也是潜在写入口**：SDK `switchSession` 的 `SessionManager.open` 可补 JSONL 末尾换行。Enter 在实际 switch/restore 前，对最终 live 目标的 inode 调用同一归档硬链接 sidecar 撤销 guard；失败则拒绝且不调用 SDK。真实 picker fixture live 与 archive 同 inode、JSON 行末无换行、注入 sidecar 撤销失败，断言无 switch、两个路径内容及 sidecar 不变。

**写入入口共享 inode 撤销 guard**：所有 fork 管控的 JSONL 写入口，包含归档 rename 与经 live 硬链接调用的 `pi.setSessionName()`，在进入可能写入 SDK 前执行同一个归档硬链接 sidecar 枚举/撤销；记录每个成功删除，即使后续撤销失败也返回 performed:true/partial:true 并失效，不写 JSONL。fixture 两个 archive 路径与一个 live 路径同 inode，预热两 sidecar，经 live 当前会话执行同指纹 SDK 写后，新 catalog 对两 archive 冷重开均不返回旧名称。

**硬链接续写的撤销优先级**：目标 inode 有多个归档硬链接时，确认续写后任何 append 前先安全读取每份有效 sidecar（各自 archivedAt）并撤销全部；任一撤销失败拒绝 append。零字节失败仍有 sidecar 删除，故 performed:true、partial:true、相关缓存失效；尽力按各路径保存的日期恢复认证 sidecar（失败则按 pending/迁移降级），不能声称 sidecar 未动。成功 append 后 fresh scan，按各路径保存的 archivedAt 分别安全重建；重建失败保持无旧认证。非硬链接的单路径续写仍遵循不预删/零字节 no-op 规则。生产 fixture 分别测成功及零字节失败，逐路径检查 sidecar、日期和 mutation log。

**A14 路径集合保留硬链接重数**：目录 symlink 别名以安全解析后的规范 pathname 标识并折叠，单个 inode 的不同硬链接 pathname 不折叠；计划和执行比较每个规范 session pathname 加 dev/ino，计数按不同规范 pathname 而非 inode 集合。fixture live 与 archive 的同 inode 双路径均被计划/删除，确认与通知均为 2，断言确切消失路径；缺任一项均失败。

**硬链接 sidecar 所有权与失效**：归档文件 sidecar 按规范 pathname 命名而非 inode：A/x 与 B/y 若为同一 inode 的硬链接，各自是 A/x.meta.json、B/y.meta.json；文件 symlink 仍使用 realpath 的 sidecar。fork 自己修改该 inode 前通过受控扫描归档真实 slug 列出同 dev/ino 的全部 JSONL 别名，撤销所有关联 sidecar（无法撤销则拒绝修改），修改后当前路径可重建，其他按需重建，避免同 size/mtime 改写误认证。该枚举仅限用户发起 mutation，不属于浏览 I/O 预算；各别名缓存也失效。fixture 冷开两个硬链接分别创建两 sidecar，修改任一后同指纹冷开另一不得返回旧摘要。

**硬链接的物理身份**：现存普通文件的 sameFile 优先比较 stat dev/ino（不只 realpath）；不同 realpath 但同 dev/ino 是同一物理文件。缺失目标才按安全词法路径回退。已发布身份、currentSession、保护与缓存别名失效都使用该规则；真实 picker 用硬链接选中正在写入的 session，archive deferred 且不搬、rename 必须走当前 session 路径、delete 拒绝，缓存同 inode 别名一起失效。

**热中间帧必须由宿主绘制**：`setImmediate` 仅让事件循环继续，不保证 Pi TUI 的 16ms 限帧 timer 已绘制。首个非最终批次发布并 requestRender 后，等待宿主实际执行组件 render 的 acknowledgement（有界等待/取消，避免无 UI 死等）再继续下一批；测试使用真实宿主调度，观察 host scheduled frame 含中间结果后才投 Esc 或 scope，不得在进度回调中手动 render 充数。

**resume 跨 runtime 通知**：必须使用 SDK `ctx.switchSession(path,{withSession: async next => ...})`（仓库 undo.ts 同样使用），在回调捕获 replacement `next` 的有效通知能力，而不是依赖目标 cwd 加载 pi-sessions 或其 session_start。回调发生后外层 finally 单次 drain 时若 next 仍有效则通过 next.ui 一次通知；若 next 已失效则安全丢弃通知并保留诊断，不访问旧 ctx；取消/失败且原 ctx 尚有效时使用原 ctx。跨 cwd fixture 不加载接收端 pi-sessions，真实式 SDK 调用 withSession、失效旧 ctx，验证两 result 各消费一次、next 一次通知、无 stale-context 异常。

**首帧时序生产门禁**：TUI picker factory 创建后不得启动 catalog，先返回组件供宿主挂载；由组件首次 `render()` 标记首帧并通过微任务安排开始加载（render 本身保持同步、不阻塞），关闭前则取消待启动。这样即使空目录或全 sidecar 命中同步完成，首次 render 也先发生；非 TUI 不受此限制。测试宿主延迟调用 render、loader 立即完成，断言首次 render 先于 loader 启动与完成；另保留 gated 多批 fixture。

### 2. 缓存粒度是「(树, 目录)」，发布集合是请求键的并集

缓存键为 `(tree, cwdSlug)`，`tree ∈ {live, archive}`，`cwdSlug` 是 `cwdDirName(cwd)` 或某个 `sessions/` 下的子目录名。一次请求 `(scope, archiveFilter)` 展开成键集合：

| scope     | 键                                               |
| --------- | ------------------------------------------------ |
| `current` | `(tree, cwdDirName(cwd))`，`tree` 由 filter 决定 |
| `all`     | `(tree, *)`，即两棵根目录下的每个子目录          |

**发布集合只取本次请求键的并集**，绝不混入缓存里其它键的记录。

**目录发现规则按树分别定义**，否则 `all` 的等价门禁会被静默改变：

| 树     | 规则                                                                                                                             |
| ------ | -------------------------------------------------------------------------------------------------------------------------------- |
| 活跃树 | 与 SDK `SessionManager.listAll()` 一致：`readdir` 后把**目录与指向目录的符号链接**都当作会话目录（只要解析后的目标仍在活跃树内） |
| 归档树 | 只把真实目录当作归档目录（与现有 `archiveDirs()` 一致）；符号链接不跟随、不枚举                                                  |

**不跟随指向树外的链接**：如果某个符号链接解析到另一棵树的范围内，该目录被跳过并视为“不在请求内”——否则 `archived` 视图会通过链接枚举到活跃树，直接违反 I/O 契约。**树内活跃 slug 链接属于 fork-only 夹具**：上游 `listAll()` 会跟随、fork 的归档枚举只接受真实目录，因此这类夹具 MUST 从 A2/A11/3.3/5.1/6.4 的**等价 cohort 中排除**，单独断言 fork 的预期结果（见下方“链接策略的夹具必须从上游等价 cohort 里分离出去”）。

**孪生、去重与归档行抑制一律比较 `rawId`（严格相等，列表去重和隐藏只对真值 ID 生效（包括数值 `0` 在内的 falsy ID 不参与）），不比较 `idText`**：`7` 与 `7` 是同一身份（**归档行被抑制**）、`7` 与 `"7"` 是两个会话（都保留）、两侧都缺失、都为空串或都为数值 `0` 则保留归档行（与上游 falsy-id 去重一致）。sidecar 持久化的是**原值**（`7` 存 `7`、`"7"` 存 `"7"`），因此热加载无需读 JSONL 反推类型；`idText`（`String()`）只用于搜索文本；旧 index 迁移只接受真实字符串 rawId 与索引字符串严格相等。

**同树内重复 raw id 的胜出规则（必须是全序）**：先活跃树、再归档树各 slug **按 slug 名字升序**，每段内部按 `modified` 降序；按 raw id 去重时**保留先出现的**。平局打破分三级，保证任何输入都有唯一胜者：

1. `modified` 比较：**不可解析/`Invalid Date` 的值一律视作 `-Infinity`**（否则 `NaN` 参与相减会让比较退化）；
2. 仍相同 → 按 **`realpath` 升序**；
3. 仍相同（同一物理文件的两个目录别名）→ 按**词法绝对路径**升序，这一级必然区分。

上游用的是 `readdirSync` 返回顺序，不保证排序，因此**同树重复 id 的胜出者不进入等价门禁**——它作为已声明的确定性差异，用专门的 fork 测试断言：反转枚举顺序与扫描完成顺序、以及热缓存命中时，胜出者都相同。

**已缓存的目录是快照**：picker 打开期间，磁盘上的 sidecar 被外部删除或指纹变化**不会**在缓存命中时触发校验或重建，否则“不重扫”就无从保证。自愈只发生在三种时机：重新打开 picker（新 catalog）、变更操作后的失效、以及 Decision 4 的待写重试。写进 spec。

**重新打开不重解析未变化的会话**：lite 扫描缓存是模块级的、键为 `(path, size, mtimeMs)`，与 catalog 生命周期无关。重新打开会重新枚举目录，但对**未变化且已扫描过**的会话直接命中扫描缓存。

两条规则的边界（不冲突，只是适用对象不同）：

| 重新打开时的情形                             | 是否重新解析                                                        |
| -------------------------------------------- | ------------------------------------------------------------------- |
| 活跃会话，`(path,size,mtimeMs)` 命中扫描缓存 | 否                                                                  |
| 归档会话，sidecar 有效且指纹匹配             | 否                                                                  |
| 归档会话，sidecar 被删除/损坏/指纹过期       | 是（这正是自愈：整条规则里"删除 sidecar 可强制重建"指的就是这一行） |

因此“删除 sidecar 强制重建”与“重开不重解析”并不矛盾：前者针对归档会话的元数据缺失，后者针对未变化的会话。三者要在同一个 I/O 测试里一起断言。

`all` 是 `current` 的超集，因此 `current → all` 只枚举并加载缺少的子目录，`cwdDirName(cwd)` 那个键命中缓存；`all → current` 不产生新枚举。

**根成员关系单独缓存**：每棵树记一份 `rootMembership = { slugs: string[] }`（一次根目录 `readdir` 得到）。`all → current → all` 复用这份成员表，**不再读根目录**。

`rootMembership` 的失效条件是**该树的 slug 目录集合真的变了**，用两个可观测事实判定（不是“任何操作”）：

1. 操作**新建**了一个此前不在 `rootMembership` 里的 slug 目录（归档到新 slug）；或
2. 某个原有 slug 目录**已不存在**（恢复/删除后目录被移除）。

**slug 变空但目录仍在不算变化**：现有原语不删空目录，所以一个被搬空的 slug 仍是成员，`rootMembership` 保留。这样“归档搬走一个源文件”只可能因归档树新建 slug 而失效归档树的成员表，**活跃树的根目录不会被重读**——正是 A3 要求的行为。该判定与目录/别名缓存失效是两件事：后者按物理路径与 slug 粒度做，与成员表无关。

**默认调用（省略 `sources`）的"与上游等价"有两条显式豁免**：`archivedAt` 的来源按 A7 的迁移规则（拒绝 id 不匹配或早于 mtime 的旧 index 条目），而上游 `src/sessions.ts:131` 会直接采用 index 日期——同一夹具下两者必然不同。因此默认调用的等价断言 MUST 把"归档日期迁移"排除在外，并在**省略 `sources` 与显式传 `sources` 两种调用下分别断言同一预期日期**。

**链接策略（目录链接与文件链接是两套规则，不要混用）**：

| 情形                                  | 读（列举/正文扫描）                                                          | 变更（归档/恢复/删除/重命名）      |
| ------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------- |
| slug **目录**链接（任一侧）           | 归档树只接受真实目录 → 该 slug 不被枚举；活跃树按 SDK 行为跟随指向树内的目录 | 目标 slug 必须是真实目录，否则拒绝 |
| `.jsonl` **文件**链接，解析后在本树内 | 作为**只读别名**列出，sidecar 按 `realpath` 命名，可参与全文搜索             | 一律拒绝（永不移动/删除/重命名）   |
| `.jsonl` **文件**链接，解析到另一棵树 | 视为"不在请求内"，不列出、不扫描                                             | 一律拒绝                           |

**父探测**是第三条独立规则，判据看**记录值本身**而不是解析结果，且必须与上游 `relationOf()` 的方向一致（`sessions.ts:142–152`：**首条 entry id 相等 → `fork`**；**两边都 `undefined` → `fork`**；**id 不等或父文件不可用 → `subagent`**）：

- 记录里直接写的是**外部绝对路径**（不在两棵树内）→ 允许有界 `firstEntryId` 探测（上游同样如此）；与子会话首条 entry id 相等 → **`fork`**；
- 记录值是**托管树内的路径**，但经目录链接解析到托管树之外 → 先过 `readContainment` 定归属，解析到树外即视为**父文件不可用** → **`subagent`**（fork-only 覆盖）。

两种夹具必须分开断言，且**都不能**写成"外部父 → `subagent`"——那与上游相反。

**链接策略的夹具必须从上游等价 cohort 里分离出去**：上游 `sessions.ts:loadSessions("current", cwd)` 会把 `sessions-archive/<slug>` 直接交给 SDK `listAll(dir)`，而 SDK **会跟随**这个符号链接；fork 的归档枚举只接受真实目录。因此"`sessions-archive/<current-slug>` 是指向另一个归档 slug 的链接、里面有一个唯一 id 的会话"这种夹具，两侧结果**必然不同**——这是有意的策略差异，不是回归。A2/A11/3.3/5.1/6.4 的等价 cohort MUST **显式排除**所有含 slug 目录链接或 `.jsonl` 文件链接的夹具，并为它们单独断言 fork 的预期结果（归档行不出现）。

**同一条规则对成功与部分失败都适用**：`rootMembership` **只**由“该树的 slug 目录集合是否变化”决定，与操作成功与否无关。一次部分失败的移动如果已经创建了目标 slug，那也确实改变了集合 → 丢弃该树的成员表；否则保留。目录/别名缓存失效**不牵动** `rootMembership`。

失效按目录粒度：归档/恢复/重命名/删除只失效受影响文件所在的 `(tree, cwdSlug)`（从操作结果路径推出 slug），归档会话的 twin 键同时失效。**同一文件可能通过多个 slug 被走到**（树内符号链接别名），因此失效要按 `realpath` 解析受影响文件，并把**所有缓存条目里包含该物理路径的 slug** 一并失效（**不牵动 `rootMembership`**，见上）。

**别名目录即使当前没有匹配行也要失效**：`sessions/alias` 是指向 `sessions/real` 的目录链接时，把 `x.jsonl` 恢复进 `sessions/real` 会改变这两个 slug 指向的**同一个物理目录**。若 `alias` 之前缓存为空，只按“缓存行里含该物理文件”去找就会漏掉它，切到 `current` 时看不到刚恢复的会话。因此判据是**物理目录**而不是行：解析受影响的 slug 目录的 `realpath`，把所有 `realpath` 相同（或是指向它的链接）的已缓存 slug 一并失效。无关 slug MUST NOT 被重新枚举。

**允许的探测预算（写进 spec）**——这些不是"读取正文"，不受"不读 JSONL"约束，但每个都有明确上限：

| 探测                                             | 上限                                                                                                             | 允许的路径                                                          |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `statSync`                                       | 无                                                                                                               | 任何路径                                                            |
| `readdir`                                        | 每个请求键一次                                                                                                   | **仅请求覆盖的目录**；孪生目录不枚举，只做逐路径 `stat`/header 探测 |
| header 探测（前 4KB，校验 `type === "session"`） | 每记录 1 次                                                                                                      | 记录的 twin；记录自己的文件                                         |
| `firstEntryId` 探测                              | 每路径每次合并 1 次，**读取偏移 ≤ 4 MiB**（上游 helper 会依次试 16 KiB / 256 KiB / 4 MiB，总字节数可略超 4 MiB） | 记录自己 + 它的直接父会话（可能在另一棵树）                         |
| 流式全文扫描                                     | 每记录 1 次（仅 Decision 4 的重试例外为 2 次）                                                                   | **仅**请求覆盖的树                                                  |

**父会话 `firstEntryId` 的解析**（决定能否兑现"sidecar 有效即零字节"）：

1. 先按上游 `relationOf()` 的方式确定**权威父路径**：`twinPaths(parentSessionPath).find(existsSync)`——记录路径优先，其次孪生。两条路径可能同时存在且首条 entry id 不同，所以必须先定路径再选数据源，不能"先找已加载记录"。

   **父路径的树归属**：上游 `relationOf()` 对**记录里的外部绝对路径**（不在两棵树内）会直接拿它读 `firstEntryId`；`twinPaths()` 对树外路径也返回原路径。为保住 `all` 的关系等价门禁，fork MUST 保持这一行为——**父探测允许读记录中的外部路径**（这是 listing 扫描禁令之外的显式例外，上游同样如此）。只有当路径是**经由指到另一棵树的 `.jsonl` 链接**解析出来时才按“父文件不存在”处理（关系 `subagent`），因为那是 fork 自己引入的读法。夹具 MUST 包含“托管子会话 + 仓库外父路径 + 首条 entry id 相同”，断言两侧关系一致。

2. 用该路径的 `firstEntryId`，来源优先级：已加载记录中**同路径**的记录 → 该路径的 sidecar（若在归档树且有效）→ `readFirstEntryId(该路径)` 有界读。
3. sidecar 中 `firstEntryId` 为 `null` 是**有意义的取值**（父文件没有非 header 条目），与“未知”不同，不得回退去读 JSONL。

因此只要相关 sidecar 都有效，`archived` 视图对任何 JSONL 都是零流式扫描、零首条 entry 读取。

**术语**：下文与 spec 里的"不读取某会话的 JSONL"一律指"不流式扫描、不提取正文"；上表的 `stat`/`readdir`/header/首条 entry 是有界探测，不计入。

确认阶段的 `planSubtree` 会在用户按下 `ctrl+a`/`ctrl+d` 时额外对选中文件所在目录做一次 `readdir`；那是显式交互触发的，不属于列表加载预算。

**探测边界（跨树/跨 cwd 父会话）**：

- **会话文件本身的 `.jsonl` 符号链接：只做别名，永不移动**。SDK 按 `.jsonl` 文件名枚举并直接打开，因此必须约束两头：
  - **读**：凡要流式扫描或读首条 entry 的会话文件，先 `realpath` 校验落在本请求对应的树内；不满足则视为“不在请求内”（不进列表、不扫描、不写 sidecar）。
  - **写/移动**：以符号链接形式存在的 `.jsonl` **不是可变会话**——它不进 `plan.paths`，永不被移动或删除；若用户选中的根解析到这样的链接，按 `refused: "invalid-destination"` 拒绝。

  理由：把 `sessions/A/alias.jsonl → ../B/x.jsonl` 归档到 `sessions-archive/A` 只会搬走链接，它可能变成悬空链接、或指向另一个无关的归档文件，随后那份内容还会被用来生成新 sidecar。slug 目录链接与文件链接共用这套规则。

- **重建只发生在“本次请求列出的会话”上**。请求范围之外的父会话永远不会触发流式扫描（否则 `active` 会去扫归档树）。
- **sidecar 有效的归档会话，它自己的 JSONL 一个字节都不读**（除 `stat` 用于指纹校验）。它自己的 `firstEntryId` 来自 sidecar；header 探测只作用于**其它**行的孪生路径，不作用于它自己。
- 请求之外的父会话只允许有界探测：`existsSync`/`stat` + `readFirstEntryId()`（读数 ≤4MB）。因此 `archived` 请求可以为了一个活跃父会话读它的首条 entry，这仍满足“不扫归档树”。
- 归档父会话的 sidecar 若缺少 `firstEntryId` 而它本身不在本次请求内，**不重建**，而是回退有界 `readFirstEntryId()`；它在请求内时正常重建。

因此“sidecar 有效 ⇒ 零首条 entry 读”的准确范围是：**该请求列出的会话及其在请求内的父会话**。

`relation` **不在记录上缓存**：它取决于父会话的 `firstEntryId`，而父会话可能在另一个 cwd 目录。记录只缓存原始事实（路径、header、`firstEntryId`），`relation` 在每次合并时现算——`existsSync` + 两次 mtime 记忆化的 `firstEntryId()`，每次合并 O(1)/记录。好处是：删除 cwd A 的父会话后，cwd B 的子会话在下一次合并时就自动从 `fork` 变成 `subagent`，**无需跨目录失效**。

**`archived` 视图的孪生探测只允许逐路径 `existsSync`/header 读，不 `readdir` 活跃树**。

**孪生探测按物理路径判断，且必须落在活跃树内**：探测前先 `realpath` 解析候选孪生，然后做两项检查——

1. 解析后的路径 MUST 位于 `sessions/` 之下。若它其实解析进 `sessions-archive/`（例如 `sessions/A` 是指向 `sessions-archive/B` 的符号链接），视为“不是活跃副本”，**保留归档行**，并且不读取该目标的内容。
2. 若它解析到**该记录自己的文件**（活跃 slug 是指回本归档 slug 的别名），同样视为“不是孪生”，保留归档行。

判定只做 `realpath`/`stat` 与（在检查 1 通过后的）header 探测，绝不读内容到正文层。

"不重复读取"的确切含义：已缓存的键不再 `readdir`、不再做流式扫描；重新打开 `/sessions` 会新建 catalog 并重新枚举目录（避免跨次打开显示过期数据）。

### 3. 轻量 `SessionInfo`：一次流式扫描，不累积正文

新增 `src/fork/lite-session-info.ts`，复刻上游 `buildSessionInfo()` 的语义：

- `name` = 最后一条 `session_info` 的 `name`，`trim()` 后空串归一为 `undefined`（与 SDK 的 `entry.name?.trim() || undefined` 一致）；
- `messageCount` = `type === "message"` 的条目数；
- `firstMessage` = 首条 `role === "user"` 且有文本内容的文本（≤4096 字符），没有则 `undefined`；**展示回退 `"(no messages)"` 只发生在 `SessionInfo.firstMessage`，不进入可搜索文本**；
- `modified` 逐层复刻上游：对每条 `role` 为 `user`/`assistant` 且带内容的消息，取 `message.timestamp`（number）→ 否则取 `entry.timestamp` 的可解析值 → 否则该条不贡献；对所有贡献取最大值；**只有该最大值 > 0 时使用它**，否则回退 header `timestamp`，再回退 `mtime`。toolResult 等角色不参与；
- `id` = header `id`，**缺失即 `undefined`**（不拿文件名顶替，与 SDK 一致）；
- 无 header 的文件返回 `undefined`；
- **不建 `allMessages` 数组**。

**`firstEntryId` 的重试判据是"解码后的长度"而不是"读取的字节数"**：上游 `paths.ts:181–189,209–231` 判断末行是否被截断时看的是**解码后的字符串长度**。因此当首条 entry 恰好跨过 16 KiB 边界、且窗口内含多字节 UTF-8 时，上游返回 `undefined`；按"字节数"重试的实现却可能找到 entry id，使两侧 `relation` 一个 `fork` 一个 `subagent`。fork MUST **忠实复刻解码长度判据**，并把这个夹具加进关系 oracle（两侧都 `undefined`，公开 loader 两侧都 `fork`）。长首行（>16 KiB）夹具走的是另一条分支，不能替代。

**`firstEntryId` 只有一个来源**：`readFirstEntryId(path)`。它是对 `paths.firstEntryId()` 的**逐行为忠实移植**：同样的 16 KiB → 256 KiB → 4 MiB 阶梯；header 之后**跳过空行与纯空白行**，取第一条非空行，并且**只看这一条**就定结果（解析失败或无候选即停止）；同样只在“这一条是被截断的尾部”时扩大缓冲，额外通过 `io-probe` 上报 `{ offset, length }`，且不共享上游那个按路径 + mtime 记忆化的缓存。`paths.firstEntryId()` **在任何地方都不再被调用**，因此全流程只有一套畸形行/大小上限语义，`relation` 与上游逐例可比，首条 entry 的读取也能被实测（A2 要求的“实测而非推断”）。

`firstEntryIdOf(path)` = 目录记录（同路径）→ 有效 sidecar → `readFirstEntryId(path)`。**`paths.firstEntryId()` 在任何阶段、任何调用路径都不再被调用**（包括“不传 `sources`”的兼容调用）。

**原始元数据与可搜索记录的分界**（必须显式区分，否则会破坏未改动的 `search.ts`）：

| 层                                                   | `id`                                                                                             | `firstMessage`                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| 扫描结果 / sidecar / oracle 对照                     | `string \| number \| boolean \| null \| undefined`（原始 header 值）                             | `string \| undefined`（无用户消息）                             |
| `SessionRecord.rawId`（fork-only，可选）             | 原始 header id，可能为 `undefined`                                                               | —                                                               |
| `SessionRecord.info`（进 picker）                    | **必定是 string**：`String(raw.id ?? sessionIdFromFile(path))`（`search.ts` 会对它调字符串方法） | 展示用：`raw.firstMessage ?? "(no messages)"`                   |
| `SessionRecord.titleText`（fork-only，**可选字段**） | —                                                                                                | 真实首条用户文本，没有则 `""`；catalog 总会填，读取方用 `?? ""` |

`titleText` 与 `rawId` 都是**可选字段**：既有测试夹具直接构造 `SessionRecord` 字面量，把它们设为必需会让 `test/picker.test.ts`、`test/picker-state.test.ts`、`test/search.test.ts`、`test/sessions.test.ts`、`test/commands-archive.test.ts` 全部类型检查失败。catalog 在自己的构造路径上总会填值，读取方（搜索、退出 Full）用 `record.titleText ?? ""` 兜底。

**身份与去重必须用 `rawId`，不能用记录层的派生 `id`**：上游 `toRecords()` 只按**真值** `info.id` 去重，没有 header id 的会话不会被 id 去重。若用文件名派生的 `id` 去重，这类会话会被错误合并，存活行集合就变了。因此：去重与孪生隐藏一律用 `rawId`（真值才参与）；`info.id` 只服务搜索。parity 门禁比较 `rawId`（可为 `undefined`）而不是记录层 `id`。

`search.ts` 的 `wordTier`/`phraseTier` 对 `info.id` 调字符串方法，因此 picker 使用 `String(raw.id ?? sessionIdFromFile(path))`：缺失与显式 null 均回退文件名。raw 层仍用 `idPresent` 区分 `undefined` 与 null；非 null JSON 标量转字符串仅用于显示搜索，身份用原值。

**与上游的有意差异**（其余字段逐字段相等）：`allMessagesText` 初始为 `record.titleText`（真实首条用户文本或空串），而不是全部消息拼接；`firstMessage` 截断到 4096 字符（上游不截断）。

**“只取元数据”必须可执行地证明**：`readLiteSessionInfo` 暴露 `stats.retainedMessageTextChars`——本次扫描期间**累计保留过的消息文本字符数峰值**（不是“最大单段”，也不是字节）。用“很多条中等长度消息”的夹具断言它 MUST ≤ 4096（即只有截断后的首条用户文本被保留）。只测最大单段会漏掉“把每条消息都存进数组”的实现；只看返回字段和扫描次数也做不到。长度单位统一用**字符数**，与 `firstMessage ≤ 4096` 的截断口径一致。

**测试基线**：`buildSessionInfo()` 私有，因此对照测试以公开的 `SessionManager.listAll(dir)` 输出为 oracle，在临时 `PI_CODING_AGENT_DIR` 下写夹具，**在原始层比较**除上述两字段外的所有字段。夹具必须包含：无 header 文件、空会话、**只有 toolResult 消息**（验证 `modified` 忽略它）、**`message.timestamp` 为 0**、**缺 `message.timestamp` 但 `entry.timestamp` 有效且与 header 不同**、**两级时间均无效**、空白名称、**header 缺 id**、`session_info` 改名、超长首条用户消息、异常行。

扫描结果按 `(resolve(path), size, mtimeMs)` 在模块级 `Map` 缓存。**sidecar 写入必须绕过该缓存**：`writeSidecar` 只接受由 `{ fresh: true }` 扫描出的结果，扫描前先丢弃该路径的缓存条目。否则“预热过缓存 → 同 `size`/`mtime` 的新文件替换了旧文件”会让旧摘要写出新 sidecar。活跃会话仍需一次流式扫描（`messageCount` 必须数出来）；本次去掉的是"正文拼接"与"归档会话的重复解析"。

不选择对活跃会话写 sidecar：那会把写流量塞进 Pi 正在写的目录。

### 4. sidecar 格式、有效性与失败语义

新增 `src/fork/archive-sidecar.ts`。位置：与归档 JSONL 同目录、同 basename 加 `.meta.json`。Pi 与 `descendantFiles()` 都只收 `.jsonl`。

**符号链接会话的 sidecar 按物理路径命名**：会话文件是符号链接时（`A/y.jsonl → B/x.jsonl`），sidecar 一律命名在 `realpath` 上——只产生 `B/x.meta.json`，**绝不产生 `A/y.meta.json`**。否则归档冲突做同指纹替换 `B/x.jsonl` 时只清掉 `B/x.meta.json`，`A/y.meta.json` 还在，重开 `current(A)` 仍会认证旧名称与 ID。

| 字段                | 必需 | 类型                                | 来源                                                                                                                                                      |
| ------------------- | ---- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`           | 是   | `1`                                 | 常量                                                                                                                                                      |
| `id`                | 是   | string \| number \| boolean \| null | header `id` 原值；缺失时存 `null` 并由必需的 `idPresent` 区分显式 null；冷热还原类型                                                                      |
| `name`              | 否   | string \| null                      | 最后一条 `session_info` 的 `name`，**按 SDK 语义 `trim()` 后空串归一为 `null`**                                                                           |
| `cwd`               | 是   | string                              | header `cwd`，缺失为 `""`                                                                                                                                 |
| `parentSessionPath` | 否   | string \| null                      | header `parentSession`                                                                                                                                    |
| `firstEntryId`      | 是   | string \| null                      | `readFirstEntryId()`；`null` 表示“该文件没有可识别的非 header 条目”，是一个确定的取值                                                                     |
| `firstMessage`      | 是   | string \| null                      | 首条 user 文本（≤4096 字符）；**`null` 表示没有用户消息**，与一条内容恰好是 `"(no messages)"` 的真实消息可区分                                            |
| `created`           | 是   | ISO string \| null                  | header `timestamp`；**不可解析时为 `null`**（SDK 会给出 Invalid Date，不能要求有限值）                                                                    |
| `modified`          | 是   | ISO string \| null                  | 见 Decision 3 的 `modified` 规则；**SDK 给出 `Invalid Date` 时存 `null`**（与 `created` 同形，不回退 mtime）                                              |
| `archivedAt`        | 是   | ISO string                          | 本次归档时间；重建时取**指纹仍匹配的旧 sidecar** → 可信旧 `index.json` → **`modified ?? jsonl.mtimeMs`**（`modified` 为 `null` 时用 mtime，保证仍是 ISO） |
| `messageCount`      | 是   | integer ≥ 0                         | `type === "message"` 计数                                                                                                                                 |
| `jsonl.size`        | 是   | number                              | 归档后 JSONL 的 `statSync().size`                                                                                                                         |
| `jsonl.mtimeMs`     | 是   | number                              | 归档后 JSONL 的 `statSync().mtimeMs`                                                                                                                      |

不含任何消息正文；`firstMessage` 是单条消息的预览，`null` 与内容为 `"(no messages)"` 的真实消息可区分。

**ID 域及兼容边界**：支持 JSON 原始标量 string、number、boolean、null 与缺失；布尔 ID 原样存 sidecar，record 搜索 ID 使用 String，身份比较保持原类型及上游真值语义。数组/对象 ID 虽为合法 JSON 且 SDK 会列出，但其跨文件/跨冷加载引用身份无法稳定往返：本 fork 有意拒绝该会话（不发布行、不写 sidecar，归档扫描不反复写无效 sidecar），属于 A4/A11 明确排除的兼容差异；记录到 FORK.md。布尔 true fixture 需 SDK oracle、冷扫描、有效 sidecar 冷重开比较及 Title 搜索；false 依上游 falsy 语义不去重。

**负零无损编码**：sidecar 新增必需 `idNegativeZero:boolean`；ID 为数值 -0（`Object.is(id,-0)`）时存 JSON `id:0,idNegativeZero:true`，水合回 `-0`；其余值必须为 false。flag 与非零/非数值或 `idPresent:false` 组合无效并重建。其余 JSON 有限数原样编码；SDK/冷扫描/有效 sidecar 冷重开用 `Object.is` 验证 -0，列表去重仍按上游 falsy 语义。

**身份变化与指纹不稳定分支**：身份（realpath/dev/ino）变化时丢弃摘要、不发布、不写；同一物理身份但 size/mtime 前后变化时做最多两次扫描，两次均不稳定则发布最后扫描的可用摘要并保持 pending、绝不写 sidecar。不得把 fingerprint 变化当成身份变化统一丢弃。fixture 同 inode 两次追加必须可见无 sidecar；同指纹不同 inode alias retarget 必须不发布不写。

**sidecar identity 持久化与安装后失配**：sidecar fingerprint 必需增加 JSONL `dev`/`ino`（有限整数，支持宿主不可靠身份时 fail-closed），有效性要求与当前 stat 同时匹配 size/mtime/dev/ino。将 inode 作为指纹的一部分可确保安装后检测到同尺寸同 mtime 替换时，即便清理安装的 sidecar 失败或进程中断，冷 catalog 也不会认证旧文件摘要；老 sidecar 缺字段视无效重建。安装后身份检查失败仍尽力通过 pinned dirfd 删除本次安装的 sidecar，拒绝发布并报告失败，不能依赖删除成功保证正确。fixture 在最后 pre-install 检查后、rename 前将 B/x 替换为同 size/mtime 不同 inode 的 C/x，含 post-install cleanup 失败与新进程冷重开，断言旧摘要绝不被认证。

**安装失败通知**：身份稳定且普通 I/O 失败时列表静默降级、行显示并 pending（避免每行通知风暴）；宿主不支持安全安装能力时一次性提示能力不足、行仍可显示并 pending；身份丢失不发布并提示可重试。

**sidecar 安装绑定目标目录身份**：路径式 temp + rename 不足以保护校验后目录重定向。写入之前 pin 已认证归档父目录 fd、校验 fd 真实归属和 dev/ino，借受支持的 dirfd 相对打开/安装（Linux 可用 `/proc/self/fd/<dirfd>/` 且所有组件 nofollow）独占创建 temp，安装前重新核实目标 JSONL 的身份和父目录 fd 仍在 archive 内，使用该 pinned 目录安装，安装后验证目标与目录仍同身份；身份/归属丢失时拒绝、只清理自身 temp、不发布；若身份仍被确认但常规安装 I/O 失败或缺安全安装能力，则保留可用行并进入 pending、不写 sidecar；普通 I/O 静默，缺能力只提示一次；不支持安全目录绑定的宿主 fail-closed 不写 sidecar。gated production fixture 扫描 B/x 后、安装前将 B 目录路径指向 C（同指纹不同 inode/name/id），断言 C 的 sidecar 未改变且不能认证 B 摘要。

**重建绑定同一文件身份**：冷扫描与 pending 重试在打开 fd 后捕获 fstat dev/ino 和 fd 物理路径，在读完且准备写 sidecar/发布之前再次检查 fd 与词法路径当前 realpath/dev/ino 相同；size/mtime 单独按不稳定重试规则处理；sidecar 目标只用扫描 fd 对应已认证的物理归档路径。身份不一致则丢弃结果，不写、不发布并按重试规则处理。gated fixture 在打开 alias→B 后改为同 size/mtime 但 inode/name/ID 不同的 C，B 的摘要不得写入或发布为 C。

**正向 Full benchmark 主机前提**：必须在具备 O_NONBLOCK、O_NOFOLLOW 及可用 `/proc/self/fd` 真实归属验证的 Linux 环境运行并取得正文 readBlock 正增量；缺失前提时该 benchmark 不通过/报告不可运行，另运行明确拒绝测试，不能以拒绝测试替代正向性能证据。

**有界内容探测的文件类型门禁**：`readFirstEntryId`、twin 4 KiB header probe 以及外部 parent 探测必须先 stat 并确认目标为普通文件，再进行任何 content open/read；FIFO、设备、目录等视为不可用，不能调用阻塞 `openSync`。fork-only FIFO 无写端 fixture 对 parent 与 twin 分别断言无 content open 且 picker 仍可取消。

**冲突 sidecar 先删后 rename 失败**：已成功删除目标 sidecar 本身是磁盘变化，立刻记录其路径并置 performed；随后第一次 rename 失败置 partial，按 sidecar 和物理路径失效相关缓存。原 JSONL 与目标 JSONL 不变，但仅存在旧 sidecar 的 archivedAt 无法恢复，下一次冷重建按可信 index、否则 modified/mtime 规则回退，必须向用户报告部分失败，不得当成 no-op。fixture 保存 only-sidecar archivedAt，注入第一次 rename 失败，断言 log、缓存、两文件内容与回退日期。

**目录能力 D 独立于 M/J**：冷 catalog 必须有 D（打开目录 fd 后验证树归属并安全枚举），M（metadata fd 归属）和 J（JSONL fd 归属）可独立注入；metadata-only 正例为 D=true/M=true/J=false，能发现并显示安全现有 sidecar；D=false 时即使 M=true 也不得 readdir，明确提示不能枚举。逐组测试实际枚举/读取。

**混合树硬链接续写**：判断多链接时按 inode 跨 live/archive 两树，不以 archive sidecar 的数量为准。archive/A/x 与 live/B/y 同 inode，另有 headerless live/A/x tail 时即使只有一份 archive sidecar 也进入硬链接 guard：撤销失败则不 append、不删 fragment，两文件不变；撤销成功则追加并按保存的 archivedAt 刷新 sidecar，log 如实记录。

**picker 生命周期与嵌套结果测试分离**：Enter 在 resume 前已关闭 custom picker，关闭时必须解绑，不能令已关闭 picker 接收结果。3.5 真实 resume→shutdown fixture 只验证内外 scope 和通知唯一性；4.4 使用独立仍挂载的生产订阅者/第二个真实 picker（同进程独立实例）触发原语通知并断言失效一次，不依赖已关闭 picker。若宿主不允许两个同进程 picker，则直接验证实际可挂载的共享 mutation consumer，不伪造关闭后仍订阅。

**嵌套 shutdown 作用域隔离**：resume 外层持有显式 operation context；switchSession 触发的 session_shutdown 使用独立 context，不共享可变全局栈或抢先 drain 外层。内层只 drain 一次并发送独立 result，外层 finally 再 drain 一次发送自己的 result；每个 result 带 operation ID，通知与失效 consumer 各对每个 ID 消费一次。fixture resume 已触碰一条路径，switch 中真实 shutdown 归档或报续写冲突，断言两 result 的 touched/conflicts 各自正确且每个 consumer 对每个 result 恰好一次。

**删除结果角色通道**：mutationResult 增加 `successfulSessions: {canonicalPath,dev,ino}[]`，由 primitive 用删除前分类快照和每个成功动作填充，包含 trash 部分成功；与 touched/companions 分离。deleteSession 通知及 A14 comparator 共用同一份已 drain result，无需重复 discovery，不改变上游 DeleteResult 形状；fixture x.jsonl.jsonl 与 companion x.jsonl 断言两路径删除但该集合只一项、通知为 1。

**resume SDK 路径交接与可观测写入**：预检/撤销后将已验证的 canonical realpath 而非 mutable alias 传入 switchSession，并在 await 完成前保持来源身份记录；gated before-switch hook 内重指 alias 到 B 时，SDK 只会打开 A 的 canonical 路径，断言 B 未打开未改写且不切到 B。路径式 SDK 无法把 fd 固定身份传入：若攻击者在 SDK await 内替换 canonical 路径本身，该竞态不能被 fork 保证消除，明确记录为单进程外部文件系统竞态，不声称无漏洞；不涉及跨实例占用的承诺。SDK open 可能写入换行/迁移，即使后续 cwd prompt 被取消；resume context 在调用 SDK 前记录意图、SDK 成功后或捕获不确定失败使用真实 touched/uncertain 广播（包括 cancelled），可证明字节改变则记录 inode。fixture live 无尾换行、无 sidecar、cwd 提示拒绝，验证补换行被记录及缓存失效。

**直接 rename 原语不得绕过 guard**：`renameSessionFile()` 作为公开可直接调用入口也必须在 SDK open 前调用同一 inode sidecar guard；若 command 已有 operation context 则复用，不自行 drain；直接调用则自建 context 并恰好 drain 一次。注入关联 sidecar 撤销失败的直接调用 fixture，断言 SDK open 未调用、JSONL 不变。

**pending key 明确交接**：shutdown handler 读取 pending 时捕获 SDK session ID 作为 authoritative key，传入内部 archive operation；根 fragment 真正完成后只清除这一 key，不以 filename 派生 ID 替代。直接 archive 未传 pending key 时不擅自清除其他 key。fixture 文件名不编码 SDK ID，同时 basename 是另一 pending key，真实 shutdown 失败后重试成功，消费 key 删除、无关 key 保留。

**目录检查的竞态边界**：具体 gate 在安全目录 fd 验证归属之前重定向词法链接，验证实际 excluded 根零 readdir；另一 fixture 在固定 fd 后、最终 readdir 前移动目录，最后一次 fd-path 校验发现迁移则拒绝。外部并发恰在最后校验与单次内核 readdir 之间移动目录无法由此机制原子阻止；记录此单次 syscall 竞态为限制，不声称已提供文件系统锁。

**pending 仅在根 continuation 真正完成后清理**：root 为 merged-partial、merged-no-bytes、歧义/撕裂拒绝且 fragment 尚在时不得加入 completed moves、不得 clearPending；记录 partial/conflict 通知。真实注册的 shutdown handler 连续两次尝试，中间不重新 arm pending：第一次失败保留 pending 和 fragment，故障解除后第二次成功消费 fragment 后才清 pending。

**resume 单次 mutation 作用域**：commands 的 resume 外层在任何 restore、inode sidecar guard 或 SDK switch 前 beginMutation；guard、restore、SDK 调用共用该作用域不自行 drain；resume finally 唯一 endMutation，将相同 result 发送给通知与缓存 consumer。guard 拒绝前若已删除部分 sidecar，记录 touched/performed/partial；SDK 抛错或取消在已有撤销后也保留 result 并广播，不丢失已发生修改。直接 primitive 没外层作用域时自建独立作用域。真实 picker fixture 两 sidecar 首删成功第二删失败，assert 不 restore/switch、JSONL 字节不变、仅一个 result 包含删除路径且 performed/partial 为真。

**区分 metadata 与 JSONL fd 归属能力**：能力分别为 M（能在首读前对 metadata fd 验证 archive 内归属）和 J（能对 JSONL fd 做相应验证）。M=true/J=false 时可安全读取现有 sidecar 以显示，不能 probe/扫描 JSONL；M=false 时不得读取 sidecar 或 index，冷 catalog 没有安全数据则不显示该 archive 行并告知能力不足。Linux 常见实现共享同一 `/proc/self/fd` 机制，测试允许注入独立 capability 以覆盖两种组合。

**index 迁移使用已认证 fd**：fork-only metadata reader 从通过 M 验证的同一个 fd 读取并解析 index，不调用 `state.ts:readIndex()` 的裸 `readFileSync(path)`；保留 state.ts 原函数给其他上游调用，fork 迁移路径不使用它，避免新增 state.ts 接缝。

**metadata 打开必须绑定被验证对象**：sidecar/index 先安全解析物理路径并记录 dev/ino，使用非阻塞 nofollow 打开后在首字节前 fstat、验证 fd 实际路径在 archive 根内且身份匹配；必要时逐块检查 fd 归属。缺乏该安全绑定能力的宿主不读取 metadata，提示并降级，不得调用普通 path open。gated production catalog fixture 在检查与 open 之间分别把 metadata 文件换成 live JSONL 的链接、把祖先重定向到 live，断言排除目标零内容读取、行按能力与自愈规则降级。

**物理 twin 候选**：删除/恢复及其计划共享 resolver，先解析并验证选中行物理源身份，再以物理 slug 映射另一棵树候选并严格比较有效 raw ID；不使用 alias 词法 slug 生成唯一候选。2.6c fixture live alias→real、两棵 real/x ID 相同，确认显示 2 个会话文件且执行删除两者，其他文件不动。

**metadata 读取边界**：打开 sidecar 与 legacy index 前必须 `lstat` 并验证是归档根内的普通文件，禁止文件符号链接及解析到归档根外的祖先；缺失/不安全视为无可用元数据，不读取链接目标。sidecar 不安全时可按正常稳定扫描自愈，原子替换归档内链接本身而不写穿目标；index 不安全则跳过迁移。测试对指向 live JSONL 的 sidecar 与 index 分别在生产 catalog 层跟踪实际 open/read 目标，断言目标零内容读取且归档行正确自愈。

**非有限数 ID**：JSON 数字字面量 `1e400` 经 JS 解析为 Infinity，SDK 可列出但无法经 JSON sidecar 数字无损编码；fork 有意拒绝非有限 ID（不出行、不写 sidecar、不无限自愈），与对象/数组同列为 A4/A11 明示兼容边界。fixture 必须用字面 JSON，不用 JSON.stringify；比对 SDK 原始 Infinity 与 fork 冷/暖拒绝。有限数含 -0 仍按无损编码支持。

**组合验证及 Date 水合**：`idPresent:false` 仅允许 `id:null`，`true` 允许 null/string/number/boolean；`{idPresent:false,id:7}` 即使 fingerprint 匹配仍无效并重建。sidecar `modified:null` 水合为 `new Date(NaN)` 而非字面 null，以维持 picker 的 `.getTime()` 调用及 SDK 冷结果；sort/render 不得抛错。

**原始 ID 可往返缺失与显式 null**：sidecar v1 增加必需 boolean `idPresent`；header 自有属性 `id` 缺失时存 `{idPresent:false,id:null}` 并水合为 `undefined`，显式 `id:null` 时存 `{idPresent:true,id:null}` 并水合为 `null`，字符串与数值保留原值且 `idPresent:true`。缺此标志的旧 sidecar 无效并按正常迁移重建。A4 逐值比对原始层，包括缺失与显式 null；picker 派生字符串不作为 oracle。

**header `id` 必须保留两份身份，不能只归一成一个字符串**：Pi 1.4.0 的 `buildSessionInfo()` 会把非字符串 header `id`（例如 `id: 7`）原样放进 `SessionInfo.id`。而 `7` 与 `"7"` 在 JS 里不等，上游用 `Set` 去重时会把它们当成两个不同会话。若 fork 一律 `String()` 归一，一个 live `id: 7` 与归档 `id: "7"` 会被误判成同一身份，孪生/后代判定可能删掉另一个会话。因此：

- **`rawId`**：与上游完全一致的原值（`string | number | boolean | null`）。**去重、孪生、后代匹配、删除/恢复/重命名的作用对象**只用它，严格相等比较；
- **`idText`**：`rawId == null ? null : String(rawId)`。**只用于搜索文本**；旧 index 迁移要求 rawId 为字符串且与 index id 严格相等。

sidecar 的 `id` 因此存**原值**（`string | number | boolean | null`，JSON 天然支持），冷热路径都能还原 `7` 与 `"7"` 的区别。

这一归一必须**同源**用在所有地方——picker 记录（`record.id` 一律字符串）、直接扫描、sidecar 重建、sidecar 命中、旧 index 迁移匹配。否则只透传 `7` 会让未改动的 `search.ts` 在词/短语搜索时对数字调用字符串方法而抛错。**sidecar 的 `id` 存原值**（`string | number | boolean | null`，`id: 7` 存 `7`），因此热加载还原后冷热一致、不需要读 JSONL 反推类型。夹具：`id: 7` 的会话在 Title 模式下可搜索（搜索用 `record.id = "7"`）、冷加载与有效 sidecar 热加载产生同一个 `rawId = 7`、且绝不匹配 id 为 `"7"` 的旧 index 条目（跨类型不等）。

**有效性判定**（全部满足才算有效，否则只重建该会话）：`version === 1`；必需字段存在且类型正确、`messageCount` 为 ≥0 整数；可选字段若存在必须是 string 或 null（`name`/`parentSessionPath`）；**`id` 为 string、number、boolean 或 null，`firstMessage` 为 string 或 null**（`null` 分别表示 header 无 id、无用户消息）且 `firstMessage` 长度 ≤4096；\*\*`created` 与 `modified` 都允许为 `null`；非 `null` 时 `Date.parse` 必须有限。

`archivedAt` 必须是非 `null` 且 `Date.parse` 有限的 ISO 字符串\*\*（它由归档时间/旧 index/`modified ?? mtime` 三条路径产生，永远是有效 ISO）；`jsonl.size/mtimeMs` 为有限数且与当前 `statSync()` 完全相等。

解析成功但字段非法与 JSON 解析失败同等对待——否则一个 `name: 42` 的 sidecar 会在 `paths.cleanName()` 的 `.replace()` 处抛错。

**`firstEntryId` 必须是必需字段**：如果允许缺失，就无法在不读 JSONL 的前提下判定父会话的 `firstEntryId`，“有效 sidecar ⇒ 零首条 entry 读取”的承诺就不成立。缺失即无效，触发重建。

**扫描期间文件在变**：lite 扫描前后各 `stat` 一次。

- 两次一致 → 用该 fingerprint 写 sidecar；
- 不一致 → 重试一次；
- 仍不一致 → **本次列表照常返回扫描结果（行可见），但不写 sidecar**。绝不把没被稳定扫描过的字节对应的 fingerprint 落盘——否则会把错误元数据长期认证为有效。下次列表重新尝试。

**写入失败**：sidecar 是缓存，写入失败 MUST NOT 让列表或移动失败，也不在列表期间通知；下次按"缺失"重建。原子写入用 `src/fork/atomic-write.ts`（临时名 `${file}.${pid}-${seq}.tmp`）。

**孤儿 sidecar**：列出归档目录时，没有同名 JSONL 的 `.meta.json` 直接忽略（不成为行、不报错）。 **不稳定的扫描分两种**：`stat` 前后 `size`/`mtimeMs` 不一致时**重试一次完整扫描**（因此任何路径上的扫描预算都是**最多两次**，暖重试也不例外）；重试后前后一致则**正常写 sidecar**，重试后仍不一致（两次连续不稳定）才**不写 sidecar**、该行仍可见。spec 的“持续不稳定不写 sidecar”指的就是后者。

**两类异常行跟随 SDK 语义**：语法错误的 JSON 行**跳过**并继续；一行是合法 JSON、`type: "message"` 却缺少 `message` 字段时，SDK 的 `buildSessionInfo()` 抛错并**丢弃整个会话**。lite 扫描 MUST 一致——这类文件**不产生行、不写 sidecar**。（`test/archive.test.ts` 的尾合并与冲突夹具里就有这种条目。）

**`archivedAt` 只能来自“指纹仍匹配”的 sidecar**：一个可读但指纹已过期的 sidecar（例如重命名时 JSONL 已追加、sidecar 重写失败留下的那个）**不得**提供 `archivedAt`——否则它就与“被别处编辑过的陈旧 sidecar”无法区分。这条规则让重命名写失败后的行为完全确定：重建时依次退回可信旧 `index.json` → `modified`。

**没写成功的 sidecar 要能被重试**：扫描不稳定或写入失败时，该行仍然返回，但缓存条目上记下 `pendingWrites: string[]`。`ensure()` 命中一个已缓存的键时，先对 `pendingWrites` 里的路径重试：**对每个待写文件重新流式扫描（预算与一般不稳定规则一致：**最多两次**，第二次仅在第一次前后指纹不一致时发生；第二次稳定则写出并出队，仍不稳定则留在队列里，且整个过程不重新枚举目录）**并写 sidecar，成功则移出列表。

这是“已缓存目录不重扫”的**唯一按文件例外**，写进 spec：重试只允许发生在 `pendingWrites` 列出的路径上，不做目录枚举、不扫其它文件。因此“切走再切回”和“重新打开 picker”都会重试，未落盘的行不会因为目录已缓存而永久卡住。

### 5. 归档视图的去重：真实 header 探测

原实现靠"先列活跃再列归档 + 按 id 去重"实现活跃优先。`archived` 筛选下不加载活跃树，改为对每条归档记录探测一次 twin，**同时要求 header 的 `id` 与该归档记录相同**：

- twin 存在、首行是真正的 session header（`type === "session"`）、**两侧 `rawId` 均为真值且严格相等** → 同一个会话的活跃副本，**跳过归档行**（数值 `7` 与 `7` 同样成立；两条 id 同时缺失、同为空串或均为数值 `0` 时**不跳过**，与上游只按真值 id 去重一致；`7` 与 `"7"` 不相等 → 两个会话，都保留）；
- twin 存在但**不是 header**（归档后 pi 继续追加的无头尾巴）→ 保留归档行；
- twin 存在但 header 的 `id` **不同** → 不同会话，保留归档行（上游 `toRecords()` 也会保留）；
- twin 存在但**首 4KB 内没有完整首行**（header 超长或被截断）→ **无法确认，保留归档行**。宁可多显示一行，也不在预算内“猜”着隐藏唯一可见的副本；
- twin 不存在 → 保留归档行。

**不能用 `paths.readHeader()` 的真值判断**：它对任何可解析 JSON 对象都返回 `{}`，无头文件的第一行是一条消息，同样返回真值，会把唯一的可见副本隐藏掉。新增 fork-only `hasSessionHeader(file)`：读前 4KB，解析首行并要求 `type === "session"`，同时返回 `id` 供上面比较。**若没有换行但读到真实 EOF 且首行完整合法 JSON，则照常解析；只在 4KB 已满且尚未到 EOF 时返回 `"unknown"` 而不是 `false`** ——否则一个长度超过 4KB 的合法 header 会被误判成“无头尾巴”。

**兼容边界**：`archived` 视图的预期结果由上述四条独立定义，**不以"与上游默认路径相同"作为门禁**。已知收窄：上游还按 `id` 跨路径去重（会话改名后活跃副本换了文件名）；`archived` 单树视图无法廉价发现，该去重只在 `all` 视图保留原逻辑。写进 `FORK.md`。

### 6. 旧 `index.json` 严格只读

`archive.ts`/`delete.ts` 不再调用 `readIndex()`/`writeIndex()`，**`index.json` 全程不被写入**；`state.ts` 保留这两个函数给其他上游调用；sidecar 迁移只用认证 fd reader，绝不调用裸路径 readIndex。新归档只写 sidecar，不同会话的并发归档因此不再互相覆盖。

**旧条目的可信条件**（两者同时成立才采用 `archivedAt`）：

1. 条目的 `id` 存在且等于会话 `id`（无 `id` 的旧条目一律忽略）；
2. `archivedAt` **不早于** 当前 JSONL 的 `mtime`。

第 2 条是为了区分“真正的旧归档”与“同一路径被重新归档但新 sidecar 写失败”：真正的归档发生在最后一次写入之后（`archivedAt >= mtime`），而重新归档的文件在恢复后又有过写入，其 `mtime` 晚于旧 `archivedAt`。这样无需向 `index.json` 写入任何东西就能避免继承旧归档时间。

**已知接受的例外（仅在 sidecar 写入失败时适用）**：归档 → 恢复 → **无任何新写入** → 再次归档，若新 sidecar 写入**失败**，`mtime` 未变使旧条目仍可信，于是重建时沿用旧归档时间（与真实值相差一次往返）。写入成功时永远使用本次归档时间。写进 `FORK.md`，并在 3.4 里用夹具固定两种结果。

### 7. sidecar 生命周期：成功、过期与 I/O 失败分别定义

**总原则**：JSONL 的移动/删除是事实来源，先执行；sidecar 维护随后进行，且**永不改变操作的上报结果**。

**文件身份按物理路径判定，且由同一个 helper 统一提供**：新增 fork-only `src/fork/file-identity.ts` 的 `sameFile(a, b)`——两侧现存普通文件时以 stat 的 dev/ino 为权威（硬链接即同一文件）；任一侧不存在（如 shutdown 待写目标）才回退经安全祖先校验的词法 `resolve()`；A14 数量仍以规范 pathname 区分不同硬链接。

它 MUST 被**命令层与三个原语同时**使用，而不是只改原语：

- **判定顺序在 `toggleArchive()` 里是硬约束**：先判“选中的路径本身是不是符号链接”，再判“是不是当前会话”。
  1. 选中的是**以符号链接形式存在的 `.jsonl`** → 直接 `refused: "invalid-destination"`，**不写 pending**，不进入延迟归档分支。文件链接即使指向当前会话也一样拒绝——它不是可变会话。
  2. 否则用 `sameFile` 判“是不是当前会话”。经**目录**别名选中 `sessions/alias/x.jsonl`（`alias` 是目录链接、`x.jsonl` 是真文件）时正确进入延迟归档分支。

  这两条在确认（`planFor`）和执行（原语 + `toggleArchive`）里 MUST 用同一顺序，否则会出现“确认说会延迟归档、执行却拒绝”的分歧。

- `commands.ts:toggleArchive()` 目前用词法 `resolve()` 判断“选中的是不是当前会话”。经别名选中 `sessions/alias/x.jsonl` 时它会走 `archiveSessionFile()` 而不是 `deferArchive()`；只改原语的结果是“拒绝移动”，而不是“按当前会话延迟归档”。因此这里必须用 `sameFile`，让**目录**别名正确进入延迟归档分支。
- `archive.ts`/`delete.ts` 的 `protectedKeys()`、移动目标计算与 `commands.ts:resolveResumeTarget()` 同样用 `sameFile`。
- **重命名必须先重查物理源树归属**：`renameSession()` 只判"最终 `.jsonl` 分量是不是符号链接"和"是不是当前会话"是不够的。pick 期间磁盘可变：一条经 `sessions/alias → sessions/real` 载入的活跃行，在 `alias` 被改指到 `sessions-archive/B` 之后仍然可选，而选中的 `.jsonl` 本身是**普通文件**——`renameSessionFile()` 就会直接写进那个无关的归档文件，同时缓存里的行还说它是活跃的、也不会有 sidecar 重建。因此重命名在**两条写路径之前** MUST 用与归档/恢复/删除同一个 `twinInTree()`/`sameFile()` 判据重查物理归属，不满足即拒绝。picker 回归：alias 重定向后选择该行，断言目标文件与其 sidecar 都未被改动。
- **重命名也要守同一条规则**：`commands.ts:renameSession()` 现在用词法路径判“是否当前会话”，否则调 `renameSessionFile()`——后者面对符号链接 `.jsonl` 会写穿到指向对象，而经**目录**别名选中当前会话时又会绕过 `pi.setSessionName()`。因此：`.jsonl` 是符号链接 → 拒绝；否则用 `sameFile` 判当前会话，命中则走 `pi.setSessionName()`。
- **受保护伴生文件的拒绝适用于所有会搬动/删除它的操作**：不只是删除——归档与恢复同样会 `moveCompanions()`。`delete`、`archive`、`restore` 三条路径 MUST 用同一 `protect` 判据，命中即拒绝（`refused: "protected"`）且不移动任何文件；对应的确认计划与执行结果用同一规则。

否则选中 `sessions/alias/x.jsonl` 时，正在写 `sessions/real/x.jsonl` 的实例不会被保护。

**树归属规则对“显示”和“变更”是同一套**：任何 twin 解析——包括确认计划、移动目标、删除目标与 `resolveResumeTarget()`——MUST 校验解析后的物理路径落在**对应树根之内**（`sessions/` 或 `sessions-archive/`）。不满足则视为“没有孪生”：不参与去重、不参与移动/删除、也不作为恢复目标。否则 `sessions/A` → `sessions-archive/B` 会让“删除归档的 `A/x.jsonl`”顺带删掉无关的 `B/x.jsonl`，或让恢复把 `A/x.jsonl` 搬进归档的 `B` 却报告成活跃路径。`twinPaths()` 本身保持上游字节不动，归属校验放在 fork 的 `twinInTree(path, tree)` 里，由上述调用点使用。

**归档目标 slug 必须是真实目录**：归档枚举只接受真实 slug 目录（不跟随符号链接）。为了让“操作结果”与“列表可见性”一致，`twinInTree()` 对归档目标额外要求目标 slug 目录是**真实目录**；若 `sessions-archive/A` 是指向同树 `B` 的符号链接，把 `sessions/A/x.jsonl` 归档到 `A/` 就**拒绝移动**（根会话抛出、派生跳过），而不是写进一个列表根本不会枚举的目录。

- **源路径也必须过树归属校验**：`archiveSessionFile()` 现在只做词法 `underRoot()`。若 `sessions/A` 是指向 `sessions-archive/B` 的目录链接，直接调用（例如 `session_shutdown` 那条路径）会把真正的 `sessions-archive/B/x.jsonl` 搬到完全合法的 `sessions-archive/A/` 目标上。因此三个原语 MUST 在**任何改动之前**校验源路径 `realpath` 落在期望的源树内，不满足即拒绝（`refused: "invalid-destination"`）；确认计划用同一规则。测试直接调用，断言源、目标与 sidecar 均未变化。
- **目标位置已存在的 `.jsonl` 不能是符号链接**：`archive.ts:moveSessionFile()` 面对已存在的目标会走续写/`.superseded-*` 分支，若那个目标是符号链接，续写会写穿到它的指向对象、改名则会搬走链接——两者都违反“符号链接只读”的规则。因此目标检查 MUST 在**清 sidecar 与冲突处理之前**进行：目标存在且是符号链接（含悬空链接）→ `refused: "invalid-destination"`，链接、其指向对象以及任何 sidecar 都保持原样。确认与执行 MUST 用同一检查。
  **目标位置复用不变量**：任何 JSONL 被移动到**归档树**的某个路径之前，该路径上残留的 sidecar MUST 先被清除。这条规则同时覆盖"目标已有同名文件"（冲突）与"恢复时删 sidecar 失败留下孤儿、后来同一路径又被归档"两种情况。**清除失败是唯一会让移动失败的 sidecar 故障**：不完成替换比拿到错元数据安全（根会话抛出、派生跳过）。其余 sidecar I/O 失败一律忽略。

活跃树不拥有 sidecar：恢复只把 JSONL 移入活跃目录，之后清理归档源旁的 sidecar；活跃目录里即使有残留 `.meta.json` 也不会被读取（归档列表只读 `archiveRoot` 下的 sidecar），归档状态只由目录位置决定。旧 `index.json` 的陈旧条目由 Decision 6 的 id + 时间条件排除，不需要写入。

| 操作               | 顺序                                                                                       | sidecar I/O 失败时                               |
| ------------------ | ------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| 归档               | 清除目标路径残留 sidecar（无则跳过）→ 移动 JSONL → 写新 sidecar                            | 仅"清除"失败会中止；其余忽略，下次重建           |
| 恢复               | 移动 JSONL → `stripLegacyTag()` → 删除 sidecar                                             | 忽略；孤儿被忽略，且下次归档到同一路径前会被清除 |
| 删除               | 删除 JSONL 集合 → 删除对应 sidecar                                                         | 忽略；孤儿被忽略                                 |
| 重命名             | 保存 archivedAt → 删除旧 sidecar（失败则拒绝）→ 追加 `session_info` → **原子重写 sidecar** | 重写失败旧 sidecar 不存在，下次列表重建          |
| 冲突（目标已存在） | 清除目标 sidecar → 改名旧 JSONL 为 `.superseded-*` → 移动新 JSONL → 写新 sidecar           | 清除失败则不继续                                 |

冲突路径是唯一有"同名 basename 被复用"风险的：旧 JSONL 被改名让位，新 JSONL 占据原名，若旧 sidecar 留在原名处且新旧文件 size/mtime 恰好相同，就会被当成新文件的元数据。"目标位置复用不变量"直接消除它：清除是旧 JSONL 改名的前置条件，清除成功后即使"写新 sidecar"失败也安全——那是缺失，会重建。

**同步性**：`archiveSessionFile()`/`restoreSessionFile()`/`deleteSessionFile()` 都是同步函数，sidecar 维护也同步完成，因此 `session_shutdown` 调用返回时状态已settled。

**sidecar 维护必须早于 `clearPending()`**：这两个上游函数在移动成功后无条件调 `clearPending()`，而 `state.ts` 的固定 `.tmp` 读-改-写可能抛错。顺序固定为：先完成本次操作的全部 sidecar 工作，再调 `clearPending()`；并在接缝处把 `clearPending()` 包进 try/catch（只吞 pending 写入错误，不影响已完成移动的上报）。这是本阶段不修全局状态的必要前提，登记进 `reapplyOnSync`。

**缓存失效分三档**：

1. **成功且有返回路径**：`catalog.forget(paths)` + 只失效受影响文件所在的 `(tree, slug)` 键（从路径推出 slug，归档会话的 twin 键一并失效）。这是 A3 要的精确粒度。
2. **部分应用或拿不到路径**：`moved: []` 只是其中一种。`archiveSessionFile()` 可以在根移动成功后把某个派生会话的旧目标改名成 `.superseded-*`、再在最后一步失败，然后带着**非空的 `moved`** 返回；`deleteSessionFile()` 也会同时返回 `deleted` 与 `failed`。因此不能只看返回值。

   新增 fork-only `src/fork/mutation-log.ts`：`beginMutation()` / `recordTouched(path)` / `endMutation() → { touched, performed, partial }`。**记录点不限于 rename**：删除走 trash/remove、会话重命名是往 JSONL 追加 `session_info`，两者都可能一次 rename 都没有。因此三个原语必须在**每一个真正改动磁盘的动作处**记录路径——移动、改名成 `.superseded-*`、trash/`remove` 的目标、追加 `session_info` 的 JSONL（含伴生文件）。`performed` 表示这次调用确实动了磁盘（哪怕一个文件）；什么都没做的 no-op 记 `performed: false`。

   **无头续写分支必须能区分"不是续写"与"续写了但收尾失败"，但不能改导出契约**：真实接缝是 `moveSessionFile()` 调用**已导出**的 `appendIfContinuation()`（`test/archive-primitives.test.ts:51–66` 严格断言它返回 `true`/`false`，A12/A13 也不授权改这个测试）。因此保留导出的布尔函数作为薄包装，新增 **fork-only 内部** `appendIfContinuationDetailed(): "not-continuation" | "merged" | "merged-partial"`，由 `moveSessionFile()` 使用：

   ```ts
   try {
     merged = appendIfContinuation(source, target);
   } catch {
     merged = false;
   }
   if (!merged) {
     renameSync(target, `${target}.superseded-…`);
   }
   renameSync(source, target);
   ```

   若追加成功而 `unlinkSync(fragment)` 抛错，现在的 `catch` 会吞成 `merged = false`，于是**把刚变有效的归档改名 `.superseded-*`、再把无头片段搬进正式槽位**——有效会话从列表消失，`recordTouched()` 再多也救不回来。改法：`moveSessionFile()` 改调 detailed 版，三分支为
   - `merged` → 返回 `target`；
   - `merged-partial`（**已写入字节但收尾失败**）→ **MUST NOT** 改名归档、**MUST NOT** 搬片段，`markPartial()` 后向上报告部分失败；
   - `merged-no-bytes`（**识别为续写后，本次既未写入字节也未删除片段，包括追加前失败或已有全部 entry 且 unlink 再次失败**）→ 同样 **MUST NOT** supersede、**MUST NOT** 搬片段；`partial: true` 但 **`performed: false`**（没有字节变化）；
   - `not-continuation` → 维持现有 supersede 分支。

   因此内部结果是**四态**（`appendIfContinuationDetailed(): "not-continuation" | "merged" | "merged-partial" | "merged-no-bytes"`），因为它要同时回答两个独立问题：**"这是不是续写"**（决定能否 supersede）与**"有没有写进字节"**（决定 `performed`）。两个问题不能用同一个值表达。导出布尔包装按"是否识别为续写"返回：`not-continuation` → `false`，其余三态 → `true`，公共签名与既有测试都不变。

   导出的 `appendIfContinuation()` 保持 `(source, target) => boolean` 且对 `merged-partial` 返回 `true`（追加确实发生了），因此既有测试不变。夹具断言：追加成功但 unlink 失败后正式归档仍可列出且含新条目、未被改名、片段未被搬入、结果为部分失败——只断言"陈旧正文不命中"不够，那行也可能因整行消失而不命中。

   **重试必须先修终止符，再删片段**：`loadEntriesFromFile()` 在成功解析最后一个 JSON 对象后会**补一个换行**（`session-manager.js:351–367`），所以"重试 → 改名 → 检查名称与计数"这条链即使在重试漏修终止符时也能通过。断言 MUST 落在**重试刚结束、任何 SDK reopen 与 rename 之前**：归档文件以 `\n` 结尾、片段已删除。

   **重试必须处理未终止的记录**：若 `appendFileSync` 写完了最后一个 JSON 对象却在写结尾换行前抛错，归档文件就**不以 `\n` 结尾**。重试时若发现 entry id 都已存在就直接删片段，归档会停在半行；Pi 1.4.0 随后的 `appendSessionInfo()` 会直接在 EOF 拼接，两个 JSON 对象连成一行、两条都读不出来。因此"全部 id 已存在"的分支 MUST **先确保归档文件以 `\n` 结尾（缺则补一个）**，再 `unlinkSync(fragment)`。夹具：注入"写完整对象、未写换行即抛错"，重试后改名一次，断言每个尾条目恰好一份、新名称正确、sidecar 计数正确。

   **"不是续写"必须在尝试追加之前判定**：判别式的 `not-continuation` 只能来自链检查本身。`appendFileSync` 在写入任何字节之前就抛错时归 `merged-no-bytes`（`partial: true`、`performed: false`），写入过字节则归 `merged-partial`（`partial: true`、`performed: true`）——两者都 **MUST NOT** supersede、**MUST NOT** 搬片段。

   **重复 unlink 失败**：已存在全部 entry 且归档已有结尾换行时，若 unlink 再次失败，归 `merged-no-bytes`，`partial:true`、`performed:false`，不能 supersede 或移动片段，既有有效 sidecar 不动。连续失败两次后解除故障重试，片段删除且每条 entry 仍仅一次。

**重试必须幂等**：这个故障留存下来时，归档文件已含尾片段、live 片段仍在（同一批 entry id 也在），`index.ts:54–60` 的 deferred 请求也可能还挂着。下一次调用时 `archive.ts:77–87` 的链检查仍会接受该片段并**再追加一遍**，产生重复 entry。因此 `appendIfContinuationDetailed()` MUST 按 **entry id** 去重：只追加归档文件里尚不存在的条目；若全部已存在，则**先确保归档文件以 `\n` 结尾（缺则补一个）**，再 `unlinkSync(fragment)`，返回 `merged`。夹具 MUST 在解除 unlink 故障后重试一次，断言每个尾条目恰好出现一次、片段被删除、sidecar 的 `messageCount` 反映最终条数。

**`rename.ts` 的 `SessionManager.open()` 可能先截断文件**：`src/rename.ts` 先 `SessionManager.open(file)` 再追加 `session_info`；Pi 1.4.0 的 `open()` 在重写 legacy JSONL 时以 `"w"` 打开。因此既不能"`open()` 成功就记 touch"（新格式文件可能一个字节都没变），也不能"`open()` 失败就不记"（可能已被截断）。判据用 `stat` 差异，规则如下：

**目标 slug 目录的创建也是变更**：现有 `moveSessionFile()` 先 `mkdirSync(dirname(target))` 再 `renameSync()`。若目录创建成功而第一次改名抛错，磁盘上的 slug 集合已经变了，却没有任何成功改名可记。因此 `mkdirSync` 之前先判该目录是否存在，**不存在则创建后立刻 `recordTouched(slugDir)`**（从而 `performed: true`），让 Decision 2 的成员表规则有可靠的生产者。

**rename 故障注入位置**：SDK 首次 header read 发生在 `SessionManager.open()` 内；在其中抛错即使尺寸时间不变也不能证明没写，记 performed:false、mutationUncertain:true 并清三层。唯一保留缓存的 no-write 对照必须在 fork 预检处失败且尚未调用 SDK，也没有预删 sidecar。

**确认当前会话上下文**：`planSubtree(recordPath, kind, protect, currentSessionPath)` 明确接收当前会话文件；先校验已发布身份与文件链接，再用 sameFile 与 currentSessionPath 判断。archive 的真实当前文件返回 deferred；只是 protect 包含该路径但不是当前文件则 refused:protected。两 fixture 的 path/kind/protect 相同仅 currentSessionPath 不同；计划与实际执行均断言。

**非普通 parent 的 oracle 例外**：SDK 对存在的目录 parent 可返回 fork（双方 firstEntryId undefined），fork 为防阻塞不打开非普通文件、视 parent 不可用返回 subagent。该 fixture 明示排除 A2/A11 upstream parity，单独断言 fork subagent 与零 content open；普通 parent parity 不变。

**三层失效决策表（统一优先级）**：mutationUncertain=true 无论 performed 值均按物理身份失效目录、lite、Full 并 bump epoch；否则 performed=false 三层保留且 epoch 不变；否则目录独变按目录例外，文件 partial 则保守失效，成功则精确失效。仅明确发生在 SDK 调用之前且没有副作用的失败才算可证明 no-write；进入 SDK 后抛错即 uncertain，不能以注入“没写”推断 no-op。阶段 2 验证 directory/lite，4.4 在 Full 接线后验证正文和 epoch。

**rename 写入证据与不确定失败**：size/mtime 不足以检测 SDK 同指纹重写。操作前仅 `noteWriteIntent`；预检阶段拒绝或在进入 SDK 前明确失败且没有 sidecar 等变化，保持 `performed:false`。一旦调用可能写盘的 `SessionManager.open()` 或 `pi.setSessionName()` 后抛错，无法证明没有写入时记 `partial:true` 和 `mutationUncertain:true`，即使 size/mtime 不变也按物理身份保守失效三层缓存；不能把它当真 no-op。调用成功后追加成功一律 touched；能证明仅在本地预检失败、未调用 SDK 的对照则缓存保留。active fixture 注入同 inode/size/mtime 写入不同有效字节后 throw，真实命令重开后不得复用旧 lite/catalog/Full；独立预检失败对照不失效。此处不把 uncertain 伪称已确认的 performed。

**批量 trash 的部分成功必须能识别**：`DeleteOps.trash()` 可能只搬走输入的一部分并返回 `false`（`delete.ts:61–66, 130–146`）；若随后的 `remove()` 兜底再抛错，而日志只记录"成功的调用"，就会得到 `performed: false`，陈旧的目录行与 Full 命中被保留。因此 delete 原语在 `trash()` 返回 `false` 之后 MUST **逐个 `stat` 输入路径**判断哪些已经不在原位（即确实被搬走），对它们 `recordTouched()` 并 `markPartial()`。夹具：预热 picker → 让 `trash()` 只搬走一个 JSONL 并返回 `false` → 兜底 `remove()` 抛错，断言被搬走的路径已进日志、`performed` 与 `partial` 均为真、该行与 Full 命中都消失；另设"什么都没变"的对照，断言缓存不被失效。

**mutation log 只能被 drain 一次，且必须一次分发给两个消费者**：它同时是失效来源和拒绝原因来源。若 picker 的 `finally` 与命令包装各 drain 一次，先跑的会把结果拿走。规则：`beginMutation()` 由**实际执行命令的入口**开启——`toggleArchive()`、`deleteSession()`、`renameSession()`（`deleteAction()` 是 `PickerState` 的**规划**方法，不执行删除，不在其列），`endMutation()` 也只由它在 `finally` 里调用**一次**；返回的 `{ performed, partial, touched, refusal }` 同时交给**通知**与**失效**两个消费者。直接调用原语（`session_shutdown` 那条路径）自建作用域并自行失效，不经过命令包装。`refusal` 是结果对象的字段，2.0 的契约里必须包含它。

**拒绝原因不能靠改返回契约传递**：`archive.ts` 的归档/恢复返回 `string[]`，`delete.ts` 的 `DeleteResult.refused` 是布尔，且 `test/delete.test.ts` 对受保护根做**对象全等**断言（3.7 不授权改它）。因此：**执行侧**保持现有返回值不变，拒绝原因通过 fork-only 的 mutation log 侧信道给出（`endMutation().refusal?: "current" | "protected" | "live-exists" | "invalid-destination"`）；**计划侧**（`planFor`/`planSubtree`）才使用判别式结果，因为那是新 API。测试分层：既有上游测试只断言原返回值；fork 测试断言 log 里的 `refusal`；计划↔执行等价测试断言计划结果与 log 的 `refusal` 一致。

**`partial` 的产生点不限于"派生项失败"**：原语里**每一个**捕获异常并继续或返回的 `catch` 在继续之前 MUST 调 `markPartial()`，包括 (a) `archive.ts` 派生循环里失败的移动、(b) **根会话本身**的冲突分支（旧目标已改名成 `.superseded-*`、最终落位改名抛错，此时 `moved` 为空但 `touched` 非空）、(c) `delete.ts` 的 `failed` 分支。这样"`moved: []` 但磁盘已改"必然得到 `partial: true` + `touched` 非空，三档分流走保守失效，而不会因 `moved` 为空被误判成精确失效。测试 MUST 同时断言日志状态（`performed`/`partial`/`touched`）与实际失效结果。

命令层在 `finally` 里 drain 该日志，分三档：

- `performed: false` 且 `mutationUncertain:false` → **完全不失效**（否则同 range reload 会被无谓地清空正文表，与 A9 的复用要求冲突）；
- `performed: true && partial: false && touched 非空` → 精确失效 `touched` 与其中包含的物理路径；
- `partial: true` 或 `performed: true && touched 为空` → 通常按操作前物理身份保守失效两棵树；**只有新建 slug 目录被触碰且无任何文件变化**时例外，仅失效该树 rootMembership 与该新 slug，不失效活跃源 slug。

扩返回值签名会破坏上游 `archiveSessionFile(): string[]` 的契约与既有测试，所以用模块级日志而不是改签名。

- **与 catalog 无关的扫描缓存**：`session_shutdown` 会直接调 `archiveSessionFile()`，那时根本没有 catalog。因此 `lite-session-info` 导出一个模块级的 `forgetScanCache(paths)`，由 sidecar 写入路径自己调用（它本来就要 `fresh` 扫描），不依赖 picker 是否打开。

**"操作前取身份"与"失效缓存"是两件事**：原语在操作前需要拿到源/目标的物理身份（`realpath`），因为路径随后会消失；但这只是**读取**，MUST NOT 在此时清空 lite 扫描缓存。否则一次在第一次改名之前就失败的操作（`performed: false`）会连带丢掉未变化的活跃摘要，重开 picker 又得重扫一遍——违反"未变化的文件不重解析"。规则：**操作前只捕获身份**；**失效只在确认变化之后**（`performed: true`，或 `partial` 的保守分支）。夹具：预热一个活跃会话 → 归档进一个已存在的空目标 slug → 在第一次改名之前注入失败（磁盘未变）→ 冷重开断言该活跃摘要仍来自缓存、没有被重扫。

**两个 probe 口径必须分开**：`scan`（每次扫描尝试开始时发一次）用于"最多两次扫描"的计数；`readBlock`（每完成一个读取块发一次）用于中止证明。用 `scan` 做中止证明不行——一次扫描只发一个事件，即使 `open` 的流仍在继续 drain 也会"通过"；用 `readBlock` 做扫描次数计数也不行——一次扫描会有多个块。中止夹具必须是**多块**的：用受控的慢速/Gated 流，abort 之后断言该路径不再出现新的 `readStart`，已在途的最多一个 `readBlock` 可以完成但结果被丢弃，并且不发布行、不写 sidecar。

**冷重建必须可中断，且与同步变更维护分开**：`readLiteSessionInfo()` 接受 `signal`，在**每个读取块之间**检查一次（不是只在结束时），因此一个数百 MB 的冷重建在收到 abort 后会立刻停止读取。catalog 的 sidecar 重建只走这条可中断路径：中止时**不发布行、不写 sidecar**。而变更原语（归档/恢复/删除/关闭）里的 sidecar 维护保持**同步**——那是"移动完就必须写"的契约，不能用可中断路径替换，否则关闭时可能留下没有 sidecar 的新归档。

**缓存失效落在原语层，不在命令层**：三个原语在**开始前**（路径还在时）只取源与目标的 `realpath`（**不调用 `forgetScanCache`**）；**确认磁盘变化之后**才对源与目标（词法 + 物理）调用 `forgetScanCache`；**完成前**写 sidecar 时本来就强制一次 `fresh` 扫描，所以不依赖预清缓存。

**别名必须一起失效**：lite 扫描缓存与正文表都按路径作键，只按返回的词法路径失效会漏掉别名。因此记录保存 `SessionRecord.realPath`，`catalog` 与相关缓存层按**物理路径**匹配并丢弃所有别名条目。身份必须在操作开始前捕获——路径消失后再解析就晚了。命令层只负责 catalog 的目录键与正文表，不能是失效的唯一入口——否则 `/resume` 之外的恢复路径会把陈旧摘要带进下一次 catalog。不能只依赖“操作返回后失效目录缓存”——那时旧摘要已经被用来写新 sidecar 了。

**Full 打开与读取绑定身份**：禁止验证词法别名后再异步 open 该别名。获取并校验已发布的物理路径在所选树内后，打开该物理路径并在读第一字节前 `fstat` 验证为普通文件且 dev/ino 与发布记录一致；身份不符立即关闭 fd 且不读。随后的块读取只使用该 fd；打开过程中被替换时 fstat 拒绝。gated fixture 在验证后、open 前将 alias 改指跨树目标，断言对被排除目标零 content read，即使存在延迟发布检查也不能替代此 I/O 断言。

**无变化优先级统一**：`performed:false` 且 `mutationUncertain:false` 无论 partial 是否为真，目录、lite、Full cache 均不失效且不 bump epoch；`performed:true` 才应用精确或 partial 保守失效，新增 slug、删除 sidecar 均算变化。零字节续写失败和重复 unlink 失败须通过生产路径分别断言三个缓存均保留；sidecar 删除和 slug 创建则均失效。

**仅 unlink 的成功重试**：归档已包含相同完整 entries 且末尾有换行、重试只成功删除 live 片段时返回 `merged`，记录 fragment 为 touched、performed:true；target 没变，保留其有效 sidecar 字节及 sidecar-only archivedAt，不强制重写。若补换行或写入 target，才重新生成 sidecar。连续 unlink 失败后成功的 fixture 断言以上全部结果。

**Full 平台边界与独立目标**：支持 O_NONBLOCK/O_NOFOLLOW 语义的宿主必须完成正文命中及 FIFO 安全测试；不支持者显式提示拒绝 Full，不伪称可搜索。对于 cross-tree retarget，只禁止代表该别名请求的读取；目标若自己也是当前过滤范围内独立行，允许并要求其独立结果命中。

**所有稳定重试的认证先决条件**：cold 或 warm 的第二次扫描即使前后 fingerprint 稳定，也须同时满足尾部可认证方可写 sidecar、移出 pending。gated cold fixture：第一次扫描中变化，第二次稳定但 EOF 为非法未终止行，行可见、无有效 sidecar；修复后下一次扫描才写。

**在活跃 picker 中触发无头续写**：无头 fragment 自身不列出，归档行的 ctrl+a 走 restore，不能伪造它为 picker 行。用真实 picker 预热 archive 正文并证实 Full cache 包含目标；通过生产 `session_shutdown`/直接 `archiveSessionFile(fragment)` 路径触发合并，且将原语的真实 mutation result 通过生产 mutation 通知机制分发给当前 picker 的同一个 consumer（picker 注册订阅、关闭时解绑）。primitive 在无 picker 时仍可独立运行，日志只 drain 一次并把结果分发给订阅者。fixture 记录 appendIfContinuationDetailed 调用以证明真实分支执行，对零字节失败检查正文保留，对实际追加及部分失败检查对应失效/epoch。此跨调用通知只作用本进程，不实现跨实例。

**末尾未终止且无效 JSON 的持久化例外**：正常 scanner 可跳过畸形行以匹配 SDK 的可列出行为，但最后一个非空行若 EOF 未换行且 JSON 不完整/非法，标记 `uncertifiableTail`；保留可见摘要但不创建/刷新 sidecar，排入 pending。冷 catalog 打开、通用自愈和 `merged-partial` 都必须遵守此规则，不能因为文件此刻 size/mtime 稳定便认证。该规则不声称判断是谁写坏的；以字节形态决定是否可认证。直到人工修复后才可重建 sidecar。fixture 在故障后修复前冷开真实 catalog，行可见、无有效新 sidecar；修复后才认证。

**续写中途撕裂 JSON 行的保守恢复**：若 append 写完 m2、只写入 m3 的部分字节后抛错，不能仅按 entry ID 重试并删片段，也不能猜测残缺行是本次写入还是原先存在。`merged-partial` 记录 target 已变、保留 fragment，旧 sidecar 指纹失效且不得以含撕裂行的摘要认证为有效；后续重试遇到 archive 最后非空行不是完整合法 JSON 时，在任何追加、截断、unlink 或 supersede 之前显式拒绝并提示需要人工修复，双方字节保持不变。不得自动截断，因为无法证明该字节属于本次 append。fixture 经生产 archive 原语注入写完 m2 和部分 m3 后抛错，重试保留完整 tail（含 m2/m3），archive 完整前缀 m2 恰好一份，m3 未丢（仍在 tail），无有效误认证 sidecar；测试单独模拟用户修复撕裂行后再重试，验证 m2/m3 各恰好一份、仅安全合并成功后删除 tail，最终 sidecar fingerprint 和计数与文件匹配。

**续写跨文件重复 ID 的验证**：归档与 tail 各自 ID 唯一且非空时，对交集的每条 entry 比较 entry 的原始 UTF-8 JSON 行字节（仅去除末尾 CR/LF，不经 JSON.parse 舍入），任何字节差异保守视为冲突；包括空白或键序不同的语义等价 JSON 也是有意保守拒绝，只有全部相等才是已成功追加后的可验证重放，可跳过并继续 unlink；同 ID 但任一字段不同是冲突，首次 append 前拒绝、两文件与 sidecar 均不变，禁止 supersede。两 fixture：不同 m2 同 parent=m1 拒绝且无损；完全相同的 m2 在 append 成功 unlink 失败后重试只留一份并移除片段。

**已打开 fd 的实际树归属**：打开后首字节之前须从 fd 获取内核解析的实际路径（Linux `/proc/self/fd/<fd>` readlink，并解析受信任树根真实路径），确认 fd 仍在所请求树内，且 dev/ino 匹配；每块读取前再次检查 fd 路径归属，失败则关闭不读。宿主没有可用的 fd 物理路径验证机制时拒绝 Full，不降级。gated fixture 在原路径验证后、open 前把真实父目录移动到 archive 并把旧路径改为指向它的链接，即使 fd inode 不变也必须在第一字节前拒绝，归档内容读取计数为零。并发目录移动发生在单次内核 read 调用之后无法追溯撤销；门禁针对每次 read 前验证而非声称原子锁定外部文件系统。

**Full 防阻塞 open**：经树归属与记录身份校验后使用物理路径以 `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` 打开（平台不支持安全标志则拒绝并报告，不退化成阻塞 open），读取前 fd `fstat` 校验 regular 和 dev/ino；不匹配关闭零读取。gated fixture 在验证与 open 间将物理路径换为无写端 FIFO，生产 Full 有界结束、无 content read 与迟到结果，关闭 picker 不挂起。

**续写条目 ID 有歧义时不合并**：无 ID、空 ID、或片段/归档中存在重复 ID 时，不能按 ID 自动跳过并删唯一副本。检测到这些歧义时在首次 append 前保守拒绝操作并保留双方原样；不得 supersede、不得 unlink。已成功追加后重试同样先检查歧义并保留双方，报告失败供人工处理。fixture：archive 有无 ID 消息与 m1，tail 有不同的无 ID 消息 parent=m1，初次与重试均无消息丢失、双方不变。

**Full cache 命中身份**：正文 cache 条目保存实际读取时的 realpath/dev/ino 与 size/mtime；每次命中必须同时匹配条目身份、当前记录的发布身份和当前文件身份，而非只检查新记录。alias 重指同指纹新 inode 后，同范围兄弟重命名触发 republish，旧正文不得挂到新行；未改变兄弟仍命中缓存。

**直接扫描候选**：列出 slug 内 `.jsonl` 也必须在 open 内容之前 stat 为普通文件；FIFO 不打开、不列出。真实 catalog fixture 同 slug 放无写端 `stuck.jsonl` FIFO 和普通邻居，断言 FIFO 零 content open、请求有界完成并返回邻居。

**Full 扫描绑定发布时物理身份**：记录发布时捕获的 realpath 与 dev/ino，读取前重新验证并将该身份附给请求；读取完、发布结果或命中缓存之前再次验证。若目录别名被改指同树另一文件，即使 size/mtime 完全相同，也丢弃结果并跳过该行，不触发 catalog 重扫。Picker 夹具：先发布 alias→A 的行，再将其指向 B（同树、同 size/mtime，正文有独特词），开启 Full 后 B 的词不能命中 A 行，且无重新枚举/扫描 A 的要求。

**Full 扫描时也要做物理树校验，但"可读"与"可改"是两套判据**：目录缓存是快照，"载入时校验过"不代表"扫描时仍然正确"。树内活跃别名可以在缓存之后被改指到归档树，此时 `active` + Full 按词法路径去扫就会读到归档目标的内容。因此**每次正文扫描前** MUST 重新判定当前物理目标是否仍在请求对应的树内，不在则跳过该路径（不读、不缓存）。这不引入 watcher，也不刷新快照。

但校验必须用**读侧判据**，不能用变更侧判据：`sessions-archive/A/y.jsonl → B/x.jsonl` 是**合法的只读别名**（3.2 要求它通过 `B/x.meta.json` 命中），而变更侧判据把任何 `.jsonl` 文件链接都判为 `unsafe`。若 Full 复用变更判据，`current(A)` + `archived` 下只出现在 `B/x.jsonl` 中段的词将永远不命中。因此：

- `readContainment(path, tree)` → 允许解析后落在**本树内**的文件符号链接（归档树内指向归档树的链接合法；指向活跃树的拒绝）；
- `mutationEligibility(path, tree)` → 任何文件符号链接一律拒绝。

Full 用前者，归档/恢复/删除/重命名用后者。

**两层缓存必须分开**：`forgetScanCache` 属于 `lite-session-info` 模块，三原语直接调用即可，不需要 picker 存在；`catalog.forget(paths)`/目录键/正文表/`rootMembership` 属于 `SessionCatalog` 与 `full-text`，只在 picker 拥有它们时调用。`readFirstEntryId` **不带任何 mtime 记忆化**，因此没有第三层缓存需要失效。

**重命名为什么选择重建而不是补丁**：`renameSessionFile()` 走 `SessionManager.open(file).appendSessionInfo(name)`，它会解析整个 JSONL，并可能在迁移时重写 legacy entry。对一个只有 header 的归档文件，这条 `session_info` 就是**第一条非 header entry**，`firstEntryId` 因此改变；补丁只改 `name` 与 fingerprint 会把错的 `firstEntryId` 认证为有效。重建不依赖对“哪些字段会变”的任何假设。

**重命名与旧 sidecar**：预先读取可信 archivedAt 再删除旧 sidecar；删除失败拒绝 JSONL 变更。后续 JSONL 修改成功而 sidecar 重写失败时旧 sidecar 不存在，冷重建新名称与可信旧 index → modified → mtime 回退；即使 size/mtime 与原值完全相同也不得认证旧名称。预删除成功后若 SDK 失败，必须记录 sidecar 的磁盘变化、失效相关缓存，不能称为完全无变化。

**重命名的即时显示**：picker 在重命名成功后直接用新名称更新内存里的记录，列表立即正确；sidecar 在重命名时已重建，下次加载直接读取。因此 spec 里"刷新不重新解析"指的是**列表刷新**，不是重命名过程本身。

### 8. 全文搜索：显式开关、独立生命周期、处处可达

`picker-state.ts` 增加 `fullText` 与 `toggleFullText()`；`picker.ts` 在标题栏显示 `Text: Title | Full`。

**可达性（已核实）**：Pi 的 `tui.editor.cursorRight` 默认含 `ctrl+f`；在 Windows/WSL 上 `tui.altScreen.search` 也是 `ctrl+f`，且 alt-screen viewport 监听器会在派发到聚焦组件之前消费它。只把 `ctrl+f` 抢在 `Input` 之前处理**只解决了编辑器冲突，没解决宿主消费**。

因此提供两条**等价、与命中数量无关**的开关：

1. `ctrl+f`（macOS/Linux 常规终端能拿到时）；
2. `app.tools.expand` 键位（默认 `ctrl+o`，通过 `keybindings.matches()` 匹配）。它既不被编辑器占用，也不在 alt-screen viewport 的监听列表里，并且是 Pi 已有的**可重绑定**键位 id，用户可在 `keybindings.json` 改。

两条都是纯开关，不依赖“当前是否零命中”。原先设想的“零命中时按 `enter`”被放弃：`enter` 是恢复会话，且当查询已经命中某条标题、用户还想再搜正文时它无法表达该意图。

**被宿主消费时的完整交互（已核实 SDK 1.4.0）**：`ctrl+f` 被 alt-screen 监听器消费时会调用 `toggleSearch()` 并让宿主的**搜索浮层取得焦点**，此后 `ctrl+o` 也到不了 picker。因此文档化的交互是：先按 `esc` 关闭宿主搜索浮层（焦点回到 picker），再按 `ctrl+o` 开启 Full。这条要写进 `FORK.md` 的键位表，并按“`ctrl+f`（被消费）→ `esc` → `ctrl+o`”的宿主等价输入顺序测试，断言浮层关闭后焦点确实回到 picker 再发 `ctrl+o`。

关闭：再按一次开关，或**查询被清空时自动关闭并释放正文**。切换 scope/filter 时保持开启并重启扫描。

`ctrl+f` 会夺走搜索框的"右移光标"（与现有 `ctrl+e`/`ctrl+a` 的做法一致，`→` 仍可用），写进 fork 文档。

**语料范围**：只扫描当前 `(scope, archiveFilter)` 展开出的树——`active` + Full 绝不读归档 JSONL。

**正文语料的构造必须与上游 `buildSessionInfo()` 完全一致**：按文件顺序收集每条 `role` 为 `user`/`assistant` 的消息中 `content` 的**文本块**，`typeof content === "string"` 时取整串，否则取 `type === "text"` 的块用单个空格拼接、再过滤空串；最后把所有非空文本用**一个空格** `join(" ")`。toolResult、thinking、image 等既不入 `allMessages` 也不参与拼接。这条要与基线 loader 在**混合条目夹具**（含 toolResult、thinking 块、多 text 块、空文本消息）上逐字比对，否则“Full 模式换了一套语料”这种回归会被单个中段命中的用例漏过。

**生命周期**：

- catalog 加载与正文扫描使用**两个独立 `AbortController`**（`loadController` / `textController`）；关闭 Full 只中止 `textController`。
- 每次扫描带单调 `fullTextToken`；token 过期（开关、范围、关闭）的结果直接丢弃。
- catalog 在 Full 开启期间发布的迟到批次：扫描以"当前已发布记录中尚未加载正文的路径集合"为单位增量启动，新批次自动覆盖，已完成路径不重复。
- 切换 scope/filter、关闭 picker、查询清空 → 中止并释放。

**正文不挂在记录上，而是按“路径 + 指纹”存在 fork 模块的映射里**：catalog 每次发布都是累计替换，同一个 scope/filter 还可能因为 rename/archive/delete 被 reload，所以正文不能依附于某个 `SessionInfo` 对象（`{...info}` 会让它丢失，重新发布也可能把旧正文接到同路径的新文件上）。`full-text.ts` 维护 `Map<path, { size, mtimeMs, realpath, dev, ino, text }>`：

- 每次发布时，对每条记录按 `(path, size, mtimeMs)` 查表，命中就把 `text` 贴到新的 `info` 上；未命中且 Full 仍开启就提交一次扫描。
- **指纹相同不等于文件相同**：归档冲突可能把同一路径换成另一个 `size`/`mtimeMs` 完全相同的文件。因此任何变更操作（归档/恢复/删除/重命名）都要 **`forgetText(paths)`**（源与目标路径都算）丢弃正文，并 **bump 一个 mutation epoch**；在途扫描携带 epoch，epoch 变了结果一律丢弃。只靠 range token 拦不住“同 range 内的变更”。
- **部分批次里的缺席不等于消失**：absence 只有在 catalog 对**当前 range 的全部键**报告“加载完成”之后才具权威性。同 range reload 会先发一批部分结果（未变化的文件可能还没到），那期间一律不修剪；只有完成态发布才按实际集合裁剪，因此迟到批次里的未变化文件不会被当成删除。
- **同一 range 内的重新发布**（rename/归档/删除触发的同 scope+filter reload、迟到批次）复用仍在表里的正文，不重扫未变化的文件。
- **range 变化**（切换 scope 或归档筛选、关闭 picker、清空查询）按 spec 释放：清空整张表并把各记录的 `allMessagesText` 复原为 `record.titleText`。因此“切走再回来”会重新扫描——这是 spec 要求的释放语义，不是遗漏。

**内存释放**：`search.ts` 的 `textCache` 以 `SessionInfo` 对象为键，因此**不原地修改** `allMessagesText`，而是**替换对象身份**：进入 Full 用 `{ ...info, allMessagesText: full }`，退出 Full 用 `{ ...info, allMessagesText: record.titleText }`（真实首条用户文本或空串；**不是** `info.firstMessage` 的展示回退）。旧对象不再被记录引用，其 `WeakMap` 条目随对象回收，无需等下一次搜索。Full 模式的堆占用是用户显式选择的，不做上限。

不选择"输入查询就自动加载正文"：每次输入都要扫整个作用域且必须把正文长期留在内存。

### 9. fork 接缝与文档归属

新增（fork-only）：

| 路径                                                 | 职责                                                                                                                                                                                                                   |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/fork/atomic-write.ts`                           | `writeFileAtomic`：唯一临时名 + rename                                                                                                                                                                                 |
| `src/fork/io-probe.ts`                               | `noteRead(path, kind)` 计数钩子（默认空实现）；**`kind` 分两类**：`scan`（一次扫描尝试，只在开始时发一次）与 `readBlock`（每完成一个读取块发一次）。前者是"最多两次扫描"的计数器，后者是中止证明的计数器——两者不能混用 |
| `src/fork/file-identity.ts`                          | `sameFile(a, b)`（现存文件 dev/ino 优先，缺失时回退词法）与 `twinInTree(path, tree)`                                                                                                                                   |
| `src/fork/lite-session-info.ts`                      | `readLiteSessionInfo`、`readFirstEntryId`（可观测偏移的有界读取）、`hasSessionHeader`、`isSessionFile`、`forgetScanCache`                                                                                              |
| `src/fork/archive-sidecar.ts`                        | `readSidecar`/`writeSidecar`/`dropSidecar`/`rebuildSidecar`/`legacyArchivedAt`                                                                                                                                         |
| `src/fork/session-catalog.ts`                        | `SessionCatalog`                                                                                                                                                                                                       |
| `src/fork/subtree-plan.ts`                           | `planSubtree(recordPath, kind, protect, currentSessionPath)`：确认时从磁盘算出真实操作集与拒绝理由（`descendantFiles` + `twinPaths`）                                                                                  |
| `src/fork/full-text.ts`                              | `loadFullText` / `releaseFullText`                                                                                                                                                                                     |
| `FORK.md`                                            | **fork 文档**：sidecar 布局、迁移、`ctrl+f` 与 `app.tools.expand`(默认 `ctrl+o`) 两条全文入口、已知限制                                                                                                                |
| `test/fork/*.test.ts`、`bench/session-load.bench.ts` | 见 tasks                                                                                                                                                                                                               |

上游文件接缝（逐行级）：

| 上游文件                                      | 接缝                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json`                                | 导入时的包名 `@xzzpig/pi-sessions`、`pi.changelogPath`、`files`（含 `FORK.md`）、devDependency 约定；新增 test:oracle 脚本及 setup-baseline 调用                                                                                                                                                                                                                                                                                                                                                                                                     |
| `src/sessions.ts`                             | `loadSessions()` 函数体 + `sources` 选项；`findParent()` 复用共享父路径候选 resolver、保留记录 map 优先级                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `src/archive.ts`                              | 归档/恢复/冲突三处 sidecar 调用；删 `readIndex`/`writeIndex` 调用与 import；`moveSessionFile()` 的 `mkdirSync` 后 `recordTouched(slugDir)`、每个改名处 `recordTouched()` 与 `catch` 里的 `markPartial()`；源/目标 `twinInTree()`/`safeJoinTarget()` 校验；`movableFiles()`/`moveCompanions()` 接收并应用保护列表；`descendantFiles()` 的孪生归属校验；保留导出的 appendIfContinuation 布尔 wrapper，moveSessionFile 委派 fork detailed 四态实现；stripLegacyTag 使用独占安全临时文件；findCompanions 使用 guarded discovery，moveCompanions 同样复用 |
| `src/index.ts`                                | session_shutdown 在读取或清理 pending 前先执行共享根所有权 guard，消费单次 mutation result 的 conflicts 并通知；保留 pending/关闭生命周期                                                                                                                                                                                                                                                                                                                                                                                                            |
| `src/delete.ts`                               | 删除 sidecar；删 `readIndex`/`writeIndex` 调用与 import；候选扩展经 `twinInTree()`、应用同一保护列表、拒绝符号链接会话文件；每个 `remove`/trash 处 `recordTouched()` 与 `failed` 分支的 `markPartial()`                                                                                                                                                                                                                                                                                                                                              |
| `src/rename.ts`                               | `open()` 前只 `noteWriteIntent(file)`；`open()` 返回后与失败 catch 里各取一次 `stat`，`size`/`mtimeMs` 变化才 `recordTouched(file)`（`performed: true`）、失败 `markPartial()`；支持由 renameSession 调用的 pre-SDK sidecar 撤销与 post-rename 重建钩子，uncertain 失败上报                                                                                                                                                                                                                                                                          |
| `src/commands.ts`                             | `runSessions()` 不再 await（TUI）、非 TUI 传 `sources`；`pickInTui()` 接 catalog/补载/全文/`planFor`；`toggleArchive()` 的当前会话判定改 `sameFile`；`renameSession()` 返回 `boolean`；`resolveResumeTarget()` 用 `twinInTree`；`deleteSession()` 以 successfulSessions 计数并消费单次 mutation refusal，通知实际拒绝理由；runSessions picker 返回后、restore/switch 前验证已发布身份；renameSession 在 SDK 写前委派 sidecar 预删除与写后 rebuild；resume 的 switchSession withSession replacement-context 交接                                      |
| `src/picker-state.ts`                         | `fullText` + `toggleFullText()` + getter；可选注入 `planFor(record, kind)`；`state.loading` 期间的破坏性操作守卫                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `src/picker.ts`                               | `ctrl+f` 与 `app.tools.expand` 分支 + 标题栏 `Text:` + 零命中提示；注入磁盘版 `planFor`；关闭/切换 range 时同时中止目录加载与正文扫描；rename 输入框打开前调用注入的发布身份校验回调，commands 绑定该回调；组件首次 render 启动加载微任务；archiveSelected/deleteSelected 消费 plan refusal 并显示具体原因，不展示计数                                                                                                                                                                                                                               |
| `src/types.ts`                                | `SessionRecord` 增加 titleText、rawId 及发布时 realpath/dev/ino 身份字段；虚拟测试允许字段可选                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `README.md`                                   | 最小修改：标明 index 手工检查 upstream-only，并最小更正 Enter 同名切换、删除和并发归档写 index 的主行为段落，链接 FORK.md 的 fork 行为指向 `FORK.md` 的导航                                                                                                                                                                                                                                                                                                                                                                                          |
| `test/archive.test.ts`、`test/delete.test.ts` | index 断言 → sidecar 断言                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `test/commands.test.ts`                       | 适配恢复目标测试：创建真实归档文件并与活跃文件具有匹配真值 raw ID；记录此上游测试 seam；另做最小异步化：在 `custom()` 后等待**加载完成**再断言行                                                                                                                                                                                                                                                                                                                                                                                                     |

未列出的上游文件与记录基线字节一致。`package.json` 必须列入——审计拿它与**上游 commit**比较，导入时的改名早已让它成为 `modified`。`FORK.md` 是 fork-only 新文件，不进 `modified` 列表，但必须进 `files` 允许清单并被打包验证。

### 10. 非 TUI 路径

`pickWithSelect()` 无自定义组件，**不支持渐进显示与全文搜索**；但**按需加载的 I/O 契约对两者同样适用**：它按 `parseFilterArg()` 的结果推出 `sources`——`active` 只读活跃树、`archived` 只读归档树、无参数（默认 `all`）两棵都读——只是先加载完再展示。它仍从 sidecar 受益。写进 `FORK.md` 与 spec 适用范围。

### 11. 归档/删除的确认范围取自磁盘，而不是已加载记录

**直接原语返回兼容与 shutdown result 传递**：保留公开 `archiveSessionFile(): string[]` 不变，新增 fork 内部 `runArchiveWithResult()` 调用同一内部原语并拥有唯一 begin/endMutation，返回 `{moved, mutationResult}`；公开 wrapper 只返回 moved，shutdown 使用内部入口接收同一份已 drain result、通知 conflicts；活跃 picker 的进程内订阅可监听该同一结果，但 shutdown 通知不依赖 4.2 订阅。避免双 drain。

**根所有权是所有入口的前置条件**：共享 guard 除 catalog 外同时由 planSubtree 与 archive/restore/delete 直接原语和 shutdown 在任何枚举、content read、sidecar 删除及 mkdir 前调用。两根相同/重叠则直接拒绝。fixture sessions→archive 时调用直接 archive 或 shutdown，断言零枚举、零内容读、JSONL 与 sidecar 字节不变。

**shutdown 冲突的可达通知**：注册的 session_shutdown handler 在 arm pending 的无头 fragment 上直接调用 archive 原语；它必须消费单次 mutation result 的 conflicts，并在非空时 `ctx.ui.notify` 冲突/手工修复，不依赖仅在 throw 时通知的原实现。torn-tail 命令回归调用该真实 handler，验证 detailed continuation 分支运行、两文件字节不变且用户收到提示。此 handler 接缝列入 Decision 9 与 reapplyOnSync。

**混合移动/冲突的可达性**：现有 descendantFiles 通过 header.parentSession 发现后代，而 continuation 要求无 header；不发明额外的无头后代发现。在生产路径上单独以 root fragment/shutdown 验证真实冲突与通知；`moved` 非空 + conflicts 的通知消费分支以注入真实形状的 mutation result 的 consumer 单元测试验证，不声称该混合 fixture 由当前后代遍历产生。

**计划/执行内容 probe 的安全打开**：共享 guarded discovery 在候选 stat 后使用非阻塞 nofollow fd open，首读前 fstat、fd 真实路径及受信树根验证，非普通/身份或归属变化立即拒绝，host 缺能力显式拒绝；逐块验证归属。gated fixture 在 stat 与 open 间替换为无写端 FIFO，并另测祖先重定向，真实确认有界结束且替换目标零 content read；执行也使用同一 reader。

**后代内容冲突的通知传播**：mutation 结果附加 `conflicts: string[]`（不改变上游 `string[]`/DeleteResult），后代捕获内容冲突时记录路径与 partial；单次 endMutation 分发时命令通知明确包含内容冲突及实际 session 移动数，即使 moved 非空也不得报告完全成功。混合 moved + conflicts 由独立 consumer 注入 fixture 验证通知与实际数量；真实 root fragment 冲突由 shutdown 验证，不声称当前发现逻辑能产生无头后代。

**归档重命名先撤销旧 sidecar 认证**：在任何可能修改归档 JSONL 的 SDK open/rename 之前，先读取并保存可信 archivedAt，然后删除旧 sidecar；删除失败则拒绝 rename、JSONL 不动。成功变更后以 fresh scan 重写保存的日期；若重写失败则没有可被认证的旧 sidecar，下次冷 catalog 按 index/modified/mtime 回退，不能沿用旧名称。fixture 让 legacy 压缩+追加后 size/mtime 精确等于原值、注入 sidecar 重写失败，冷 catalog 仍返回新名称，原 sidecar 已不存在。此预删除是可观测变更并纳入 mutation log。

**无 fd-path 时 bounded probe**：禁止一切 JSONL 内容 probe（含 active twin header、外部/活动 parent firstEntry），不仅是流式扫描；stat/realpath 允许。有效 archive sidecar 行可显示：twin 未知则保留归档行，parent 无安全可用的 sidecar 元数据时关系保守为 subagent，不触发被排除树内容读取，并提示能力降级。fixture 同时有有效 sidecar、active twin 和 active parent，实际 open/read 均为零，验证可见及 relation。

**legacy 标签重写的临时路径安全**：`stripLegacyTag()` 不能使用可被预置 symlink 的固定 `<target>.pi-sessions-tmp`，改用 fork atomic-write 唯一随机/独占 (`O_EXCL`、拒绝符号链接) 临时普通文件，同目录原子 rename，失败清理仅自己创建的临时文件；绝不写穿外部链接。restore fixture 预置旧固定 temp 指向外部，验证外部字节不变、成功后 live JSONL 为普通文件。此接缝列在 archive.ts 和 reapplyOnSync。

**无 fd-path introspection 时 fail-closed**：路径重验和 fstat 不能证明已打开 fd 仍在范围内，祖先可在验证之后被移动到排除树。因此缺少安全 fd 真实路径归属验证时，Title/cold migration 不得读取 JSONL 内容；仅 M 可独立安全验证时已有 sidecar 行可显示；M 也缺失则不可读 sidecar，行跳过并提示能力不足，不写新 sidecar；Full 亦显式拒绝。支持 fd 路径验证的宿主在每个内容读取前验证 fd 归属。gated active 测试在校验后移动 live 目录进 archive 并在原处创建目录链接，断言实际被排除目标零内容读取，而不只断言无行。该限制写入 FORK.md。

**A14 确认范围的内容条件例外**：磁盘计划仅用有界路径/header probe，不读取完整尾 entry，因此对同一 header/链但在窗口外存在 replay 内容冲突的情况返回 `ok`（数量为候选会话数），执行阶段才可验证完整条目并拒绝。计划集与执行集严格相等仅适用于 fixture 不变、I/O 成功且无内容级拒绝；确认前后磁盘不变也不意味着内容级检查可在计划时完成。计划与执行 fixture 均需覆盖窗口外完全一致 m2（成功处理片段）和冲突 m2（双方不变、执行通知内容冲突），不将内容拒绝伪装为 I/O 失败。

**取消计数范围**：range request 持有 rangeId；每个并发文件扫描有唯一 scanId，readStart/readBlock 都同时携带 rangeId/scanId。abort 整个 range 后各 scanId 不再发 readStart，每个 scanId 至多一个已在途 read 可完成并丢弃；不得误要求整个 range 只允许一个完成。生产 picker 两文件 gated 测试确认两条在途均可完成但均不发布，且 range 全局无新 readStart。

**中止与在途 read 语义**：io probe 增加 `readStart`（实际发起前）与 `readBlock`（完成时，含 request ID）两种事件。abort 后不得发起新 readStart；已发起的至多一个异步 read 可在 abort 后完成，但其缓冲必须丢弃，不得发布行、正文或写 sidecar。gated 测试分别在两块之间 abort 和真实 read 在途时 abort，释放在途请求后验证无新 readStart、无后续结果；不能简单断言 abort 后零 readBlock。

**相对 parent 路径**：字符串 parent 按上游 `resolve(file)` 相对于进程 cwd 解析，再区分原始记录值解析后是否在托管树内；直接记录的外部相对路径与外部绝对路径一样允许有界普通文件探测。无链接 fixture：相对 external parent 与 child 首 entry ID 相同时，两侧 relation 都为 fork，进入 oracle。托管树内路径经链接逃逸的另按安全例外拒绝。

**确认绑定物理来源而非词法别名**：列表发布记录时捕获选中 JSONL 的 `realpath` 与文件身份（stat 的 dev/ino），计划或重命名提示之前先验证该已发布身份，再在计划中沿用它；确认后及实际写入前重新校验两者，缺失或改变即拒绝并通知，不重新针对该词法路径的其他目标规划。执行端共享此校验，包括当前会话分支；例如 `alias -> A` 改为 `alias -> B`（均在活跃树内）时，删除与重命名都不得触碰 B。这是可检测的别名改变，不属于外部同指纹替换例外。

**目标保护与孪生身份分离**：保护路径即使当前不存在也必须生效。预检用独立的安全目标词法路径及其已存在祖先的物理路径匹配 protect，不依赖目标的 raw ID；恢复父会话时若后代目标路径被保护，则依既有语义排除该后代分支，不能将其恢复到受保护的空槽。计划与执行共用该目标保护判断。

**别名形式 parent 指针的解析与树嵌套**：子 header 保持原始 `sessions/alias/p.jsonl` 不改。原路径及其词法 twin 不存在时，从该记录路径最近的现存祖先 realpath 安全解析出缺失尾部（仍须限定在对应托管树），得到 `sessions/real/p.jsonl`，再生成其物理 slug 的归档 twin `sessions-archive/real/p.jsonl`。catalog 关系判定与 `sessions.ts:findParent()` 树嵌套共用同一 resolver，禁止只改关系而漏掉树。若祖先越界或无法解析则保守视为父不可用。增加 `sessions.ts` findParent 接缝并列入 Decision 9 与 reapplyOnSync。生产夹具分别使用 child 记录 alias 与 real 父路径，归档父子后新 catalog 重开，两者均保留父子嵌套与正确 relation。

**操作前真实 header 校验与列表孪生探测分离**：4 KiB `hasSessionHeader()` 只用于列表隐藏，不可用它否决 Enter/rename。操作时对受身份绑定的目标用与 SDK 1.4.0 `loadEntriesFromFile` 等价的解析找到真实 session header（可跳过前导畸形行、可读取超过 4 KiB 的完整 header），验证 ID 为字符串后再移动/写入；解析失败则拒绝。该用户触发读取不属于列表加载探测预算。正例用超过 4 KiB 且字符串 ID 的 header 和带前导畸形行的 SDK 可打开会话，验证 Enter、rename 成功；仍验证数值/布尔 ID 拒绝，列表孪生探测上限 4 KiB 不变。

**文件级符号链接不可 Enter**：即使目录可读、目标在同树且 ID 有效，选中的 `.jsonl` 本身为符号链接时 Enter 一律拒绝并提示，不调用 switchSession/open；SDK loader 可能补换行而写穿别名。无末尾换行的 live 链接真实 picker 回归必须验证 SDK 未调用且目标字节不变。

**恢复目标 slug 政策**：归档和活跃两树的目标 slug 均必须是实体目录或可安全创建的缺失目录；已存在目录符号链接即使指向同一活跃树内也拒绝。例 `sessions/A→sessions/B` 且 B/x 缺失，恢复 A/x 的确认与执行均拒绝且源、目标、sidecar 不变；独立保留安全缺失 slug 正例。

**可列出不代表可 SDK 打开**：Pi 1.4.0 仅接受 session header 的字符串 ID；数字、boolean、null 或缺失 ID 的行可按既定目录协议列出与搜索，但 Enter/resume 与 rename 在任何移动、写入或删除 sidecar 前检查真实 header，非字符串 ID 或缺 header 时拒绝并通知，不调用 `SessionManager.open` / `pi.switchSession`。归档 fixture 覆盖 true、7、null、缺失：Enter 与 rename 均拒绝，源 JSONL 与 sidecar 字节不变。

**parentSession 的支持域**：缺失、null、字符串均可列出；其他 JSON 值（如 42）SDK 虽可能列出，但 fork 拒绝该会话、不写 sidecar 且不反复重建，作为 A4/A11 oracle 的显式兼容例外，在 FORK.md 记录。各 fixture 对照 SDK、冷扫描与归档冷重开，无行无 sidecar。

**目录别名归档映射**：在源树物理范围内归档时，以选中源的物理路径所属 slug 建目标（`sessions/alias -> real` 时归档到 `sessions-archive/real`）；后代发现同时接受经身份校验后指向该物理父文件的路径，因此记录 `sessions/real/x.jsonl` 的子会话随之归档，原 parent 指针与物理 twin 保持可解析。计划和执行比较均以操作开始前捕获的源物理身份集合为准（按 dev/ino，辅助保存 realpath），返回目标先映射到物理源侧再比较，不把词法 alias 与 real 字符串直接比较；原有词法路径仍用于展示和通知。

**零 ID 的变更语义**：列表的 rawId 使用与上游一致的真值去重，`0`/`0` 在 all 中保留两行、archived 中保留归档行。破坏性操作和恢复不能将 falsy ID 当成相等的身份凭据：仅确知双方有效且严格相等才联动；`0`、缺失或 unread/unknown 均不联动另一文件，恢复遇到已占槽位则拒绝而不切换。计划和执行共享规则。

`state.loading` 只能防住"列表还在流"这一种低估，防不住视图本身的缺失：`archived` 筛选下，若某个归档子会话存在活跃孪生，它会被隐藏，于是已加载记录里父行的 `descendantCount()` 为 0，而 `deleteSessionFile()` 会从磁盘发现并删掉它与它的孪生。

因此确认行的数字 MUST 来自**实际操作集**：新增 fork-only `planSubtree(recordPath, kind, protect, currentSessionPath)`，实现与操作相同的规则（根会话必需；受保护的派生分支连同其后代被排除；恢复跳过已有活跃目标的文件、根目标存在时整次不恢复；删除包含孪生文件且命中受保护路径时整体拒绝）。它允许：**对选中文件所在目录做一次 `readdir`**（与操作自己调用的 `descendantFiles()` 一致）、对其中 `.jsonl` 做 header 探测、`existsSync`/`stat`、以及调用 `findCompanions()` 做**受保护判定**（`deleteSessionFile()` 会在任何会话文件或伴生文件命中受保护路径时整体拒绝，计划必须复现这一点；伴生文件本身不计入会话数）；不流式扫描任何会话正文。

**`paths` 的单位**：`plan.paths` 是**源树里的会话 JSONL 绝对路径**集合（归档与恢复给源，删除给被删）。测试侧的对应关系：归档/恢复把操作返回的目标路径经 `twinPaths()` 映回源路径再比较；删除直接用返回的路径比较。

**会话文件与伴生文件的区分**：`deleteSessionFile()` 的 `deleted` 里同时包含伴生文件（例如 `subagent-artifacts/*_transcript.jsonl`），仅按 `.endsWith(".jsonl")` 过滤会把它们当成会话。新增 fork-only `isSessionFile(path)`：后缀为 `.jsonl` **且**直接位于 `sessions/` 或 `sessions-archive/` 的某个 slug 子目录下（不在伴生目录、不在 `subagent-artifacts/`）。`plan.paths` 的比较与用户可见的“N sessions”计数都用它。`.superseded-*` 不是会话，不计入 `sessions` 也不在 `paths` 里。

为避免两套规则漂移，**用一个等价性测试把两者绑定**：对每个夹具断言 `plan.paths` 与操作实际处理的源路径集合完全相等（同一夹具上跑两次）。

**注入而不是硬接磁盘**：`PickerState` 新增可选构造参数 `planFor?: (record, kind: "archive" | "restore" | "delete") => SubtreePlan`，默认仍用已加载记录的 `descendantCount()`（因此 `test/picker.test.ts` 的虚拟 `/w/*.jsonl` 用例无需改动）；`pickInTui()` 注入基于 `planSubtree` 的实现。

`SubtreePlan` 为判别式结果，覆盖三种操作的分歧：

| 字段               | 含义                                                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `kind: "ok"`       | `sessions`（要处理的会话数）、`twins`（其中孪生副本数）、`paths`（实际会被处理的 JSONL 绝对路径，供测试做集合比较）                |
| `kind: "refused"`  | `reason: "current" \| "protected" \| "live-exists" \| "invalid-destination"`（后者对应目标 slug 不是真实目录等无法安全写入的情形） |
| `kind: "deferred"` | 当前会话的延迟归档，不展示数量                                                                                                     |

**权威性**：一旦注入了 `planFor`，`archiveAction()`/`deleteAction()` 的拒绝理由与确认数字**一律以它为准**，不再用已加载记录做保护判定。否则 `all` 作用域里一个跨 cwd 的子会话会让已加载记录版的 `subtreeContainsCurrent` 拒绝删除，而 `deleteSessionFile()` 根本不会碰它（它只在选中文件的目录里发现派生会话）。未注入时（`test/picker.test.ts` 的虚拟路径用例）保持原行为。

**等价性的适用范围**：`planSubtree` 的 `paths` 与操作实际处理的 JSONL 集合的相等断言只在"夹具不变、I/O 全部成功"的前提下成立；3.4 里刻意注入失败的那些用例断言的是文档化的降级行为，不是相等。

同时保留两条防线：

- `state.loading` 为真时 `ctrl+a`/`ctrl+d` 一律拒绝（选中的行本身可能还不稳定）；
- **派生发现也要用同一套身份规则**：`archive.ts:descendantFiles()` 把对应路径当作父键来匹配子会话。若 `sessions/A/x.jsonl`（ID `L`）与 `sessions-archive/A/x.jsonl`（ID `A`）是两个不同会话，仅做树归属校验仍会通过——于是一个 header 指向归档 `A` 的活跃子会话会被算成 `L` 的后代，删除 `L` 时连带删掉 `A` 的子会话（即使 `A` 本身因为非孪生规则活了下来）。因此后代匹配 MUST 用与孪生判定相同的身份比较：**两边 raw id 都有效且不同 → 不匹配**。夹具断言该子会话既不在计划的 `paths` 里，也没有被执行删除。

**恢复遇到"非孪生的已占用活跃槽位"必须拒绝，不能静默切到活跃文件**：`commands.ts:resolveResumeTarget()` 现在会先返回一个**已存在的活跃同名文件**再决定恢复，所以当活跃侧是 ID `L`、归档侧是 ID `A` 时，选中 `A` 按 Enter 会**悄悄切到 `L`**，两个文件都不变——上面那条"不覆盖"断言因此可以照样通过。规则：选中归档行恢复时，若活跃槽位已被**非孪生**会话占用（两边 raw id 都有效且不同），MUST 拒绝并提示目标已被另一个会话占用，**MUST NOT** 切换到该活跃文件、MUST NOT 改动任一方；只有两侧 ID 均为真值且严格相等的孪生才走既有"已存在则切换"的行为；缺失、0 或无法读取时拒绝。

**暖路径的记录/搜索断言必须排在 catalog 读 sidecar 之后**：3.1 阶段归档列表仍是 lite 扫描，在那里断言"暖加载产生同一个 id、Title 可搜"测的是扫描层而非 sidecar。这类断言 MUST 落在 3.2 及之后。

**4 KiB 探测的 `unknown` 不等于"缺失"**：`hasSessionHeader()` 在 4 KiB 内没有完整首行时返回 `unknown`。破坏性操作与恢复 MUST 把 `unknown` 当作**"可能是另一个会话"**，即保守拒绝（拒绝删除双胞胎、拒绝切换到活跃文件），而不是当成"id 缺失"去走孪生/切换分支。夹具：活跃侧与归档侧各有一个**超长首行**、ID 不同（L / A），断言删除既不把 `A` 算进计划也不删除它，恢复选中 `A` 不会切到 `L`。

**"孪生"必须按会话身份认定，不能只看路径对**：`sessions/A/x.jsonl` 与 `sessions-archive/A/x.jsonl` 可以各自带**不同的有效 raw id**（3.2b 要求此时归档行仍然可见，作为两个会话）。既然它们是两个会话，删除就只能删选中那一个、恢复也只能写选中那一个——不能因为存在同路径的对应文件就把它当成"活跃副本"拒绝或当成删除目标。规则：`twinPaths()` 给出的路径只有在**两边的 raw id 都为真值且严格相等**时才算孪生；两边 id 都有效且不同 → **不是孪生**，删除/恢复只作用于选中路径。夹具：该形态下删除活跃文件后归档文件仍在；占用时拒绝恢复且两个文件不变。这与"恢复不得覆盖已占用的目标"是两条独立规则。

**续写成功后 sidecar 必须原子刷新，而不是"保留旧的那份"**：`merged` **保留**目标 sidecar 的意思只是"**不预删**"，不是"保持旧指纹"。续写改变了 JSONL 的 `size`/`mtimeMs`，旧 sidecar 的指纹随即失效；若就此放手，下次访问会重扫一遍，等于白做。规则：

| 结果                                     | sidecar 处理                                       |
| ---------------------------------------- | -------------------------------------------------- |
| `merged`（字节已写入、片段已删）         | **原子重写** sidecar：新指纹 + 保留原 `archivedAt` |
| `merged-partial`（字节已写入、收尾失败） | 同上（指纹已变，数据仍有效），并 `markPartial()`   |
| `merged-no-bytes`（零字节）              | **完全不动** sidecar（指纹未变，仍然有效）         |

夹具用**只在 sidecar 里存在 `archivedAt`**（无旧 index 条目）的归档会话，分别断言三种结果的 `archivedAt` 与指纹；`merged-no-bytes` 那一条还要断言冷重开对 JSONL 内容零读取。

**续写分支不得清除目标 sidecar**：归档/恢复的"目标位置复用不变量"要求在移动前清掉目标残留 sidecar，但**续写是"追加到同一个会话"，不是"复用槽位"**。若在续写之前就清，一个在写入任何字节前失败的 `merged-no-bytes` 会连带删掉唯一一份 `archivedAt`——两个 JSONL 都没变，归档日期却丢了。规则：**先做链检查**；只有判定为 `not-continuation`（真的要在已占用的槽位上放另一个会话）时才清除目标 sidecar，对于非硬链接目标，`merged` / `merged-partial` / `merged-no-bytes` 三条路径都 MUST 在追加前保留原 sidecar；多硬链接续写按硬链接撤销优先级处理。夹具：种一份带 sidecar-only `archivedAt` 的归档 + 一条链式 live 尾片段，注入零字节失败，断言 sidecar 仍在、归档日期不变、冷重开对 JSONL 内容零读取。

**占用冲突目标类型**：归档前对已存在目标先 `lstat/stat` 验证普通文件，再做 continuation 内容解析、sidecar 删除或 supersede；FIFO/设备/目录等直接拒绝。无写端 FIFO 目标的有界直接归档测试必须证明零 content open、源/目标/sidecar 无变化。

**parent resolver 的两个选择语义**：共享安全候选生成，但 relationOf 按记录路径优先选择第一个磁盘存在候选并据其 firstEntryId 分类；findParent 则按相同候选优先级选择第一个存在于当前发布记录 map 的候选。不能为了共用 resolver 将两种选择合并。all fixture：child 记录归档父路径，活跃 twin 相同真值 ID 但 firstEntryId 不同，归档父行被去重隐藏；断言 relation 使用归档父，树嵌套在可见活跃 twin。

**变更发现不得阻塞在 FIFO**：共享 preflight 的后代发现每个 sibling `.jsonl`、伴生发现每个 `_meta.json` 在 content open 前须 stat 为普通文件；非普通文件不打开、视为不可参与自动发现（若选中源本身非普通文件则拒绝），同时应用归属校验。no-writer FIFO 邻居及 metadata 两组真实确认回归需设有界超时，断言确认返回、FIFO 零 content open，不只是 token 丢弃。

**pending 清理必须按身份**：删除归档时只有被删除的会话与 pending 指向的活跃会话 raw ID 均为真值且严格相等，或实际删除的就是 pending 对应文件的物理身份，才清除 pending；缺失/unknown/不同 ID 均保留。相同 basename 不是身份。单实例夹具：live ID L 的 pending 已设置、同 basename archive ID A 被删，live 与 pending 均保留；删除真实 pending 会话仍清除它。全局状态并发竞态仍属后续阶段。

**守卫式伴生发现接缝**：用 fork guarded discovery 替换原 `findCompanions()` 的目录枚举/metadata 打开：先校验目录、再枚举、逐个校验候选为树内普通文件、再读；规划和执行共用它，`moveCompanions()` 不得再次绕开守卫调用旧 finder。真实确认和执行均覆盖 metadata FIFO 零内容打开。Decision 9 的 archive.ts 和 reapplyOnSync 必须记录 finder 与 moveCompanions 两个调用点。

**发现前检查**：`findCompanions()` 自身会 readdir `subagent-artifacts` 并读匹配 `_meta.json`，故 preflight 必须在调用它之前验证该目录及候选 metadata 的物理归属，逃逸时拒绝；测试断言外部零 readdir、零内容读取、零变更，而不只检查返回路径。

**伴生路径也要过树归属校验**：`archive.ts:58–88` 在发现并移动匹配文件时会**跟随 `subagent-artifacts/` 这个符号链接**，`delete.ts:110–115,130–146` 也会把这些子路径直接交给 trash/remove。因此一个本身通过前置检查的普通会话，只要它的 `subagent-artifacts/` 指向托管树之外，就能搬走或删除外部文件。规则：preflight MUST 对**伴生目录本身与其中每个子路径**都做 `readContainment`；任何解析到托管树之外的伴生源或目标 → 整体拒绝，外部文件一个都不动。回归：`subagent-artifacts/` 指向仓库外的目录，断言确认与执行都拒绝、外部文件未被触碰。

**保护判定必须是整个操作的前置检查，且要展开伴生目录**：`findCompanions()` 自己枚举 `subagent-artifacts/` 并打开 metadata，返回匹配的单个文件；对返回值做校验已晚于这些读取；而 `moveCompanions()` 又是在对应 JSONL 已经移动之后才跑（`archive.ts:58–86` 的归档/恢复循环）。两者叠加的结果是：父会话已经搬走、之后才发现某个派生会话的伴生目录里有受保护文件——太晚了。因此归档/恢复/删除 MUST 在**任何改动之前**跑同一个 preflight：把计划移动/删除的会话文件**与伴生目录的递归内容**一并解析成物理路径集合，与 `protect` 求交；命中即整体拒绝（`protected`），**一个文件都不动**。夹具：父会话 + 派生会话 + 派生会话伴生目录里的一个受保护文件，对归档/恢复/删除各断言确认与执行都拒绝、父与所有派生及伴生都未移动。

**当前会话重命名失败**：SDK `pi.setSessionName()` 已进入后抛错、无可证明写入状态时一律 mutationUncertain=true、performed 可为 false，清三层并 bump epoch；只有 SDK 调用之前、没有副作用的 fork 预检失败才保留缓存。host stub 在 setSessionName 内立即 throw 的 fixture 必须验证 uncertain 失效，独立 preflight 拒绝控制验证保留。

**通知的两处改动必须在 2.6a 落地（早于 2.6c 的断言）**：`src/commands.ts:250–261` 现在把一切拒绝都映射成"当前会话"警告，并用 `endsWith(".jsonl")` 计数。这两处属于**执行侧生产改动**，与 mutation log 的接线同一任务完成，否则 2.6c 的断言没有前置条件。

**通知必须显示真实的拒绝原因**：`deleteSession()` 现在把所有拒绝都报成"Cannot delete the currently active session"，`toggleArchive()` 把空的恢复结果当成"A live copy already exists"。若一个原本普通的选中 JSONL 在确认之后变成符号链接，执行侧会以 `invalid-destination` 拒绝，而用户会看到上面两句里的一句——完全误导。因此命令层 MUST 从 `endMutation().refusal` 取原因并映射到对应文案（未设置时才退回既有默认文案）。

**basename companion 必须有类型检查**：`findCompanions` 当前只判断 basename 路径存在；`x.jsonl.jsonl` 的同级 `x.jsonl` 若是独立普通 session 文件，不是 companion 目录，绝不能随前者移动/删除。guarded discovery 在分类前检查文件类型和 session 身份，basename 候选仅符合约定 companion 类型才纳入；fixture 既测 companion 目录两项删除计数一，又测同名普通 session 保持字节不变。

**会话结果分类在删除前固定**：后缀与目录深度不能在删除后区分 companion 目录 `x.jsonl` 和真正的会话 `x.jsonl.jsonl`。操作计划在遍历时记录每个源的 session/companion 类型及物理身份；执行返回/日志按该删除前分类记录成功的 session 集合，通知和计划/执行比较只使用此集合，不对删除后的路径以 `isSessionFile` 猜类型。fixture 两者均删除但只报一条。

**通知计数必须用事前分类的成功 session 集合**：`src/commands.ts:deleteSession()` 现在用 `endsWith(".jsonl")` 过滤，会把 `subagent-artifacts/*_transcript.jsonl` 也算成会话。删除一条会话时伴生 transcript 一起被删是对的，但通知里的“会话数”必须只算删除前已分类的会话文件集合。这是生产接缝，必须显式改，不能只在测试里断言路径集合。

确认行的数字与随后操作的实际集合不一致时（期间文件被外部改变），操作照常执行但通知里报告真实移动/删除数量。

### 12. 性能证据与可复现基线

**完整性能阶段矩阵**：first-batch、complete 两侧分别按 current/all、filter=all 运行，每次独立 `(phase,side,scope)` 根；repeat 对应同侧同 scope 的 complete 热根。archive-sidecar、archive-migrate 仅 fork、current/all 各独立根、filter=all；full-text 仅 fork、current/all 各独立根，各自运行 active 和 all filter（各 filter 独立冷根），活动域外归档目标不读。Full 在 catalog 完成后的实际所选 JSONL `readBlock` 增量必须为正，不能以 scan 启动事件代替。每个 cold run 重置模块扫描缓存。

**逐 scope 冷度隔离**：每次冷测使用独立 `(phase, side, scope)` 根，current 与 all 各 seed 且 fork 测前清空模块 lite cache；每个 scope 分别对所要求扫描的 fixture 路径验证正向 scan 事件，不能用其他 slug 的扫描满足。基线记录同样独立根且无模块缓存；路径对比用根相对路径。repeat 对每一侧、每一 scope 分别复用该侧该 scope 的 complete 根及其缓存，不能跨 scope 复用。

**一条命令跑两侧**：`node packages/pi-sessions/bench/session-load.bench.ts`（仓库根可运行，不需要 `--tree`）。脚本按顺序完成：

**准备**。对每个 (phase, side) 调用 `seedPhase(dir, { sidecars: "none" | "all" })` 生成**独立根目录**（不是复制，避免 mtime/绝对路径失真），并记录该 phase 的 cohort（哪些路径应当/不应当有 sidecar）。运行前必须确认基线 worktree 的 `HEAD` 等于记录的提交、**且 `git -C packages/pi-sessions/.baseline status --porcelain -- packages/pi-sessions` 为空**——只查 `HEAD` 挡不住被改过的 loader。

**冷度检查（逐 (phase, side)）**：

| phase                      | fork 冷度检查                                                                                                                      | 基线冷度检查                       |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `first-batch` / `complete` | 新根目录 + `forgetScanCache()` + **流式扫描计数 > 0**                                                                              | 新根目录（无 probe，仅作前提记录） |
| `repeat`                   | 复用上一 phase 的根（有意热）                                                                                                      | 同                                 |
| `archive-migrate`          | 新根目录 + **流式扫描计数 > 0**                                                                                                    | 不跑                               |
| `archive-sidecar`          | 新根目录 + **仅归档树 sidecar 有效路径的流式扫描计数 = 0**                                                                         | 不跑                               |
| `full-text`                | 新根目录；**目录加载完成后再取一次计数基线**，显式开启 Full 扫完，用**差值**证明正文读取发生（`active` + Full 时归档树的差值为 0） | 不跑                               |

`archive-sidecar` 的零值断言只覆盖“归档树里 sidecar 有效的那些路径”（活跃树本来就要扫描），不是整个 phase 零扫描。`full-text` 的正计数不能来自冷启动加载或 sidecar 迁移，所以必须用差值。基线侧不产出 probe 事件，因此不给它伪造该证据。

**冷度还包括模块级 lite 缓存**：生成 sidecar 时会留下 `(path, size, mtimeMs)` 缓存，重开 catalog 并不清除它，因此“零读取”有可能只是命中缓存。凡断言 sidecar 有效路径零读取的阶段，测量前 MUST 清空该缓存（`clearLiteCache()`）或换新进程，并同时断言行字段正确——否则该门禁在没读 sidecar 的情况下也会通过。

**双侧等价阶段**（`first-batch`/`complete`/`repeat`）：先跑基线（只读）、再跑 fork，两侧都注册 `onProgress`（fork 传 `{ sources, onProgress }`，基线传 `{ onProgress }`）。**fork-only 阶段**（`archive-sidecar`/`archive-migrate`/`full-text`）不跑基线。

**scope 必须真跑**：`current` 与 `all` 各跑一次，不能只跑 `all` 再在进程内过滤——那样根本没执行 `active`/`current` 的加载路径，投影门禁等于自证。另外必须有一次**真实的 fork `active` 运行**来支撑 `active` 投影门禁。

**`first-batch` 的计时里程碑**：两侧都取“**第一个含 ≥1 条记录的 progress 事件**”，空批次不计（上游可能先发空批）。等价性比较**只用完成态结果**——两侧的批处理划分不必相同，比中间批次没有意义。

**比较**：在进程内比较，不相等则 `process.exit(1)`。

单侧调试可用 `--only fork|baseline`；缺 `.baseline` worktree 时基线侧记 `n/a`，但**等价门禁判失败**。

**基线取得方式**：`git worktree add packages/pi-sessions/.baseline 5f49f02df6aa4fc99d3828e9adea6429b11b3251`（目录加进 `.gitignore` / `.prettierignore`）。为什么必须放在包内见 Decision 14——只有那里向上解析才会命中 `packages/pi-sessions/node_modules` 的 1.4.0 而不是仓库根的 1.1.0。

**两个 loader 的真实路径**：fork 侧 `packages/pi-sessions/src/sessions.ts`；基线侧 `packages/pi-sessions/.baseline/packages/pi-sessions/src/sessions.ts`。

**阶段与 cohort**：

| phase             | 夹具                                                               | 根目录                      | 跑基线？            |
| ----------------- | ------------------------------------------------------------------ | --------------------------- | ------------------- |
| `first-batch`     | `sidecars: "all"`                                                  | 两侧各一个独立根            | 是（双侧等价门禁）  |
| `complete`        | 同上                                                               | 两侧各一个独立根            | 是（双侧等价门禁）  |
| `repeat`          | 同上，第二次完整 `loadSessions`（有意保留热缓存）                  | 各侧复用自己上一 phase 的根 | 是（双侧等价门禁）  |
| `archive-sidecar` | `sidecars: "all"`，开始前断言**所有归档会话都有有效 `.meta.json`** | **仅 fork 一个根**          | 否（fork I/O 门禁） |
| `archive-migrate` | `sidecars: "none"`，开始前断言**不存在任何 `.meta.json`**          | **仅 fork 一个根**          | 否（fork I/O 门禁） |
| `full-text`       | 同 `archive-migrate`                                               | **仅 fork 一个根**          | 否（fork I/O 门禁） |

两类阶段目的不同：前三个比“两侧结果一致”，后三个只验证 fork 自己的 I/O 契约（基线没有 sidecar 与 Full）。因此“每个阶段都先跑基线”是错的——只有双侧等价阶段才跑基线。

**同口径比较**：两侧都跑 `current` 与 `all` 两种 scope，筛选固定为 `all`（基线 `loadSessions(scope, cwd)` 天然等价）。fork 的 `active` 行集合必须等于基线结果中活跃子集的投影；`archived` 无等价物。

**门禁与机器无关**（任一不满足即失败，不是只记录）：

1. 每种 scope 下两侧的行数与标题集合相等。比较字段 `(path, rawId, name, messageCount, parentSessionPath, relation, created)` 与标题（两侧同施 4096 截断），**不比较 `allMessagesText` 与 `archiveDate`**；`rawId` 可为 `undefined`，两侧同为 `undefined` 才算相等（`info.id` 的派生值不参与，见 Decision 3）；`created` 的 `NaN`（或侧车里的 `null`）在两侧归一为同一 token 再比较。
2. `archive-sidecar` 阶段**只对归档树里 sidecar 有效的路径**断言零流式扫描（活跃树仍会扫描，不在该断言范围内）；`archive-migrate` 是**正向扫描门禁**，计数必须 > 0。
3. 首条 entry 读取的 `offset + length` 不超过 4 MiB。
4. 启动时从两个 loader 目录**向上走查** `node_modules/@earendil-works/pi-coding-agent/package.json`（该包 exports 只有 `import` 条件，不能用 `createRequire().resolve()`），真实目录与 version 必须一致且为 `1.4.0`，否则直接失败。

耗时不设门槛，仅记录。

### 13. 文档归属与审计口径

fork 文档放在 fork-only 的 `FORK.md`（上游 README 只有一行导航）。上游 README 的正文不承载 fork 内容，避免每次同步冲突。

`audit-fork-divergence.sh` 的 `checked/undeclared/stale` 只覆盖空白与删除类分歧，不证明"没有非预期实质改动"。因此额外要求：`audit-fork-divergence.sh --inventory pi-sessions` 输出的 `modified` 列表必须与 Decision 9 的接缝表逐条对齐（含 `package.json`），多一项或少一项都算失败。

## Risks / Trade-offs

- [`allMessagesText` 复用为可搜索首条文本且截断] → 在 `lite-session-info.ts` 顶部注明：展示回退与可搜索文本分离、两处有意差异；`reapplyOnSync` 记录"若上游改 `messageText()` 取值来源需重新对齐"。
- [sidecar 与 JSONL 不一致] → 四条有效性判据 + 全部写操作显式刷新；不稳定扫描不落盘；孤儿被忽略。
- [`archived` 视图的重复副本] → 真实 header 探测；无头尾巴不误隐藏。同 id 异名副本的收窄写进 `FORK.md`。
- [部分批次下误判子树规模] → 加载中拒绝归档/删除。
- [Full 模式把正文读进内存] → 仅显式开启、可取消、关闭即换对象释放、清空查询自动关闭。
- [fork 接缝过多] → 每处限制为"import + 一次调用"或"删一行调用"；提交前跑审计并要求 `undeclared=0`、`stale=0`，且 `--inventory` 与接缝表一致。
- [降级到旧版本] → 旧代码只读 `index.json`：升级后归档的会话没有索引条目，旧版本把 `archivedAt` 回退为 `modified`（显示更旧）；恢复/删除留下的旧条目按路径键查不到文件，不会被使用。无数据丢失。

### 14. 验证用的 SDK 必须落在声明支持范围内

`package.json` 声明 `@earendil-works/pi-coding-agent` 与 `@earendil-works/pi-tui` 为 `>=1.4.0 <2`，但仓库 catalog 是 `1.1.0`。若直接 `catalog:`，测试与 benchmark 就跑在**不受支持的宿主**上，新的输入分发与取消路径根本没被验证。

因此：devDependencies 显式钉 `1.4.0`（声明的最低支持版本），并在 `pnpm-workspace.yaml` 加与 `pi-goal-x` 同形的 overrides，使它的传递依赖也停在 `1.4.0`。仓库根的 catalog 保持 `1.1.0` 不变——其他包仍用它。

**基线 worktree 必须能解析到同一个 1.4.0**：本仓库是 hoisted 布局，仓库根的 `node_modules` 是 `1.1.0`，只有包内 `node_modules` 是 `1.4.0`。因此基线 worktree 放在 **`packages/pi-sessions/.baseline`**（加进 `.gitignore` / `.prettierignore`），checkout 命令为 `git worktree add packages/pi-sessions/.baseline <sha>`，这样 `.baseline/packages/pi-sessions/src/sessions.ts` 向上解析会先命中 `packages/pi-sessions/node_modules`（`1.4.0`）。

**解析一致性必须被强制**：bench 启动时从**两个 loader 文件各自的目录**向上走查 `node_modules/@earendil-works/pi-coding-agent/package.json`（不依赖 `createRequire().resolve()`，因为该包的 exports 只提供 `import` 条件），读取其 `version` 与真实目录；两者不一致或版本不是 `1.4.0` 则**直接失败**。只打印版本不算数。

两个 loader 的真实路径：fork 侧 `packages/pi-sessions/src/sessions.ts`；基线侧 `packages/pi-sessions/.baseline/packages/pi-sessions/src/sessions.ts`（worktree 是整个仓库，因此保留 `packages/pi-sessions` 前缀）。

## 规划评审边界与已接受的残余风险

本节是对**评审意见的正式回应**，不是补充设计。目的是把已达成的判断固定下来，避免同一类问题在后续轮次里以新的边缘形态反复出现。

规则：下列每一条都是**已评估并接受**的。若认为其中某条仍构成阻塞，请给出**可执行的判据**——一个能在本阶段（阶段 1–2，不含并发状态与占用检测）实现、且不破坏 A1–A14 中任一条的具体反例（夹具形态 + 期望断言 + 与哪条 requirement 冲突）。缺少这一形式的意见将按已接受处理，不再作为规划阻塞。

### 已接受（有意为之，不是缺陷）

1. **符号链接会话文件只读**：以符号链接形式存在的 `.jsonl` 永不被移动、删除、重命名，选中即拒绝。理由是搬走链接会让它悬空或指向无关文件，随后那份内容会被用来生成 sidecar。代价是用户不能通过 `/sessions` 归档一个"链接式"会话——这是有意的能力收窄，写进 `FORK.md` 限制清单。
2. **sidecar 按解析后的规范路径而非 inode 命名**：文件 symlink 共用其 realpath sidecar；不同 pathname 的硬链接分别拥有各自 sidecar，即使 dev/ino 相同。
3. **A4 的字段投影只有两项排除：`allMessagesText` 与 `firstMessage`（≤4096 字符截断）**。`allMessagesText` 被排除是因为浏览阶段有意不再构建完整正文——两条非空消息就能让基线与 fork 必然不同，这不是缺陷。`modified` **不在排除项里**：Pi 1.4.0 的 `getMessageActivityTime()` 本来就只取带 `content` 的 user/assistant，必须逐值相等。
4. **`firstEntryId` 没有分歧，要求逐行为忠实移植**：跳过空行/空白行、在第一条非空 entry 处停止；该 entry 是完整的畸形 JSON 时返回 `undefined`；候选位于 4 MiB 之外时同样返回 `undefined`。上游 `paths.firstEntryId()` 即如此，因此 A5 对这两种夹具断言的是**与基线相等**，不设 fork 专属预期。
5. **`index.json` 严格只读**，升级后不再写入。旧版本读不到新归档条目的后果是 `archivedAt` 显示更旧（降级到 `modified`），无数据丢失。
6. **恢复后再归档且期间无任何写入时复用旧 `archivedAt`**：允许，差异为一个往返，A8 已显式记录为接受行为。
7. **`clearPending()` 的全局 `.tmp` 读-改-写竞态属于阶段 3**。A8 的并发断言只针对 `writeSidecar()` 对不同路径并发，以及"`clearPending()` 失败不损坏已独立写好的 sidecar"。
8. **非 TUI 不做渐进显示、不做全文搜索**。非 TUI 的筛选仍然按树精确加载，但不存在 `ctrl+f` 语义。
9. **`archive-sidecar` 的零读取断言只覆盖归档树 sidecar 有效路径**。要求整个阶段零扫描会与"活跃会话仍需线性扫描（本阶段不消除）"直接冲突，因此不成立。

### 对评审方法的两点异议

1. **"每次操作后都必须能观测到某个新的失效"这一隐含要求不可实现**。`SessionManager` 的公开 API 没有变更通知，不做轮询/监听（A 系列已明确禁止常驻 watcher）。因此**外部对该进程不透明地替换同指纹文件**（不经由任何 fork 原语）只能靠"下次 stat 指纹 + 命中不信任"这条被动路径发现。A8 的夹具因此**必须经由生产操作**制造替换——harness 直接 `fs.renameSync()` 的情形已被设计判定为不可检测，不应作为阻塞项。
2. **`partial` 的语义边界**：`endMutation()` 的 `partial` 只表示"本次调用有子项失败"，不表示"磁盘处于未知状态"。后者由 `performed` + `touched` 表达。要求 `partial` 覆盖"任何未预期的失败形态"会退化为"永远保守失效"，与 A9 的复用要求冲突，故按现有三档执行。

## Migration Plan

无用户操作。升级后首次列出归档会话时，每条旧归档被解析一次并写出 sidecar（`archivedAt` 取自旧 `index.json`），此后只读 sidecar。`index.json` 保留但不写入。强制重建：删除对应 `.meta.json`。

回退兼容：见 Risks 最后一条；验证 `archive → restore → re-archive` 在 fork 下的结果与文档描述一致（旧版本重新归档会显示旧的 `archivedAt`）。
