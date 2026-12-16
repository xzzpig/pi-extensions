# 实施任务

## 1. 接入依赖和预览

构建前置条件（1.1 更新锁文件后，首次运行 1.2、2.2 或第 3 节检查前）：在仓库根执行 `pnpm install --frozen-lockfile` 和 `pnpm --filter @xzzpig/pi-components run build`。若缺少 `packages/pi-subagents/dist-pkg/`，执行 `pnpm --filter @xzzpig/pi-subagents run prepack`；若缺少 `packages/sandbox-runtime/dist/`，执行 `pnpm --filter @xzzpig/sandbox-runtime run build`。无需修改这些依赖包的源码。

- [x] 1.1 按设计第 4 节更新 `packages/pi-openspec-x/package.json`、锁文件及三个 staging/发布脚本，保留类型声明构建和工作区源码入口；在根 `.gitignore` 仅新增 `/packages/pi-openspec-x/dist-pkg/`；扩充 `scripts/release-core.test.mjs` 对独立消费者的覆盖。
- [x] 1.2 在 `packages/pi-openspec-x/src/requirements-dialog.ts` 实现边框、固定区域、独立视口、Markdown 全文与共享差异视图；测试净宽 119/120 列、中文长行、增删不等长、多块、末尾换行、尺寸变化、控制字符和短终端。

## 2. 接入交互和审批

- [x] 2.1 在同一组件实现键盘导航、滚轮和两次点击操作、同窗多行反馈及返回预览；在 `src/requirements.ts` 接入首次创建、补录及批量编辑，保留原始批准文本、反馈重提、取消及非 TUI 路径。更新 `packages/pi-openspec-x/README.md` 中的操作说明。
- [x] 2.2 用 `packages/pi-openspec-x/test/requirements-dialog.test.ts` 覆盖布局和输入行为，验证单次点击含按下/释放不执行、第二次同目标才执行、反馈换行和返回位置；在 `test/requirements.test.ts` 验证反馈不写入、批准原文一致、外部修改必须重审及无 UI 拒绝。核对 `test/plan-create-sdk.test.ts` 的创建许可与非 TUI 回归。

## 3. 验收

- [x] 3.1 完成第 1 节构建准备后，从仓库根使用 Pi 1.5.2 对应的 `OPSX_TEST_SDK_ENTRY` 运行 `pnpm --filter @xzzpig/pi-openspec-x run typecheck` 和 `pnpm --filter @xzzpig/pi-openspec-x test`；运行 `pnpm run test:release`、`pnpm exec prettier --check .` 和本变更的 OpenSpec 严格校验。
- [x] 3.2 用 `pnpm --filter @xzzpig/pi-openspec-x pack --pack-destination <临时目录>` 检查实际 tarball 的源码闭包和编译后组件子路径；在无仓库链接的临时 Pi 1.5.2 环境安装并加载，核实插件及依赖可解析，不发布。用 `git check-ignore -v packages/pi-openspec-x/dist-pkg/package.json` 验证命中该专用规则，确认打包副本不出现在 `git status --untracked-files=all` 中。
- [x] 3.3 按 `pi-plugin-e2e-test` 技能在隔离项目用真实 Pi TUI 录制 asciinema：首次长文确认、滚轮与键盘翻页、反馈返回及多行退回重提、两次点击确认、已有需求宽窄屏差异和取消。核对批准前后文件与会话结果，确认反馈及取消不写入；报告本地录屏路径、关键时间点及回放验证范围，不上传录屏。
