# Tasks

以下路径相对于 `packages/pi-openspec-x/`，命令从仓库根目录运行。

## 1. 固定补全契约

- [x] 1.1 更新 `test/flow-command-completion.test.ts`：保留六项首参数过滤和空格无候选断言，替换 implement 双短横线无候选断言。覆盖 plan、implement 的单／双短横线和部分前缀、中文说明、ID 后选项、完整模式及重复互斥、未知输入、其他子命令和空白保留。
- [x] 1.2 在 `test/flow-command.test.ts` 通过注册回调验证有效候选不触发命令、通知、模型、目标或项目查询。使用已有 `@earendil-works/pi-tui` 的 CombinedAutocompleteProvider 验证建议与应用后的整行，覆盖规范中 ID 在光标前后两例，确认无说明文字混入。

## 2. 实现与验证

- [x] 2.1 按设计更新 `src/flow-command-completion.ts`，保留首参数分支，按当前片段和已完成参数过滤静态模式表，返回保留原文的替换值；不修改解析器或执行路径。
- [x] 2.2 更新 `README.md` 中“Tab 只补全第一个参数”的说明，列举短横线触发、两种子命令可用模式和不补全 ID 的行为。
- [x] 2.3 按 `scripts/host-peer-contracts.mjs` 要求，将 `OPSX_TEST_SDK_ENTRY` 设为完整 Pi 1.5.2 SDK 入口（可参考仓库根 `scripts/release.mjs` 的 checkOpsxAgainstPinnedHost，不执行发布），或使用匹配的 1.5.2 宿主。不可用时记录阻塞并保持本项未完成，不放宽版本门禁。运行 `pnpm --filter @xzzpig/pi-openspec-x run typecheck` 与 `pnpm --filter @xzzpig/pi-openspec-x test`，确认类型检查、补全替换及原命令行为回归通过。
- [x] 2.4 按仓库 `pi-plugin-e2e-test` 和 `pi-tmux-tmp-server` 技能，在隔离的真实 Pi 1.5.2 TUI 加载本地包，用持久 tmux 和 asciinema 录制验收。核对首参数空前缀六项和 imp 过滤；空格、ID、其他子命令和已有模式后不提示模式，plan - 与 implement -- 显示对应选项及中文说明，--a 过滤正确。按规范两例在 ID 前后接受候选，核对编辑框整行、没有提交命令或触发流程、目标、CLI、模型。记录宿主版本、录屏路径、逐例结果；缺少匹配宿主、依赖、隔离或持久 tmux 等条件时记录阻塞并保持未完成，单测和旧录屏不得替代。
