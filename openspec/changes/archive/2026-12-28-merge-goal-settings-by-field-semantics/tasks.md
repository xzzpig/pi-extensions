# Tasks

## 1. 文件层合并（包内路径相对 packages/pi-goal-x）

- [ ] 1.1 在 tests/fork-local-settings.test.ts 更新空数组旧预期；复用 tests/fork-local-settings-extra.test.ts，覆盖五字段顺序、同层与跨层去重、大小写、缺省与空、非法层、别名及七个替换数组和标量回归。
- [ ] 1.2 在 extensions/fork-settings-layers.ts 实现白名单与纯合并，在 extensions/goal-settings.ts 接入三个原始层；验证各层合法、总数超过 32/20 时完整保留，错误恢复仍按原规则匹配，默认读取与禁用工具仍受原权限约束。
- [ ] 1.3 在 extensions/goal-settings.ts 更新有效报告，在 tests/fork-local-settings-extra.test.ts 验证贡献层顺序、重复层和空层不冒充贡献者、审计正文不外露、错误内容保留、缓存隔离及修改本地模型不回写继承项。不得修改主菜单。

## 2. 目标级审计（依赖 1.2）

- [ ] 2.1 在 tests/goal-auditor-override.test.ts 替换旧的附加清单覆盖断言，在 extensions/goal-auditor-override.ts 复用追加逻辑；验证两字段追加及超过单层上限、其他字段覆盖、非法输入和目标隔离。
- [ ] 2.2 在 tests/fork-local-auditor.test.ts 按现有 OPSX 四项、专用 agent 和说明构造覆盖，走实际配置加载、目标合并和审计快照与提示生成，核对 Dashboard 数据与审计输入的项目顺序、去重、说明覆盖、重审不累积及普通目标不变。不得改变 OPSX 调用方。

## 3. 兼容说明及验证（依赖 1、2）

- [ ] 3.1 更新 docs/project-local-settings.md、docs/dynamic-audit-checklist.md、docs/provider-error-recovery.md（明确从各贡献层移除匹配项、20 条按层限制）、FORK-CHANGELOG.md 及仓库 subtrees/pi-goal-x.json 的同步约束，说明五字段、空列表兼容变化、来源及目标级边界。
- [ ] 3.2 在仓库根目录执行 pnpm --filter @xzzpig/pi-goal-x run check、pnpm --filter @xzzpig/pi-goal-x test、pnpm --filter @xzzpig/pi-goal-x run test:selfcheck、pnpm run audit:fork-divergence 和 openspec validate merge-goal-settings-by-field-semantics --strict，确认通过并核对未改 OPSX 业务代码。
