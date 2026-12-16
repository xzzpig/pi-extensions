# 设计：需求审阅弹窗

## Context

`packages/pi-openspec-x/src/requirements.ts` 的 `confirmRequirements` 由 `src/plan-create.ts` 和 `updateRequirements` 共用。目前 TUI 将标题、纯文本和按钮直接拼成浮层，反馈走第二个 `ctx.ui.input`。项目以 TypeScript 源码交付插件，支持 Pi 1.5.2 至 1.6.0 之前的宿主。现有选择器降级路径与磁盘更新逻辑可以独立保留。

## Goals / Non-Goals

- 目标：把已选定的横排键鼠按钮、同窗多行反馈、首次 Markdown 和宽屏左右差异用于所有需求确认入口。
- 非目标：不编辑候选正文，不增加逐项批准、额外确认轮次或转交新代理；不改命令路由、审批权限、计划版本、外部变更检测、Schema、沙箱或非 TUI 行为。不改其他插件的界面。

## Decisions

### 1. 单一浮层，不让展示逻辑持有写权限

在 `packages/pi-openspec-x/src/requirements-dialog.ts` 实现一个 `ctx.ui.custom` 浮层组件，由 `src/requirements.ts` 静态导入。输入是变更 ID、候选正文及可选原文，输出仅为批准、取消或带意见的退回。沿用现有结果映射（批准返回 undefined、取消返回已取消提示、反馈返回以「未批准」开头的提示）及首次创建许可重提语义。批准仍由原调用者写入原始字符串，外部变化重算时新开一次独立确认，不继承选择。非 TUI 保持 `select` 和 `input`。不用外置输入弹窗，因为那会丢失阅读上下文。

### 2. 统一布局与文本展示

浮层居中，宽度沿用终端的 90%，主题色圆角边框、内部留白，所有行按终端显示列补齐，避免聊天内容透出。标题显示目标路径；先为边框、底部按钮和当前模式快捷键留位，再把剩余高度分给预览及可选编辑器。短文自适应，长文显示可见行范围与总行数。窄屏优先缩短提示、折行按钮、缩减留白；过小时显示放大终端提示并保留 Esc，不能在看不到按钮时误触写入。重绘、主题和尺寸变化时更新换行、滚动边界与命中区域；按显示列计算中文、组合字符和 ANSI 样式宽度。

- 首次使用宿主 `getMarkdownTheme` 与 `@earendil-works/pi-tui` 的 `Markdown` 呈现标题、列表、代码和强调。沿用原控制字符清理，仅清理展示副本，不执行正文中的终端控制序列；不能静默丢掉 Markdown 隐藏内容（如注释），遇到无法忠实展示的片段保留可见原文。不要将渲染结果写回。
- 修改用 `diff` 的 `structuredPatch` 从实际原文和候选生成同一批的上下文块，按块序号、上下文、增删、元数据转换为 `DiffTextEntry`，不解析已有带行号的展示字符串。保留行号定位、空行与末尾换行差异。用 `@xzzpig/pi-components/diff` 的 `renderAnchoredDiffEntries`，正文净宽 120 列起并排「修改前／修改后」，否则统一增删行。使用主题增删色及 +/-，按对齐后的逻辑行共享一个滚动位置。调整尺寸重排后限制滚动位置，不裁掉长行。非 TUI 仍用 `generateDiffString`。

### 3. 操作、鼠标和反馈

- 预览按钮顺序为取消、提供反馈、确认写入。初始焦点在取消。上下滚一行，PageUp/Down 翻页，Home/End 首尾；左右或 Tab/Shift+Tab 循环选，Enter 执行，Esc 取消。优先使用 Pi 键位匹配和 `matchesKey`，显示与当前模式相符的提示。
- 使用宿主 `handleMouse` 的局部坐标和最近一次渲染的按钮矩形，仅一次完整左键点击记一次；不把按下、释放、合成点击重复计数。第一击仅高亮并提示再点执行，第二次独立点击同一项才执行，也可用 Enter。换目标、键盘切换、滚动、失焦、切换模式或尺寸改变清除首次点击记录。正文滚轮只滚动正文，不操作底层会话。无鼠标事件时所有操作仍可通过键盘完成。
- 提供反馈时记住预览位置，在下方展开宿主 `Editor`，自动聚焦；输入时普通方向键及 Enter 用于编辑、换行，拦截默认提交，Ctrl+Enter 可辨识时提交。Tab/Shift+Tab 在编辑器、返回预览、提交反馈间移动，按钮获得焦点时 Enter 执行且可用翻页键浏览正文。鼠标按钮同样分两次点击。空白反馈不提交。Esc 或返回按钮回到原位置不结束确认。提交非空反馈仅返回意见。结束时释放组件焦点和监听，不在宿主保留鼠标状态。

### 4. 随包提供共享差异组件

`pi-components` 是私有包，不能让用户从 npm 另装。采用现有消费者的隔离 staging，不复制排版算法。修改 `packages/pi-openspec-x/package.json`：新增源文件至 `files`，直接依赖 `diff@8.0.4` 与 `@xzzpig/pi-components`（workspace:\* 且 bundledDependencies），声明 `@earendil-works/pi-tui` 为与当前宿主相同范围的 peer，开发版本与本包开发 SDK 1.5.0 对齐。按仓库依赖策略更新 `pnpm-lock.yaml`。保留原声明生成，prepack 构建组件后调用 `node ../../scripts/fork-stage-diff-consumer.mjs`，设置 `publishConfig.directory` 为 `dist-pkg`、`linkDirectory` 为 false，使工作区仍引用源码。

在 `scripts/fork-stage-diff-consumer.mjs` 消费者白名单、`scripts/release.mjs` 的 `gatePackages` 和 `scripts/release-core.mjs` 的 `checkPackedSharedDiff` 纳入 pi-openspec-x；仅扩展现有清单，不改其余消费者。`scripts/release-core.test.mjs` 覆盖独立构建顺序及产物检查。在根 `.gitignore` 仅新增 `/packages/pi-openspec-x/dist-pkg/`，不忽略源码或其他包目录。真实 tarball 必须含编译的 diff.js、声明和子路径映射，不依赖工作区链接。

## Risks / Trade-offs

- 终端可能无法区分 Ctrl+Enter 与 Enter；普通 Enter 始终换行，保留键盘可达的提交按钮。鼠标分两次操作比单击慢，但能避免一次误点击写入。
- Markdown 与并排差异都可能令长文超高。按净宽重排并单独滚动正文，不因视觉截断遗漏变更。使用中文、长行、控制字符和跨阈值缩放验证。
- 私有依赖引入打包步骤，必须用隔离安装验证，不能仅凭仓库内类型检查认定可加载。
