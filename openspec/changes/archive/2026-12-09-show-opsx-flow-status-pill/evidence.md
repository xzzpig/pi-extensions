# 验收记录

## 自动化门禁

- OPSX 普通套件 30 文件、343 项通过，包含发布源码闭包、只读状态与底栏回归；固定 Pi 1.5.2 宿主套件 4 文件、103 项通过；普通与宿主两段类型检查通过。
- Goal-X 固定 Pi 1.5.2 工作流回归 21 项通过，覆盖原生聚焦、取消聚焦、焦点未变及订阅者抛错；Goal-X 类型检查和分歧审计通过（检查 757，未声明及过期均为 0）。
- 审计复验日志及退出码：`/tmp/opsx-pill-audit-gates.PRTqvq/{ordinary,types,host,goal-types,goal-fork,goal-regression}.{log,exit}`（均为 0）；Goal-X 原始回归日志 SHA-256：`8b57af8d0a25af51c6f1dba77a78be20b3243b06cabb5a970e5860c6c5c175b8`。此前 LSP 探测四个文件超时，不作零诊断结论。
- 新增底栏回归在实际接线中打开审查详情，再只通过工具的结束回调（无裁决事件）结束审查：同步关闭气泡、拒绝迟到点击、底栏回到 `planning`、重新点击不再显示审查中。工具回归分别验证成功、失败和取消均调用结束回调。

## 隔离 Pi / Starline 终端录制

使用 Pi 1.5.2 及工作树中的 OPSX、Goal-X、Starline 与鼠标扩展。只在临时目录准备一个已绑定目标和一个 `OKAY` 裁决作为展示夹具，不把夹具当真审查结果；原生聚焦命令、Starline 底栏、鼠标点击、气泡和显式 status 均由真实终端运行。未配置模型或使用凭据，自主额度为 0。规划、完整审查和实施的独立正式录制见下节。

原始录制：`/tmp/pi-e2e-opsx-pill-1796823245/recordings/run-1ZC1Un/session.cast`，SHA-256：`25817d9e0c70e01649b85e3b8c2064b0d1f893f95c2862e6323fb1bf120dfdbc`。独立回放副本 `chapters-verified.cast` 只增加章节标记，SHA-256：`0206bd940574fca70aa017385f8bb21b215a3f5f2226c6f2219fa0fa8c034ef1`。启动参数在同目录 `launch.sh` 与 `record.sh`；夹具启动器和种子扩展在 `/tmp/opsx-pill-setup.q02VaG/`。回放命令：

```sh
asciinema play --speed 100 --pause-on-markers /tmp/pi-e2e-opsx-pill-1796823245/recordings/run-1ZC1Un/chapters-verified.cast
```

| 录像偏移（秒） | 独立回放核验                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------------- |
| 24             | 初始无关联，没有 OPSX 标签。                                                                                   |
| 53             | 原生 `/goal-focus` 后显示 `OPSX · pill-demo · bound`。                                                         |
| 81             | 实际鼠标点击出现气泡，显示完整 ID、仅绑定未活动及当前裁决 `OKAY`。                                             |
| 110            | 在气泡关闭期间从终端外修改规格；再次鼠标点击时气泡显示 `independent review unconfirmed`，不沿用旧裁决。        |
| 146.4          | 原生 `/goal-unfocus` 后没有气泡或 OPSX 标签；显式 `/opsx:flow status pill-demo` 仍返回该 change 和未确认裁决。 |

比对 `.pi`、目标文件与 OpenSpec 文件的 `before-click.sha256` / `after-click.sha256` 完全相同。隔离会话没有对话 JSONL；Pi、录制器与最终独立回放均退出 0。只移除本夹具生成的空认证文件，未复制凭据；只保留原宿主 tmux 会话。录制、会话及凭据不入库。

## 审计复验：同一流程从规划到审查、再到实施

新隔离项目使用真实 Pi 1.5.2、Starline、Sandbox、Subagents 和 Goal-X。通过 `/opsx:flow plan add-report-summary` 进入规划，真实 `opsx_review_spec(kind=review)` 运行中鼠标打开详情，并保持已打开的气泡直到原调用返回。复验到达终态后没有按 Esc，气泡自行关闭；重开显示 `planning` 和当前正式 `OKAY`。随后显式 `/opsx:flow implement --direct add-report-summary` 绑定新 Goal-X 目标，从同一底栏鼠标打开详情显示 `implementing`。关闭自主续跑，只验收阶段切换，不把它当作实现交付。录制的 Starline 布局会省略长标签尾部；完整阶段以点击气泡及终态回归核验。

