# Tasks

## 1. Sandbox 提供方（独立）

- [x] 1.1 对照候选改动，在 `packages/pi-sandbox/src/extension.ts`、`src/fork-policy-snapshot.ts` 完成按会话通知，在 `test/fork-policy-snapshot.test.ts` 验证发布时服务可查、成功切换与清空、禁用时选中、拒绝和回滚结束均可刷新，通知不代表成功，旧服务不能污染新会话。
- [x] 1.2 在 `packages/pi-sandbox/FORK-CHANGELOG.md` 记录接口并核查 `subtrees/pi-sandbox.json` 重放说明。按需先运行 `pnpm -C packages/sandbox-runtime run build`，运行 `pnpm -C packages/pi-sandbox run check` 和 `pnpm -C packages/pi-sandbox test`，确认原快照和隔离语义未变。

## 2. Permission 提供方（独立）

- [x] 2.1 在 `packages/pi-permission-system/src/policy/{profile-scope,permission-manager}.ts` 核对所选名称投影，在 `test/profile-events.fork.test.ts` 验证固定值、固定空选择、实时环境和 Agent 声明与原解析一致，原规则合并和失败关闭用例通过。
- [x] 2.2 在 `packages/pi-permission-system/src/index.ts` 接入 `src/fork-profile-events.ts`，在同一 fork 测试中验证启动、同会话请求、显式空值响应、静默变化下一轮重读、跨会话与关闭隔离；用旧 worker 恢复及清除覆盖两种加载顺序，无环境覆盖时分别对照权限提供方缓存选择（仍为 locked 则展示 locked），再由当轮系统提示指定带声明的新 Agent，核对通知与随后查询匹配实际解析且不写身份；用现有生命周期测试确认没有覆盖其他监听或改变返回值。
- [x] 2.3 更新 `packages/pi-permission-system/FORK-CHANGELOG.md`、`subtrees/pi-permission-system.json` 的接口与重放说明；运行 `pnpm -C packages/pi-permission-system run typecheck` 及 `pnpm -C packages/pi-permission-system test`，确认无新增失败。

## 3. Role 消费与操作（依赖 1、2 的协议）

- [x] 3.1 在 `packages/pi-agent-role/src/{extension,sandbox-service,state}.ts` 分离声明、选择和观察值，绑定事件并处理过期读取；在 `test/{extension,state}.test.ts` 验证两种启动顺序、恢复已有选择、空值与缺失能力、Agent 差异显示与恢复、交错事件及 headless 和关闭隔离。
- [x] 3.2 在 `packages/pi-agent-role/src/{extension,ui}.ts` 同步三个选择器摘要及标记；在 `test/{extension,ui}.test.ts` 验证静默环境更新后打开任一面板、已打开时变更、列表内运行时名称、列表外名称与空列表，不增加手动名称、不误标 none、取消无写入。
- [x] 3.3 在 `packages/pi-agent-role/src/{broadcast,extension}.ts` 区分整体和单项操作；在 `test/{broadcast,extension}.test.ts` 断言双向单改和清除时另一通道与身份不写入，角色整体切换仍应用声明，失败后按提供方展示。
- [x] 3.4 更新 `packages/pi-agent-role/README.md`、`CHANGELOG.md` 说明名称与隔离的区别、事件契约及旧版限制。按需运行 `pnpm -C packages/pi-subagents run prepack` 构建发现依赖；执行 `pnpm -C packages/pi-agent-role run typecheck` 和 `pnpm -C packages/pi-agent-role test`，确认原点击与通知行为仍可用。

## 4. 跨包验收（依赖 1–3）

- [x] 4.1 在 `packages/pi-agent-role/test/extension.test.ts` 或同目录集成用例用 Pi 事件总线连接实际提供方与 Role，按 OPSX 注册和调用 SandboxService 的路径切换 dev → opsx-explore → dev，中途只改 Permission；核对药丸、选择器、恢复与实际写入记录，另用可控延迟暂停外部 dev → B 刷新，期间打开选择器并触发失败回滚，允许等待中看到 B，断言普通回滚完成后无需新交互药丸、摘要和当前标记自动回到提供方返回的 dev，失败关闭不变；确认未改 OPSX、Starline 或用户配置。
- [x] 4.2 从仓库根运行 `pnpm run audit:fork-divergence`、`pnpm run audit:fork-changelogs`、`pnpm run test:release`、`pnpm exec prettier --check .` 和 `openspec validate sync-role-profile-pills --strict`，核查无未声明分歧、格式或规范错误。
