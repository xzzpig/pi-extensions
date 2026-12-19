# Design

## Context

`packages/pi-openspec-x/src/flow-command.ts` 已注册 `completeFlowCommand`。当前函数遇空白即返回 null；`test/flow-command-completion.test.ts` 断言 implement 后跟空格和跟双短横线均无候选。前者保留，后者改变。解析器已允许模式在 ID 前后。

## Goals / Non-Goals

让用户在输入短横线时发现合法模式。保留首参数行为和空格静默，不获取 change 列表、检查准入、改变解析或执行流程，不新增编辑器或宿主依赖。

## Decisions

- 仅修改包内 `src/flow-command-completion.ts` 的纯函数。保留原首参数分支。后续从原始 argumentPrefix 提取末尾非空白片段，保留之前的原文；独立分词判断上下文，不对原文 trimEnd 或重新拼接空白。
- 仅接受精确 plan、implement 后接零或一个合法 ID 的上下文。用 `src/change-paths.ts` 的纯校验 validateChangeId 判断已完成的 ID，校验失败静默返回 null，不解析路径。已完成模式、未知选项或多余参数均无候选。当前片段不以短横线开头、已经等于完整选项或无匹配也返回 null。按 startsWith 匹配固定表：plan 的 --agent「规划委托编排」；implement 的 --agent「委托实现」、--direct「在当前会话直接实现」。不调用需要完整参数的执行解析器。
- Pi 的 CombinedAutocompleteProvider 将命令后至光标的整段 argumentText 作为替换前缀，不是最后一个词。每项 label 为参数名，description 为中文，value 为当前片段之前的参数原文加完整选项，不含命令名或额外空格。光标后文本由宿主保留；候选判断仅依据回调可见的光标前内容。无需修改命令注册。

## Risks / Trade-offs

只返回选项作为 value 会丢失子命令和 ID；用实际 Pi provider 的 getSuggestions 和 applyCompletion 验证整行。静态表可能与解析规则漂移，用现有两组命令测试锁定有效组合；不为此引入动态查询或缓存。
