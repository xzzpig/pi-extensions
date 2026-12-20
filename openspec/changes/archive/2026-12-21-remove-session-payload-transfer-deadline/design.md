# Design

## Context

在 `packages/pi-sessions/src/fork/storage/remote.ts` 中，归档正文、伴生、摘要及恢复正文、伴生共五处调用 copyto。包内 `src/fork/rclone/client.ts` 的构造函数将未设置与明确设置 120000 合并；copyto 又把同一 options 传给 run 和 assertTargetExists。远端目标用 stat，恢复的本地目标用 statSync。

## Goals / Non-Goals

**Goals:** 只豁免四处载荷调用的实际传输子进程；保留显式覆盖、信号、检查和错误上下文。

**Non-Goals:** 不调整通用 copy、流式读取、摘要、批次 worker 或 Esc；不加配置、重试、进度看门狗、错误折叠或数据修复。

## Decisions

1. 在客户端保留构造时的可选 timeoutMs 原值，普通命令在 run 解析时按单次值、客户端值、DEFAULT_TIMEOUT_MS 顺序取首个非空值。核对其他直接读取该字段的路径，保持原有默认值。不能靠数值等于 120000 判断是否隐式。
2. 给 copyto 的 options 增加仅该方法可用的可选载荷标记，缺省为普通操作；由 remote.ts 的四处正文和伴生调用传入新对象，不修改共享 runOptions。摘要调用不标记。无需猜文件名或全局放宽 copyto。
3. copyto 解构分离标记，仅在载荷 run 使用单次 timeoutMs ?? 客户端原值 ?? 0，复用现有 0 禁用计时器机制。assertTargetExists 始终接收剥离标记的原始命令选项，不传合成的 0；保留 signal 和 env，不改 rclone 参数、启动、取消或退出处理。直接给共享选项赋 0 会误伤远端核验并覆盖显式客户端限制。
4. 用现有 fork 测试的假客户端捕获四处标记和摘要例外；用受控计时器观察真实客户端命令是否注册 120000ms 截止计时器，区分传输和后续 stat，不依赖真实云端或长时间等待。沿用现有取消、失败及批次停止回归覆盖。

## Risks / Trade-offs

- rclone 的空闲超时不是总时限，重试、持续 I/O 或挂起可能使当前树长期不结束；在 FORK.md 明示 Esc 只阻止后续树，不新增强杀行为。
- 传输成功后远端核验仍可能超时；保留现有完整报告及人工处理流程，不视为归档成功。回退只需还原代码，无持久化变更。
