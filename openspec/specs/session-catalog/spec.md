# session-catalog Specification

## Purpose

定义会话目录如何被加载、如何为已归档会话保存列表元数据，以及浏览与搜索分别需要读取多少会话内容；它约束 `/sessions` 的可见行为，而不是内部实现。

## Requirements

### Requirement: 会话列表渐进打开

在 TUI 中打开 `/sessions` 时，picker MUST 在会话加载完成之前就显示出来，已加载的会话 MUST 分批出现并保持可用，加载进度 MUST 可见。关闭 picker 或切换作用域 MUST 中止进行中的加载。

不支持自定义组件的模式（如 `ctx.ui.select` 降级路径）不要求渐进显示，可以继续先完成加载再展示。

#### Scenario: 大量会话时立即打开

- **WHEN** 用户在一个会话数量很大的目录执行 `/sessions`
- **THEN** picker 立即出现并显示加载进度，已加载的会话逐批渲染，而不是等待全部会话加载完成

#### Scenario: 加载中关闭 picker

- **WHEN** 加载仍在进行时用户按 `esc`
- **THEN** picker 立即关闭，进行中的加载被中止，且不会在关闭后再弹出错误提示

#### Scenario: 非 TUI 降级路径

- **WHEN** 宿主不提供自定义组件，`/sessions` 走 `ctx.ui.select` 列表
- **THEN** 支持安全读取能力时它先完成加载再展示，默认包含活跃与归档会话；缺少安全 fd-path 能力时按能力降级跳过无法安全读取的行、提示且零禁止读取

### Requirement: 只加载筛选条件需要的目录树

加载范围 MUST 由归档筛选与作用域共同决定：`active` MUST NOT 枚举或流式扫描归档树，`archived` MUST NOT 枚举或流式扫描活跃树，`all` 两者都扫描；`current` 只读当前工作目录对应的子目录，`all` 读全部子目录。

这条 I/O 契约对 TUI 与非 TUI 入口都适用；只有“渐进显示”是 TUI 专属。非 TUI 入口显式指定 `active`/`archived` 时 MUST 只加载对应的树。

`archived` 视图允许对活跃树中的具体孪生路径做逐路径 `stat` 与 header 探测，但 MUST NOT 枚举活跃目录。对**本次请求之外**的父会话（可能在另一棵树或另一个 cwd），系统 MAY 做有界探测（`stat`、header、首条 entry 读取），但 MUST NOT 对其流式扫描。

#### Scenario: 所选同树文件别名的读取边界

- **WHEN** `current(A)` 的所选 `A/y.jsonl` 是指向同树 `B/x.jsonl` 的文件链接
- **THEN** 作用域只允许枚举 A、不枚举 B；MAY 为这条所选逻辑行读取 B 的物理目标（包括 Full）
- **AND** 若该链接改指另一棵树，MUST NOT 为该无效别名读取目标内容；若目标本身是独立的范围内行，仍 MAY 为该独立行读取

#### Scenario: active 筛选不触碰归档

- **WHEN** 归档筛选为 `active` 时打开或刷新列表
- **THEN** 系统不枚举 `sessions-archive/` 的目录、不对其中的会话做流式扫描，列表只包含活跃会话

#### Scenario: archived 筛选不触碰活跃会话

- **WHEN** 归档筛选为 `archived` 时打开或刷新列表
- **THEN** 系统不枚举活跃目录、不流式扫描活跃会话的 JSONL，列表只包含归档会话

#### Scenario: 非 TUI 入口的显式筛选

- **WHEN** 在不支持自定义组件的模式执行 `/sessions active`
- **THEN** 系统不枚举或流式扫描归档树

### Requirement: 切换筛选按需补充加载

改变归档筛选或作用域时，系统 MUST 只加载尚未加载的部分，MUST NOT 重新枚举目录或重新流式扫描已缓存的目录；切回先前的作用域 MUST 复用其结果。每个缓存条目对应一个（目录树、工作目录子目录）组合，发布结果 MUST 只包含当前请求覆盖的组合。

已有缓存时仍 MAY 发生有界探测（`stat`、header、首条 entry 读取），例如一个先前不存在的父会话出现后需重算关系；“复用”指的是不重新枚举目录、不重新流式扫描。例外是“待写元数据的按文件重试”（见“已缓存目录的快照与自愈边界”）：它 MAY 对列出的待写文件重新流式扫描，预算与一般的不稳定规则一致——**最多两次**（第二次仅在第一次前后指纹不一致时发生）。

