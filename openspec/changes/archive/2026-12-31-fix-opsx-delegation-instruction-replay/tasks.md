# Tasks

## 1. 确认交付位置和结束条件

- [ ] 1.1 在 `packages/pi-openspec-x/test/plan-entry-sdk.test.ts` 捕获首次委托与活动补齐的首请求及连续两次工具返回后的模型输入，区分历史同文和本次请求，复现工具结果后重复追加。
- [ ] 1.2 依赖 1.1，在 `packages/pi-openspec-x/src/plan-entry.ts` 消除等待语义，在同目录 `plan-flow.ts` 明确无需修改且已有当前委托 OKAY 时结束，显式调整、改版及缺覆盖按原规则处理。在 SDK 测试断言上述分支，在 `packages/pi-openspec-x/test/conversation.test.ts` 验证新旧启动文案和附言解析。

## 2. 固定指令位置与回归

- [ ] 2.1 依赖 1.2，在 `packages/pi-openspec-x/src/plan-entry.ts` 将委托消息绑定获准运行并按原启动位置投影，保留首次普通合约顺序、规划约束与既有收尾持久化。通过 1.1 的顺序断言，确认无重复命令且工具调用与结果配对不变。
- [ ] 2.2 依赖 2.1，在 `packages/pi-openspec-x/test/plan-entry-sdk.test.ts` 覆盖重建视图、已有投影、压缩缺锚、失败清理、已有租约保留和空闲显式重试；确认旧指令不在末尾重现，新请求交付一次，普通对话不继承失败请求。
- [ ] 2.3 依赖 2.2，运行 `pnpm --filter @xzzpig/pi-openspec-x run typecheck` 和 `pnpm --filter @xzzpig/pi-openspec-x test`，确认规划、审查范围及失败回滚回归通过；运行 `openspec validate fix-opsx-delegation-instruction-replay --strict` 确认规格有效。
