import assert from "node:assert/strict";
import { test } from "node:test";
import { AssistantMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { visibleText } from "../src/draw/frame-draw.ts";
import tidy from "../src/index.ts";
import { harness, loadTidy } from "./renderer-harness.ts";
import { folded, messageKey, turnStore, TURN_ENTRY } from "../src/turns/turn-state.ts";

const user = { role: "user", timestamp: 1000, content: "Check this" };
const first = { role: "assistant", provider: "openai", model: "test", timestamp: 1100, durationMs: 10, stopReason: "toolUse", content: [
  { type: "thinking", thinking: "Inspect first" },
  { type: "toolCall", id: "a", name: "bash", arguments: { command: "pwd" } },
] };
const answer = { ...first, timestamp: 1500, stopReason: "stop", content: [{ type: "text", text: "Done" }] };

test("lifecycle settles once, persists outside model context, and restores the active branch", async () => {
  const h = harness();
  loadTidy(tidy, h.pi, { collapseTurns: "afterRun", frameFinalReply: true, groupTools: false });
  const messages = [user, first, answer].map((message) => ({ type: "message", message }));
  let branch: any[] = [];
  const ctx = { sessionManager: { getBranch: () => branch }, ui: { notify() {} } } as any;
  const fire = async (event: string, data = {}) => {
    for (const handler of h.handlers.get(event) ?? []) await handler({ type: event, ...data }, ctx);
  };
  await fire("session_start");
  await fire("before_agent_start"); await fire("agent_start");
  await fire("message_start", { message: user });
  await fire("message_end", { message: first });
  await fire("tool_execution_start", { toolCallId: "a" });
  await fire("tool_execution_end", { toolCallId: "a" });
  await fire("message_end", { message: answer });
  await fire("agent_end");
  assert.equal(h.entries.length, 0, "a low-level loop ending is not final settlement");
  assert.equal(turnStore.get().current?.outcome, "running");
  await fire("agent_settled", { aborted: false }); await fire("agent_settled", { aborted: false });
  assert.equal(h.entries.length, 1);
  assert.equal(h.entries[0].customType, TURN_ENTRY);
  assert.equal(h.entries[0].type, "custom", "not a context message");
  branch = [...messages, ...h.entries];
  await fire("session_tree");
  const turn = turnStore.get().byMessage.get(messageKey(answer)!)!;
  assert.equal(turn.outcome, "completed");
  assert.equal(turn.final, messageKey(answer));
  assert.equal(folded(turn), true);
  await h.commands.get("tidy").handler("turn last", ctx);
  assert.equal(folded(turn), false);
  await h.commands.get("tidy").handler("turn 1", ctx);
  assert.equal(folded(turn), true);
  branch = messages.slice(0, 1);
  await fire("session_tree");
  assert.equal(turnStore.get().byMessage.has(messageKey(answer)!), false, "abandoned branches cannot leak into current state");
});

test("a steer mid-run persists the segment it closed, and only the last one at settlement", async () => {
  const h = harness();
  loadTidy(tidy, h.pi, { collapseTurns: "afterRun", frameFinalReply: true, groupTools: false });
  const ctx = { sessionManager: { getBranch: () => [] }, ui: { notify() {} } } as any;
  const fire = async (event: string, data = {}) => {
    for (const handler of h.handlers.get(event) ?? []) await handler({ type: event, ...data }, ctx);
  };
  const steer = { role: "user", timestamp: 2000, content: "Also the tests" };
  const second = { ...answer, timestamp: 2100, content: [{ type: "text", text: "Both done" }] };
  const keys = (index: number) => (h.entries[index]!.data as { keys: string[] }).keys;
  await fire("before_agent_start"); await fire("agent_start");
  await fire("message_start", { message: user });
  await fire("message_end", { message: answer });
  assert.equal(h.entries.length, 0, "a run still on its first segment has nothing to write");
  await fire("message_start", { message: steer });
  assert.equal(h.entries.length, 1, "the segment is written down as the steer arrives");
  assert.deepEqual(keys(0), [messageKey(user), messageKey(answer)]);
  await fire("message_end", { message: steer });
  assert.equal(h.entries.length, 1, "the same message's end is not a second segment");
  await fire("message_end", { message: second });
  await fire("agent_settled", { aborted: false });
  assert.equal(h.entries.length, 2, "the run's last segment settles with the run");
  assert.deepEqual(keys(1), [messageKey(steer), messageKey(second)]);
  const store = turnStore.get();
  assert.equal(store.byMessage.get(messageKey(user)!), store.byMessage.get(messageKey(answer)!));
  assert.notEqual(store.byMessage.get(messageKey(steer)!), store.byMessage.get(messageKey(answer)!));
});

test("only an explicit open thought bridges silence, with or without a summary", (t) => {
  initTheme("dark");
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const h = harness();
  loadTidy(tidy, h.pi, { collapseTurns: "off", frameFinalReply: false, groupTools: false });
  const fire = (event: string, data = {}) => {
    for (const handler of h.handlers.get(event) ?? []) handler({ type: event, ...data }, {});
  };
  const message = { role: "assistant", timestamp: 1100, provider: "test", content: [{ type: "thinking", thinking: "" }] };
  const component = new AssistantMessageComponent(undefined, true);
  const update = (type: string) => {
    component.updateContent(structuredClone(message) as any, true);
    fire("message_update", { message, assistantMessageEvent: { type, contentIndex: 0 } });
  };
  const rows = () => component.render(70).map(visibleText).join("\n");
  fire("agent_start");
  fire("message_start", { message });
  component.updateContent(message as any, true);
  t.mock.timers.tick(5000);
  assert.doesNotMatch(rows(), /thinking/, "request latency is not a thought");
  update("thinking_start");
  t.mock.timers.tick(3000);
  assert.match(rows(), /[◐◓◑◒] thinking  3s/);
  message.content[0]!.thinking = "Check the sum";
  update("thinking_delta");
  assert.match(rows(), /thinking  Check the sum/);
  t.mock.timers.tick(4000);
  assert.match(rows(), /[◐◓◑◒] thinking  7s · Check the sum/);
  update("thinking_end");
  assert.match(rows(), /thinking  Check the sum/);
  assert.doesNotMatch(rows(), /[◐◓◑◒]|7s/);
  message.content[0]!.thinking = "";
  update("thinking_start");
  assert.match(rows(), /thinking  0s/);
  fire("message_end", { message: { ...message, stopReason: "aborted" } });
  assert.doesNotMatch(rows(), /thinking/, "an interrupted block never leaves a phantom row");
  fire("agent_end");
});

test("words end a thought whose block stays open, and more of it starts it again", (t) => {
  initTheme("dark");
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const h = harness();
  loadTidy(tidy, h.pi, { collapseTurns: "off", frameFinalReply: false, groupTools: false });
  const fire = (event: string, data = {}) => {
    for (const handler of h.handlers.get(event) ?? []) handler({ type: event, ...data }, {});
  };
  const message = { role: "assistant", timestamp: 1100, provider: "test", content: [{ type: "text", text: "" }, { type: "thinking", thinking: "" }] as any[] };
  const component = new AssistantMessageComponent(undefined, true);
  const stream = (type: string, delta = "") => {
    if (type === "text_delta") message.content[0].text += delta;
    if (type === "thinking_delta") message.content[1].thinking += delta;
    component.updateContent(structuredClone(message) as any, true);
    fire("message_update", { message, assistantMessageEvent: { type, delta } });
    rows(); // pi repaints on every update
  };
  const rows = () => component.render(70).map(visibleText).join("\n");
  fire("agent_start");
  stream("text_start");
  stream("text_delta", "Let me see.");
  stream("thinking_start");
  stream("thinking_delta", "Working it out");
  t.mock.timers.tick(3000);
  assert.match(rows(), /[◐◓◑◒] thinking  3s · Working it out/);
  stream("text_delta", " The answer is");
  t.mock.timers.tick(3000);
  assert.doesNotMatch(rows(), /[◐◓◑◒]|\ds · /, "the reply is being written, not thought about");
  stream("thinking_delta", " once more");
  assert.match(rows(), /[◐◓◑◒] thinking  Working it out once more/);
  fire("agent_end");
});

test("waiting spans the first silent second and empty text starts, never a thought, tool or reply", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const h = harness();
  loadTidy(tidy, h.pi, { collapseTurns: "off", frameFinalReply: false });
  let widget: { render(width: number): string[] } | undefined;
  const ctx = { mode: "tui", ui: {
    setWidget(key: string, create: any) {
      if (key === "pi-tidy:waiting") widget = create?.({}, { fg: (_color: string, text: string) => text });
    },
  } };
  const fire = (event: string, data = {}) => {
    for (const handler of h.handlers.get(event) ?? []) handler({ type: event, ...data }, ctx);
  };
  const message = { role: "assistant", timestamp: 1100, content: [] };
  const update = (type: string, delta = "") => fire("message_update", { message, assistantMessageEvent: { type, delta } });
  const row = () => widget?.render(60).join("") ?? "";
  fire("agent_start");
  fire("before_provider_request");
  t.mock.timers.tick(900);
  assert.equal(row(), "", "no flash on fast replies");
  fire("message_start", { message });
  update("text_start");
  t.mock.timers.tick(1200);
  assert.match(row(), /[◐◓◑◒] waiting  2s/);
  update("text_delta", "Answer");
  assert.equal(row(), "");
  for (const type of ["toolcall_start", "thinking_start"]) {
    fire("before_provider_request");
    t.mock.timers.tick(1000);
    assert.match(row(), /waiting  1s/);
    update(type);
    assert.equal(row(), "");
    fire("message_end", { message });
  }
  fire("before_provider_request");
  t.mock.timers.tick(2000);
  fire("agent_end");
  assert.equal(row(), "", "abort before the assistant exists");
  assert.deepEqual(h.entries, []);
});

test("disabled turn features register no settlement listener", () => {
  const h = harness(); loadTidy(tidy, h.pi, { collapseTurns: "off", frameFinalReply: false });
  assert.equal(h.handlers.has("agent_before_settle"), false);
  assert.equal(h.commands.has("tidy"), true, "/tidy settings stays reachable when turn folding is off");
});

test("with no settings at all, turn features are on", () => {
  const h = harness(); loadTidy(tidy, h.pi);
  assert.equal(h.handlers.has("agent_before_settle"), true);
  assert.equal(h.commands.has("tidy"), true);
});
