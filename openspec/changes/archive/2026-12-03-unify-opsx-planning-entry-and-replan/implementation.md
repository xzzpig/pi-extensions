# 实施与验证索引

现行重规划通过 Goal-X 原生交接创建一个继承基线的新版目标，不原地改写旧目标。这里保留现行方案的实机入口、最终包级门禁和验收边界；早期同目标接续试验不计入现行验收。

## Pi 1.5.2 实机：探索 → 创建 → 审查

独立项目 `/tmp/opsx-unify-live.8KnI0S/create/project`，显式加载工作树中的 Sandbox、Subagents、Goal-X 与 spec-x，按用户授权使用 `axonhub/hy4-flash`。探索不写文件（尝试的 Bash 被拒），明确需求后只有一次无 ID 的计划启动输入。工具创建唯一 `add-root-status-txt` 并同一回合生成工件；独立审查先 `ITERATE`，修订后返回当前内容版本的 `OKAY`。没有创建 Goal-X 目标或实现文件。录制、Pi 进程及独立回放退出均为 0，临时凭据已移除。机器断言及原件哈希见 `evidence/explore-create-machine.json`，原始 `record/session.cast` 在该隔离夹具；回放命令为 `asciinema play /tmp/opsx-unify-live.8KnI0S/create/record/session.cast`。

## 新版交接与累计回滚：两组独立 Pi 1.5.2 TUI

两组均使用真实 `axonhub/hy4-flash`、独立 Git 根和目标池，通过真实命令及原生确认交互，不注入审查裁决或目标记录。均先录制旧版本、执行并将原目标保持为暂停，再以本次重规划 ID 对应的新版 `OKAY` 显式启动新版目标。旧目标以暂停状态归档，原任务清单和证据逐字段不变；新版保持原模式、获得不同 ID 与原生确认的独立任务清单；原基线仅替换归属 ID，且旧侧车已清除。确认交接后、第二段工作前，机器比较验证业务文件未被归档操作回滚。

- **累计独立审计**：旧目标 `mwxotl9o-7qej0u` 先完成原任务，新目标 `successor-a658b348…` 验证原结果并写 `followup.txt`。审计 `1ffe387a-53da-43b6-863f-8dde2a0269f9` 的原生执行窗口确实含 `app.txt` 修改、`followup.txt` 新增，不含基线前 `preexisting.txt` 编辑或 `prior-untracked.txt`。原生独立批准后才完成新目标。机器证据：`evidence/successor-audit-machine.json`；录制：`/tmp/opsx-successor-live.aB7XJE/audit/record/session.cast`。
- **显式累计回滚**：另一个项目内，操作者在原生基线捕获后分别施加两段可识别工作区修改。旧目标 `mwxp0b08-uvnf96` 归档时两段工作尚未回滚；新目标 `successor-0f216ee8…` 暂停后走 `/opsx:flow cancel revise-status`。两次提前尝试因原生目标事务尚未稳定而拒绝；空闲后通过原生确认与覆盖两阶段的额外确认，再备份 `app.txt` 补丁及 `followup.txt` 副本，恢复前者、删除后者并归档新版。HEAD、索引、基线前的已跟踪及未跟踪文件哈希不变。机器证据：`evidence/successor-rollback-machine.json`；录制：`/tmp/opsx-successor-live.aB7XJE/rollback/record/session.cast`。

每组独立回放均核验四个有序画面，Pi／录制／回放退出码均为 0。删除临时凭据后没有本批活动 tmux 或夹具工作目录进程。新录制与原件哈希可用 `evidence/assert-successor.py <fixture> <audit|rollback>` 复核。旧有无焦点探索到正式送审的原件另重算，与 `evidence/explore-create-machine.json` 一致。该次录制没有聚焦目标；聚焦场景的最终规则和验证见下节。

## 明确取消聚焦后，继续同一次只读探索

按已批准的目标修订，`flow-explore.ts` 在发任何探索输入之前核对 Goal-X 会话与焦点；保留焦点是首选项，只有明确选择继续且复核同分支与确切目标身份才调用原生取消聚焦。Goal-X 的 fork-only 工作流服务在 reconcile 后、解绑前再次核对，并区分确认无焦点与身份不可用。普通 `/goal-unfocus` 不变；无 UI、取消或旧确认均不投递，不暂停或自动重新聚焦。

固定 Pi 1.5.2 的生产命令回归新增活动目标（宿主未启用 `update_goal`）、暂停目标、保留焦点、关闭选择、无 UI 与选择期间换焦点六组；原无焦点场景也重跑。正例核对原主题（含重复空格）、一条启动输入、原生无焦点记录、写工具被拒；在发探索消息的边界记录已完成原生解绑之后的目标、原生账本（含调度和记账）与基线字节，探索前后逐字节相同，不创建工件或送审。反例核对零探索输入和模型请求；换焦点是测试触发的独立原生命令，不被旧确认清除。Goal-X 原生接口另有旧 leaf／外会话拒绝、解绑后原目标仍开放、注销后身份不可用回归。

## 交接故障与原生基线

- 交接未提交时，原生恢复、自动继续和完成不能绕过交接；故障解除后显式重试仍复用已准备的目标 ID。源绑定的最终发布之前须完成必要的同步确认。
- 固定宿主探针覆盖跨项目目标池、冷启动无焦点、目标池读取失败和源归档目录同步失败。原生 `tweak` 不得改写已绑定目标的身份头；普通目标行为不变。
- 新目标沿用 Goal-X 的基线范围与读取语义：原生已记录的同级嵌套仓、超过 64 个仓库和目录已移除的非主仓均保留。基线发布中断后，只清理能核实属于本次发布的临时链接。

## 同名创建的范围边界

独立审计指出 OpenSpec CLI 1.14.3 在两个会话同时通过同名检查时不提供排他创建。用户明确否决为了这一极端竞态增加设计复杂度，目标修订已获确认。撤回未获批准的加锁与并发验收草案：此场景超出本次实现、回归与独立审计范围，不记为已修复。保留 CLI 启动前对已有同名 change 的拒绝，固定 Pi 1.5.2 的 `collision` 回归验证原目录只保留原 sentinel、未激活规划。此轮不改生产代码或测试。

## 最终包级验证

[门禁收据](evidence/native-baseline-recorded-paths-gates.json)对应本变更验收时的源码：spec-x 普通 288 项、Pi 1.5.2 宿主 83 项、Goal-X 1670 单元／35 常规集成／50 SDK／39 E2E，类型检查、构建、49 项打包预检及 fork 分歧审计通过。三份独立 TUI 原件重算与机器收据一致；聚焦探索与故障注入由 SDK 回归验证，不作新增实机证据。Lens 延后诊断超时，不计为通过。
