# 验证记录

## 隔离夹具与复现

真实 Pi 1.8.0 通过 `.agents/skills/pi-plugin-e2e-test/scripts/pi-e2e-env.sh` 只加载 `packages/pi-goal-x/tests/e2e/fork-audit-rejection-fixture.ts`。审计器依赖返回确定性拒绝，不调用真实模型；结果卡、完成编排、账本与 UI 使用生产实现。Pi 没有在隔离配置中登录提供商；启动时的无可用模型提示不影响本测试。

本次目录为 `/tmp/pi-e2e-audit-rejection-L3q5oK`，启动器原件为 `/tmp/audit-rejection-control-L3q5oK/pi-isolated`。复现时把下列脚本存至新的临时可执行文件，把 `expected` 的后缀替换为未用名称、`real_pi` 改为本机 Pi 的绝对路径，`chmod 700`。

```bash
#!/usr/bin/env bash
set -euo pipefail
expected=/tmp/pi-e2e-audit-rejection-L3q5oK
real_pi=/etc/profiles/per-user/xzzpig/bin/pi
[[ $(pwd -P) == "$expected" && ! -L "$expected" ]] || exit 71
umask 077
for var in ${!PI_GOAL_@}; do unset "$var"; done
export PI_CODING_AGENT_DIR="$expected/agent"
export PI_GOAL_ROOT="$expected/goals"
export PI_GOAL_GLOBAL_SETTINGS_FILE="$expected/goal-global.json"
export PI_GOAL_SETTINGS_FILE="$expected/goal-project.json"
for dir in "$PI_CODING_AGENT_DIR" "$PI_GOAL_ROOT" "$expected/sessions"; do
  [[ ! -L "$dir" ]] || exit 72
  mkdir -p -- "$dir"
  [[ $(realpath -- "$dir") == "$dir" ]] || exit 72
done
for file in "$PI_GOAL_GLOBAL_SETTINGS_FILE" "$PI_GOAL_SETTINGS_FILE"; do
  [[ ! -L "$file" ]] || exit 73
  if [[ ! -e "$file" ]]; then
    (set -C; printf '%s\n' '{"disableTasks":false,"auditor":{"disabled":false}}' > "$file")
  fi
  [[ -f "$file" && $(realpath -- "$file") == "$file" ]] || exit 73
done
if [[ -f "$expected/fixture-sessions.jsonl" ]]; then
  file=$(jq -er .file "$expected/fixture-sessions.jsonl")
  [[ $(dirname -- "$file") == "$expected/sessions" && $(realpath -- "$file") == "$file" && -f "$file" ]] || exit 74
fi
exec "$real_pi" "$@"
```

从仓库根用同一启动器启动和恢复：

```bash
wrapper=.agents/skills/pi-plugin-e2e-test/scripts/pi-e2e-env.sh
name=audit-rejection-L3q5oK # 复现时改为未用名称并同步启动器的 expected
launcher=/tmp/audit-rejection-control-L3q5oK/pi-isolated
PI_BIN="$launcher" direnv exec . "$wrapper" start "$name" \
  "$PWD/packages/pi-goal-x/tests/e2e/fork-audit-rejection-fixture.ts"
# 等到出现 [Extensions] 且夹具加载完毕，再发送命令。
"$wrapper" send "$name" /audit-fixture-session Enter
# 等待 Pi 完成会话切换；检查 fixture-sessions.jsonl 以及其所指 sessions/*.jsonl。
"$wrapper" send "$name" /goal-focus Enter
"$wrapper" send "$name" '/goal-status verbose' Enter
"$wrapper" send "$name" /audit-fixture-run Enter
# 捕捉本轮检查、短时结果卡和卡片消失后的普通面板。
TMUX_TMPDIR=/tmp tmux send-keys -t "=e2e-$name:" -l $'\e[116;6u'
"$wrapper" send "$name" Escape
TMUX_TMPDIR=/tmp tmux resize-window -t "=e2e-$name:0" -x 56 -y 19
# 重复展开、收起，恢复 130×42 后再次触发审计并确认新清单及终态。
"$wrapper" stop "$name"
PI_BIN="$launcher" direnv exec . "$wrapper" resume "$name"
# 等到 [Extensions] 加载且编辑器就绪，再检查实际加载的文件和 ID。
"$wrapper" send "$name" /audit-fixture-session-info Enter
"$wrapper" send "$name" /goal-focus Enter
"$wrapper" send "$name" '/goal-status verbose' Enter
"$wrapper" stop "$name"
```

`fixture-sessions.jsonl` 记录 Pi 会话 `01a26347-9dbb-7522-aba3-eebd3cbbc469`；对应文件含普通 user 消息 `AUDIT-REJECTION-FIXTURE-SESSION`。`goals/goal_events.jsonl` 中同一目标 `mxigqtpv-3wxae8` 有两组开始/终态，attempt 分别为 `25518e66-3675-4e03-9cba-08510f08f3c8` 和 `0392a510-a1f7-43ed-a232-a89ddefc9aca`，终态均为 `disapproved`。本次实机验收的 Pi/录制器退出码均为 0；重启读取同一会话路径、同一 Goal ID，未新增第三次审计或重建目标。

