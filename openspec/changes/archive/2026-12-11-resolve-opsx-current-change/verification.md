# 实施验证

## 包级验证

- `pnpm --filter @xzzpig/pi-openspec-x run typecheck`：包及宿主两段均通过。
- `pnpm --filter @xzzpig/pi-openspec-x test`：384 项普通测试、105 项 Pi 1.5.2 宿主测试全部通过。宿主入口为 `/tmp/opsx-pi-1.5.2.Pbjy2x/node_modules/@earendil-works/pi-coding-agent/dist/index.js`，从仓库根以 `direnv exec .` 运行。首次完整测试中，一个 Sandbox 探索场景因 Bubblewrap 初始化报告不可用而失败；同一宿主文件的独立运行与随后完整复跑均通过。
- 变更文件通过 Prettier；`openspec validate resolve-opsx-current-change --strict` 及 `git diff --check` 通过。

另有确定性回归覆盖：同一 change/目标 ID 且原生焦点不变时，绑定记录变更仍拒绝分发；项目根移走或被同路径的新目录替换时，已有项和新建项均不得分发。项目替换分别在 CLI 查询与弹窗时触发；错误带具体原因和重试指引，忙碌时不读取候选、不调用规划、不发送可能进入模型上下文的自定义消息。具名处理器调用前同步复核当前焦点、绑定和活动状态；回归测试在选择 promise 返回与分发之间注入变化。切树后迟到的 CLI 结果只产生界面通知，不发送会进入新分支或模型上下文的消息。

## 真实 Pi 文本模式

在隔离项目运行 Pi 1.5.2 `-p`，使用 `check.sh`（`/tmp/opsx-headless-print.Ugehgu/`）。分开捕获 stderr 与 stdout：

- `refusal.stderr`：无当前关联的 `/opsx:flow plan --agent` 输出显式 ID 指引，`refusal.stdout` 为空。
- `plan.stderr`：具名规划启动后，让 Pi 完成排队的规划请求，再运行裸 `plan`，显示完整 `alpha` ID 及 `planning` 和审查状态；`plan.stdout` 为空。
- 宿主测试还核对无 UI 时已关联的 `plan` 与未审 `implement` 的 stderr、无新增模型回合以及不向会话追加诊断消息。

## 真实 Pi/TUI

使用真实 Pi 1.5.2、OpenSpec CLI 1.14.3、项目 Sandbox 和 Goal-X，在 `/tmp/pi-e2e-opsx-select-1796914658/project` 与独立 agent home 下运行。三个成功录屏均从启动到正常退出，Pi、录制器与完整回放退出码均为 `0`。在独立 tmux pane 回放并核对关键画面；原始录像保存在临时目录，不入库。可用 `asciinema play --idle-time-limit 2 <下列 session.cast 路径>` 回放。目录中的 `launch.sh` 和 `steps.tsv` 分别保留完整启动命令和操作/截图索引。关键录像时间见下表（以 cast 时间为准，不是步骤日志的墙钟时间）。

| 场景                            |                    录像时间 | 核对结果                                                                                                                                                                               |
| ------------------------------- | --------------------------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 多项与 Esc                      |          `36.82s`、`60.47s` | `alpha`、`beta` 均可选，初始在 `Cancel`；Esc 后无计划文件、会话记录或模型请求。                                                                                                        |
| 单项与明确新建                  |          `61.20s`、`63.25s` | 只剩 `alpha` 仍弹窗；手动选择 `Create a new change` 后，真实受限 CLI 创建 `new-plan/.openspec.yaml`。                                                                                  |
| 裸 `plan` 使用当前计划          |                    `94.89s` | 显示 `new-plan: planning`，未重开选择器，assistant 条数未增加。                                                                                                                        |
| 省略 ID 的 `implement --direct` |          `95.39s`、`96.54s` | 当前工件齐全但没有独立 `OKAY` 时拒绝，无新模型输入；注入与当前内容确切匹配的测试裁决后，无 change 弹窗，真实 Pi 收到并提交 `Implement new-plan as direct` 启动指令，恢复操作者原策略。 |
| 重开原会话，无已绑定目标        |            第二段 `340.26s` | 同一 session 从磁盘载入；`implement --direct` 再次弹出 `alpha` 和 `new-plan`，Esc 后 assistant 条数保持为 3。                                                                          |
| 两项时明确选择已有 change       |   第三段 `78.54s`、`78.93s` | 从 `alpha`、`beta` 中选择 `beta`，具名实现准入拒绝未审的 `beta`。                                                                                                                      |
| 单项时明确选择已有 change       | 第三段 `108.22s`、`108.40s` | 归档 `beta` 后仍需明确选中唯一的 `alpha`，具名实现准入拒绝未审的 `alpha`，未启动模型或创建目标。                                                                                       |

录像与回放证据：

- 启动到实现准入：`/tmp/pi-e2e-opsx-select-1796914658/recordings/run-Am9LUG/session.cast`。
- 重开后重新选目标：`/tmp/pi-e2e-opsx-select-1796914658-reopen/recordings/run-pzltte/session.cast`。
- 两项、单项选择后的具名准入：`/tmp/pi-e2e-opsx-select-existing-1796916836/recordings/run-5d6ATk/session.cast`，关键回放截图和退出状态见 `/tmp/opsx-existing-replay.QnPlbW/`。该段使用单独的临时项目 `/tmp/pi-e2e-opsx-select-existing-1796916836/project`。
- 重开首次尝试误用了默认 Pi 1.8.0，退出超时，未作为通过依据：`/tmp/pi-e2e-opsx-select-1796914658/recordings/run-lQjNI8/session.cast`。
- 独立回放截图及退出记录：`/tmp/opsx-selection-replay.8ZxpqY/`；原始 pane 截图与 `steps.tsv` 同目录。隔离的会话 JSONL 中，创建启动、工具结果、未审拒绝与实际实现输入/启动均留有记录。

此 TUI 验收用离线测试模型触发真实工具和启动流程；通过路径用合成的同版本 `OKAY` 验证准入，不把它当作真实独立审查。本次测试模型不提交 Goal-X 目标，实际原生确认和继任交接另由 Pi 1.5.2 宿主测试验证。
