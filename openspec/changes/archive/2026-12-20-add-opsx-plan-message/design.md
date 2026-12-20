# 规划输入设计

## Context

以下路径相对 `packages/pi-openspec-x/`。`src/flow-command.ts` 目前按空白拆参数；`runTargeted` 可能在新建、重规划或普通启动处分支返回。`src/plan-entry.ts` 使用完整启动文本匹配排队输入和委托回合。新建则在绑定前由 `src/plan-create.ts` 触发首次对话。仅改绑定后的规划提示会漏掉新建首轮。

## Goals / Non-Goals

- 目标：在既有启动路径中附带原文，首轮可见，兼容既有无消息调用和模式参数顺序。
- 非目标：不引入 `--message`、裸正文猜测、独立消息、活动规划注入、额外持久化或新的审批、实现与审查接口。不扩展历史对话检索，不改变正常会话历史保留。

## Decisions

1. **先切原文，再解析前缀。** 仅在 `parseFlowCommand` 的 plan 分支按起始或空白及空白或结束边界定位第一个独立 `--`，用原始索引切片、后缀 `trim()`，不拆词重组、不解引号。缺正文复用更新后的用法错误。前缀仍允许 ID 和单个 `--agent` 两种顺序，复用 ID 校验。分隔符缺席时不引入空字符串。错误先于选择、重规划检查或启动。
2. **补全区分当前片段与已完成参数。** `src/flow-command-completion.ts` 对 plan 已完成参数检查最多一个合法 ID 和一个 `--agent`，已有独立 `--` 或非法前缀则无候选。当前片段 `-` 返回仍合法的 `--agent` 及 `--`（附加规划消息）；未跟空白的当前片段 `--` 仍可补成 `--agent`，不再提示自身。分隔符后有空白即进入正文。沿用 Pi 前缀替换，保留前置空白及光标后内容。implement 分支不变。
3. **随调用传参，而非会话缓存。** `src/flow-command.ts` 的 plan 解析结果和 `FlowActions.planNew/plan/replan` 用可选尾参传递消息。选择器新建和显式新建均传递；选择器既有、自动关联和显式既有沿用同一局部变量。`src/index.ts` 接线至 `runtime.start` 的 replan 参数之后；`src/implementation-entry.ts` 的 `replan` 只在原暂停与身份检查通过后经 `entry.start` 转交，返回 false 时由正常启动消费。保持普通活动规划只显示状态、委托去重以及所有拒绝分支。不将消息写入选择结果、目标绑定或许可记录。
4. **只组装一次启动文本。** 在 `src/plan-message.ts` 提供纯文本助手，无消息原样返回，有消息则在固定提示末尾追加空行、`用户补充：` 和换行后的正文。`src/plan-create.ts` 在确定指定 ID 提示后组装 START 的 content，保留 token 和创建确认流程；绑定时不重复追加。`src/plan-entry.ts` 对规划 start 和 startSupplement 在登记前完成组装，保留开头标记和随机令牌，发送、排队、匹配、取消均使用同一完整值。实现输入、长期规划合同、委托合同和审查提示不拼入正文。沿用普通 followUp 及委托空闲 custom trigger，不再发送第二条消息。

5. **只读查证保留正文。** `src/conversation.ts` 的 captureConversation 会跳过启动模板。将第 4 项的组装和反向提取放在同一纯函数模块 `src/plan-message.ts`（由启动端和查询端共享，避免查询依赖规划运行时）。仅对已有用户 PLAN START 启动记录、`pi-openspec-x/plan-create-start` 和 `pi-openspec-x/delegation-start`（含 PLAN START 与 PLAN SUPPLEMENT）对应模板，校验固定启动头后取首个固定分界 `\n\n用户补充：\n` 之后的完整文本，不再切分正文内同名标签。沿用原有 plan/explore 边界计算，在原先跳过启动记录前，以原条目 ID 和 user 角色追加一行正文。无分界或空正文不追加；不扫描其他自定义记录。保留分支快照、earlier、around 和输出上限，不额外保存或转发。

## Risks / Trade-offs

- 补全新增候选改变 `plan -` 的选择体验；保留 `--a` 快速过滤并在 README 说明 `--` 后空白的作用。
- 启动文本不一致会使排队匹配失败；以 SDK 首次模型上下文而非仅命令回调作为验证点，覆盖失效、重复和无消息重试。原会话可留下启动记录，不把历史文本当作新请求参数。
- 补充说明可能包含命令样式或要求越权的文字；仅作为用户输入，不解析为控制参数，不改变原有策略和确认流程。无需数据迁移或新增依赖。
