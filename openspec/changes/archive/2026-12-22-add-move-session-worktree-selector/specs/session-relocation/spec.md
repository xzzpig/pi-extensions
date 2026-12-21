# Spec Delta

## Purpose

从当前 Pi 工作目录所在仓库按分支选择已有迁移目标。

## ADDED Requirements

### Requirement: 按已检出分支选择工作树

系统 MUST 在 `/move-session`（含 `--family`）及 `/sessions` Ctrl+G 中按当前 Pi cwd 所属仓库的本地已检出分支全名解析裸 `$worktree:` 后的全部文本，且仅接受唯一匹配的已有目录。系统 MUST NOT 创建工作树、切换分支或绕过既有预览与确认。

#### Scenario: 分支与主工作树分离

- **WHEN** 主工作树检出 trunk，另一工作树检出 main
- **THEN** `$worktree:main` 指向后者，`$main-worktree` 仍指向前者

#### Scenario: 历史来源与斜杠分支

- **WHEN** 历史会话原目录已删除，当前仓库有分支 `feature/foo` 检出到目录 `other`，用户输入 `$worktree:feature/foo`
- **THEN** 使用 `other` 进入既有预览，不按目录名匹配或解释为分支加子目录

#### Scenario: 无法唯一定位

- **WHEN** 分支为空、未检出、仅有 detached HEAD、匹配多条记录、Git 查询失败或目标目录无效
- **THEN** 提示错误并停止迁移，不回退到同名目录

#### Scenario: 字面路径

- **WHEN** 输入 `./$worktree:xxx`
- **THEN** 按普通相对路径解析，保留原有含空格路径和 `~` 支持

### Requirement: 按需补全工作树

两个入口 MUST 仅在目标以 `$` 开头时为动态补全查询 Git，并按输入前缀过滤候选。

#### Scenario: 显式请求候选

- **WHEN** 原生命令补全回调收到目标 `$` 或对话框输入 `$` 按 Tab，随后继续输入至 `$worktree:fe`
- **THEN** 初始可发现 `$main-worktree` 与已检出的本地分支选择器，随后仅保留匹配前缀的候选，命令已有的 `--family` 不丢失

#### Scenario: 命令菜单关闭

- **WHEN** Pi 原生编辑器未在单个 `$` 时触发命令补全
- **THEN** 不强制打开菜单，原生回调收到 `$w` 或 `$m` 时分别提供分支或主树候选

#### Scenario: 普通目录补全

- **WHEN** 目标为空或不以 `$` 开头
- **THEN** 保留既有补全，不为分支候选调用 Git
