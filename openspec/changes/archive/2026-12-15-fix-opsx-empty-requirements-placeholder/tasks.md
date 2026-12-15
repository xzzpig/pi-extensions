# 实施任务

## 1. 修复首次补录和送审判定

- [x] 1.1 在 `packages/pi-openspec-x/test/requirements.test.ts` 先复现只读零字节文件拒绝全文的问题，再修改 `src/requirements.ts` 区分审批方式与实际写入模式。验证缺失、零字节均展示全文，批准后原文一致；反馈、取消、空正文均不写入，非空文件（包括仅换行）拒绝全文覆盖。
- [x] 1.2 在同一测试中模拟确认期间占位文件出现、消失及被外部正文取代，验证前两者重新确认，后者保留外部内容并提示改用局部编辑；确认既有多处编辑回归通过。
- [x] 1.3 同步 `src/plan-flow.ts`、工具说明与包内 `README.md` 的补录条件；修改 `src/plan-revision.ts`，在 `test/plan-revision.test.ts` 验证零字节需求不能生成送审版本，补录后可生成且正文变更影响版本。

## 2. 验证真实沙箱清理与规划流程

- [x] 2.1 在 `packages/pi-openspec-x/test/requirements-bwrap.test.ts` 按设计第 3 节运行 Linux 隔离进程测试，分别覆盖正常清理及退出清理。记录真实占位、未写入对照被清除、批准原文清理后逐字节一致、重新打开仍可读的断言；检查后续沙箱命令仍不能直接覆盖正文。环境缺失或发现误删时不得标记通过。
- [x] 2.2 按 `pi-plugin-e2e-test` 在临时项目用旧弹窗规划的工件副本复测已有变更补录，录制并回放真实 Pi TUI。核实无需手工预填或改权限、全文批准后退出重进仍保留原文，不修改原弹窗变更。
- [x] 2.3 在仓库根设置 Pi 1.5.2 的 `OPSX_TEST_SDK_ENTRY`，执行 `pnpm --filter @xzzpig/pi-openspec-x run typecheck`、`pnpm --filter @xzzpig/pi-openspec-x test`、`openspec validate fix-opsx-empty-requirements-placeholder --strict` 和改动文件格式检查，记录实际通过与未执行项。

## 验收记录

- 修复前只读零字节用例复现全文被拒，缺失用例通过。修复后 424 项常规测试、112 项 Pi 1.5.2 宿主测试、类型和格式检查通过。
- Linux 真实 bwrap 命令清理、宿主退出清理两组均移除了未写入的对照文件，获批多行正文逐字节保留，重开可局部修改。命令清理后新的沙箱命令不能覆盖正文。
- 隔离 Pi 1.9.1 使用旧弹窗变更副本，批准前为只读零字节，批准后 1165 字节，与提交原文一致；重进后只读首五行并追加核验全文，未二次补录。两段录屏完整回放并抽查关键画面，Pi、录制和回放均正常退出。原弹窗变更未改动。
