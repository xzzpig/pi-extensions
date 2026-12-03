# 原生退场证明

- **明确未启动：** 原生入口在提交或启动之前明确拒绝受支持的参数／工作流请求时，经宿主事件总线发布 `subagent:native-not-started:v1`。负载包含 `version: 1`、`parentSessionId`、`parentSessionFile`、`dispatchToolCallId`、`reason`（`parameters` 或 `workflow-source`）。调用方应按规范父会话和原始工具调用匹配。普通工具错误、启动后失败、部分启动及缺失事件都不是未启动证明。
- **已启动且确认关闭：** Linux 上，支持 Node 启动的普通本地单项后台 runner 可由独立进程启动并直接等待；保留原 runner 的 PID、启动屏障和 stop 路由。原 Pi 退出后，独立进程仍可从真实 `ChildProcess.close` 得到退出码或信号，经既有实例、写者和租约校验写入版本 1 的 `process-terminal.json` 并投影到原生状态。
- **未知：** 对不透明工作流、外部 runner、launcher、远程执行、独立二进制宿主和复活路径，不扩展跨父会话的关闭保证。独立观察者丢失时，不从 PID 消失、业务结果或观察者自己的退出状态补造证明。关闭证明不代表运行成功，也不恢复此前的批准、验证或报告。

- **保留通知、禁止自动唤醒：** 原生完成通知在实际发送或从关机记录重送前，可通过同步宿主事件 `subagent:before-completion-wake:v1` 请求延迟唤醒。事件携带 `version`、`nativeSessionId`（规范父会话身份）、`runId`、`asyncDir` 与 `defer()`。消费方应先证明当前分支的精确归属。调用 `defer()` 只使通知可见且不触发模型，不会取消结果投递、改变原生关闭证明或操纵目标。未归属且原本会唤醒的通知仍按其原有规则投递。

隔离验证：从仓库根目录用 `direnv exec . node --experimental-strip-types packages/pi-subagents/test/smoke/fork-runner-close.mjs <Pi SDK 1.5.2 包目录>` 运行真实后台进程与离线 Pi 子会话，覆盖父进程结束后自然完成、精确 stop、观察者丢失和错误实例读取。这不是 Pi/TUI 实机验收。
