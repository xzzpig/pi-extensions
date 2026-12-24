# Tasks

以下路径相对 `packages/pi-openspec-x/`，按组顺序执行，验收以 specs/pi-openspec-x/spec.md 为准。

## 1. 探索状态和输入

- [ ] 1.1 按设计第 1 项调整 src/flow-explore.ts 启动、空闲兜底、逐轮注入与工具检查；保留首轮失败清理，支持普通追问、Esc 后续问和重复主题。
- [ ] 1.2 按设计第 2 项接入 Sandbox 变更通知和会话清理，区分同名刷新、手动退出和隔离失效，验证退出不覆盖用户选择。
- [ ] 1.3 更新 test/plan-create-sdk.test.ts 的旧单轮断言；验证多轮与工具往返的消息前缀、每轮说明次数、模型工作流拦截、焦点确认、启动失败、切换会话、Fork、树和重启边界。覆盖重新聚焦后重复主题的确认、取消和过期，检查投递次数及焦点；用原生 Goal-X 验证重新聚焦后普通输入在启动前被拦截并提示，探索、目标状态、焦点、调度及记账不变，流程命令仍可用；另用启用自动续跑且可调度的原生目标，对照无探索时的 checkpoint，确认没有额外暂停、调度或记账差异，不注入探索说明且保留 Explore；通过 SDK 在同一运行排入普通追问，检查实际消费时复验并只新增一条说明、工具往返不重复，区别正式流程排队输入。

## 2. 用户命令交接

- [ ] 2.1 按设计第 3、4 项在 src/flow-command.ts、src/index.ts、src/flow-explore.ts 实现用户命令交接及失败恢复，保留选择校验与原有忙碌规则。
- [ ] 2.2 接入 src/plan-entry.ts、src/plan-create.ts、src/implementation-entry.ts 和 src/project-flow-cancel.ts 的真实结果；覆盖新建调研未批准、创建失败、仅骨架和绑定激活后下一普通输入的 profile 及约束，验证目标首请求不受旧限制且不丢失原 profile。
- [ ] 2.3 更新 test/flow-command.test.ts、test/plan-create-sdk.test.ts 和 test/plan-entry-sdk.test.ts，覆盖 plan 含 --agent、新建同名交接、implement、resume、cancel 的成功和拒绝，选择取消、状态回显、忙碌分派、交接失败和并发改选，确认不自动恢复旧流程。SDK 覆盖创建失败后同一运行排队追问首次请求的探索 profile、单条说明及工具规则；覆盖暂停 direct 重新聚焦后 resume 复用绑定，成功首请求沿用原操作者 profile，拒绝保持探索。验证受限 agent 实现叠加探索后取消、已有规划叠加探索后离开上下文，实际 profile 回到操作者原值，手动改选不被覆盖。

- [ ] 2.4 按设计决策 5 在 src/flow-explore.ts、src/index.ts、src/plan-entry.ts 接入仅供联合清理的归属记录与直接归还，复用 src/mode-transaction.ts 的保留选择释放接口；在 test/mode-transaction.test.ts 和 test/plan-create-sdk.test.ts 用每次切换实际推进代际的 Sandbox 覆盖 2.3 的两类嵌套退出和改选保护，断言不写中间 profile、不复活旧租约。

## 3. 文档和验证

- [ ] 3.1 更新 README.md 的探索示例和退出说明，明确回答结束与退出的差异及命令失败行为。
- [ ] 3.2 按 test/host-peer-contracts.md 设置 OPSX_TEST_SDK_ENTRY 指向完整 Pi 1.5.2 SDK，从仓库根运行 pnpm --filter @xzzpig/pi-openspec-x run typecheck、pnpm --filter @xzzpig/pi-openspec-x test 和 openspec validate persist-opsx-explore-mode --strict，修复本变更引入的失败并复验。
- [ ] 3.3 按仓库 pi-plugin-e2e-test 技能在隔离真实 Pi/TUI 中录制 asciinema，核对空闲启动、连续普通追问、Esc 中断后继续、手动换 profile 退出及一次成功规划交接的实际权限效果与对话结果；证据放在仓库 artifacts/，环境不足记录阻塞并保留未完成，不以 SDK 代替。
