# Tasks

## 1. 复用当前关联

- [x] 1.1 在 `src/project-flow-status.ts` 提供共享的只读关联读取，抽取 `src/flow-explore.ts` 使用的原生焦点探测供命令复用，不更改探索交互及原状态展示；在 `test/project-flow-status.test.ts` 与 `test/flow-status-pill.test.ts` 验证活动/焦点优先级、同项目校验、分支隔离、绑定读取失败，以及未加载 Goal-X、确认无焦点、已加载但焦点未知的区分；无需为选择 ID 读取计划裁决。路径均相对于 `packages/pi-openspec-x/`。

## 2. 集成命令、选择器与显式新建

- [x] 2.1 在 `src/implementation-admission.ts` 提供命令层可复用的可选 ID 参数解析，内部准入继续要求明确 ID。在 `test/implementation-admission.test.ts` 验证参数解析和原准入：有效 ID 加显式模式时无 UI 仍进入版本审查验证，无模式时无 UI 不代选。
- [x] 2.2 实现 `src/flow-change-selection.ts`，在 `src/flow-command.ts` 和 `src/index.ts` 接入生产入口，并更新 `package.json` 白名单；需要共享目录检查时仅扩展 `src/change-paths.ts` 的只读检查。在 `test/flow-command.test.ts` 验证显式 ID 优先、非法参数提前拒绝、委托规划忙碌时不查询、隐式 ID 和原模式正确交给原具名路径，以及管理命令不进入选择器。在 `test/flow-change-selection.test.ts` 覆盖同项目 CLI 数据、去重排序、不安全或已归档目录、CLI `nested`/`nested_change_directory` 标记的包装目录被排除但合法无工件的骨架仍可选、单项不代选、零候选、取消、无 UI 时需显式 ID、读取失败与选择等待期间的上下文/目录变化。用可控等待验证：焦点仍不匹配或提交给具名处理器之前目录被替换时不分发；无版本的 `null` 焦点在两次复核相同、分支与活动未失效时可继续；交付后没有遗留选择器目录锁，模式对话框后的既有审查检查仍生效。断言焦点未知或绑定读取失败时不查 CLI、不弹窗、不发放新建许可。通过 `test/packaging.test.ts` 确认可发布文件完整。
- [x] 2.3 更新 `src/plan-create.ts` 和 `src/flow-explore.ts` 的新建指引，保证只有普通 `plan` 的明确新建选项可触发创建。在 `test/plan-create-sdk.test.ts` 用 Pi 原生处理路径验证取消不产生创建许可，新建沿用一次性许可、启用规划后在同一回合送审的路径及原重名失败/显式重试行为。在 `README.md` 说明省略 ID、弹窗、重开、显式 ID 和从探索新建的用法。

- [x] 2.4 在 `test/plan-entry-sdk.test.ts` 的已有重规划/新版交接场景中，以不带 ID 和模式的 `implement` 走命令入口，验证当前关联选中同一 change、按原绑定继续而不再选模式、仍需当前独立 `OKAY` 及原生 Goal-X 确认；补测显式冲突模式被拒绝，不启动新版。

## 3. 跨层验收

- [x] 3.1 在 direnv 环境执行 `pnpm --filter @xzzpig/pi-openspec-x run typecheck`、`pnpm --filter @xzzpig/pi-openspec-x test`（宿主段固定 Pi 1.5.2，按 `test/host-peer-contracts.md` 设置 `OPSX_TEST_SDK_ENTRY`）、变更文件 Prettier 检查与 `openspec validate resolve-opsx-current-change --strict`，记录实际结果。
- [x] 3.2 按 `pi-plugin-e2e-test` 和 `pi-tmux-tmp-server` 技能在隔离临时项目、支持的真实 Pi/TUI 中录制并回放：无关联的多项及单项选择、Esc 无启动、普通 `plan` 从弹窗新建、已有当前规划后裸 `plan` 不重复启动、`implement --direct` 省略 ID 仍拒绝未审版本并在有效 `OKAY` 后走原准入、重开无绑定时不继承选择。保存每次录屏、关键断言和退出状态；有环境阻塞则记录并保持该验收未完成，不以 SDK 用例代替录屏。
