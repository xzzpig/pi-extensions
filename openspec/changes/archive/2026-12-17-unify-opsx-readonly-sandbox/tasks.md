# Tasks

## 1. 调研与交接（路径相对 packages/pi-openspec-x）

- [x] 1.1 从 `src/flow-explore.ts` 提取 `src/research-policy.ts` 的共享校验、选择恢复和流程限制，登记 `package.json`；在 `test/plan-create-sdk.test.ts` 回归 Explore 原有隔离、配置覆盖和恢复。
- [x] 1.2 在 `src/plan-create.ts` 接入两个新建入口、启动和逐调用校验、提示词及退出清理；用同一 SDK 测试覆盖组合查询、澄清重提、禁止委派/Goal/提前审查、缺失隔离或 Bash 被替换、取消和会话切换。
- [x] 1.3 对接 `src/plan-entry.ts` 创建事务，验证批准前无创建、SDK 后置工具阻断及取消不会遗留占用，真实并行调研不跨策略、交接只放行绑定的 CLI、过期/重复请求失败、恢复失败不创建、成功同回合规划且最终恢复原策略。

## 2. 子代理角色隔离

- [x] 2.1 修改 `src/agents.ts`、`src/agent-prompts.ts`，在 `test/agents.test.ts` 确认三角色均有 bash、无 edit/write/委派或无关扩展，最终审计进度能力保留。
- [x] 2.2 在 `src/sandbox-profiles.ts` 删除 Worker 工具拦截，按会话项目注册策略；`test/sandbox-profiles.test.ts` 验证不再安装工具拦截、默认 Worker 拒写 openspec、默认 Reviewer 不授予项目写入、reviewerAllowWrite 生效。
- [x] 2.3 在 `test/native-peer-execute.test.ts` 用原生子会话验证宿主与项目 cwd 不同时两方向配置、同名用户覆盖（含 Worker 放宽）及 Bash 可用性。前台及独立 runner 均检查实际策略而非仅检查定义。
- [x] 2.4 `src/native-plan-review.ts` 保留原生失败原因，`test/native-plan-review.test.ts` 覆盖带原因失败、无原因取消、超时均不通过；最终审计沿用原生裁决。

## 3. 集成与交付

- [x] 3.1 更新 `README.md` 说明默认边界、用户放宽、角色限制与失败提示。检查本包打包清单含共享调研模块且子入口可加载。
- [x] 3.2 在仓库根运行 `pnpm --filter @xzzpig/pi-openspec-x run typecheck` 和 `pnpm --filter @xzzpig/pi-openspec-x test`。确定性 SDK 探针与 live 验收分开记录。
- [x] 3.3 按仓库 pi-plugin-e2e-test 技能，在不属于原生临时路径或其他有效可写范围、无额外授权的隔离项目，用真实 Pi/TUI、真实模型与 Sandbox，asciinema 录制，验证两种新建入口和三类审查角色可执行组合读取、默认项目写入探针被拒且文件不变，确认后仅授权创建并恢复原策略；记录命令和结果，检查无其他插件改动。

缺少 live 条件时记录具体阻塞，保持 3.3 未完成，不以 SDK 或假模型替代。
