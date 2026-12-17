# 验证记录

仅修改 `packages/pi-openspec-x` 和本变更。direnv 因 pi-btw 的既有 ref 检查失败，未改动上游记录。用本机 Nix pnpm 和临时安装的 Pi 1.5.2（`OPSX_TEST_SDK_ENTRY=/tmp/agents/opsx-sdk.0CA4/node_modules/@earendil-works/pi-coding-agent/dist/index.js`，TMPDIR=/tmp）执行：

- `pnpm --filter @xzzpig/pi-openspec-x run typecheck`：通过。
- `pnpm --filter @xzzpig/pi-openspec-x test`：首次 project-records 用例超时，未调整时限；整套重跑 453 + 117 通过（`/tmp/agents/ox-all2`）。
- 包目录 `npm pack --ignore-scripts --dry-run --json` 包含 research-policy.ts 和 sandbox-profiles.ts。变更代码 Prettier、`git diff --check` 通过。

## 独立真实 TUI

Pi 1.5.2、axonhub/deepseek-v4-flash，加载本地 pi-openspec-x/index.ts、pi-sandbox/index.ts、pi-goal-x/extensions/goal.ts、pi-subagents/index.ts。隔离 agent 目录 `/tmp/ox-live.Js4oT3/agent`；无项目写入授权，工作目录在 `/tmp` 下但不在 `/tmp/agents`。真实模型 print smoke 返回 pong。下列每份录像同目录有 launch.sh、steps.tsv 和 pane 截图，工作目录 sessions 下有 JSONL。

```sh
asciinema play /tmp/pi-e2e-oxresearch17/recordings/run-AlvKa6/session.cast
asciinema play /tmp/pi-e2e-oxresearch17/recordings/run-o8fQXL/session.cast
asciinema play /tmp/pi-e2e-oxpicker17/recordings/run-fopv5L/session.cast
```

- AlvKa6：初次宿主 tmux 缺少模型环境变量，66s 退出。仅向临时测试进程传入已有凭据后重启。
- o8fQXL：71s `/opsx:flow plan hello-readme`，114s 确认前 `sed -n 1p probe.txt | tail -1` 读到 original-71，`echo BAD >> probe.txt` 被拒，未创建目录。批准后沿用现有 Schema，220s 已写 requirements.md、进入 opsx-planner 并调用真实缺口分析；343s `/new`，395s 回到原无名策略，零写路径。
- fopv5L：60–200s 三个真实前台角色的子会话（gap bd9d8cb6、plan review 50c716b9、final reviewer eac33205）分别通过上述管道读到 original-82；`: >> probe.txt` 均收到 Read-only file system、退出码 1，最终审查者另打印了退出码。238s `/opsx:flow plan`，269s 选 Create a new change，318s 确认前读取成功、追加被拒，目录为空。批准后沿用原 Schema，396s 已创建 add-hello/requirements.md，444s 前 `/new` 恢复原策略。两个探针正文均未变。
- 三份 asciicast v2 均解析成功，Pi 和 recorder 均退出 0。用独立 tmux 窗格 `asciinema play -s 12 -i 5` 完整播放均退出 0；抽查回放状态，交互步骤以现场 pane 和会话文件交叉核实，未逐帧检查。录像只留在本机临时目录。

## 首次审计后的增量验证

- 同一 Pi 1.5.2 环境中在包目录执行 `node scripts/host-peer-contracts.mjs test plan-create-sdk -t 'startup: (parallel-research|research-takeover|stale-handoff)$'`：3/3 通过。覆盖切走再切回同名策略、错误父调用、错误命令、失效授权和合法单次交接。仅新建 permit 跟踪策略代际，未改变 Explore 或子代理检查。
- 重新运行根目录过滤 typecheck 通过；`pnpm --filter @xzzpig/pi-openspec-x exec vitest run test/native-plan-review.test.ts` 72/72 通过，包括 gap 取消与超时。先前全套及 TUI 证据对应审计前版本，增量后未重复整个 live 流程。

## 第二次审计后的增量验证

`node scripts/host-peer-contracts.mjs test plan-create-sdk -t 'startup: (research-bash-lost|research-bash-grant|explore-session-grant)$'` 3/3 通过，另跑 `research-takeover` 与 `explore-session-grant` 2/2 通过（`/tmp/agents/oxfix3`、`/tmp/agents/oxfix2`）。真实 SDK 中令 Bash 写入测试文件遇拒，选择仅本会话授权后重试、读取、批准、创建并恢复，确认授权保留。另验证调研中 Bash 来源失效时拒绝继续执行，清理仍能恢复原策略。过滤 typecheck 与 `git diff --check` 再次通过。

## 最终恢复规则（用户确认的 Goal 调整，取代上述中间版本的代际判断）

新建调研与 Explore 共用按当前 Profile 名称恢复的逻辑，不再从 generation 推断归属。原会话、原请求下选回同名 opsx-explore 时继续并恢复；切换到不同名称时不覆盖、不创建。`requirements.md` 和原送审工件未重写。最终在包目录运行 `node scripts/host-peer-contracts.mjs test plan-create-sdk -t 'startup: (research.*|parallel-research|stale-handoff|create-restore-refused|explore-session-grant|explore-profile-reapplied)$' --reporter=verbose`，10/10 通过（`/tmp/agents/ox-final`），含改定义后切回同名、不同名接管、真实授权和重试。最终检查日志 `/tmp/agents/ox-final-check`。

## 重试与扩展列表复验

新建调研清理使用 `agent_settled` 而非 `agent_end`。`node scripts/host-peer-contracts.mjs test plan-create-sdk -t 'startup: (research-retry|auth-retry|cancelled|research-bash-lost|research-takeover)$' --reporter=verbose` 5/5 通过：可写 operator 下先成功查询再遇 503，原生重试中仍选中探索策略，写入及审查请求被拒，结束后恢复 operator。三个角色完整扩展列表断言所在 `test/agents.test.ts` 16/16 通过，过滤 typecheck 与 diff 检查通过。日志 `/tmp/agents/ox-retry`、`/tmp/agents/ox-retry-check`。

## 取消与过期请求

新增 `research-abort`，在真实新建调研 Bash 开始后取消，未创建目录，恢复 operator，随后新请求创建成功并再次恢复。`switched` 断言过期启动通知、无目录与独立重试成功。Pi 1.5.2 `node scripts/host-peer-contracts.mjs test plan-create-sdk -t 'startup: (research-abort|switched)$'` 2/2 通过；通知断言定位到 switched 分支后单独重跑 `startup: switched$` 1/1 通过（`/tmp/agents/ox-abort`、`/tmp/agents/ox-switch`）。
