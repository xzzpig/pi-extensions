# 技术边界

控制逻辑位于 fork-only `extensions/goal-workflow-control.ts`。`goal-commands.ts` 只注册原生私有 handler，并增加默认不生效的调用检查／动作确认接缝。检查置于原生 reconcile 之后、任何 chooseOpenGoal 之前；resume 只有 scheduler.resume 返回 true 才确认动作，pause 还必须核对真实 paused 状态及缓冲已经落盘。

v1 身份含 sessionId、goalId、status、focusRevision、goalRevision。focusRevision 直接使用原生计数（包括会话失效／loadState）。goalRevision 是不透明 SHA-256 指纹，覆盖当前逻辑 GoalRecord，包括原生 revision；不能只使用数字 revision，因为 per-turn 多次更新可在 flush 时合并为一次磁盘 revision 增长。只读指纹不刷新缓冲、不写状态、不是防伪签名；使用 JSON 数据的稳定键序，超过 4 MiB 明确不可用。

请求复制原始身份，调用前及 reconcile 后比较；每个服务仅执行一个请求。动作后核对会话、焦点版本、目标、实际状态及原生成功信号，拒绝未落盘事务。调用后的 goalRevision 可以因本次原生动作改变，调用方必须使用新身份。服务注销或注册表替换后旧引用不可用。状态存储与调度仍只有原生 GoalService／scheduler 修改。

完成guard由fork-only goal-workflow-guard实现：以实际会话service为WeakMap键，按goal／owner注册；每目标最多32个provider，单次检查共享1000ms预算，提供AbortSignal。predicate只接收冻结身份及cwd／session／leaf／stage／signal，不接收可变core或SDK动作接口。审计前和最终提交前分别检查，await后及真正调用事务前再次验证身份、分支和注册未变；超时后的迟到结果不能继续reconcile或提交。

未注册guard时检查返回undefined，最终提交直接同步调用保留在goal-completion.ts的原事务体；注册目标才等待异步检查。审计编排实际在fork-only fork-completion-flow.ts（goal-completion.ts仅再导出），该层等待提交结果，只有成功才追加“Goal completed”通知，防止前提被拒绝但UI误报完成。普通成功路径的通知内容不变。

SDK契约调用真实core／scheduler／ledger／completion transaction／storage；auditor依赖使用明确标注的确定性结果，Escape路径由真实dialog component的方向键／Enter驱动，不能冒称真实模型或TUI验收。opsx绑定检查仍属于2.4调用侧，不把通用peer身份有效当作opsx绑定有效。

getSnapshot()新增在现有fork-only控制facade，返回冻结的{version:1,identity,objective,turnBuffered}或undefined。捕获前后核对同一逻辑身份，预算沿用4MiB逻辑记录；身份、正文和事务状态同步捕获，不保留可变对象。注销、未聚焦、捕获变化或超预算不可用，不flush、不解析opsx标记、不暴露Core。opsx只可用该逻辑正文与自身flow绑定前后核对；快照缺失或未知版本拒绝，不能用磁盘旧标记放行。无需扩大上游注册接缝。

`goal-workflow-clear.ts` 的 v1 原生路由在当前目标确定之后发出可同步登记准备的事件；只有唯一登记者和一致焦点才进入现有有界工作流清除事务，拒绝不会落回原生默认回滚。

新版交接的基线准备位于 fork-only `goal-successor-baseline.ts`：仅由 Goal-X 读取指定源目标的原生侧车，核验项目仓库作用域、基线完整性及 Git 对象。新版侧车继承同一内容，只替换目标 ID，以不覆盖的方式发布并读回核对。基线准备自身不创建、归档或恢复任何目标；其成功不代替原生任务确认、归档和启用证明。新版生产消费者替换后，移除了原地修订及恢复凭证；原生调度器与目标记录不需要该接缝。

`goal-workflow-successor.ts` 使用现有原生确认和 `GoalService` 的归档／创建事务。派生 ID 使同次交接的准备与重试指向同一个新目标。发布前草稿不在活动目标文件集合；项目绑定提交回调失败则保持旧目标暂停。新版基线与草稿持久确认后才归档，归档后才发布新版；恢复读原生归档与已有准备记录，不重建原基线、不调用调度器。

工作流取消聚焦通过 `getFocus()` 区分确认无焦点（`null`）与无法确认（`undefined`），`unfocus` 使用捕获的会话文件、分支叶子以及冻结的原生目标身份。原生 handler 在 reconcile 后、取消聚焦前再次调用身份检查；未结束的缓冲事务或审计不接受工作流取消聚焦。普通原生命令不受此附加检查影响。