#### Scenario: 从 current 切到 all

- **WHEN** 列表已加载当前目录的活跃会话后用户把作用域切到 `all`
- **THEN** 系统只枚举并加载其它工作目录子目录，当前目录对应的条目不被重新读取，合并后的列表包含两者的会话

#### Scenario: 切回已加载的作用域

- **WHEN** 用户从 `all` 作用域切回此前已加载过的 `current` 作用域
- **THEN** 列表直接使用已有结果呈现，不再枚举目录、不再流式扫描；允许的有界探测（`stat`/header/首条 entry）不受影响

### Requirement: 已缓存目录的快照与自愈边界

已缓存的目录在 picker 打开期间 MUST 表现为快照：外部删除 sidecar 或改动会话文件 MUST NOT 在缓存命中时触发校验或重建。自愈 MUST 只发生在重新打开 picker、变更操作后的失效、以及待写元数据的按文件重试。

重新打开 picker MUST 重新枚举目录；MUST NOT 重新解析“未变化且已有可用元数据”的会话。归档会话的 sidecar 缺失或无效时，即使 JSONL 未变化也 MUST 重建。

#### Scenario: 缓存命中时不校验磁盘

- **WHEN** picker 保持打开，外部删除某归档会话的 sidecar 后用户在 `active`/`archived` 之间来回切换
- **THEN** 已缓存的目录不被重新枚举，也不因 sidecar 消失而重建该行

#### Scenario: 重新打开时的三种情形

- **WHEN** 关闭并重新打开 picker
- **THEN** 未变化的活跃会话不重新解析、sidecar 有效的归档会话不读取其 JSONL、sidecar 缺失或无效的归档会话被重建一次

#### Scenario: 待写元数据按文件重试

- **WHEN** 某个会话上次因文件在变或写入失败而没有落盘元数据
- **THEN** 再次进入该目录时只对该文件重新流式扫描并补写，不枚举目录、不扫描其它文件；**扫描预算最多两次**（第二次仅在第一次前后指纹不一致时发生），第二次稳定且尾部可认证才写出并移出队列；仍不稳定或尾部不可认证则保留在队列

### Requirement: 浏览不读取完整消息正文

为构建会话列表，系统 MUST NOT 提取或保留会话的全部消息正文。列表所需信息 MUST 限定为：会话 id、名称、工作目录、父会话路径、首条用户消息、创建与修改时间、消息数量、首条 entry 的 id，以及文件自身的 size 与 mtime。首条用户消息作为标题回退与默认搜索语料时 MUST 限制在固定长度内。

构建行时允许对这些有界探测（不属于正文提取）：`stat`、每个目录一次 `readdir`、每记录一次 4KB header 探测、每记录一次有界的首条 entry 读取，后者允许作用于该记录的父会话（可能位于另一棵树）。除这些探测外，MUST NOT 对流式读取请求未覆盖的树。

#### Scenario: 普通浏览的安全打开能力不足

- **WHEN** 宿主缺少安全非阻塞 nofollow 打开语义且普通会话需要扫描内容
- **THEN** MUST 跳过受影响的扫描行并提示能力不足，MUST NOT 阻塞或不安全读取；有效 sidecar 仍可按安全 metadata 规则显示
- **AND** 仅缺 fd-path introspection 时亦禁止 JSONL 内容扫描与迁移、提示能力不足；仅当独立 metadata fd 归属能力仍可用时安全现有 sidecar 可显示；metadata 能力也缺失则行跳过并提示，Full 显式拒绝

#### Scenario: 长会话参与列表

- **WHEN** 列表包含一个包含大量消息的会话
- **THEN** 该会话的消息正文不会被拼接或保留，列表仍正确显示标题、消息数量、时间与父子关系

#### Scenario: 重复打开列表

- **WHEN** 在同一进程中再次打开列表且会话文件未变化
- **THEN** 已有可用元数据的会话不重新解析（活跃会话命中扫描缓存、归档会话 sidecar 有效）；归档会话 sidecar 缺失或无效时仍按其自愈规则重建

### Requirement: 归档会话使用独立 sidecar 元数据

每个已归档**可变会话** MUST 在同目录下拥有一个与它同名的 `<session>.meta.json`，内容为构建列表所需的元数据，MUST NOT 包含聊天正文。该文件 MUST 以独立临时文件名原子写入。

