# 规划首轮附加消息任务

路径相对 `packages/pi-openspec-x/`，验证命令从仓库根运行。

## 1. 命令入口

- [x] 1.1 修改 `src/flow-command.ts` 的 plan 切分、用法、动作签名及转发，在 `test/flow-command.test.ts`、`test/flow-change-selection.test.ts` 验证多行与引号、非独立连字符、后续标志原文、两种参数顺序、无正文及非法前缀无副作用；覆盖自动关联、显式和选择器新旧目标、取消、活动状态及其他命令不变。
- [x] 1.2 修改 `src/flow-command-completion.ts` 和 `test/flow-command-completion.test.ts`，验证 `-`、`--`、`--a`、ID 和模式组合、非法前缀、正文禁用、保留光标前缀及 implement 原候选。

## 2. 首轮投递（依赖 1.1）

- [x] 2.1 在 `src/plan-message.ts` 实现共用组装，同步将 `src/plan-message.ts` 加入 `package.json` 的 `files` 发布清单，接通 `src/index.ts`、`src/plan-create.ts`，用 `test/plan-create-sdk.test.ts` 验证两种模式及指定或拟名新建在确认前首次输入可见一次，指定 ID、确认、绑定不变且不重发。
- [x] 2.2 沿用 2.1 组装函数，接通 `src/implementation-entry.ts` 的重规划与 `src/plan-entry.ts` 的启动、补齐；在 `test/plan-entry-sdk.test.ts` 核对普通空闲及忙碌排队、委托空闲启动和补齐、暂停后重规划的首个模型上下文，验证完整正文只附加一次、无额外回合、实现输入不变。
- [x] 2.3 在上述 SDK 测试验证忙碌委托拒绝、重复补齐、上下文失效、重规划准入失败不另发消息；无消息重试不携带旧补充，完整计划的补齐范围不扩大。

- [x] 2.4 依赖 2.1、2.2，在 `src/conversation.ts` 复用 `src/plan-message.ts` 的提取函数，更新 `test/conversation.test.ts`；以实际启动格式验证新建、普通、重规划、委托和补齐的关键词及按 ID 查证仅返回用户正文，覆盖多行和重复标签、无正文、无关自定义消息、历史边界及模板不泄露。

## 3. 文档与验收（依赖 1、2）

- [x] 3.1 更新 `README.md` 命令表、补全说明和示例，覆盖无 ID、显式 ID、`--agent`、空正文及首轮投递边界，与实际用法核对。
- [x] 3.2 运行 `pnpm --filter @xzzpig/pi-openspec-x run typecheck`、`pnpm --filter @xzzpig/pi-openspec-x test`、`pnpm exec prettier --check packages/pi-openspec-x`，确认通过，特别核对 `test/packaging.test.ts` 验证发布清单、磁盘源码与入口依赖闭包一致。
- [x] 3.3 按 `pi-plugin-e2e-test` 在隔离真实 Pi/TUI 录屏验证 Tab 候选、光标中段保留和正文停止补全；分别以新建和既有变更覆盖普通与委托启动，核对首轮见到特定补充、权限及确认未绕过、取消或中断后不另起回合。证据放在忽略的 `artifacts/`，记录实际覆盖与限制。
