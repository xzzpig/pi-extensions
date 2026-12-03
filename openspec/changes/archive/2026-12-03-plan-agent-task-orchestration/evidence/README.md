# 委托编排验收

现行范围由 Pi 负责模型鉴权，验证原生失败不阻塞显式重试；不以 OPSX 鉴权预检、异步加载时的凭据竞态或特定证据格式验收。空闲显式请求可修改已审编排，未改版可继续使用原裁决。本索引保留最终包级门禁和三份覆盖不同场景的实机收据。

## 最终宿主回归：首个 context 前失败与普通跟进隔离

固定 Pi 1.5.2 SDK 两条生产命令回归（无 planner／已有 planner）：Pi 原生在首个 context 前报错，普通输入此前由 Pi 排入跟进；测试在报错的 agent_end 恢复模型可用性，不重发委托规划。修复前两条都把历史委托误交给普通跟进；修复后在失败循环结束时回收准确的委托触发，普通请求不含委托指令、不写委托合同、冷路径不进入计划模式、暖路径保留原租约。显式重试才产生一次新委托请求。虚拟模型只是夹具触发原生失败的方式，生产代码不判定路由或凭据。首个 context 后原生失败和普通实现跟进的对照全部保留。

[最终门禁](./native-pre-context-followup-gates.json)：普通 28 文件／282 项、固定宿主 3 文件／61 项、两段类型检查、公共声明构建和 46 项打包通过；三组旧实机原件重算一致，仅用于未变环节。新增回归使用本地 provider，未调用外部模型。

## 隔离 Pi 1.5.2 实机

使用 axonhub/hy4-flash，在同一临时项目内分两个原生 Pi 会话验证 agent 路径与 direct 对照。第二个会话恢复的是该项目真实审过的原始工件，不复制外部项目的裁决；目标与运行数据分别存放。使用当前 `packages/pi-openspec-x/index.ts`、本地 Goal-X/Sandbox 及基线 pi-subagents（入口与委托模块对照 `fd9994d1f9` 逐字节比对）。

- **准入及补齐：** 普通计划先通过独立审查。显式 agent 在缺少编排时拒绝；同会话 `plan --agent` 只投递一次补齐输入，只追加 `design.md` 编排节，其他工件逐字节不变，规划租约未重新进入。新版独立 `OKAY` 落盘后，显式 agent 才创建并绑定目标。录制保留首次审查未得到结构化结果及 `ITERATE` 的尝试；不把模型叙述当成有效裁决。
- **原生派发：** 主代理独立核验 1.1 后以精确原生 ID 续用该子会话，在同一派发中交办 1.2、1.3。依赖共享文件的任务串行处理。2.1、2.2 分别在独立工作树运行，两者实际重叠 27.330 秒；各自文件经主代理核验后分别记账，整合到主工作树后才做下游验收。第一次录制的父会话没有在勾选 1.2 前读取原始阶段证据，**不以该录制证明 1.2 的逐项验收**；见下方审计后复验。场景未手动触发整体目标完成，原生审计路径由宿主契约测试覆盖。
- **Direct 对照：** 新会话恢复不带编排的已审版本，`implement --direct` 绑定原始版本，无 `opsx-agent` 角色或 worker 派发；按编号先做并核验 1.1，再做并核验 1.2，之后暂停。

两个原始录制从启动保存至正常退出，Pi、录制器和派生录制的独立 tmux 回放均退出 0。原始时间轴不改写；加速复核使用派生副本，并在关键原始输出后留出截图窗口。录制中的人工间隔不等于工具或模式切换耗时。临时凭据已移除。原件保持本地，不纳入 Git：

```sh
asciinema play /tmp/pi-e2e-opsx-agent-cPPNzc/recordings/run-Ba28X5/session.cast
asciinema play /tmp/pi-e2e-opsx-agent-cPPNzc-direct/recordings/run-gcgfJe/session.cast
```

[机器收据](./live-machine.json) 包含原件路径、SHA-256、回放秒点、原生运行与会话条目 ID。[断言脚本](./assert-live.py) 可在原件仍可用的宿主上复核：

```sh
python3 openspec/changes/plan-agent-task-orchestration/evidence/assert-live.py \
  /tmp/opsx-agent-live.cPPNzc /tmp/opsx-agent-orchestration-gates.8rluI3
```

## 验收范围调整

委托编排现在由现有独立审查判断，不再由插件解析正文。历史录制仅用于未变的原生合派、续用、并行及逐项核验；不能证明新版审查请求或裁决范围。

新版在 `/tmp/opsx-scoped-live.ISnRyh` 的隔离项目中使用真实 Pi 1.5.2 和 axonhub/hy4-flash 复验。普通独立 `OKAY`（`48e021bd`，记录无 `scope`）拒绝显式 agent（`2b2fc021`）。同会话只投递一次补齐（`242dbe65`），不重进 planner，设计只追加编排节，其他工件字节不变。第一次委托审查未返回可持久化的结构化结果，因而没有放行；重新派发后原生只读审查器按实际送达的必查项返回 `OKAY`（`08cb3bff`），记录 `scope: delegation` 并与独立 run、请求和修订对应。随后显式 agent 才启动并绑定（`1b1c15cb`）。对照会话恢复原始审过的设计，直接使用该项目普通 `OKAY` 启动 direct（`bfe817b9`），未取得 agent 角色；没有复制、改写或构造审查记录。新版试次不重复执行 worker 阶段。

[新版实机收据](./scoped-review-machine.json)记录派发源、原生子会话、两个父会话、绑定、退出码与有序视觉标记。用[断言脚本](./assert-scoped-review.py)复核，两个 Pi 进程、两个录制器和两次独立回放均退出 0；临时凭据已清除。

```sh
asciinema play /tmp/pi-e2e-opsx-scope-ISnRyh/recordings/run-Qdev5C/session.cast
asciinema play /tmp/pi-e2e-opsx-scope-ISnRyh-direct/recordings/run-JgX80Z/session.cast
python3 openspec/changes/plan-agent-task-orchestration/evidence/assert-scoped-review.py /tmp/opsx-scoped-live.ISnRyh
```

## 先核对原始阶段，再记录完成（历史原件）

在新的隔离会话中复用同项目已审版，三个共享文件阶段的 worker Bash 调用和结果原件分别是 `413e5ef4`、`ff52f356`、`1ee19132`。父会话通过 `read` 读取实际子会话 `56f31ba0`，可逐字对照每个调用的命令和输出字节，再执行最终 `diff`（`66ec0512`）；随后在**同一父会话、同一目标**中恢复后才经原生工具记录 `1.1`、`1.2`、`1.3`（`a4822d8d`），每项分别引用原始结果 ID。其余五项未勾选，未触发整体完成。初次启动失败、恢复前的权限提示/暂停及拒绝均保留，不能解释成成功完成；两段有效录制均正常退出，独立回放命中检查与恢复后的任务计数。

```sh
asciinema play /tmp/pi-e2e-opsx-orch-audit-QVXpCY-retry/recordings/run-NESE3K/session.cast
asciinema play /tmp/pi-e2e-opsx-orch-audit-QVXpCY-retry/recordings/run-iG2R1a/session.cast
python3 openspec/changes/plan-agent-task-orchestration/evidence/assert-stage-review.py \
  /tmp/opsx-orchestration-audit.QVXpCY /tmp/opsx-orchestration-audit-gates.S5aFWj
```

参见[阶段复验机器收据](./stage-review-machine.json)。失败启动录制在 `/tmp/pi-e2e-opsx-orch-audit-QVXpCY/recordings/run-9RxNXL/session.cast`（没有进入场景）。