以下三类是上述规则的显式例外（见对应场景）：符号链接会话按 `realpath` 命名 sidecar、被拒绝的会话不产生 sidecar、持续不稳定的会话不写 sidecar。普通最佳努力写入或操作后的清理失败 MUST NOT 使列表或已完成的文件移动失败（操作前撤销失败例外见生命周期要求）；缺失的元数据按下次访问时重建处理。没有对应 JSONL 的 `.meta.json` MUST 被忽略，不产生列表行。

#### Scenario: 归档硬链接有各自 sidecar

- **WHEN** 两个不同归档 pathname 是指向同一 inode 的硬链接
- **THEN** 各使用各 pathname 同目录的 sidecar；fork 修改 inode 前 MUST 撤销全部关联 sidecar，失败则拒绝修改

#### Scenario: 符号链接会话的 sidecar 按物理路径命名

- **WHEN** 归档树里 `A/y.jsonl` 是指向 `B/x.jsonl` 的符号链接
- **THEN** MUST 只产生 `B/x.meta.json`，MUST NOT 产生 `A/y.meta.json`
- **AND** 当 `B/x.jsonl` 被同指纹替换并清除 `B/x.meta.json` 后，冷重开 `A` 侧不得认证旧名称与旧 id

#### Scenario: 被拒绝的会话不产生 sidecar

- **WHEN** 一个文件是合法 JSON，但某行 `type: "message"` 缺少 `message` 字段
- **THEN** 按 SDK 语义整个会话被拒绝：不产生列表行，也不产生 sidecar

#### Scenario: 尾部撕裂内容不可认证

- **WHEN** JSONL 最后非空行在 EOF 未终止且不是完整合法 JSON
- **THEN** 列表 MAY 展示可解析摘要但 MUST NOT 写出有效 sidecar；即使文件指纹稳定，冷重开和自愈也遵循此规则，直到内容修复

#### Scenario: 持续不稳定的会话不写 sidecar

- **WHEN** 扫描前后 `stat` 得到的 `size`/`mtimeMs` 不一致，且**重试一次完整扫描后仍然不一致**
- **THEN** 该行仍然可见，但不写 sidecar
- **AND** 若只是首次扫描期间发生变化、重试后前后一致且尾部可认证，则 MUST 正常写出 sidecar；稳定但尾部不可认证仍不得写
- **AND** 对 `pendingWrites` 里的待写文件同样适用**两次扫描**的预算（不是一次）：第二次稳定则写出并把它移出队列，仍不稳定则保留在队列里

#### Scenario: 归档时生成 sidecar

- **WHEN** 一个会话被归档
- **THEN** 归档目录中出现对应的 `.meta.json`，其字段与该会话的列表信息一致，且不包含任何消息正文

#### Scenario: 并发写入不同会话的 sidecar

- **WHEN** 两个进程同时为两个不同的归档会话写入 sidecar
- **THEN** 两个 sidecar 都正确写入，互不覆盖

（全局 `pendingArchive` 的并发竞态不在本能力范围内，由后续阶段处理。）

### Requirement: 归档列表不读取已有 sidecar 的 JSONL

当归档会话的 sidecar 存在且有效时，系统 MUST 只依据 sidecar 与其文件属性构建该行，MUST NOT 读取该会话 JSONL 的任何内容（仅允许 `stat` 校验指纹）；header 探测与首条 entry 读取只允许作用于其它行的孪生路径与请求之外的父会话。当该会话同时是另一行的父会话且处于同一请求内时，其 `firstEntryId` MUST 从 sidecar 取得，同样不读 JSONL。

#### Scenario: 数百 MB 的归档会话

- **WHEN** 归档树中存在数百 MB 的已归档会话且其 sidecar 有效
- **THEN** 列出归档会话时不对这些 JSONL 做任何流式扫描，列表仍显示正确标题、时间与消息数量

#### Scenario: 有效 sidecar 的会话是另一行的父会话

- **WHEN** 一个 sidecar 有效的归档会话是另一行记录的父会话，且其 `firstEntryId` 为显式 `null`
- **THEN** 判断该子行的 fork/subagent 关系时不读取父会话的 JSONL，仍得出与读取一致的结果

#### Scenario: 父会话 sidecar 缺少 firstEntryId