## 自动化门禁

从仓库根经 `direnv exec .` 执行；日志及真实退出码保留于 `/tmp/goal-rejection-gates/`。

| 检查                                                                                       | 结果                                                                             |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `pnpm --filter @xzzpig/pi-goal-x run typecheck`                                            | 0                                                                                |
| `pnpm --filter @xzzpig/pi-goal-x test`                                                     | 0；2,013/2,013                                                                   |
| `pnpm --filter @xzzpig/pi-goal-x run test:selfcheck`                                       | 0；161 单元、6 集成、14 E2E 入口                                                 |
| `pnpm run audit:fork-divergence`                                                           | 0；`pi-goal-x` checked=757, declared=9, undeclared=0, stale=0                    |
| `pnpm run audit:fork-changelogs`                                                           | 0；10 个 fork 包                                                                 |
| `pnpm run test:release`                                                                    | 0；61/61                                                                         |
| Prettier、`git diff --check`、`openspec validate prioritize-goal-audit-rejection --strict` | 0；对变更 OpenSpec、metadata 和 fork TypeScript 强制检查格式；上游文件沿用原格式 |

两次受外层命令超时中断的全量单测，以及初次发现的测试快捷键配置类型错误，均不计为通过；上表记录最终成功复跑。

## 真实 Pi 录制与独立回放

原始录像位于 `/tmp/pi-e2e-audit-rejection-L3q5oK/recordings/`，保留原始时间戳、各步骤现场捕获及退出码。独立开 tmux 回放窗格，用只附加单个暂停标记的副本暂停并检查实际终端画面，再继续播放到结束；56×19 检查点使用同样尺寸的回放窗格。原始录像未改写，两个验收录屏及各独立检查点回放均退出 0。

