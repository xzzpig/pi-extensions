# 探索接线与验收

## 固定宿主与实机

- `plan-create-sdk.test.ts` 涵盖探索前隔离核对、保留原主题和焦点、拒绝流程工具、普通工作区写入拒绝、`/tmp/agents` 原生默认写入、同名策略覆盖与重选、操作者改选其他策略、中断，以及既有无 ID 规划入口。
- [真实 TUI 机器断言与录制索引](explore-tui.json)：观察到 `operator → opsx-explore → operator` 且隔离始终有效。Bash 查询成功；原生弹窗首次拒绝，同一路径选「仅本会话」后写入成功；另一条路径仍被拒绝，文件未落盘。原 profile 恢复后再次通过 Bash 写入已授权路径；未创建变更或目标。Pi、录制及独立回放均退出 0，临时凭据已移除。

普通工作区的真实录制早于移除「已有流程」的临时检查；录制不用于证明重叠场景。原录制和父会话的 SHA-256 已重新核对。

## 调整前的整包门禁

临时重叠检查仍存在时，普通套件 28 个文件、311 项，固定宿主套件 4 个文件、96 项及两段类型检查通过。以下是历史日志，不作为调整后的整包结论。原始运行目录为 `/tmp/opsx-explore-gates.Jg0WOB`：

| 日志       | 退出码 | SHA-256                                                            |
| ---------- | ------ | ------------------------------------------------------------------ |
| `unit.log` | 0      | `38ea9d6bc410389bc7033aa2c4e714587e0210f99e57499c747924f1be9fe47e` |
| `type.log` | 0      | `f6c8241d12e676574bbac56ae10c80f67d8b9bbb3890ce47a8054372dacb2997` |
| `host.log` | 0      | `14e1208fa34c4ef46e245ec8aa8be7f78a180df372df38c9881766aa3b242fbb` |

## 首次审计前的包级门禁

首次提交审计时的普通套件 28 文件 / 312 项、固定 Pi 1.5.2 宿主套件 4 文件 / 99 项、普通与固定宿主两段类型检查均通过。测试失败的上一轮把 Pi 拦截时生成的结果误当作 `tool_result` 钩子事件；本轮在规范会话分支上确认送审请求被拦截，且未出现原生审查派发。原始运行目录为 `/tmp/opsx-explore-final-gates.EfndRG`：

| 日志       | 退出码 | SHA-256                                                            |
| ---------- | ------ | ------------------------------------------------------------------ |
| `unit.log` | 0      | `7212d21ecd9aaaddb639a7a6462a410b69e172477dbe4a1adff2149c5a6575a0` |
| `type.log` | 0      | `f6c8241d12e676574bbac56ae10c80f67d8b9bbb3890ce47a8054372dacb2997` |
| `host.log` | 0      | `61b3c85c4239c8331eabd0b7976996d5e8547956ecc94ab4af103a7a8618dd1a` |

此轮格式、OpenSpec 严格校验、工作树和暂存区的 diff 检查均通过。下节记录独立审计后的补测。

## 独立审计后的固定宿主回归

- `explore-switch-running`：真实 SDK 会话在执行 Bash 时收到 `newSession`；中断当前探索后才恢复 profile，Pi 接受切换，未发出第二次模型请求。另有 `explore-switch-before-delivery`，核对尚未投递的探索输入在新会话失效。
- `explore-session-grant`：通过 Sandbox 原生 `/sandbox-allow` 选择「仅本会话」，不修改配置文件。探索中 `write` 写入获准文件，随后尝试创建、送审、调用真实 Goal-X `update_goal`、调用注册的委托工具及显式 `implement` 命令，均被探索的流程守卫拒绝。未修改目标存储、创建变更或启动原生审查；委托工具与实现入口均未被执行。
- `explore-foreign-bash`：Sandbox 服务存在且快照显示文件系统隔离已生效，但实际 Bash 由宿主 SDK 提供。即使用户选择取消聚焦并继续，也会拒绝启动，原焦点及目标文件不变，模型请求为零。