- **WHEN** 一个归档父会话的 sidecar 指纹匹配但缺少 `firstEntryId` 字段
- **THEN** 若它属于本次请求（如 `archived` 筛选），它被视为无效并重建；若它不在本次请求内（如 `active` 筛选），系统改用有界首条 entry 读取，而不去流式扫描被排除的树

### Requirement: sidecar 兼容与自愈

sidecar 缺失、损坏或与 JSONL 的 size/mtime 不一致时，系统 MUST 只重新解析对应会话并重写该 sidecar，MUST NOT 因此重新解析其他会话。字段存在但取值非法（如消息数为负、时间不可解析、必需字段缺失）MUST 与损坏同等对待。`created` 与 `modified` 允许为 `null`（分别对应 header 时间戳不可解析、SDK 给出 `Invalid Date`），`null` 是合法取值而非“不可解析”；非 `null` 时才要求可解析。

#### Scenario: null 时间戳的 sidecar 被接受

- **WHEN** 一个归档会话的消息时间戳超出范围（如 `8640000000000001`），其 sidecar 里 `modified` 为 `null`
- **THEN** 该 sidecar MUST 被判为有效并被直接使用，MUST NOT 因“时间不可解析”而重建或重新解析 JSONL

#### Scenario: 元数据安装失败与身份丢失

- **WHEN** JSONL 身份稳定且摘要可安全读取，但 sidecar 安装发生普通 I/O 故障或宿主不支持安全安装
- **THEN** 行仍可见、保留 pending 且不写 sidecar；普通 I/O 故障静默降级，不支持安全安装时一次提示能力不足；若物理身份或目录归属丢失，则 MUST 丢弃摘要且不发布

#### Scenario: sidecar 损坏

- **WHEN** 某个归档会话的 sidecar 内容无法解析
- **THEN** 系统仅重建该会话的 sidecar，列表仍显示该会话，其他会话的 sidecar 不受影响

### Requirement: 旧归档的归档时间迁移

旧版本归档 MUST 在首次访问时按需生成 sidecar，并 MUST 仅在旧 `sessions-archive/index.json` 条目可信时沿用其归档时间——条目带会话 id、id 匹配、且归档时间不早于 JSONL 的 mtime。不可信或缺失时回退 `modified ?? JSONL 的 mtime`（`modified` 为 `null` 时用 mtime），因此 `archivedAt` MUST 始终是有效 ISO。系统 MUST NOT 写入 `index.json`。

#### Scenario: 旧归档迁移

- **WHEN** 升级后首次列出由旧版本归档、只有 `index.json` 条目的会话，且条目 id 与会话一致、条目归档时间不早于该 JSONL 的 mtime
- **THEN** 系统为该会话生成 sidecar，其归档时间取自 `index.json`，而不是文件修改时间

#### Scenario: 同一路径被重新归档且期间有新写入

- **WHEN** 一个会话被恢复、继续使用（mtime 因此晚于旧归档时间）后又被归档到同一路径，而新 sidecar 写入失败
- **THEN** 下次重建不会继承旧归档时间（旧条目的归档时间早于当前 mtime，因而不被采用），且 `index.json` 保持不变

#### Scenario: 恢复后未使用就重新归档

- **WHEN** 一个会话被恢复后没有任何新写入就被再次归档，且存在可信旧 `index.json` 条目
- **THEN** 若新 sidecar 写入成功，归档时间是本次归档时间；只有在新 sidecar 写入失败、只能依靠旧条目重建时，才会沿用旧归档时间（mtime 未变、旧条目仍可信）；这是已记录并接受的行为

### Requirement: sidecar 随归档操作同步

归档、恢复、重命名、删除以及归档冲突处理成功后 MUST 使 sidecar 与对应 JSONL 一致：恢复与删除后 MUST 不再有可被使用的 sidecar，归档会话重命名后 MUST 不返回旧的名称，冲突时被替换下来的旧文件 MUST NOT 让它的元数据被当作新文件的元数据。

sidecar 的普通最佳努力写入或操作后清理失败 MUST NOT 使列表或已完成的文件移动失败（操作前撤销失败例外见下）；失败后 MUST 退化为“下次重建”或“被忽略”，不得返回错误的行。

