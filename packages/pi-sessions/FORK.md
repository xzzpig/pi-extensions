# @xzzpig/pi-sessions：fork 行为

本包基于上游 `Sion10032/pi-sessions` 0.2.0，增加渐进式目录与按需全文搜索。归档状态仍**只由 JSONL 所在目录**决定；sidecar 丢失或损坏不会把活跃会话变成归档。

## 归档 sidecar 与迁移

每个归档 `sessions-archive/<cwd-slug>/x.jsonl` 的元数据保存在同目录 `x.meta.json`。文件级 JSONL 符号链接仅供读取，并使用物理目标的 sidecar；安全的同树目录别名可以用于操作，操作前会验证物理身份。不同路径的硬链接各有自己的 sidecar；涉及共享 inode 的写操作会先撤销受影响 sidecar，再尽力重建。

| 字段                                                | 含义                                                                         |
| --------------------------------------------------- | ---------------------------------------------------------------------------- |
| `version`                                           | 格式版本，当前为 `1`                                                         |
| `id`、`idPresent`、`idNegativeZero`                 | 原始 header ID、是否存在，以及 `-0` 的无损编码                               |
| `name`、`cwd`、`parentSessionPath`、`parentPresent` | 名称、工作目录、父路径以及父路径字段是否存在；区分缺失与显式 `null`          |
| `firstEntryId`、`firstMessage`                      | 首条非 header entry ID 和首条用户消息预览；无值为 `null`，预览最多 4096 字符 |
| `created`、`modified`、`archivedAt`                 | 创建、活动和归档时间；无法表示的前两者为 `null`，归档时间是可解析 ISO 字符串 |
| `messageCount`                                      | 消息数量                                                                     |
| `jsonl`                                             | JSONL 的 `size`、`mtimeMs`、`dev`、`ino` 指纹                                |

版本、必需字段、类型、日期或指纹不合格时，只重建受影响会话；扫描中持续变化或存在未终止的损坏尾行时，行仍可见但不会认证 sidecar，后续加载会重试。删除某个 `.meta.json` 可在**下次打开 picker**时强制重建；已打开 picker 的已缓存目录是快照，不会因为外部删除 sidecar 立即重扫。有效 sidecar 的归档列表不读取对应 JSONL 内容。孤立 sidecar 不创建会话行。

旧 `sessions-archive/index.json` 仅作为只读迁移输入，**只有原始 ID 为字符串且与条目严格匹配、归档时间不早于 JSONL mtime** 时才采用；否则依次回退到活动时间和文件 mtime。fork 不写该索引。旧版本读取不到新 sidecar 的日期，降级使用旧版本时归档日期可能显示为活动时间；会话文件仍可直接使用。

## 浏览、搜索与按键

TUI 先挂载 picker，再按批次加载当前 scope 和归档筛选所需的目录；活跃 JSONL 仍需线性扫描一次以取得消息计数及预览。同一进程的未变活跃文件可复用摘要，归档 sidecar 有效时无需读归档正文。归档/恢复/删除确认范围由磁盘上的实际操作计划决定，不依赖屏幕已显示的行。

| 输入                                | 行为                                                                                                      |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `ctrl+f`                            | 在 Title 与按需 Full 正文搜索间切换；优先于搜索框的向右移动，可用右方向键替代                             |
| `app.tools.expand`（默认 `ctrl+o`） | 等价切换；可通过 Pi 的 `keybindings.json` 重绑定                                                          |
| `ctrl+f` → `esc` → `ctrl+o`         | 如果宿主 alt-screen 先消费 `ctrl+f` 并打开搜索浮层，先按 `esc` 关闭浮层并把焦点还给 picker，再按 `ctrl+o` |

Full 显式开启后只扫描当前 scope 和筛选所含的 JSONL；结果逐步到达。关闭 Full 或清空查询会中止正文读取、释放正文并恢复 Title；切换 scope/filter 会释放旧范围正文并重新加载。非 TUI 的 `select`/`print` 回退只支持静态列表和恢复，不提供渐进显示或全文切换。

安全正文读取要求宿主支持 `O_NONBLOCK`、`O_NOFOLLOW` 和可验证已打开 fd 物理归属的 `/proc/self/fd`。能力不足时 Full 明确拒绝并提示，不退化为可能阻塞或跟随链接的读取。目录、metadata 和 JSONL 能力独立：可安全读取 metadata 但无法读取 JSONL 时，已有有效 sidecar 的归档仍可显示；metadata 也不安全时无法安全列出该归档。

## 限制与已接受的残余风险

以下九条与设计的“已接受（有意为之，不是缺陷）”逐条对应：

