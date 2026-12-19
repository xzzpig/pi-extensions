# Design

## Context

`packages/pi-agent-role/src/extension.ts` 在 session_start 重置内存态并清理遗留身份，在 applyAndReport 后刷新状态。恢复不等于持久化选择。旧实现只有 role 键，无法给各配置独立分配点击区。

## Goals / Non-Goals

所有 TUI 发布相同的紧凑状态；Starline 仅增强交互。不接管布局、自动隐藏原状态、跟踪隔离、改变选择优先级或新增依赖。

## Decisions

1. 在 `packages/pi-agent-role/src/state.ts` 用三键投影替代 formatRoleStatus：沿用 role（👤），增加 role-sandbox（🛡️）、role-permission（🔑）。名称来自 RoleSelection 对应字段，缺省 none。选择 agent 时两个配置值为 undefined，明确撤下旧状态。extension.ts 在原刷新点逐键 setStatus，保留 TUI 守卫，逐项隔离异常。清除 agent 使用现有 clearAgent，不恢复切换时已丢弃的覆盖。
2. 在 extension.ts 将三个 handler 提取为接收 args 和 ExtensionContext 的共享函数，命令直接复用，点击传空参数和动作提供的当前 ctx。保留原有选择器、校验、通知及应用路径，不模拟键入、不发送模型消息。隐藏仅撤下状态，不限制注册动作；Starline 键盘入口仍直接复用原选择器。
3. 按 `packages/pi-starline/types/pill-api.d.ts` 的 register 最小结构在本包声明局部类型，不导入运行时。TUI session_start 从 globalThis 的 Symbol.for("pi-starline.pill-api.v1") 获取可选 API，按状态键注册并保存返回的注销函数；再次开始前及 session_shutdown 调用本实例句柄并清空，重新加载按新会话注册。查询、注册和注销故障仅影响点击增强，和状态发布分离。选择自动注册而非 commands 配置，避免用户逐环境设置。

## Risks / Trade-offs

- 已有同键命令映射被注册动作覆盖。自定义 segments 白名单、隐藏键、终端宽度及字体可能影响实际显示；README 说明三个键、图标含义、映射优先级和单独隐藏 sandbox 的方法，不绕过 Starline 布局规则。
- 名称不是生效证明。保留现有通知，不增加状态订阅。可选 API 的兼容成本限于 v1 注册及释放，缺失时仍可用命令。

## 委托编排

### 必需前置与交付物

以下路径相对 `packages/pi-agent-role/`。后续任务读取已落盘的前置产物，不依赖执行者的会话记忆。

| 任务 | 必需前置及输入                                       | 交付物                                                                      |
| ---- | ---------------------------------------------------- | --------------------------------------------------------------------------- |
| 1.1  | 无                                                   | `src/state.ts` 三键投影及 `test/state.test.ts` 用例                         |
| 1.2  | 1.1 的投影接口与清除语义                             | `src/extension.ts` 逐键刷新及 `test/extension.test.ts` 按键测试桩和状态断言 |
| 2.1  | 1.2 的刷新路径及会话钩子                             | `src/extension.ts` 共享处理函数、动作注册和注销逻辑                         |
| 2.2  | 1.2 的测试桩、2.1 的动作与生命周期实现               | `test/extension.test.ts` 点击、兼容和生命周期回归用例                       |
| 3.1  | 1、2 两组完成，读取 1.1–2.2 的最终状态键、行为及测试 | `README.md` 使用说明                                                        |
| 3.2  | 1、2 两组完成，使用 1.1–2.2 的完整源码和测试         | 包级类型检查和全量测试结果                                                  |

### 可选并行、合批与上下文复用

1.1 → 1.2 → 2.1 → 2.2 串行。之后 3.1 与 3.2 可并行：3.1 只写 `README.md`，不运行包工具；3.2 只读源码和测试，独占验证进程及其缓存、临时输出，不改文档或源码。验证期间不并发安装依赖或修改被测文件；如需修复，结束并行后串行处理并重跑 3.2。

可由同一执行者按序合批 1.1、1.2 或 2.1、2.2，复用状态键、会话钩子和测试桩上下文；也可逐项交接或全程串行。合批不改变前置关系，复用上下文不替代产物检查。