| 录像                      |     原始录制时间（秒） | 回放证据                                                                                                                                                             |
| ------------------------- | ---------------------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run-4aOQQ7/session.cast` |    29.00, 53.50, 57.40 | `replay-before.txt` 显示任务 2/2；`replay-checking.txt` 显示本轮检查；`replay-card.txt` 显示 `CHANGES REQUIRED`                                                      |
| `run-4aOQQ7/session.cast` |          63.50, 111.60 | `replay-compact.txt` 有阻断项、范围问题和展开控件，无任务行；`replay-expanded.txt` 有报告、已完成和跳过任务以及收起控件                                              |
| `run-4aOQQ7/session.cast` | 113.10, 114.40, 117.20 | `replay-narrow-compact.txt` / `replay-narrow-expanded.txt` 在 56×19 验证两种布局；`replay-retry.txt` 显示第二轮检查，不展示旧拒绝                                    |
| `run-9C7JC8/session.cast` |     8.95, 10.00, 12.50 | `replay-identity.txt` 确认实际 Pi 会话身份及路径；`replay-refocused.txt` 确认原目标折叠态恢复拒绝、对应条目及展开按钮且无任务行；录像与现场 verbose 捕获确认 Goal ID |

两次重启过程共保留两份录屏：`run-5FSLbY/session.cast` 是首次重启的诊断录像，过早向尚未就绪的编辑器发送命令出现本地无模型提示，未作为本项回放验收；`run-9C7JC8/session.cast` 等待扩展就绪后再进行会话身份检查与聚焦。两次均未发起新的审计；账本仍只有上文记录的两个 attempt。

```bash
base=/tmp/pi-e2e-audit-rejection-L3q5oK/recordings
asciinema play --idle-time-limit 2 "$base/run-4aOQQ7/session.cast"
asciinema play --idle-time-limit 2 "$base/run-9C7JC8/session.cast"
asciinema play --idle-time-limit 2 "$base/run-5FSLbY/session.cast" # 启动时序诊断
```

## 完成审计补验

- 30 列、2 行可用时，首行保留可读的 `blocked` 短状态以及拒绝类型和原因前缀；空间恢复时独立的 `Blocker` 原因行依旧可见。结束拒绝优先态、尚未重绘时，列表快捷键能够立即滚动超出视口的任务列表，且不拦截短列表的按键。相关的 103 项定向回归通过（`audit-rework-targeted.log`，退出码 0）。
- 改动文件格式检查的原始命令清单、执行输出和真实退出码分别保留在 `/tmp/goal-rejection-gates/check-format.sh`、`format.log`、`format.exit`，与独立的 `diff.log` / `diff.exit`、`openspec.log` / `openspec.exit` 分开。格式规则：OpenSpec 和仓库元数据遵循根配置；以显式检查覆盖此次改动的 fork TypeScript，已有 fork 文档沿用包级 `.prettierignore` 约定；不重排上游文件。

第二轮补验增加 26 列、2 行边界：按原因第一个字素实际列宽分配同一行，能同时读到 `blocked` 和 `Reject: M…`。80×13、两条已结清任务的场景从拒绝态退出时，在下一帧之前按 Down 即可滚动只有一行的普通任务视口；单列预算按实际 dock 试算，试算不得覆盖真实几何，连续三次重绘仍定位到第二项。覆盖已有普通画面和直接从拒绝画面进入两种路径。定向复跑 105/105（`audit-rework2-targeted.log`），全量、类型检查、分歧、格式、diff 和规格门禁均退出 0，路径同上。

第三轮补验在 26 列加入 CJK 同屏边界：顶边框放不下 `blocked` 和首个原因字素时改用普通正文行，保留两者及展开控件。折叠切换到展开后、尚未重绘时，按 End 按目标布局实际可用的任务视口路由：宽屏确认定位末项，可用 3 行时能导航、仅 2 行时不消费。批准和显式跳过均先展示确实无任务行的拒绝优先态，再加入有效终态并确认普通任务行回归。定向 106/106（`audit-rework3-targeted.log`）；最终全量与类型、分歧、格式、diff、规格检查均为 0。

第四轮补验：折叠态先为首条拒绝、当前阻塞摘要和底边框分配行，再为后续 findings 分配行，最后才恢复独立标题、状态及任务计数。高度从充足缩到 5、4、3 行再恢复时验证保留的条目顺序和独立的当前阻塞原因。展开前的快捷键试算直接调用真实布局拟合器，用局部几何，不再近似套用无审计任务窗口；80 列下 2、3、4 行的测试分别验证不消费、消费后定位到末项、消费后定位到末项。定向复跑 106/106（`audit-rework4-targeted.log`）。

第五轮补验：新的目标视口试算读取当前宿主终端列数和行数，缩放与展开之间还未绘制时也不会使用旧宽度。30 项任务从 130 列缩到 56 列，切换展开后在首次绘制之前执行 End，首帧即显示第 30 项和收起控件。定向复跑 107/107（`audit-rework5-targeted.log`）。

最终全量首次并行执行时，既有 `local writers preserve concurrent fields and refuse symlink targets` 用例遇到 `acquirePathLock` 超时，保留失败日志和退出码 `audit-rework5-unit-race.log` / `.exit`；未改设置模块或该用例。单独重跑同一完整命令 2,007/2,007，退出 0。

第六轮补验：极窄合行使用实际目标状态的简短形式，而不是把 `goal:` 前缀截断后丢掉状态正文。在 26 列、只够两行的布局中，`active`、`blocked`、`paused` 分别与 ASCII/CJK 拒绝原因前缀同屏，并保留完整展开控件。定向复跑 107/107（`audit-rework6-targeted.log`）。

第七轮补验将实机已观察到的复审切换补成一条直接组件回归。保持折叠并全部结清，先渲染从账本投影来的旧拒绝及对应 finding，再上报新 attempt 的检查项。下一帧只显示本轮清单及清单展开入口，旧拒绝、旧 finding 和任务行均不出现。定向复跑 108/108（`audit-rework7-targeted.log`），生产实现未改。

第八轮补验：只有 18 列且无法同时读到完整短状态与原因时，不再绘制状态残片和分隔符。两行可用的用例断言拒绝原因至少显示「补齐」、保留 `[展开]` 并遵守宽高上限。两份 fork Markdown 格式也单独实际检测：`/tmp/goal-rejection-gates/check-fork-markdown.py` 对 `FORK-CHANGELOG.md` 和 `docs/unified-dashboard.md` 完整文件关闭忽略规则运行 Prettier，并逐个与该文件 HEAD 版本的格式差异比较，拒绝任何新增格式调整，不重写原有历史与示例。两份文档均无新增格式差异；完整命令、结果与独立退出码见同目录的 `check-format.sh`、`format.log` 和 `format.exit`。

第八轮定向 109/109（`audit-rework8-targeted.log`），全量 2,009/2,009。

第九轮补验：极窄拒绝行按首个完整字素保留原因，不再因标签空格和省略号丢掉整个 CJK 前缀。13 列显示 `Reject:补…` 且实际可点击 `[展开]`；更窄时仍优先完整拒绝标签与首字素，无法并存才使用拒绝标记。测试检查 11、12、13 列，不绘制超宽行。定向复跑 110/110（`audit-rework9-targeted.log`）。

第十轮补验：状态与拒绝同一行时，以能保留拒绝文字与首个完整原因字素的最短展示为下限，而不为省略号预扣空间；22 列、2 行能同时显示 `blocked · Reject:补` 和展开控件。独立的当前阻塞原因复用同一字素拟合策略；14 列、3 行分别保留 `Reject:补…`、`Blocker:等…` 的前缀与完整底边框，不混用两个理由。定向复跑 112/112（`audit-rework10-targeted.log`）。

第十一轮补验：仅首条 finding 与目标状态或顶边框共享列宽；其余 finding 分别按各自正文行的完整宽度绘制。40 列、4 行可用的测试验证第二条英文范围问题和第三条中文阻断项均完整显示，底边框完好。定向复跑 113/113（`audit-rework11-targeted.log`）。