1. **符号链接会话文件只读**：以符号链接形式存在的 `.jsonl` 永不被移动、删除、重命名，选中即拒绝。理由是搬走链接会让它悬空或指向无关文件，随后那份内容会被用来生成 sidecar。代价是用户不能通过 `/sessions` 归档一个"链接式"会话——这是有意的能力收窄，写进 `FORK.md` 限制清单。
2. **sidecar 按解析后的规范路径而非 inode 命名**：文件 symlink 共用其 realpath sidecar；不同 pathname 的硬链接分别拥有各自 sidecar，即使 dev/ino 相同。
3. **A4 的字段投影只有两项排除：`allMessagesText` 与 `firstMessage`（≤4096 字符截断）**。`allMessagesText` 被排除是因为浏览阶段有意不再构建完整正文——两条非空消息就能让基线与 fork 必然不同，这不是缺陷。`modified` **不在排除项里**：Pi 1.4.0 的 `getMessageActivityTime()` 本来就只取带 `content` 的 user/assistant，必须逐值相等。
4. **`firstEntryId` 没有分歧，要求逐行为忠实移植**：跳过空行/空白行、在第一条非空 entry 处停止；该 entry 是完整的畸形 JSON 时返回 `undefined`；候选位于 4 MiB 之外时同样返回 `undefined`。上游 `paths.firstEntryId()` 即如此，因此 A5 对这两种夹具断言的是**与基线相等**，不设 fork 专属预期。
5. **`index.json` 严格只读**，升级后不再写入。旧版本读不到新归档条目的后果是 `archivedAt` 显示更旧（降级到 `modified`），无数据丢失。
6. **恢复后再归档且期间无任何写入时复用旧 `archivedAt`**：允许，差异为一个往返，A8 已显式记录为接受行为。
7. **`clearPending()` 的全局 `.tmp` 读-改-写竞态属于阶段 3**。A8 的并发断言只针对 `writeSidecar()` 对不同路径并发，以及"`clearPending()` 失败不损坏已独立写好的 sidecar"。
8. **非 TUI 不做渐进显示、不做全文搜索**。非 TUI 的筛选仍然按树精确加载，但不存在 `ctrl+f` 语义。
9. **`archive-sidecar` 的零读取断言只覆盖归档树 sidecar 有效路径**。要求整个阶段零扫描会与"活跃会话仍需线性扫描（本阶段不消除）"直接冲突，因此不成立。

另有以下兼容与安全边界：

- **嵌套 JSONL 别名与伴生目录**：为保留同树嵌套 JSONL 的只读别名和确认阶段的目录探测范围，插件不会全树枚举别名。若独立会话的物理 JSONL 同时位于另一会话的伴生目录内，或被伴生 metadata 链接指向，它可能被作为 metadata 读取，或随伴生目录一起移动、删除。**不要把独立会话 JSONL 放入其他会话的伴生目录，也不要将伴生 metadata 指向会话 JSONL。**
- **恢复时的 pending 清理**：沿用上游按文件名 UUID/GUID 后缀清理 pending 的行为。若文件被复制或重命名，导致后缀碰巧与另一个会话的 pending 键一致，恢复时可能误清那条延迟归档请求；被误清的会话文件不会因此被删除，但关闭时可能不再自动归档。
- 没有跨实例活跃占用检测；同一文件被多个 Pi 进程打开时仍由用户协调。`index.json` 与 pending state 的跨进程事务/锁不在本阶段。
- 不跨 cwd 递归归档 pi-subagents 派生会话；自定义 `--session-dir` / `PI_CODING_AGENT_SESSION_DIR` 仍不纳入常规目录浏览。
- 按原始 ID 去重，只有真值且严格相等才视为同一身份；同 ID 的异名副本可能被收窄为一行，数值 `7` 与字符串 `"7"` 不相等。`all` 可在两树合并后按 ID 去重；`archived` 单树筛选只能检查同路径的活跃孪生副本，不能压制不同文件名的同 ID 活跃副本。对象、数组、非有限数 ID 或既非字符串也非 `null` 的 `parentSession` 不列出；SDK 打开与重命名还要求字符串 ID。
- 有意不增加持久全文索引、数据库、daemon、轮询或文件监听。未经过本 fork 操作的外部原地同指纹写入不能依赖进程内缓存主动发现；`/undo`、延迟 `/archive` 仍沿用原有语义。
- Pi 的 path-only SDK 不能原子防止规范路径在最终切换调用期间被外部替换；picker 传入的是先前验证的规范路径，目录别名重定向不会被当成新目标。目录 fd 的最终路径检查与随后的 `readdir` 系统调用之间也不能原子阻止外部移动目录。
