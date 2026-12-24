# Tasks

## 1. 执行器和报告

- [x] 1.1 在 `scripts/sandbox-runtime-test.mjs` 移除公网探测、隔离副本代理环境，保留非公网能力、发现分组及清理；验证默认与本地入口边界。
- [x] 1.2 在 `packages/sandbox-runtime/test/fork-local-checks.ts`、执行器和 `scripts/release.mjs` 区分整例和部分策略省略、环境缺口与原生跳过，验证去重及失败优先。

## 2. 本地断言（依赖 1）

- [x] 2.1 在 `packages/sandbox-runtime/test/configurable-proxy-ports.test.ts`、`test/sandbox/{integration,update-config}.test.ts` 拆分公网部分，落实回环转发、通配符、状态切换、403/407、CONNECT 和 SSH 配置验证，删除本地真实转发辅助逻辑。
- [x] 2.2 清点全包发现集与子进程，处理 `credential-mask{,-env,-files}` 的公共 DNS、DNS 拒绝和平台条件分支；保留 `proxy-env-vars` 和三个 `parent-proxy{,-tunnel}` 夹具的本地验证与环境恢复。更新 `subtrees/sandbox-runtime.json`，运行 `pnpm run audit:fork-divergence` 及 `git diff --check`。

## 3. 验收及文档（依赖 1、2）

- [x] 3.1 在 `scripts/{sandbox-runtime-test,release-core}.test.mjs` 替换公网探针测试，覆盖零公网调用、代理污染、非公网能力齐全与缺失矩阵、混合断言、原生跳过、分类计数、未监听/空响应/502/错误 SSH 配置、子进程和后续门禁失败；运行 `pnpm run test:release`。
- [x] 3.2 归档前在真实受限环境运行 `pnpm --filter @xzzpig/sandbox-runtime run build` 后直接调用 `scripts/sandbox-runtime-test.mjs` 的 `runLocalChecks`，要求成功；核对网络记录、跳过清单、HOME 和工作树清理。保留 Bun 1.3.11/1.3.13 control-fd 单独与组合对照，使用无活动变更夹具验证分派和最终摘要。
- [x] 3.3 回归 `pnpm --filter @xzzpig/sandbox-runtime test` 和 CI/发布拒绝；记录严格失败及未执行原因。更新 `scripts/release.mjs` 帮助和 `docs/automatic-publishing.md`，列明策略范围、部分验证、延期真实完整环境补验、所有活动变更归档后 `node scripts/release.mjs --pack --check-all` 与追加 `--local-sandbox-checks` 对照。运行 `pnpm exec prettier --check .` 和 OpenSpec 严格校验。
