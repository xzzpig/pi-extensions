# Tasks

## 1. 私有库与事件原语

- [ ] 1.1 创建 packages/pi-rpc 的私有清单、构建配置、源码入口及测试脚本，按 docs/versioning.md 同步登记根 versions.json 的 pi-rpc 并更新锁文件；确认冻结安装、类型检查和编译均成功。
- [ ] 1.2 在 src/events.ts 实现单次请求，在 tests/ 中用可计数总线和可控时钟验证同步回复、逆序并发、无关及重复消息、发送抛错、解码失败、预取消不发送、等待取消、超时和迟到回复；各路径只结算一次且资源归零。
- [ ] 1.3 在 src/subscriptions.ts 实现身份订阅组，验证多频道交错、缺失或错配字段、不同组隔离、部分注册失败回滚、重复释放及无退订函数时停止交付。
- [ ] 1.4 在 src/rpc.ts 实现类型化两端并从 src/index.ts 导出公共能力；类型负例验证参数和处理器结果，端到端测试验证成功、不可关联消息、未知方法、非法参数不进入处理器、处理器非法返回、直接注入匹配但 data 畸形的成功回复、抛错与异步拒绝、服务端注销。
- [ ] 1.5 在 src/subagents-v1.ts 实现两种兼容策略并导出子路径，协议夹具验证请求形状、错误版本或 ID 后正确回复、method 缺失与错配、匹配的错误及畸形结果；同一总线同时发起 OPSX 与 Starline 的 status，验证不同 ID 与频道、可区分结果逆序返回不串收且监听清零；对照仓库事件发送与接收路径核查设计分类（按模式列代表路径及不迁移原因，不逐事件登记；含 Goal-X Host RPC 请求回复与会话拒绝、同步写回、Intercom 公共频道单次回执、slash 请求链与委派桥），README.md 记录用法、通信分类、仅梳理路径与生命周期边界，核对示例与实际导出一致。

## 2. 消费包分发

- [ ] 2.1 更新三个消费清单与锁文件，新增 scripts/fork-stage-rpc-consumer.mjs 和相邻测试；验证 Starline 独立暂存、OPSX 与 Goal-X 追加暂存后 diff 与原入口仍在，私有库无工作区链接且导出已编译。
- [ ] 2.2 更新 scripts/release.mjs、scripts/release-core.mjs 及发布测试，用真实工作区清单与根 versions.json 调用 planRelease（模拟外部版本查询），验证全量版本校验不放宽且通过、仅选任一消费者也构建 RPC，缺少运行入口或声明时拒绝产物，私有库不进入发布候选。
- [ ] 2.3 同步 subtrees/pi-starline.json、subtrees/pi-goal-x.json 的打包差异与同步说明，运行 pnpm run audit:fork-divergence 核实无未声明噪声。
- [ ] 2.4 首次消费包检查前按设计构建既有依赖并运行 pi-subagents prepack，确认 dist-pkg 入口可解析，设置 OPSX_TEST_SDK_ENTRY 并以 typecheck:host-peer 确认真实 Pi 1.5.2 宿主可用。

## 3. 现有调用接入

- [ ] 3.1 替换 pi-openspec-x/src/cancel-subagent-rpc.ts 的重复逻辑，跑取消流程回归，验证 source、默认超时、错误反馈、停止后仍查询退出状态。
- [ ] 3.2 在 pi-starline/extensions/starline/subagent-fleet.ts 接入无目标查询，增加 fork 专属回归覆盖可省略 method、失败保留快照、刷新合并和销毁期间迟到响应不写回；同步 Starline 差异记录并通过审计。
- [ ] 3.3 在 pi-openspec-x/src/native-plan-review.ts 替换委派订阅，验证交错三字段、运行身份不符、监督答复未送达、进度交付与父侧超时取消后拒绝迟到裁决。
- [ ] 3.4 在 pi-goal-x/extensions/goal-auditor-delegation.ts 接入订阅组，用 fork 专属测试验证启动、进度、暂停后接收终态、恢复不重设截止时间、取消确认及最终释放；若新增测试文件，在 packages/pi-goal-x 运行 node scripts/run-unit-tests.mjs --write-manifest 更新 tests/.test-manifest.json 并通过 pnpm run test:selfcheck；同步 Goal-X 差异记录并通过审计。

## 4. 集成验证

- [ ] 4.1 对私有库和三个消费包分别运行 typecheck、test，运行发布与暂存脚本测试、仓库格式检查及 fork 差异审计，确认旧服务端无需改动。
- [ ] 4.2 活动变更期间不走完整发布流程，用各包 pnpm pack 分别生成三个真实发布 tarball，在工作区外具备既有宿主依赖且禁止另取私有库的环境逐个安装，加载实际消费入口，确认 RPC 来自包内、旧 diff 可用且 Starline 不依赖 diff。
