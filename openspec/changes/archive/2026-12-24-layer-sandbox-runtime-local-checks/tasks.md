# 实施任务

## 1. 仓库入口与执行器

- [x] 1.1 在 `scripts/release-core.test.mjs` 覆盖本地参数组合、混合模式顺序、CI 与发布拒绝、默认严格及检查顺序；在 `scripts/release.mjs` 实现前置校验、参数传递和仅替换目标 test 的分派。
- [x] 1.2 在 `scripts/sandbox-runtime-test.mjs` 和 `scripts/sandbox-seccomp-probe.c` 实现隔离目录、HOME、工具和版本识别、单层能力及仅作诊断的双层命名空间、监听器、分端点限时探测；区分已知缺失和未知错误，不修改系统配置。
- [x] 1.3 在执行器实现包副本、依赖链接、用例发现与 control-fd 进程分组、退出码及信号汇总、清理。将实际缺口逐项输出并向全包命令传递部分验证状态，验证后续门禁失败不显示成功。

## 2. 逐用例适配（依赖 1）

- [x] 2.1 遵循 pi-fork-divergence，在 `packages/sandbox-runtime/test/fork-local-checks.ts` 实现默认严格的具名能力绑定和缺口记录；清点实测依赖并在 `test/sandbox/linux-violation-monitor.test.ts` 等全包消费者和共享钩子接入（含 mux-proxy-e2e、pid-namespace-isolation、proxy-env-vars）；在缺 socat、单层私有 /proc 不可用两种环境分别验证真实注册、钩子及同文件独立测试执行，验证仅网络命名空间受限时仍执行真实无网络 PID 嵌套用例、证据不足照跑、监听器忙不影响其他断言、平台跳过不重复统计。
- [x] 2.2 在包内 `test/sandbox/allow-read.test.ts`、`integration.test.ts` 复测并适配 NixOS 执行依赖、临时 HOME 和 SSH 基线及 ControlMaster 配置；验证拒绝目标仍不可读、SSH 配置错误即使离线也失败。
- [x] 2.3 在 `test/configurable-proxy-ports.test.ts`、`test/sandbox/{integration,update-config}.test.ts` 分离外部成功依赖和本地断言。独立验证 80、443、22 各自不可达、父代理可达而直连失败、父代理 CONNECT 201 建隧道时照跑且本地仍须返回 200；离线叠加本地代理未监听、502、空响应须失败，只有明确 403 拒绝及预期正文才可通过相应 HTTP 拒绝检查。复查 curl 7 与空拒绝响应，验证离线时代理路由、状态切换、拒绝和通配符仍被检查，真实回归保持失败。
- [x] 2.4 更新 `subtrees/sandbox-runtime.json` 的同步复核、禁止回引及实际分歧记录；运行 `pnpm run audit:fork-divergence` 和上游空白审计，确认无无关改动。

## 3. 验收与说明（依赖 1、2）

- [x] 3.1 增加 `scripts/sandbox-runtime-test.test.mjs` 并接入根 `package.json` 的 test:release。覆盖探针结果矩阵、精确选择与混合断言、发现集合不漏不重、异常与清理、部分成功和失败优先级；运行 `pnpm run test:release`。
- [x] 3.2 在 Bun 1.3.11、1.3.13 比较 control-fd 单独与组合结果；归档前在受限环境和能力齐全环境构建包并直接调用真实执行器，用无活动变更夹具验证分派、汇总和后续门禁失败，核对缺口清单、非零失败和零缺口对照，确认真实 HOME 与工作树未被夹具污染。
- [x] 3.3 归档前回归 `pnpm --filter @xzzpig/sandbox-runtime test` 和 CI 严格参数校验；在 `docs/automatic-publishing.md` 明列归档后且无其他活动变更时的后续回归命令 `node scripts/release.mjs --pack --check-all` 及追加 `--local-sandbox-checks` 的对照，不将归档后执行设为归档前任务或以归档报错代替验证；记录不可执行的验证及原因，不把未执行算通过。
- [x] 3.4 更新 `scripts/release.mjs` 帮助和 `docs/automatic-publishing.md`，列明本地命令、严格边界、输出与外部依赖限制，运行 `pnpm exec prettier --check .`。
