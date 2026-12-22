# Design

## Context

见 proposal.md。按通信模式列代表路径和不迁移原因，不逐事件登记。除两组指定接入外均只梳理：

| 路径（相对 packages/）                                                                      | 模式与处理                                                                                                          |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| pi-openspec-x/src/cancel-subagent-rpc.ts、pi-starline/extensions/starline/subagent-fleet.ts | 专属回复频道，接入共享 v1 客户端                                                                                    |
| pi-subagents/src/extension/rpc.ts                                                           | 旧 v1 提供方，仅作互操作基准                                                                                        |
| pi-openspec-x/src/native-plan-review.ts、pi-goal-x/extensions/goal-auditor-delegation.ts    | 公共频道多次交付，只替换订阅和过滤                                                                                  |
| pi-subagents/src/intercom/result-intercom.ts、src/runs/foreground/subagent-executor.ts      | 公共回执频道按 requestId 等待一次 delivered，超时返回 false，不是本次 v1 查询                                       |
| pi-subagents/src/slash/slash-commands.ts、src/slash/slash-bridge.ts                         | slash 请求、启动、更新、应答和取消，有独立启动时限，不是本次委派流程                                                |
| pi-subagents/src/slash/prompt-template-bridge.ts                                            | 委派桥接应答侧，不改服务端                                                                                          |
| pi-goal-x/extensions/goal-startup.ts、goal-rpc.ts                                           | Host RPC 独立协议 pi-goal:rpc:v1:request 和 reply:<requestId>，使用 v、sessionId、ok 并拒绝会话不符，不套用通用信封 |
| pi-subagents/src/agents/runtime-agent-events.ts、src/api/supervisor-routing.ts              | emit 后立即读 request.result 的同步写回，异步化会改变注册时序                                                       |
| pi-agent-role/src/extension.ts                                                              | profile 请求引发会话状态刷新，不是一对一回复                                                                        |
| pi-openspec-x/src/lifecycle.ts                                                              | 生命周期与通知广播，不等待                                                                                          |
| pi-tidy/src/tools/launched-work.ts                                                          | processes:request:get 依赖同步回调，不异步化                                                                        |

## Goals / Non-Goals

**Goals:** 消费者只共享无状态代码，通过注入的事件总线互通，不依赖共享模块实例。

**Non-Goals:** 不建立全局注册中心，不重试或代发远端取消，不在公共层判定审查、审计或停止是否成功。不增加插件间运行时包依赖。

## Decisions

### 单次与多次交付分离

在 packages/pi-rpc/src/index.ts 导出下列独立能力。采用结构化总线类型而非依赖 Pi 运行时。events.ts 的 requestEvent 接收请求频道、载荷、回复频道、匹配及解码函数、超时毫秒数和可选 AbortSignal，要求 on 返回退订函数。预取消直接拒绝不发送；先建立监听、取消处理和计时再 emit。未匹配继续等待，匹配后解码失败、注册或发送异常、超时、取消和成功共用一次性结算，先标记结束并释放已取得资源，再交付结果。同步回复优先于其后的取消或抛错。

subscriptions.ts 的 subscribeMatching 接收非空身份字段值映射与频道回调表，拒收非记录及缺字段消息，逐项严格相等才交付。返回幂等释放函数；释放先关闭交付再逐一退订，注册中途失败回滚。兼容 Goal-X 的 on 返回 void 形式，此时无法物理移除，只关闭交付并释放业务回调引用。不能套用单次 Promise 的 finally：暂停并非终态。

### 类型化协议及兼容适配

rpc.ts 的 defineRpc 接收命名空间、版本及每个方法的参数和结果类型守卫，由守卫推导 client.call(method, params, options) 和 serve(bus, handlers) 的方法类型，处理器可同步或异步。serve 返回退订函数，注销后不再接收新请求。采用 namespace:rpc:vN:request 与 namespace:rpc:vN:reply:<requestId>，每次生成唯一 UUID。请求含 version、requestId、method、params，响应回显前三项并携带 success 和 data 或 error.message。只接受版本匹配且有非空字符串请求 ID 和方法名的路由；无法关联则忽略。未知方法、非法参数不执行处理器；处理器抛错、拒绝或结果不合法均回错误。客户端忽略身份不符的回复，对匹配的错误或非法结果拒绝，区分超时、本地取消、协议错误和远端错误。通用两端用同一总线夹具互测，不修改旧服务端。

