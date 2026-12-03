# 实施与验证记录

## Linux 本地后台关闭观察

`pi-subagents` 在普通本地单项后台运行的启动屏障内创建独立观察者。观察者实际启动并等待 runner，向父 Pi 报告同一命名空间的 runner PID；父 Pi 确认启动令牌和进程归属后才允许 runner 继续。停止请求仍送给原生运行；父 Pi 不用观察者本身的退出状态生成关闭证明。观察者复用现有实例、写者与会话租约核验，证明格式和状态投影沿用现有协议；不回填旧运行。

- `packages/pi-subagents/test/unit/fork-native-retirement-probe.test.ts`：隔离的真实进程探针覆盖自然退出、信号退出及观察者缺失；只在实际等待到进程关闭时写探针记录。
- `packages/pi-subagents/test/smoke/fork-runner-close.mjs`：实际启动路径、Pi 1.5.2 子会话及离线 provider。启动端退出后，先观察 runner 仍处于 `running/pending`，再让它自然完成或发原生 stop；分别得到 `complete/observed` 和 `stopped/observed`。观察者退出反例得到 `complete/pending`；读同一证据时使用错误实例得到 `unknown`。这是进程和 SDK 验证，不是 Pi/TUI 验收。
- 原生基础回归 19 项通过，包括未结算写者、错误实例、租约和 runner argv；pi-subagents 与 pi-openspec-x（含宿主 SDK）类型检查退出 0。真实宿主全套首轮 78/79，一例通知刷新用例在清理时报 stale context 并保留夹具；落盘复查该 runner 已 `complete/observed`，同用例独立串行复跑通过；随后真实宿主全套重跑 79/79 通过；OpenSpec 插件普通全套 66 文件、1057 项通过。
- 打包构建及 dry-run 退出 0，包含编译后的观察者与入口以及契约说明；fork 审计 `checked=1060 undeclared=0 stale=0`。日志目录：`/tmp/opsx-retirement-verify.rBY3vl`。

## 明确未启动证明

真实 Pi 1.5.2 扩展工具的离线探针 `packages/pi-subagents/test/smoke/fork-native-not-started.mjs` 验证 W 的两次字符串超时参数、缺少回复中的工作流代码块、`options.script` 与 `workflow` 冲突；另核对不存在的脚本和普通管理调用错误。前五项产生与实际父会话和原始工具调用一致的版本化事实。普通工具错误、已启动 `scout` 后真实离线 provider 出错、工作流首个 `scout` 子项取得模型响应后协调器才失败，这三个反例均不产生该事实。后两个反例各有独立的规范子会话记录；同 session ID 的工件副本不重复计数。

OpenSpec 在确认当前分支及派发后持久化未启动事件，只移除该派发的等待，保留阻断及旧回执失效。五个聚焦测试文件合计 152 项通过，包括未启动前后的在线／前缀重放一致、错误身份、过期上下文，以及已有真实归属记录的部分启动链不能被相矛盾的拒绝事实结算。不在旧会话补造证明。

## E10：真实 Pi/TUI 退出清理复验

新鲜隔离夹具 `/tmp/opsx-retirement-live.PM0RXd`，Pi 1.5.2、`axonhub/hy4-flash`，显式加载工作树的 sandbox、subagents、goal-x、openspec-x 和只读探针入口。四个实际错误请求分别留下与原工具调用匹配的 `native-not-started`：`9737f390`、`5c3988fd`、`8132a232`、`928b1a10`。同分支另有真实后台运行 `55343dc1-4471-40ac-bb9c-fd6f9eee4846`；它在 `running/pending` 时阻止退出并保留 planner 隔离。自然返回后持久化 `complete/observed`；重新执行显式退出释放租约（`07a353e3`）。最终 `checkOwnedAsyncWork` 为已结算，不可发送 stop；当前分支重放的 `inspectFlowNativeWork` 等待、stop 列表均为空。未创建或完成目标，也未向不存在或实际运行中的 child 发送 stop。

