# @xzzpig/pi-rpc

内部共享库，随消费包分发。以 Pi 的 events 为总线，不共享单例。

```ts
import { defineRpc, subscribeMatching } from "@xzzpig/pi-rpc";
const num = (x: unknown): x is number => typeof x === "number";
const api = defineRpc("counter", 1, { next: { params: num, result: num } });
const stop = api.serve(pi.events, { next: (n) => n + 1 });
try {
  await api.client(pi.events).call("next", 1, { timeoutMs: 500 });
} finally {
  stop();
}
const dispose = subscribeMatching(
  pi.events,
  { requestId: "a" },
  { progress: console.log },
);
dispose();
```

单次 requestEvent(bus, {request, response, payload, match, decode, timeoutMs, signal}) 先监听再发送，自动清理。取消只结束本地等待。多频道订阅显式释放；旧总线不返回退订函数时只能停止交付。委派按 requestId、ownerRunId、nodeId 过滤，不负责监督、暂停、取消与终态。

## 通信模式（路径相对 packages）

| 路径（相对 packages/）                                                                      | 模式与处理                                                                                                            |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| pi-openspec-x/src/cancel-subagent-rpc.ts、pi-starline/extensions/starline/subagent-fleet.ts | 专属回复频道，接入共享 v1 客户端                                                                                      |
| pi-subagents/src/extension/rpc.ts                                                           | 旧 v1 提供方，仅作互操作基准                                                                                          |
| pi-openspec-x/src/native-plan-review.ts、pi-goal-x/extensions/goal-auditor-delegation.ts    | 公共频道多次交付，只替换订阅和过滤                                                                                    |
| pi-subagents/src/intercom/result-intercom.ts、src/runs/foreground/subagent-executor.ts      | 公共回执频道按 requestId 等待一次 delivered，超时返回 false，不是本次 v1 查询                                         |
| pi-subagents/src/slash/slash-commands.ts、src/slash/slash-bridge.ts                         | slash 请求、启动、更新、应答和取消，有独立启动时限，不是本次委派流程                                                  |
| pi-subagents/src/slash/prompt-template-bridge.ts                                            | 委派桥接应答侧，不改服务端                                                                                            |
| pi-goal-x/extensions/goal-startup.ts、goal-rpc.ts                                           | Host RPC 独立协议 pi-goal:rpc:v1:request 和 `reply:<requestId>`，使用 v、sessionId、ok 并拒绝会话不符，不套用通用信封 |
| pi-subagents/src/agents/runtime-agent-events.ts、src/api/supervisor-routing.ts              | emit 后立即读 request.result 的同步写回，异步化会改变注册时序                                                         |
| pi-agent-role/src/extension.ts                                                              | profile 请求引发会话状态刷新，不是一对一回复                                                                          |
| pi-openspec-x/src/lifecycle.ts                                                              | 单向生命周期与通知广播，不等待回复                                                                                    |
| pi-tidy/src/tools/launched-work.ts                                                          | processes:request:get 依靠同步 reply 回调，异步化会改变读取时机                                                       |

子路径 @xzzpig/pi-rpc/subagents-v1 导出 subagentRequest。OPSX 必须匹配 method，返回 data；Starline 允许缺失 method，返回完整响应。Goal-X Host RPC 使用 `pi-goal:rpc:v1:reply:<requestId>`，会话不符返回 session_mismatch。