独立子路径 @xzzpig/pi-rpc/subagents-v1（src/subagents-v1.ts）复用 requestEvent 而不把旧协议特例塞入通用服务端。共用 subagents:rpc:v1:request、subagents:rpc:v1:reply:<requestId>、参数封装与回复解析。两种策略均忽略错误版本、错误 ID 或明确不符的 method。OPSX 必须有匹配 method，保留 source.extension=pi-openspec-x、默认 2000ms、ping/status/stop、错误消息和对象结果；cancel-subagent-inventory.ts 继续复查。Starline 无目标 status 使用空 params，兼容 test/subagent-fleet.test.ts 中省略 method 的成功回复；保留原始回复交 parseFleet，失败映射为 undefined，不清空旧快照。沿用现有刷新合并与 pending 管理，销毁中止全部等待并防止已排队的异步结果写回。

### 委派接缝

将 requestId、ownerRunId、nodeId 作为匹配表交给 subscribeMatching。OPSX 注册可选 update 与 response，保留 dispatched、settled、runId、监督送达检查及原 cleanup 的时机。Goal-X 注册 started、update、response，保留各事件不同的结算守卫、用量检查、启动和终态时限、取消确认及暂停句柄；在原最终清理点释放，不能在暂停时释放或重设截止时间。保留非委派订阅的原有清理。

### 分发与构建

packages/pi-rpc/package.json 设 private、ESM，按 docs/versioning.md 选取版本并在根 versions.json 同步登记 pi-rpc（planRelease 先校验全量版本再过滤私有包），配 tsconfig.json、tsconfig.build.json 和 README.md。工作区导出源码，编译产生 JS 与声明。三个消费者 package.json 添加 workspace:\* 运行依赖与 bundledDependencies，更新 pnpm-lock.yaml。不用直接打包工作区链接：新增 scripts/fork-stage-rpc-consumer.mjs 在 dist-pkg 内拷贝编译产物和仅指向 dist 的清单，根与子路径都导出 JS 和声明，暂存依赖改为实际版本。OPSX、Goal-X 在 scripts/fork-stage-diff-consumer.mjs 重建目录后追加 RPC，保留 diff 与 Goal-X 的 dist 构建。Starline 增加 publishConfig.directory=dist-pkg，保留 build:types，独立按 files 和包元数据暂存，不引入 diff；排除暂存目录参与源码扫描及版本控制。

scripts/release.mjs 保证单消费者检查前构建私有依赖；scripts/release-core.mjs 排除独立发布并验证三包内 RPC 清单、入口和声明实际存在，保留原组件校验。用真实打包产物验证而非只看工作区解析。

## Risks / Trade-offs

- 旧实现对 method 的容忍不同 → 分策略夹具锁定差异，不全局放宽。
- 上游合并成本 → Starline、Goal-X 仅保留最小接缝，新增辅助代码及测试用 fork 专属文件，维护 subtrees/pi-starline.json、subtrees/pi-goal-x.json 的重放、禁回引及差异记录，执行审计。
- 打包顺序覆盖内容 → 检查各自独立 tarball，隔离工作区链接验证加载。

## Migration Plan

验证准备：冻结安装后先按依赖顺序构建 sandbox-runtime（若依赖需要）、pi-components 和 pi-rpc，执行 pnpm --filter @xzzpig/pi-subagents run prepack 生成 dist-pkg。按 packages/pi-openspec-x/test/host-peer-contracts.md 在隔离目录准备真实 Pi 1.5.2 SDK，OPSX_TEST_SDK_ENTRY 指向该 SDK 入口，不使用其他版本或 shim。活动变更用各包 pnpm pack 与独立脚本测试，不运行要求先归档的完整发布流程。

先交付私有库和打包链，再分别接入两个单次调用与两处订阅。协议不变，消费者可分别回退到旧版本；源码回退先撤消费接缝和对应打包声明，最后一个引用移除后再撤公共库，无持久化迁移。
