# 宿主 SDK 契约测试

宿主套件使用真实 Pi 1.5.2 SDK，不使用工作区其他包的测试 shim，也不调用远程模型：

- `native-peer-execute.test.ts` 经 Subagents 的原生执行器、委托桥和默认 child factory 验证结构化缺口建议／规格裁决、原生 worker 成败以及 Goal-X 独立审计结果。断言实际子会话的 shutdown/dispose 与本地记录；不启动已退役的专用报告传输。
- `plan-entry-sdk.test.ts` 覆盖空闲／忙碌启动、隔离不可用、分支变化、实现绑定、原生任务更新及独立完成审计。未批准、跳过审计或绑定失效时不产生归档指引。
- `goal-workflow-binding-sdk.test.ts` 覆盖两会话恢复、原生及 OPSX 清除、策略所有权变化、项目记录不可读、选择性停止、终态与回滚处理。使用本地策略／RPC 夹具，不把它们当作真实 OS 隔离或原生 runner 关闭证据。

标准包级 `test` 和 `typecheck` 命令均强制串联普通套件与宿主套件；只运行宿主段则用 `run test:host-peer` 或 `run typecheck:host-peer`。通过 `OPSX_TEST_SDK_ENTRY` 指定 Pi 1.5.2 SDK 的入口文件或 file URL。版本不符须失败，不回退到 shim。

`scripts/host-peer-contracts.mjs` 在临时目录生成运行时别名和 TypeScript paths，把 coding-agent、agent-core、ai、tui、schema 固定到同一宿主版本。运行前隔离临时目录与 agent home，并串行执行宿主用例；这不是运行时并发限制。每个用例保留原有时限。这些确定性测试不替代真实 Pi/TUI 验收。
