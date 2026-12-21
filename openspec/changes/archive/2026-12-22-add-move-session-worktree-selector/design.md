# Design

## Context

`packages/pi-sessions/src/fork/move/` 下 `command.ts` 调用 `completeMove`，`ui.ts` 负责对话框补全并在预览前通过 `targetDirectory` 取得真实目录。`plan.ts` 已接收解析后的路径。无需新增入口。

命令补全回调只收到 prefix。`command.ts` 在 `registerMove` 的实例闭包中通过 `pi.on("session_start", ...)` 每次更新运行时 `ctx.cwd`，将该值传给 `completeMove`，替代 `process.cwd()`；首次取得上下文前不返回依赖目录的候选。`ui.ts` 继续直接使用 `ctx.cwd`，不从历史来源推断仓库。

## Goals / Non-Goals

共用当前 Pi cwd 下的 Git 视图，支持命令参数、交互输入和历史列表。排除通用变量系统、子目录拼接、工作树写操作及迁移执行层改造。

## Decisions

- 在 `target.ts` 复用现有 `git worktree list --porcelain -z`，以调用方 cwd 执行，按 NUL 字段、空字段记录边界解析，保留路径空格与记录顺序。主工作树仍取首记录并拒绝 bare；分支候选只取非 bare、非 detached 的 `branch refs/heads/` 记录，保留重复项用于歧义判断。
- 先识别精确 `$main-worktree` 与开头 `$worktree:`，后者取全部后缀区分大小写比较，不按 `/` 分割。空值、零匹配、多匹配、读取失败分别提示原因。唯一命中复用 realpath/stat 和目录身份检查。`./` 起始不进入选择器。沿用 UI 错误展示和预览确认，预览锁定已解析目录，不因随后分支切换改投其他目录。
- 命令 `completeMove` 用 `parseMove` 分离参数并恢复标志；`ui.ts` 改用共享的原始目标补全函数，直接传入未裁剪文本，不解析参数或建议标志。命令不接管编辑器，按原生回调时机响应 `$`、`$w`、`$m`。共享函数仅对 `$` 起始且可能匹配分支选择器的目标查询一次 Git。列出唯一且目录存在的分支，按完整选择器前缀过滤，沿用参数前缀恢复。裸保留前缀不进入文件补全，其他输入保留原有静态别名和路径补全，避免提供会被解释为选择器的同名目录。Git 不可用时省略动态项，提交时独立重新解析并报错。

## Risks / Trade-offs

同步 Git 查询可能增加补全延迟；限制在显式选择器输入，不引入跨请求缓存或后台刷新。保留前缀会改变少量字面路径的含义，文档明确 `./` 转义。仅修改 fork 自有文件，无需变更上游接口。
