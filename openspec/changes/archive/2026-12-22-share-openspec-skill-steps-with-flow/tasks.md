# Tasks

## 1. 同源步骤

- [x] 1.1 在 packages/pi-openspec-x/src/skills.ts 提取三组共用方法和上下文控制片段，在 test/skills.test.ts 对照独立与 Flow 输出；验证：共用操作来自同一定义，独立五个 Skill 行为和缓存契约不变，Flow 无冲突控制语句。

## 2. 主会话投递（依赖 1.1）

- [x] 2.1 在 src/flow-explore.ts 将两类探索入口的系统后缀替换为原主题后单条、仅本轮有效的历史消息，更新 test/plan-create-sdk.test.ts 的角色断言；验证：首请求包含原禁令及共用调查、无根分支、澄清与权衡步骤，主题不变，未启动不注入，工具拦截和策略恢复不变。
- [x] 2.4 依赖 2.1，在 test/plan-create-sdk.test.ts 增加 Pi 1.5.2 长历史请求对照；验证：普通基准、探索、工具续请求及退出后普通请求逐次保留完整前缀，系统全文、工具声明和 Skill 描述不变，历史说明单次保留且作用域已结束，再次探索只新增一条。
- [x] 2.2 在 src/plan-create.ts、src/plan-flow.ts 与 src/plan-entry.ts 对接受控新建、绑定后、已有、重规划和编排补充，在 test/plan-flow.test.ts、test/plan-create-sdk.test.ts、test/plan-entry-sdk.test.ts 核对投递；验证：绑定前不手工创建，绑定后同轮获得逐件依赖、路径模板、规则和状态刷新要求，单补编排只触及 design，保留需求及审查门。
- [x] 2.3 在 src/implementation-entry.ts 复用执行段，在 test/plan-entry-sdk.test.ts 覆盖首次 direct、agent 和重规划交接；验证：主会话执行前收到 apply 查询、读盘、冲突停止和验证要求，模式约束正确，目标任务载荷不变，失败交接和普通 resume 不新增执行段，不要求同步勾选或自动归档。

## 3. 联合验证（依赖 2.1–2.4）

- [x] 3.1 按插件 test/host-peer-contracts.md 用 OPSX_TEST_SDK_ENTRY 指向 Pi 1.5.2 SDK，从仓库根运行插件类型检查、单元和宿主测试，修复本变更引入的回归；验证：pnpm --filter @xzzpig/pi-openspec-x run typecheck 与 pnpm --filter @xzzpig/pi-openspec-x test 通过，核对三入口无需手动加载 Skill 且无新增运行时查询门禁。
