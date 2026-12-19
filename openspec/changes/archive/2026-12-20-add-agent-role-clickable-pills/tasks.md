# Tasks

## 1. 状态投影与发布

- [x] 1.1 在 `packages/pi-agent-role/src/state.ts` 替换单条摘要，在 `packages/pi-agent-role/test/state.test.ts` 覆盖三项 none、单项与双项配置、选中角色及显式覆盖时只显示角色。
- [x] 1.2 在 `packages/pi-agent-role/src/extension.ts` 接入逐键刷新；将 `packages/pi-agent-role/test/extension.test.ts` 的状态记录与旧断言改为按键检查，验证启动、恢复、切换、清除后的状态和旧键移除，以及 headless 跳过、发布异常不影响广播。

## 2. 点击增强（依赖 1）

- [x] 2.1 在同一 extension.ts 共享三条命令处理路径，接入可选 v1 API 与会话注销，保持沙箱原生键独立，不增加运行时依赖。
- [x] 2.2 在同一 extension.test.ts 模拟 API，核对三个注册键和实际回调打开的选择器、确认与取消、清除、服务不可用通知、选中角色时仅撤下两个配置状态键且注册动作仍可调用、会话重注册与注销、API 缺失或抛错时状态和原命令可用。验证仅隐藏 sandbox 不会过滤新键。

## 3. 文档与验证（依赖 1、2）

- [x] 3.1 更新 `packages/pi-agent-role/README.md` 的旧状态说明，列出图标、键、点击映射与优先级、自定义白名单、无 Starline 回退、隐藏原生 sandbox 的方法及选择不等于隔离生效。
- [x] 3.2 从仓库根运行 `pnpm --filter @xzzpig/pi-agent-role run typecheck` 和 `pnpm --filter @xzzpig/pi-agent-role test`，确认无类型错误且全包测试通过。