阻塞性 sidecar 失败包括：硬链接 inode 写入（含续写）前撤销任一关联 sidecar 失败须拒绝写入；归档 rename 的旧 sidecar 在 SDK 写前撤销失败时必须拒绝且 JSONL 不变；以及任何 JSONL 被移动到**归档树**的某个路径之前，该路径上残留的 sidecar MUST 先被清除；该清除失败时 MUST 不完成这次移动，以免新文件继承旧文件的元数据。活跃目录里的残留 sidecar MUST 被忽略，归档状态仍只由目录位置决定。

#### Scenario: 归档后重命名（元数据重写成功）

- **WHEN** 用户在归档列表中重命名一个会话，且元数据重写成功
- **THEN** 列表立即显示新名称，磁盘元数据在重命名时重建一次（保留原归档时间），之后刷新列表不需要重新解析 JSONL

#### Scenario: 归档后重命名（元数据重写失败）

- **WHEN** 会话文件已追加新的名称，但随后的元数据重写失败
- **THEN** 旧元数据已在修改 JSONL 前移除（移除失败则拒绝修改），下次列表重建出**新名称**；归档时间按文档回落（可信任的旧索引条目 → 否则最后修改时间），且刷新**绝不返回旧名称**

#### Scenario: 恢复归档会话

- **WHEN** 一个归档会话被恢复回活跃树
- **THEN** 它的 sidecar 随之移除或变成被忽略的孤儿，归档列表中不再出现该会话

#### Scenario: 冲突替换后不返回旧元数据

- **WHEN** 归档目标位置已有同名文件并被改名让位
- **THEN** 新文件不会拿到旧文件的 sidecar 元数据（即使两个文件的 size 与 mtime 相同）

### Requirement: 归档状态只由目录位置决定

会话是否已归档 MUST 只由它的 JSONL 位于 `sessions/` 还是 `sessions-archive/` 决定；sidecar 或 `index.json` MUST NOT 影响归档状态。

#### Scenario: sidecar 存在但文件在活跃树

- **WHEN** 某个活跃会话旁边残留了一个 sidecar
- **THEN** 该会话仍被视为活跃会话，不出现在归档筛选结果中

### Requirement: 全文搜索按需加载

默认搜索 MUST 只覆盖名称、会话 id、工作目录与首条用户消息。在支持安全非阻塞打开的宿主上，会话正文 MUST 仅在用户显式启用全文搜索后读取，读取 MUST 可取消、可渐进显示结果，且 MUST 只覆盖当前作用域与当前归档筛选共同决定的范围。模糊、短语与 `re:` 正则三种查询语法在两种模式下 MUST 保持一致。

全文搜索的启用方式 MUST 至少有一种不依赖可能被宿主提前消费的按键；查询被清空时 MUST 自动退出全文模式并释放正文。

关闭全文搜索 MUST 只中止正文扫描，中止目录加载 MUST NOT 同时中止正文扫描。关闭 picker 或切换范围属于共享生命周期事件，MUST 同时中止目录加载与正文扫描并释放已加载正文。

#### Scenario: 宿主不支持安全非阻塞打开

- **WHEN** 宿主无法提供 `O_NONBLOCK` 和 `O_NOFOLLOW` 所要求的安全打开语义
- **THEN** Full MUST 显式拒绝并提示原因，MUST NOT 退化到可能阻塞或跟随链接的读取

#### Scenario: 命中不在标题中的正文

- **WHEN** 用户启用全文搜索并输入一段只出现在会话中段正文里的文字
- **THEN** 该会话出现在结果中，且未启用全文搜索时同一查询不会读取会话正文

#### Scenario: 空会话不被标题搜索误命中

- **WHEN** 一个只有 header、没有任何用户消息的会话，且名称、ID、cwd 等其他可搜索字段均不匹配该表达式，用户输入 `re:^\(no messages\)$`
- **THEN** 该会话不匹配（sidecar 里 `firstMessage` 为 `null`，可搜索文本为空）；而一条首条用户消息真的写着 `(no messages)`（含字面括号）的会话仍能匹配，即使它从有效 sidecar 加载或刚从全文模式退出

#### Scenario: 宿主消费了全文搜索键

- **WHEN** 宿主把 `ctrl+f` 当成自己的搜索键消费，并让宿主搜索浮层取得焦点
- **THEN** 关闭该浮层（`esc`）后焦点 MUST 回到 picker；支持安全 Full 的宿主上 `ctrl+o` MUST 能开启全文搜索，不支持的宿主 MUST 显式提示并拒绝
- **AND** `FORK.md` 的键位表 MUST 记录这条操作序列