| 录像偏移（秒） | 独立回放核验                                                               |
| -------------- | -------------------------------------------------------------------------- |
| 183.4          | Gap 分析期间详情仍为 `planning`，无「完整审查中」。                        |
| 934            | 完整审查期间点击显示 `Complete plan review in progress.`。                 |
| 982            | 原工具调用显示 `Independent verdict: OKAY`；旧气泡与「审查中」文案已消失。 |
| 1064           | 原生目标已建立；新的点击详情显示 `implementing`。                          |

- 原始录制：`/tmp/pi-e2e-opsx-pill-stages-1796825591/recordings/run-nWH3Li/session.cast`（SHA-256 `d4f815bae185044aa1e5ac1faf677fd0447b6b28fadfe134e7c2b7bb3172824a`）。同目录有 `machine.json`、四个 `replay-*.txt`、Pi／录制器／回放退出码（均 0）。隔离 agent-home 的临时凭据已清理。
- 机器核验：审查调用 `chatcmpl-tool-a05d306be628a4db` 的结果条目 `39a11b2e` 对应审查运行 `036f6674-5ba5-4efc-9444-856783f52efb`，本地 `OKAY` 记录来源一致；后续 `create_goal` 条目 `b70c57df` 的目标 `mxg87ib6-mp6ytj` 与项目本地 direct 绑定一致，且绑定引用同一审查版本。失败和取消后无裁决事件时的气泡关闭由新增回归独立验证，不把成功录制当作失败或取消录制。
- 准备阶段两轮未纳入验收的录制仍留在 `/tmp/pi-e2e-opsx-pill-full-1796825297/recordings/`：`run-aK5wkd` 鉴权未就绪，`run-gtvubR` 重开时未使用指定启动器。这两轮不与通过的录制拼接。

```sh
asciinema play --speed 200 --pause-on-markers /tmp/pi-e2e-opsx-pill-stages-1796825591/recordings/run-nWH3Li/chapters.cast
```

## 默认 28 列的底栏可读性复验

前一份正式录制验证了详情与审查结束清理，但不作为底栏四阶段可辨认的证据：旧标签右侧阶段被截掉。修复在 OPSX 中将阶段移到 ID 之前，不改 Starline。新隔离项目使用真实 Pi 1.5.2 和同一组扩展，Starline `pill` 只设置 `segments: ["extensionStatus:opsx"]`，没有覆盖默认扩展标签宽度。回归另取 `add-report-summary` 验证留出省略号后，四种阶段仍各自携带 ID 前缀；点击仍使用完整 ID。

| 回放偏移（秒） | 直接观察的终端结果                                                                             |
| -------------- | ---------------------------------------------------------------------------------------------- |
| 92             | `OPSX · plan · add-report-su…`，气泡未打开。                                                   |
| 120            | `OPSX · review · add-report-…`，气泡未打开。                                                   |
| 385            | 审查结束回到 `OPSX · plan · add-report-su…`，气泡未打开。                                      |
| 470            | 显式 direct 启动后 `OPSX · impl · add-report-su…`，气泡未打开。                                |
| 540            | `/new` 后用原生 `/goal-focus` 选中刚才的绑定目标：`OPSX · bound · add-report-s…`，气泡未打开。 |
| 557.6          | 实际点击后显示 `OpenSpec add-report-summary: bound; not active in this session`。              |

`/new` 后、原生聚焦前的即时 pane 也确认没有标签。录制末尾重复取消聚焦未取得隐藏的 pane 证据，不计作该排列通过；原生取消聚焦后标签隐藏使用首份录制的独立回放核验。

原始录制 `/tmp/pi-e2e-opsx-pill-width-1796827927/recordings/run-MAi9eZ/session.cast` SHA-256 `1f97d405bfe64b4405690e0110c7095b80c6a8ce450a722d5f1039233b94767e`。同目录 `machine.json` 记录录制和原件哈希，完整审查结果 `c31154b9` 对应原生运行 `ffd0eb33-6f12-4338-a425-8c7049ac888f`，直接实现目标 `mxg990wf-x4fiqv`（创建结果 `1c798dd6`）绑定的是同一 `OKAY` 版本。Pi、录制器及独立回放均退出 0，临时模型凭据已删除。录制、会话和凭据不入库。

```sh
asciinema play --speed 200 --pause-on-markers /tmp/pi-e2e-opsx-pill-width-1796827927/recordings/run-MAi9eZ/chapters.cast
```

最终源码的自动化门禁：OPSX 普通 30 文件／344 项（含新宽度回归和打包源码闭包）、固定宿主 4 文件／103 项、两段类型检查，Goal-X 工作流回归 21 项、类型检查及 fork 分歧审计均通过。原始日志与退出码在 `/tmp/opsx-pill-width-gates.fAav8B/{ordinary,types,host,goal-types,goal-fork,goal-regression}.{log,exit}`；`goal-regression.log` SHA-256 `37f98f1c09da388c8ed4bc27484f64da28be70fa0a35eeaedb09a8985b90e7af`。