三个用例在固定 Pi 1.5.2 下均通过。这些补测与上面的真实 TUI 录制是不同的验证；未用宿主测试替代录制中的真实授权操作。录制及父会话哈希再次匹配，无临时凭据残留。意外生成的 `src/info/exclude` 未纳入变更，暂存区无改动。

## 审计整改后的最终包级门禁

普通套件 28 文件 / 312 项、固定 Pi 1.5.2 套件 4 文件 / 102 项和两段类型检查均通过。运行目录：`/tmp/opsx-explore-audit-gates.nBrTDa`。

| 日志       | 退出码 | SHA-256                                                            |
| ---------- | ------ | ------------------------------------------------------------------ |
| `unit.log` | 0      | `ed749a76829a1c59a4a4d5f5351b22e772dede8b525ef70142b1c590f4e9e0f1` |
| `host.log` | 0      | `e800802bba1e9c599fc123246219e0457d63df1577cf4b92ecccf46410a8d3ce` |
| `type.log` | 0      | `f6c8241d12e676574bbac56ae10c80f67d8b9bbb3890ce47a8054372dacb2997` |

勾选任务后再次验证格式、OpenSpec 严格校验、工作树和暂存区 diff。

## 已有流程的策略归属

`mode-transaction.ts` 的现有租约校验同时核对 profile 名称和代际。已有单测 `generation changes with an unchanged profile also revoke cleanup ownership` 复验通过（1/1）：同名重新选择后仍无法按旧租约释放。这个单测验证的是租约的判定规则，不是重叠探索的实机验收。

经用户确认，现有 OPSX 流程本身不阻止探索。固定 Pi 1.5.2 宿主回归 `explore-existing-planner` 验证真实规划已启动后仍能探索、模型请求使用 `opsx-explore`、探索后切回 `opsx-planner` 但不改写角色或自动接续旧流程。`explore-switch-before-delivery` 验证活进程切换时先恢复 profile，迟到的探索输入不触发 provider。`explore-restore-refused` 用真实 Sandbox 拒绝已移除的原 profile 来验证：显示手动切换提示，不残留探索占用；操作者换 profile 后可再次探索。这些是固定宿主回归，不充当重叠场景的实机录制。

## 最后确认的正式流程边界

用户确认不增加禁止写出 change 骨架的文件系统规则，只限制 OPSX 正式流程入口。`explore-session-grant` 用 Sandbox 原生会话授权写入 `openspec/exploration-note.md`，确认内容落盘、未建立规划绑定，且同一探索回合创建、送审、修改目标、委托和启动实现入口仍被拒绝。未为此修改 Sandbox、添加命令分类或变更真实录制中的授权语义。

按该范围再次运行 `/tmp/opsx-explore-boundary.Nuvy8z`：普通 28 文件 / 312 项、固定 Pi 1.5.2 宿主 4 文件 / 102 项、两段类型检查、格式、OpenSpec 严格校验和 diff 检查均退出 0。对应测试和类型检查日志：

| 日志       | 退出码 | SHA-256                                                            |
| ---------- | ------ | ------------------------------------------------------------------ |
| `unit.log` | 0      | `f5cc98b99049238c7f21cdaa7bd3929054b18e74a8a78cd3757562ff8499f767` |
| `type.log` | 0      | `f6c8241d12e676574bbac56ae10c80f67d8b9bbb3890ce47a8054372dacb2997` |
| `host.log` | 0      | `bc7d61e005857d8a8c6d6aacf48cc3f83e35421bb7db8c39274199d0d0e96f46` |

## 探索提示的宿主验证

用普通主题 `Path  with  spacing?` 启动真实 Pi 1.5.2 SDK 探索，检查首个 provider 收到的标准化消息：系统消息明确要求即使 Sandbox 允许写入 `openspec/`，探索期间也不要创建 OpenSpec 变更；用户消息不含该指令。此提示不改变 Sandbox 的写入权限。

最终批次 `/tmp/opsx-explore-prompt.1Jmrwo`：普通测试 312 项、固定 Pi 1.5.2 宿主测试 102 项、两段类型检查、Prettier、OpenSpec 严格校验及 diff 检查均退出 0。
