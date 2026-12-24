# Design

## Context

依赖旧变更工作树中的显式入口、私有副本和双进程执行器，不要求先归档。旧规格按端点选择、完整主机验收的部分在本增量范围内由方案 A 取代；其余要求沿用。不同于把协议错误降格为跳过，本方案不尝试公网步骤。

## Goals / Non-Goals

只调整本地目标 test。保留严格行为、真实非公网能力检测及清理，不引入全局离线开关、固定代理、生产逻辑、系统网络修改、CI 改动或旧变更编辑。注册表、上游、其他包、打包和启动 E2E 不在离线保证内。

## Decisions

1. `scripts/sandbox-runtime-test.mjs` 删除 endpoint 子命令、networkCapabilities 和对应异常聚合，保留非网络能力探针与未知错误硬失败。在私有副本配置中分离固定策略和 missing，不伪造端点缺失。仅对子进程移除继承的大小写 HTTP(S)/ALL/NO_PROXY，避免 Bun 自动转发本地夹具；显式配置的本地模拟代理仍有效。保留三个夹具的同步隔离与 finally 恢复，用显式注入冲突环境的回归验证。严格运行不读取策略。
2. `packages/sandbox-runtime/test/fork-local-checks.ts` 分离整例注册与步骤记录。原生平台和显式跳过先判；纯公网例记策略并原生 skip，混合例在对应步骤省略，不能直接跳过整组。依赖缺失导致混合例无法启动时按预声明的公网部分与独立本地部分分别记录原因，不能因纯公网步骤的工具缺失增加环境缺口。保留无可执行消费者时的钩子隔离。报告 JSONL 记录类别、文件和完整用例名（含参数）、部分、原因；分组结束逐条展示，按类别内用例 ID 去重，同例跨类别各计一次，合计取并集，原生跳过不写入。`scripts/release.mjs` 接收分类结果，仅后续全部成功才输出摘要；任一类别非零即部分验证，失败仍非零。
3. `packages/sandbox-runtime/test/configurable-proxy-ports.test.ts` 删除本地 forwardDirect 公网分支，保留外部代理端口、请求目标和路由断言，固定转发到随机端口回环 HTTP 源站并断言响应，关闭资源。严格路径保持。`test/sandbox/integration.test.ts` 和 `update-config.test.ts` 去掉公网成功步骤，保留配置读写和拒绝阶段，SSH 仅执行包装和 `ssh -G` 检查。公网域名只作为策略输入，不将其交给真实出口：允许路径中需证明本地转发的通配符、CONNECT 等使用显式回环父代理记录目标并本地响应，CONNECT 父代理 201 仍要求本地 200；未预期目标一律拒绝，不回落直连。禁止用无正文、非零 curl 或未出现拒绝字样证明成功。拒绝路径要求真实 403、HTTP allowlist 正文及未认证 407；本地监听失败、超时和 502 保持失败。
4. 检查整个包测试发现集及其钩子、命令和 DNS。`test/sandbox/credential-mask{,-env,-files}.test.ts` 将依赖公共 DNS 的 localtest.me 在本地换成不同于 localhost 的回环地址，维持不同主机及注入边界；`integration.test.ts` DNS 拒绝用保留测试名和隔离环境内的本地解析夹具，不查询公网。`proxy-env-vars.test.ts` 保留本地捕获；`winsrt.test.ts` 等平台条件用例按原生条件后再分离公网步骤。检查其余工具及子进程，无公网成功依赖的本地断言不得删减。遵守 fork-only 辅助模块和最小接缝，更新 `subtrees/sandbox-runtime.json`。
5. `scripts/sandbox-runtime-test.test.mjs`、`scripts/release-core.test.mjs` 使用私有副本、受控能力输入和无活动变更发布夹具；以回环记录服务验证正向请求确实到达，失败注入验证负向。Linux 验证时对两组真实 Bun 进程及后代观察网络系统调用（含 connect、sendto、sendmsg、sendmmsg、DNS 与子进程），检查目标地址、DNS 名与回环代理记录，不允许外部请求尝试；结合探针调用清单确认无公网探针。不以断网或测试通过本身作为零请求证明。观测若受限，记录原因并用可控夹具的命令及网络调用记录作等价核验，不将缺证据视为通过。

## Risks / Trade-offs

本地不再给出真实公网成功证据；本次真实受限分层运行须成功，非公网能力齐全对照由夹具完成。完整主机真实对照及严格公网验证留待后续，记录实际未验范围。旧目录仍会触发归档门禁，不移动或绕过；所有活动变更归档后才比较正式全包命令。回滚时撤销本增量而不改严格入口。