- 机器重查：`evidence/recheck.mjs`、`evidence/machine.json`，实际业务文件哈希与基线匹配。
- 原始录制：`recordings/session.cast`；复看命令 `asciinema play /tmp/opsx-retirement-live.PM0RXd/recordings/session.cast`。独立回放在 267.431、327.473、329.368 秒核对仍活跃的拒绝、清理成功与默认隔离恢复，分别保存在 `evidence/review-*.txt`。
- Pi、录制器和回放均退出 0，测试会话已退出、临时认证已清理。该轮不代表完整 E6 同目标冷恢复通过。

## E6：真实 Pi/TUI 冷恢复首次试验（部分证据）

新鲜隔离夹具 `/tmp/opsx-retirement-e6.EwtTms`。实际审批、`agent` 模式及绑定目标 `mwp9m1ue-akwbfj` 均已建立。任务 1.1 的第一个 native worker 回执 `f8690eb5` 可用；新同任务派发 `0685bf0f` 及后台归属 `dee5b389` 落盘后，生产重放中旧回执已不可用。确认后台单项运行 `e86773ca-728e-4529-ab70-1436e828cbd4` 正在实际执行 `sleep 110` 时正常退出父 Pi，Pi 和首段录制均退出 0。父退出后的机器快照仍为同一目标、无可用回执、计划等待该运行、`running/pending`。冷开录制已启动，观察日志最后一条为新 `session_start`，但之后宿主 tmux 连接消失，冷开录制没有正常退出标记；最终原生状态仍 `running/pending`，没有可信关闭证明。不能用这一轮断言冷开无模型调用、恢复命令结果或整个 E6 通过。

保留 `evidence/{baseline-ready,before-parent-close,after-parent-close}.json` 及 `startup/session.cast`、`cold/session.cast`；这轮没有尝试结束未知归属进程，临时认证已移除。

## E6：同目标两条复验与通知唤醒缺口

宿主恢复后，在同一隔离项目使用真实 `/tree` 回到旧成功回执后的分支，显式恢复原目标，不复用无关闭证明的派发。分别在两个新 owned runner 工作期间正常退出父 Pi，冷开同一规范会话：模式未取得、仍绑定 `mwp9m1ue-akwbfj`、初始无新增模型回合、旧回执不可用，显式 resume 在缺证明时被拒。`d1228387-6a61-405b-9d9e-140f4a16fb02` 随后自然达到 `complete/observed`；`9ede4233-3e85-4c85-a759-d9ea7fb82775` 在发送匹配的公开原生 stop 请求后达到 `stopped/observed`。两次显式 resume 均提交新 agent 租约，提交（`47e48a78`／`12098bbb`）均早于同目标原生 checkpoint（`d7c024fd`／`3a6bdf19`）。

**修复前的验收缺口：** 两个已经冷开的观察态会话都在 runner 关闭后、操作者显式 resume 之前，被同一原生完成通知自动唤起一次真实模型响应。自然结束为 `subagent-notify` `3a9ba864` → assistant `6e61ff04`；stop 为 `ac9a1311` → `aec7fa64`。这些不是 goal 调度 checkpoint，没有提交模式、勾选任务、变更目标或恢复旧回执，但实际消耗了模型调用，不能按“显式恢复前纯观察、无自动模型回合”计为通过。现有 goal 自动继续守卫不覆盖 peer 的 `sendMessage(..., { triggerTurn })` 通知路径。这一轮没有修改通知协议或放宽验收，因此未计为通过。

- 机器核验：`/tmp/opsx-retirement-e6.EwtTms/evidence/{assert-e6.mjs,E6-machine.json}`，同时验证初始冷开无模型与之后两次有限唤醒，业务和计划字节符合 fixture 合约。
- 原始录制：同目录 `retry/session.cast`、`branch-cold/session.cast`、`branch-stop/session.cast`，两个最终分支独立视觉回放核对观察态、缺证拒绝、显式恢复，Pi／录制／回放均退出 0。原目标以外的测试目标最后保持 paused、任务 1.1 待办、显式 exit 清理成功；临时认证已移除。