#### Scenario: 取消全文搜索

- **WHEN** 全文搜索仍在读取会话正文时用户关闭该模式或关闭 picker
- **THEN** 读取立即中止，已产生的正文数据被释放

### Requirement: 破坏性操作的确认范围取自实际集合

归档与删除的确认 MUST 反映实际会被移动或删除的会话集合，包括当前视图隐藏的会话（例如因存在活跃孪生而被隐藏的归档子会话），MUST NOT 只用已加载记录的子树计数。确认 MUST 区分归档、恢复、删除三种操作各自的规则（受保护分支的排除、恢复时已存在活跃目标的跳过、删除时孪生文件的纳入），并 MUST 与操作实际处理的集合一致。

当操作无法执行时（恢复目标已存在、命中受保护路径、当前会话），系统 MUST 报告该理由而不是给出一个数量；当前会话的归档仍按延迟归档处理。一旦能向视图提供基于磁盘的计划，它 MUST 同时作为确认数字与拒绝理由的唯一依据，不得再用已加载记录另行判定（否则跨工作目录的已加载子会话会错误地拒绝一次实际不会触及它的删除）。

列表仍在加载时，系统 MUST 拒绝归档与删除操作并提示等待。

#### Scenario: 隐藏的归档子会话

- **WHEN** `archived` 筛选下列表加载完成，一个归档父会话的子会话因存在活跃孪生而不可见，用户对该父会话按 `ctrl+d`
- **THEN** 确认行显示包含该子会话及其孪生的真实数量，而不是只写“this session”

#### Scenario: 同一行上的两种操作

- **WHEN** 对同一个归档行分别请求恢复与删除
- **THEN** 两者按各自的规则给出结果：恢复可能因活跃目标已存在而拒绝，删除则纳入孪生并计算数量

#### Scenario: 确认数字与实际操作一致

- **WHEN** 文件未在确认与执行之间发生变化，I/O 全部成功且执行未因完整 entry 内容冲突、ID 缺失/为空/重复或续写目标尾部撕裂而拒绝，同一夹具上分别计算确认计划与实际执行的归档/恢复/删除
- **THEN** 两者的会话集合完全相同（受保护分支、已有活跃目标、孪生文件的处理规则一致）

#### Scenario: 有界计划无法判定的续写内容冲突

- **WHEN** 未变更的夹具中 header/链可通过有界计划检查，但窗口外同 ID 条目内容不同、条目 ID 缺失/为空/重复，或续写目标尾部撕裂导致执行拒绝
- **THEN** 计划 MAY 显示候选数，执行 MUST 拒绝并通知内容冲突，保留双方文件；不以集合相等作为该情况的验收

#### Scenario: 确认后集合发生变化

- **WHEN** 确认行打开后，磁盘上新增了一个属于该子树的会话，用户随后确认
- **THEN** 操作按实际集合执行，并在通知里报告真实的移动/删除数量，而不是沿用确认行的数字

#### Scenario: 父行先于子行出现

- **WHEN** 父会话已渲染、它的子会话尚未加载完成，用户按 `ctrl+d`
- **THEN** 系统拒绝删除并提示等待加载完成，不会进入一个低估范围的确认行

### Requirement: fork 接缝与上游字节稳定

本能力 MUST 由 fork-only 模块实现。上游文件 MUST 只承载导入与调用接缝，MUST NOT 被重新格式化或顺手重构；未列入接缝清单的上游文件 MUST 与记录的 subtree 基线字节一致。每项同步时需重应用的适配 MUST 记入 `subtrees/pi-sessions.json` 的 `reapplyOnSync`，每项永不重新引入的决定 MUST 记入 `doNotReintroduce`，并通过 fork-divergence 审计。

#### Scenario: 按记录的基线重放接缝

- **WHEN** 针对记录的上游提交运行 fork-divergence 审计与清单比对
- **THEN** `modified` 文件列表与接缝清单逐条一致，未列入清单的上游文件与该提交字节一致

（这只是对当前工作树的核验，不是“同步时 fork-only 模块无需改动”的保证：若上游改动了 fork 模块所镜像的解析逻辑或 SDK 行为，同步时仍须按 `reapplyOnSync` 手工重新对齐。）

#### Scenario: 分歧可审计

- **WHEN** 运行仓库的 fork-divergence 审计
- **THEN** 该包报告非零 `checked`、零未声明分歧与零过期条目
