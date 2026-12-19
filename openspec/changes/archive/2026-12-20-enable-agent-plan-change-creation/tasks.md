# Tasks

路径相对 `packages/pi-openspec-x/`，命令在仓库根执行。

## 1. 新建入口与授权

- [x] 1.1 更新 `test/flow-command.test.ts` 和 `test/flow-change-selection.test.ts` 的旧限制断言，覆盖 agent 空列表、非空列表、取消、显式新 ID、已有 ID、选择或推断目标失效、忙碌、无 UI；验证只有明确新建传递 agent 模式，不误触普通重规划或实现。
- [x] 1.2 依赖 1.1，在 `src/flow-command.ts` 统一 agent 空闲检查，开放两个新建入口并扩展 planNew 末参；运行上述用例，确认普通 plan 与 implement 回归通过。

- [x] 1.3 依赖 1.2，从 `src/implementation-entry.ts` 提取只读准入，经 `src/index.ts` 接入 agent 新建路径。在 `test/plan-create-sdk.test.ts` 覆盖冷重开且目录已移走时有焦点或无焦点的开放绑定、待交接、目标池不可读及确认期间绑定变化；显式冲突不启动调研，拟名冲突或复核失败不创建、不暂停目标；无冲突可继续。

## 2. 绑定与独立审查

- [x] 2.1 依赖 1.3，在 `src/plan-create.ts`、`src/plan-entry.ts` 由 Permit 经 createInRun 将模式绑定到新 Entry 和返回的规划契约；验证失败重试提示保留模式，普通请求默认不启用委托。
- [x] 2.2 依赖 2.1，扩展 `test/plan-create-sdk.test.ts`，验证两个入口从需求全文确认、CLI 创建、原文写入到同回合委托编排和完整审查覆盖，无第二次启动、实现或目标创建；验证拒绝、重名、策略失效和激活失败不泄漏许可或模式，普通规划仍按原范围审查。

## 3. 文档与回归

- [x] 3.1 依赖 2.2，更新 `README.md` 的命令表、新建、选择器和重试示例，区分新建与补充已有委托编排；核对不再声称仅普通 plan 可新建。
- [x] 3.2 依赖 3.1，运行 `pnpm --filter @xzzpig/pi-openspec-x run typecheck`、`pnpm --filter @xzzpig/pi-openspec-x test` 及 `openspec validate enable-agent-plan-change-creation --strict`，确认全部通过。
- [x] 3.3 依赖 3.2，按仓库 pi-plugin-e2e-test 和 pi-tmux-tmp-server 技能，在隔离项目用真实 Pi、模型、Sandbox 和持久 tmux 验收，asciinema 录像保存到忽略的 `artifacts/`。空列表验证取消无启动、明确选择新建才启动；另用显式新 ID 验证绕过选择器。检查调研隔离实际生效、全文确认前无目录、批准后 ID 和需求原文正确、同回合进入委托规划与独立审查、不启动实现或目标。缺凭据、依赖、隔离或持久 tmux 时记录阻塞且保持本项未完成，不以 SDK 或旧录像替代。
