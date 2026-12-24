# 设计

## Context

`scripts/release.mjs` 从公开插件递归纳入 pi-sandbox 的工作区依赖 sandbox-runtime。checkScripts 在 Linux 先构建 seccomp，再构建、类型检查、测试及后续检查；CI 也用全包命令。现有 CI 探针不能证明第二个 seccomp 通知监听器可注册。外网超时与 curl 7、本地拒绝响应为空是不同故障。

## Goals / Non-Goals

仅改变显式本地模式中该依赖包的测试执行。保留原生平台条件、实际断言和其他门禁。不是全仓离线模式，不替代 registry、上游校验或启动 E2E；不改宿主内核、生产运行时、包版本、CI 工作流或 Bun 固定版本。

## Decisions

1. **入口与传递。** 在 release.mjs 参数解析后、首次外部操作前校验。出现新参数须显式有 --pack 和 --check-all，禁止混入 --publish、--plan、--dry-run、--only；CI 或 GITHUB_ACTIONS 非空且非 false/0 视为 CI。以函数参数沿 gates → runPackageChecks 传递而非环境开关。仅命中完整包名及 test 步骤时调用新 `scripts/sandbox-runtime-test.mjs`。默认、直接包测试不读取分层配置。成功后在启动 E2E 和 artifacts.json 完成之后输出最终状态。
2. **独立前置证据。** 仓库执行器用 Node 内置模块在包目录解析工具及 bun --version，限时运行探针，按平台只探测适用能力。Linux 复用 scripts/ci-sandbox-setup.sh 的双层 bwrap 命令而不执行其系统修改；另以 cc 在临时目录编译 `scripts/sandbox-seccomp-probe.c`，短命子进程设 no_new_privs 后对无实际负载的通知过滤器调用 NEW_LISTENER，成功关闭描述符，显式区分 EBUSY 与未知错误。工具缺失记录具体工具，构建产物缺失、探针编译失败、未识别错误、HOME 创建失败均硬失败。仅对有精确依赖映射的能力启用豁免；双层复合探针只作诊断，不新增组合探针；单层另测，复合失败无法定位到直接前提时照跑。无映射照跑，绝不整文件排除。
3. **用例绑定。** 在 `packages/sandbox-runtime/test/fork-local-checks.ts` 集中定义具名用例与前提，默认严格；只在仓库执行器生成的私有临时包副本中放置同目录的分层数据文件（不在工作树写入、不接受环境变量开关）。复制包的 src、test、dist、vendor、清单及其他运行资源，node_modules 链接原依赖，保留原文件权限与相对布局。副本内运行 Bun，原始源码接缝只调用助手，不改生产文件。按原平台条件先判断，再由助手注册精确 it.skip 或执行；混合用例在可分离步骤处记录部分缺口并保留其余断言。按用例 ID 记录实际发生的豁免及证据到临时报告，去重统计；无配置走原路径，坏配置报错。避免按错误字符串重跑、宽泛名称过滤或固定通过总数。
4. **依赖边界。** 在 test/sandbox/linux-violation-monitor.test.ts 仅两个真实路径事件断言依赖监听器，保留模拟、退出及不挂起用例。覆盖整个 packages/sandbox-runtime/test/**/*.test.ts（含顶层），按直接执行、传递调用和共享钩子清点消费者。包括 test/sandbox/{mux-proxy-e2e,pid-namespace-isolation,proxy-env-vars,allow-read,integration,update-config}.test.ts 及 test/configurable-proxy-ports.test.ts。对实际 initialize 绑定 bwrap、socat、单层私有 /proc，不把双层结果绑定到用例。pid-namespace-isolation.test.ts 的无网络 bwrap + apply-seccomp 用例不依赖网络命名空间，单独网络受限仍执行，对命令按调用绑定。注册前决定选择；同质组无可执行用例时不注册其资源钩子，混合组把需能力的初始化与清理移至对应子组，模块顶层副作用同样延后。逐用例报告，不豁免测试缺依赖处理的模拟分支，保留纯配置、模拟及不依赖该能力的断言。按实际出口、协议、主机和端口分别探测 example.com:80 的 HTTP 响应、example.com:443 的 TCP 建连（父代理按 src/sandbox/parent-proxy.ts 接受 HTTP/1.0 或 HTTP/1.1 任意有效 2xx 建立隧道；本地代理仍断言 200，非 TLS 内容请求）、github.com:22 的 SSH banner；独立限时探针绕开待测本地代理，不用 SSH 密钥。按 sandbox-manager 的 resolveParentProxy 配置、环境和排除规则匹配各请求实际走的父代理或直连，外部夹具直接转发另测直连；不同出口不共享结果，不输出代理凭据，无法确认出口时不得豁免；仅连接超时、明确网络不可达或解析不可达可判该端点缺失，协议异常及配置错误失败。其他协议或主机不得继承。update-config 的允许和拒绝阶段分别处理，状态切换照做；对 update-config 的每个 CONNECT 成功步骤独立应用 443 结果，保留未认证 407、配置和拒绝断言。离线仍须由本地代理给出可确认的拒绝：认证 CONNECT 检查实际 403，HTTP 检查 403 和 allowlist 拒绝正文，不以 allowed:false 或缺少 Example Domain 代替；连接错误、空响应、超时、502 均失败。通配符、负向请求和不要求外网成功的断言照跑。外部代理测试在服务不可达时仍由其本地代理记录实际请求并返回本地夹具响应，仅标记外部转发部分未验证。curl 7、空拒绝内容不能由外网探针免除；独立复测并检查子进程 stderr、代理就绪和工具路径，只修复证实的夹具问题，产品故障保持红灯。
5. **隔离。** 用 mkdtemp 建立可写私有目录，临时 HOME 与包副本分离，用 realpath 确认 HOME 不落在根拒绝夹具的允许路径中（包括 macOS /private），若重叠改用工作区未被允许读取的可写临时位置，无合适位置则报告夹具失败；写入非空 .bashrc 并验证读写，清除继承的 SSH agent、Git SSH 覆盖；SSH 基线显式 -F /dev/null，第二例保留专用 -F ControlMaster 配置及原代理选项，两者在网络取舍前用 ssh -G 校验有效配置和覆盖，错误即失败。NixOS 仅为根拒绝夹具补充实际 shell、cat 和加载依赖的 Nix store 路径及对应 PATH，使用解析后绝对命令，保留原拒绝目标；不扩大外层挂载。用 bun test 默认发现范围枚举包中测试文件，按显式 ./ 相对路径分成 control-fd.test.ts 单文件和其余文件两组独立进程，包含 fork-control-fd-process.test.ts，确保并集完整无重复。两组均执行、分别收集退出码，非零或信号为失败，finally 清理临时树。记录 Bun 版本，在 1.3.11 与 1.3.13 对照复测。
6. **报告。** 在包步骤输出每个新增缺口的用例、未执行部分、能力及探针原因，汇总受影响用例数，原生 skip 不计入；失败先打印已有缺口再传播错误。总命令仅在全门禁通过后按缺口数显示“环境受限：部分验证”或“环境跳过 0”，不改发布清单格式。

7. **验收顺序。** scripts/release-core.mjs 的 checkArchive 在活动变更期间必然拒绝完整命令。归档前用真实包构建与执行器，另在 scripts/release-core.test.mjs 用隔离的无活动变更夹具调用分派和结果汇总，用可控后续门禁失败验证退出优先级。正式全包命令仅在无活动变更且其余前提就绪后回归，不修改、绕过或临时移走归档门禁或活动变更。

## Risks / Trade-offs

临时副本增加 I/O，分组可能改变测试发现及共享状态；用实际文件集合和严格对照核验，不手工维护全量清单。精确绑定有上游同步成本，新增用例默认执行；遵循 fork 纪律，在 `subtrees/sandbox-runtime.json` 记录接缝、同步复核和实际分歧。端点探针仅反映当时环境，探针通过后用例失败不得追认跳过。回退时去掉参数即恢复严格路径。