## E6 最终复验：通知可见，观察态不唤醒模型

使用同一隔离项目的真实审批和目标，在修复版中重新创建两个 runner（未重用旧关闭记录）。在父 Pi 正常关闭时两个 runner 均仍在实际执行 Bash；冷开同一规范会话只读，当前分支已使旧回执失效，显式 resume 在 pending 时拒绝。新的自然结束运行 `3d41450c-6275-4805-b069-bb159f6cb397` 为 `complete/observed`、精确停止运行 `ac6576a7-8a65-417a-889b-805f5fb6978b` 为 `stopped/observed`。通知 `4c85d4b8` 和 `285fe9c1` 均可见，两次冷开直到显式恢复期间新增 provider 响应均为 **0**；租约提交 `170176c3`／`25f8bbab` 后才有同目标 checkpoint `4904dd64`／`e81c4ead`。此前宿主丢失的分支仍因无关闭证明而拒绝恢复；没有回填其状态。

- 机器断言与分支快照：`/tmp/opsx-retirement-e6.EwtTms/evidence/{E6-fixed-machine.json,assert-e6-fixed.mjs}`，测试目标与计划不被偷偷完成，计划/验证脚本哈希不变、临时认证清除。
- 原始录制：同目录 `fixed-launch/session.cast`、`fixed-natural/session.cast`、`fixed-stop/session.cast`。复看使用 `asciinema play` 加录制路径。自然／停止两个录制均另起 TUI 回放观察态、缺证拒绝、完成通知可见、显式恢复四处，实际 Pi/录制器/回放退出码均为 0。

## 最终收口

旧 E10 的 `/tmp` 夹具在宿主切换后不再可访问；按同一 oracle 用最终源码重新录制且复核通过。新夹具 `/tmp/opsx-retirement-e10-final.P62tbK` 中，四个拒绝事实 `26eaa695`、`c63a9e00`、`94cfbbdf`、`907bd499` 只解除各自等待；唯一实际运行 `1cc16598-b51d-42e8-ba0e-15eea3a216ee` 未结束时拒绝退出，关闭确认为 `observed` 后才释放模式（`f148ab5d`）。无 stop 请求、无目标完成或业务文件变化。见 `evidence/{E10-machine.json,assert-e10.mjs}` 与 `live/session.cast`；视觉回看 370.251、785.340、785.814 秒，核对待确认拒绝、租约清理、默认隔离恢复。最终 Pi、录制和完整回放退出 0。

通知投递回归 74 项（包括混合批次不抑制无关唤醒、关机记录重送）和 OpenSpec 定向 30 项通过。最终普通全包 66 文件、1058 项，真实 Pi 1.5.2 宿主 79 项，两个包及宿主契约类型检查均退出 0。普通全包首轮曾因历史硬编码 `/tmp/opsx-mwjlxyir-evidence` 目录不在而失败；建立该隔离输出目录后原样重跑通过，未变更测试断言。最终包 dry-run 确认两包均携带新增运行文件，fork 审计 `checked=1060 undeclared=0 stale=0`，格式、严格规格和 diff 检查通过。日志、打包清单及录制摘要位于 E6 夹具的 `evidence/`。仅清理本轮测试 pane 与临时认证；无证明的历史反例保留记录，不误发停止请求。

已返回核对原变更的 `12.3`、`12.4`：两项新的 peer 阻塞已解除，但原变更的其他历史 `/tmp` 证据目录多处不可访问，完整索引与实机门禁不因此视为通过。详见 [原变更验收记录](../harden-opsx-flow-lifecycle/live-evidence.md)。未提交、发布、归档或请求原目标完成。
