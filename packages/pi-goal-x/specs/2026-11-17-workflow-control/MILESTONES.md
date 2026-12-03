# 实施记录

## 控制接口（2.2）

新增版本化只读身份及原生暂停／恢复控制；上游goal-commands仅import、注册、reconcile后校验和动作确认接缝。普通命令不传可选hook，未重排／格式化上游。

真实SDK／原生core／scheduler／storage契约9项通过，包含：落盘暂停恢复、错会话／目标／revision、无焦点不选目标、scheduler及token预算拒绝、注销、查询只读、缓冲revision ABA、并发请求。真实GoalService测试证明多次缓冲后flush可重用相同数字revision，因此身份采用逻辑记录指纹，而不是把数字revision当作完整CAS身份。

初次测试失败原因是fixture误以为goal持久化头是YAML，实际为JSON头；修改为核对实际JSON状态，未放宽生产断言。之后测试正常退出，没有强制结束进程。

- 显式Pi1.5.2 SDK：9/9，退出0。
- goal-x typecheck：退出0；现有unit 127文件、1663项全部通过，无skip。
- opsx typecheck：退出0。
- fork audit：checked=757、noise=7、deleted=1、declared=8、undeclared=0、stale=0，退出0；新增接缝不增加噪声。
- 元数据检查退出0；真实SDK测试单独归入无stub adapter的SDK分组，manifest已机械再生成且selfcheck通过。

证据：`/tmp/opsx-mwjlxyir-evidence/goal-control-*.log`。本阶段没有模型回合，不代表TUI通过。完成guard和opsx消费绑定仍在后续2.3／2.4，不在本阶段宣称完成。

## 完成前提检查（2.3）

新增fork-only guard模块：按live service／goal／owner注册，审计前及最终事务前分别检查；上下文、版本、leaf或注册变化、异常、超预算均拒绝。最终事务主体留在上游文件且未重排，无guard仍同步执行；guard目标才异步复验。编排实际位于既有fork-only fork-completion-flow，等待提交结果后再发“Goal completed”消息，避免前提被拒绝却误报完成。

- 宿主Pi1.5.2 SDK：guard 15项 + control 9项，共24/24通过，退出0。
- guard矩阵覆盖approved、disabled、legacy skip和脚本方向键／Enter驱动真实Escape component的bypass；同时验证异常、1000ms超时、注册撤销、焦点切换、真实文件在审计依赖运行期间改变。普通目标的三个完成路径及bypass保持正常。
- auditor依赖注入确定性结果；这是生产完成编排／ledger／事务／storage的SDK契约，不是实际子代理模型或真实TUI证明。
- goal-x unit仍1663/1663通过（无skip）；goal-x与opsx typecheck均退出0。源码未在该次unit通过后再改变；新增UI驱动仅在隔离SDK套件。
- fork审计checked=757、noise=7、deleted=1、declared=8、undeclared=0、stale=0，退出0；合同30／12。元数据检查通过；manifest已再生，127 unit／6 integration／12 e2e，selfcheck退出0。
- LSP主动检查不确认为干净：2文件inconclusive，另有风格级ast-grep发现；不以此替代typecheck。上游原有条件spread提示未改。

证据：`goal-guard-final-sdk.log`、`goal-guard-unit.log`、`goal-guard-typecheck.log`、`opsx-after-guard-typecheck.log`、`goal-guard-fork.log`、`goal-guard-metadata.log`，均位于 `/tmp/opsx-mwjlxyir-evidence/`。

### 能力查询不加载展示图

guard模块静态导入goal-format会把展示依赖拉入只读协议查询；改为仅生成拒绝详情时按需导入，仍用原goalDetails，原完成/拒绝行为及期限不变。独立冷进程模块hook禁止能力查询解析goal-format的回归通过；显式Pi1.5.2 SDK control/guard合计25/25通过，unit1663/1663通过、typecheck退出0、fork audit退出0（checked757、undeclared0、stale0）。变更仅fork-only自身逻辑，无新上游seam，无新增同步维护条目。不是live模型或TUI验收。

## 用户批准的只读逻辑快照接缝

先更新PRODUCT／TECH及根OpenSpec D3、goal-lifecycle增量；仅在既有fork-only workflow-control新增getSnapshot及接口类型，不改上游seam。冻结identity／objective／turnBuffered版本1视图，沿用4MiB身份预算；捕获前后变化、注销／无焦点及预算超限返回不可用，不flush事务、不解析opsx语法。SDK用真实GoalService.beginTurn/apply证明磁盘仍旧而逻辑正文已更新，读快照不flush；测试冻结、注销、捕获中焦点变化及超预算。首次TSC因测试数组索引可能undefined失败，改为实际assert.ok收窄，未强转或降低断言。

显式Pi1.5.2 SDK控制／guard共29项通过、全包unit1663项通过、typecheck退出0。fork审计checked757、noise7、deleted1、declared8、undeclared0、stale0、exit0。仅更新现有doNotReintroduce的逻辑正文／不强制flush边界，fork-only自有逻辑不添加虚假reapply或knownDebt。opsx解码facet已做方法／版本／身份复检，领域绑定控制仍未集成，根任务2.4不得据此勾选；不宣称真实TUI通过。

原生清除与已绑定清除接入同一确认事务。Pi 1.5.2 宿主定向套件验证了 `/goal-clear` 在终态不明时保持原目标，并在操作者已经选用新策略时只清理属于工作流的角色；隔离真实原生命令录像见仓库 OpenSpec 变更 `harden-opsx-flow-lifecycle` 的 `evidence/slim/e10-native-clear-machine.json`。

## 暂停中修订

仅扩展 fork-only 控制模块，复用既有原生确认与事务。固定 Pi 1.5.2 的工作流测试 19 项通过，新增用例核对非暂停／旧身份拒绝、提交前复核失败零写入、正文与任务一起生效且目标保持暂停。分歧审计无新增未声明或过期条目。包级类型检查本轮超时，未声称通过。spec-x 仍须接通新版绑定及显式接续。

## 同目标重规划：回归夹具稳定性

整包回归暴露两项可在原代码上重现的夹具失败：连续设置写入可令另一线程错过整个生产锁等待窗口；原生 workflow 的两个子进程在固定 Pi 1.5.2 宿主的冷启动超过夹具的五秒探测窗口。经用户批准，只让两个写入线程逐轮竞争，并将 workflow 夹具的原生冷启动等待上限对齐同类测试的 30 秒。保留 25 轮真实设置写入、两个最终值与锁释放断言，以及两个原生子项实际启动、导向和预算断言。不调整生产锁或运行器参数；两项定向通过，完整证据见 `unify-opsx-planning-entry-and-replan` 的实施记录。

## 新版目标：继承原执行窗口

采用新版目标而非原地修订。新增 fork-only 基线准备模块及两个真实 Git 测试：新版侧车不依赖旧侧车留存，累计差异覆盖前后两段，原生备份和回滚保留基线前的已跟踪改动、未跟踪文件以及 HEAD／索引；拒绝其他项目的侧车、缺失基线和不一致的新版侧车。定向测试 2 项、Goal-X 类型检查、测试清单自检及 fork 分歧审计通过。未接入原生确认、停用新版创建或旧目标归档，不把基线准备的成功视为交接已完成。
