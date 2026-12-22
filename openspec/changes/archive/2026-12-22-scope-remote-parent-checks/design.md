# Design

## Context

以下源文件相对 `packages/pi-sessions/src/fork/`。已有未提交草稿将带 includeSession 的查询统一改成浅列举，批量仍会逐树列项目顶层；不能把草稿测试结果当作新方案验收。批量调用方 batch-archive/plan.ts 已向 remote-parent-safety.ts 的 ambiguousRemoteParentKeys 传入 members，其他调用方 remote-operations.ts、pick-in-tui.ts、remote-shutdown.ts 不传。两类都可能使用 includeSession，不能仅以该过滤器区分批量。

## Goals / Non-Goals

**Goals:** 将批量远端请求量限定在当前树候选键及其匹配载荷范围内，保持两条路径使用相同校验和身份判定。

**Non-Goals:** 不重写本地索引、写前目标预检或传输，不引入跨树缓存、重试、并发调度、存储迁移或新配置。不禁止 storage/remote.ts 为确认冲突而检查特定目标伴生目录。

## Decisions

1. 在 remote-parent-safety.ts 按 members 是否提供分流。批量保留 eligibleRemoteParentSlugs 和本地安全过滤，按 slug 与文件名去重，空集合不查询。按现有顺序在 storage/remote-catalog.ts 用 remoteSessionLayout 构造路径，逐键调用 RcloneClient.stat 查询正文，不以目录扫描兜底。仅正文明确 not-found（已有分类的退出码 3/4）视为未命中；目录不是会话文件，保留后续目标冲突检查。命中后 stat 摘要，缺失或为目录报错。鉴权、网络、协议与超时异常向上传递。相较统一浅列举，远端无关文件数量不再影响请求范围。
2. 非批量沿用 listRemoteSessions 的文件名过滤，显式在父关系查询中仅列顶层，每个相关 slug 一次；利用清单提供的正文和摘要属性，而非逐个 stat 本地候选。普通浏览和严格恢复、删除保持原分支。两路复用 inspectRemoteSession 的新鲜摘要 cat、解析、布局和正文大小检查，不传浏览缓存和不完整伴生清单；有效摘要统一交 storage/remote-companion-check.ts 的 checkCompanions 逐项 stat，目录、缺失、大小未知或不符均阻断。异常条目与抛错沿原失败路径处理，随后沿用原身份比较和整树歧义跳过逻辑，不将冲突转成成功。
3. rclone/client.ts 在 timeout 分支仅用已知标志生成固定操作标签，普通 lsjson 表示顶层，另两种附 --stat 或 --recursive。保留错误种类、命令字段、实际毫秒数、脱敏及取消回收逻辑，不拼接路径或原始参数。相较延长等待，这能识别剩余瓶颈且不改变等待策略。

## Risks / Trade-offs

- [大树或大量伴生文件增加往返] → 对候选键去重，仅正文命中后查摘要，仅有效摘要触发伴生核验；不承诺固定耗时。
- [多次查询间远端变化] → 不复用跨树结果，命中后无法验证即失败，保留原写前复核和冲突检查；不提供原子快照。
- [原超时可能来自其他阶段] → 通过固定操作类型区分；独立预检仍可能超时，不改失败停止语义。
