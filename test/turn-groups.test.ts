import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AssistantMessageComponent, UserMessageComponent, ToolExecutionComponent,
  createReadToolDefinition, createEditToolDefinition, createWriteToolDefinition, initTheme,
} from "@earendil-works/pi-coding-agent";
import { Container, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { visibleText } from "../src/draw/frame-draw.ts";
import { patchToolBoxFrames } from "../src/tools/tool-frame.ts";
import { resetGroups } from "../src/tools/tool-groups.ts";
import { claimHover, disableHoverForTests, enableHoverForTests, resetHover } from "../src/hover.ts";
import { expandTurnForTool, TurnStore, TURN_ENTRY, turnOptions, turnStore, type CollapseTurns, type Turn } from "../src/turns/turn-state.ts";
import { summaryLine } from "../src/turns/turn-view.ts";
import { getTheme } from "../src/theme-access.ts";

initTheme("dark");
const cwd = process.cwd();
const W = 100;
let nextId = 0;

/** No assistant text boundary may mask the boundary supplied by the pinned tool. */
function fixture(mode: CollapseTurns, groupOpen: boolean, pinned = "edit", expanded = false, restored = true) {
  resetGroups(); resetHover();
  patchToolBoxFrames({ groupTools: true, groupOpen, icons: false, alwaysShowTools: ["edit", "write", "codemode"] });
  turnOptions.set({ ...turnOptions.get(), collapseTurns: mode, frameFinalReply: true, icons: false });
  const user = { role: "user", timestamp: 1000, content: "Go" };
  const messages: any[] = ["read", pinned, "read"].map((name, i) => ({
    role: "assistant", timestamp: 1100 + i * 100, provider: "openai", model: "test", durationMs: 10, stopReason: "toolUse",
    content: [
      { type: "thinking", thinking: `THOUGHT_${i}` },
      { type: "toolCall", id: `call-${++nextId}`, name, arguments: name === "edit"
        ? { path: `${cwd}/x.ts`, edits: [{ oldText: "a", newText: "b" }] }
        : name === "write" ? { path: `${cwd}/x.ts`, content: "b" }
        : name === "codemode" ? { code: "text(1)" } : { path: `${cwd}/x.ts` } },
    ],
  }));
  const final: any = { ...messages[0], timestamp: 1500, stopReason: "stop", content: [{ type: "text", text: "Done" }] };
  const chat = new Container(); chat.addChild(new UserMessageComponent("Go"));
  const tools: any[] = [];
  for (const message of messages) {
    chat.addChild(new AssistantMessageComponent(message, true));
    const call = message.content[1];
    const definition = call.name === "read" ? createReadToolDefinition(cwd)
      : call.name === "edit" ? createEditToolDefinition(cwd)
      : call.name === "write" ? createWriteToolDefinition(cwd) : undefined;
    const tool = new ToolExecutionComponent(call.name, call.id, call.arguments, {}, definition as any, { requestRender() {} } as any, cwd);
    tool.setExpanded(expanded && call.name === pinned);
    tool.setArgsComplete(); tool.markExecutionStarted();
    tool.updateResult({ content: [{ type: "text", text: "ok" }], isError: false, durationMs: 10 });
    chat.addChild(tool);
    tools.push(tool);
  }
  chat.addChild(new AssistantMessageComponent(final, true));
  const store = new TurnStore(); turnStore.set(store);
  store.begin(1000);
  for (const message of [user, ...messages, final]) store.note(message, true);
  if (restored) {
    const saved = store.settle(false, 1800);
    store.restore([
      ...[user, ...messages, final].map(message => ({ type: "message", message })),
      { type: "custom", customType: TURN_ENTRY, data: saved },
    ]);
  }
  return { chat, store, tools };
}

function rawFrame(chat: Container): readonly string[] {
  let rows: readonly string[] = [];
  for (let pass = 0; pass < 5; pass++) rows = chat.render(W);
  return rows;
}
const frame = (chat: Container) => rawFrame(chat).map(visibleText);
const headers = (chat: Container) => frame(chat).filter(line => /\b1 call\b/.test(line));
function send(chat: Container, type: "click" | "move", predicate: (line: string, y: number) => boolean) {
  const lines = frame(chat);
  const y = lines.findIndex(predicate);
  assert.ok(y >= 0, lines.join("\n"));
  return chat.handleMouse({ type, button: type === "click" ? "left" : "none", x: 4, y,
    screenX: 4, screenY: y, width: W, height: lines.length, shift: false, alt: false, ctrl: false } as TuiMouseEvent);
}
const summary = (line: string) => line.includes("took") || line.includes("running");
function openTurn(chat: Container, mode: CollapseTurns) {
  if (mode !== "off") send(chat, "click", summary);
}
function openGroups(chat: Container) {
  for (let group = 0; group < 2; group++) {
    if (headers(chat).some(line => line.includes("▸"))) {
      send(chat, "click", line => /\b1 call\b/.test(line) && line.includes("▸"));
    }
  }
  assert.ok(headers(chat).every(line => line.includes("▾")));
}

test("folding a turn forgets which of its calls were open", () => {
  const { chat, tools } = fixture("afterRun", false);
  openTurn(chat, "afterRun");
  openGroups(chat);
  // Open a call's box the way a reader does: a click on its row.
  send(chat, "click", (line) => line.includes("read ✓"));
  assert.ok(tools.some((tool) => tool.expanded), "a call is open before the turn folds");

  send(chat, "click", summary);
  assert.ok(!frame(chat).some((line) => line.includes("THOUGHT_")), "the turn folded");

  // Reopening starts from the plain rows the turn opened with, not from whatever
  // was open inside it: the same rule a group follows for the boxes it holds.
  send(chat, "click", summary);
  assert.deepEqual(
    tools.map((tool) => tool.expanded),
    tools.map(() => false),
    "reopening the turn starts from collapsed calls",
  );
});

test("folding a turn forgets which thinking run was open", () => {
  const { chat } = fixture("afterRun", false);
  // An opened run's row takes a tick off the rail; a folded one sits on the rail.
  const open = () => frame(chat).some((line) => line.includes("THOUGHT_0") && line.includes("├─"));
  const thoughts = () => frame(chat).filter((line) => line.includes("THOUGHT_0")).length;
  openTurn(chat, "afterRun");
  openGroups(chat);
  // Open a thought the way a reader does: a click on its row. The row takes a
  // tick and the run's text starts on it.
  send(chat, "click", (line) => line.includes("THOUGHT_0"));
  assert.ok(open(), frame(chat).join("\n"));

  send(chat, "click", summary);
  assert.ok(!frame(chat).some((line) => line.includes("THOUGHT_")), "the turn folded");

  // Reopening starts from the folded row: a turn forgets the thinking it had open,
  // the way it forgets its boxes.
  send(chat, "click", summary);
  assert.equal(thoughts(), 1, frame(chat).join("\n"));
  assert.ok(!open(), frame(chat).join("\n"));
});

test("a folded turn says what its scripts ran, not just how many scripts", () => {
  const turn: Turn = {
    messages: new Map(),
    tools: new Map([
      ["a", { name: "codemode", args: {}, nested: [{ name: "bash", count: 2 }, { name: "read", count: 1 }] }],
      ["b", { name: "mcp__chrome_devtools__list_pages", args: {} }],
    ]),
    outcome: "completed",
    startedAt: 1000,
    endedAt: 2000,
  };
  const line = visibleText(summaryLine(turn, getTheme()!, 160, false, 2500));
  // `2 calls` is still what opening the turn shows; the parenthesised kinds say
  // what the one script in it did.
  assert.match(line, /2 calls/, line);
  assert.match(line, /codemode×1 \(bash×2 read×1\)/, line);
  assert.match(line, /chrome_devtools×1/, `an MCP tool counts as its server, as nested ones do: ${line}`);
});

test("restored folded turns keep thoughts in the groups split by pinned tools", () => {
  for (const mode of ["off", "afterRun", "live"] as const) for (const groupOpen of [false, true]) {
    for (const pinned of ["edit", "write", "codemode"]) for (const expanded of [false, true]) {
      const { chat } = fixture(mode, groupOpen, pinned, expanded);
      const initial = frame(chat);
      if (mode !== "off") assert.ok(!initial.some(line => line.includes("THOUGHT_")));
      openTurn(chat, mode); openGroups(chat);
      const groups = headers(chat);
      const context = `${mode}, groupOpen=${groupOpen}, ${pinned}, expanded=${expanded}`;
      assert.equal(groups.length, 2, context);
      assert.match(groups[0], /2 thoughts\b/, context);
      assert.match(groups[1], /1 thought\b/, context);
      const rows = frame(chat);
      assert.ok(rows.findIndex(line => line.includes("THOUGHT_2")) > rows.findIndex(line => line === groups[1]), context);
    }
  }
});

test("on the rail, a pinned box joins the groups' rail at the corners that meet it", () => {
  const row = (lines: string[], corner: RegExp) => lines.find((line) => corner.test(line));
  // Whatever `alwaysShowTools` names, not only the file tools.
  for (const pinned of ["edit", "write", "codemode"]) {
    // Open group above, calls below: both corners are joints.
    const open = fixture("afterRun", true, pinned);
    openTurn(open.chat, "afterRun");
    const both = frame(open.chat);
    assert.ok(row(both, /^│ ├─.*╮$/), `${pinned}:\n${both.join("\n")}`);
    assert.ok(row(both, /^│ ├─+╯$/), `${pinned}:\n${both.join("\n")}`);
    assert.ok(!row(both, /^│ [╭╰]/), `${pinned}:\n${both.join("\n")}`);

    // A folded group has no rail, on either side of the box.
    const folded = fixture("afterRun", false, pinned);
    openTurn(folded.chat, "afterRun");
    const neither = frame(folded.chat);
    assert.ok(row(neither, /^│ ╭─.*╮$/), `${pinned}:\n${neither.join("\n")}`);
    assert.ok(row(neither, /^│ ╰─+╯$/), `${pinned}:\n${neither.join("\n")}`);

    // Each corner follows the group on its own side as that group opens and folds.
    const nth = (lines: string[], n: number) => lines.map((line, y) => (/\b1 call\b/.test(line) ? y : -1)).filter((y) => y >= 0)[n]!;
    const toggle = (n: number) => {
      const lines = frame(folded.chat);
      const y = nth(lines, n);
      folded.chat.handleMouse({ type: "click", button: "left", x: 4, y, screenX: 4, screenY: y, width: W, height: lines.length, shift: false, alt: false, ctrl: false } as TuiMouseEvent);
      return frame(folded.chat);
    };
    let lines = toggle(1);
    assert.ok(row(lines, /^│ ╭─.*╮$/) && row(lines, /^│ ├─+╯$/), `the group below opened:\n${lines.join("\n")}`);
    lines = toggle(0);
    assert.ok(row(lines, /^│ ├─.*╮$/) && row(lines, /^│ ├─+╯$/), `both open:\n${lines.join("\n")}`);
    lines = toggle(1);
    assert.ok(row(lines, /^│ ├─.*╮$/) && row(lines, /^│ ╰─+╯$/), `the group below folded:\n${lines.join("\n")}`);
  }

  // With the turn folded, nothing is on a rail.
  const closed = fixture("afterRun", true);
  assert.ok(!frame(closed.chat).some((line) => /^│ ├/.test(line)));
});

test("a pinned box with nothing listed around it keeps its corners", () => {
  resetGroups();
  const { chat } = fixture("off", true);
  const off = frame(chat);
  assert.ok(off.some((line) => line.startsWith("╭─")), `no rail, no joints:\n${off.join("\n")}`);
  assert.ok(!off.some((line) => /^\s*├─.*╮$/.test(line)), off.join("\n"));
});

test("on the rail, no row is wider than the screen, lit or not", () => {
  enableHoverForTests();
  try {
    const { chat } = fixture("afterRun", true);
    frame(chat); openTurn(chat, "afterRun");
    const rows = frame(chat);
    assert.ok(rows.some((line) => line.startsWith("│ │ thinking")), rows.join("\n"));
    for (const [y, line] of rows.entries()) {
      if (!line.startsWith("│")) continue;
      send(chat, "move", (_, at) => at === y);
      for (const drawn of rawFrame(chat)) assert.ok(visibleWidth(drawn) <= W, `hovering ${line}:\n${visibleText(drawn)}`);
    }
  } finally {
    resetHover(); disableHoverForTests();
  }
});

test("a running live-folded turn registers pinned boundaries before settlement", () => {
  const { chat, store } = fixture("live", true, "edit", false, false);
  assert.ok(!frame(chat).some(line => line.includes("THOUGHT_")));
  openTurn(chat, "live");
  assert.match(headers(chat)[0], /2 thoughts\b/);
  assert.match(headers(chat)[1], /1 thought\b/);
  store.settle(false, 1800);
  assert.match(headers(chat)[0], /2 thoughts\b/);
  assert.match(headers(chat)[1], /1 thought\b/);
});

test("closing the first group cannot hide a later group's thinking", () => {
  for (const groupOpen of [false, true]) {
    const { chat } = fixture("afterRun", groupOpen);
    frame(chat); openTurn(chat, "afterRun"); openGroups(chat);
    send(chat, "click", line => /\b1 call\b/.test(line));
    const closed = frame(chat);
    assert.ok(!closed.some(line => line.includes("THOUGHT_0") || line.includes("THOUGHT_1")));
    assert.ok(closed.some(line => line.includes("THOUGHT_2")));
    send(chat, "click", summary); send(chat, "click", summary);
    assert.deepEqual(frame(chat), closed, "outer toggling preserves both groups' independent state");
  }
});

test("turn and group headers on one carrier have independent hover and click targets", () => {
  enableHoverForTests();
  try {
    const { chat } = fixture("afterRun", true);
    frame(chat); openTurn(chat, "afterRun");
    for (const target of [summary, (line: string) => /\b1 call\b/.test(line)]) {
      send(chat, "move", target);
      const lit = rawFrame(chat).filter(line => summary(visibleText(line)) || /\b1 call\b/.test(visibleText(line)))
        .filter(line => /\x1b\[48;/.test(line)).map(visibleText);
      assert.equal(lit.length, 1, lit.join("\n"));
      assert.ok(target(lit[0]));
    }
    send(chat, "click", line => /\b1 call\b/.test(line));
    assert.ok(frame(chat).some(line => line.includes("THOUGHT_2")));
    assert.ok(!frame(chat).some(line => line.includes("THOUGHT_0")));
    send(chat, "click", summary);
    assert.ok(!frame(chat).some(line => line.includes("THOUGHT_")));
  } finally {
    resetHover(); disableHoverForTests();
  }
});

test("a settled carrier hands back the same rows until something on them changes", () => {
  const { chat } = fixture("afterRun", true, "read");
  // Not the group's first step: it has no header, and no other cache above it.
  const carrier = chat.children[3] as any;
  const tool = chat.children[2] as any;
  chat.render(W);
  expandTurnForTool(tool.toolCallId, true);
  chat.render(W);

  // Pi renders the whole transcript per frame: this is what keeps a long one cheap.
  const rows = carrier.render(W);
  assert.match(visibleText(rows.join("\n")), /THOUGHT_1/);
  assert.equal(carrier.render(W), rows, "same array, so the rail's cache hits as well");

  const narrow = carrier.render(W - 20);
  assert.notEqual(narrow, rows, "a new width redraws");
  assert.ok(narrow.every((line: string) => visibleWidth(line) <= W - 20));
  const wide = carrier.render(W);
  assert.deepEqual(wide, rows, "and coming back draws the same bytes");

  enableHoverForTests();
  const before = carrier.render(W);
  claimHover(carrier, "row");
  const lit = carrier.render(W);
  assert.notDeepEqual(lit, before, "the hovered row wears its band");
  claimHover(null, null);
  assert.deepEqual(carrier.render(W), before, "and loses it again");
  disableHoverForTests();

  carrier.lastMessage.content[0].thinking = "A_NEW_THOUGHT";
  assert.match(visibleText(carrier.render(W).join("\n")), /A_NEW_THOUGHT/, "new text is drawn, not served from the last frame");
});

/**
 * A wrapper that records its own calls is counted through the same way whichever
 * record it keeps: pi's `codemode` list, or pi-fabric's audits.
 */
function wrappedTurn(toolName: string, result: Record<string, unknown>): Turn {
  const store = new TurnStore();
  turnStore.set(store);
  store.begin(1000);
  const step = {
    role: "assistant", timestamp: 1100, provider: "test", model: "test", stopReason: "toolUse",
    content: [{ type: "toolCall", id: "wrapped", name: toolName, arguments: {} }],
  } as any;
  const done = { role: "assistant", timestamp: 1300, provider: "test", model: "test", stopReason: "stop", content: [{ type: "text", text: "Done" }] } as any;
  store.note({ role: "user", timestamp: 1000, content: "Go" } as any, true);
  store.note(step, true);
  store.note({ role: "toolResult", toolCallId: "wrapped", toolName, timestamp: 1200, isError: false, content: [{ type: "text", text: "ok" }], ...result } as any, true);
  store.note(done, true);
  const turn = store.byTool.get("wrapped")!;
  store.settle(false, 1800);
  return turn;
}

function wrappedLine(turn: Turn): string {
  return visibleText(summaryLine(turn, getTheme()!, 200, false, 2000));
}

test("every program's calls hang on its own entry, codemode's and fabric's alike", () => {
  const script = wrappedLine(wrappedTurn("codemode", {
    details: { calls: [{ name: "bash", status: "ok" }, { name: "read", status: "error" }] },
  }));
  assert.match(script, /codemode×1 \(bash×1 read×1\)/, script);
  assert.match(script, /1 nested failed/, script);

  const program = wrappedLine(wrappedTurn("fabric_exec", {
    details: {
      audits: [
        { ref: "pi.bash", tool: "bash", success: true, args: {}, result: { ok: true, output: "x" } },
        { ref: "pi.read", tool: "read", success: false, error: "nope", args: {} },
        { ref: "native.load", tool: "load", success: true, args: {}, result: { ok: true } },
      ],
    },
  }));
  // One call by the model; what its program ran hangs on it, the failure inside
  // is a nested one, and fabric's own plumbing stays out of the count.
  assert.match(program, /\b1 calls?\b/, program);
  assert.match(program, /fabric_exec×1 \(bash×1 read×1\)/, program);
  assert.match(program, /1 nested failed/, program);
  assert.ok(!/(^|[^d] )1 failed/.test(program), program);
  assert.ok(!program.includes("load×1"), "fabric's own plumbing stays out of the count");
});

test("a run woken without a message of yours opens to its own calls, not an empty line", () => {
  resetGroups(); resetHover();
  patchToolBoxFrames({ groupTools: true, groupOpen: false, icons: false, alwaysShowTools: ["edit", "write"] });
  turnOptions.set({ ...turnOptions.get(), collapseTurns: "afterRun", frameFinalReply: true, icons: false });
  const step = (id: string, at: number): any => ({
    role: "assistant", timestamp: at, provider: "openai", model: "test", durationMs: 10, stopReason: "toolUse",
    content: [{ type: "toolCall", id, name: "read", arguments: { path: `${cwd}/${id}.ts` } }],
  });
  const user = { role: "user", timestamp: 1000, content: "Go" };
  const first = step("first-run-call", 1100);
  const woken = step("woken-run-call", 2100);
  const chat = new Container(); chat.addChild(new UserMessageComponent("Go"));
  const tool = (message: any) => {
    const call = message.content[0];
    const component = new ToolExecutionComponent(call.name, call.id, call.arguments, {}, createReadToolDefinition(cwd) as any, { requestRender() {} } as any, cwd);
    component.setArgsComplete(); component.markExecutionStarted();
    component.updateResult({ content: [{ type: "text", text: "ok" }], isError: false, durationMs: 10 });
    return component;
  };
  // pi starts the second run for a job's notice: no message of yours, no text before its call.
  chat.addChild(new AssistantMessageComponent(first, true)); chat.addChild(tool(first));
  chat.addChild(new AssistantMessageComponent(woken, true)); chat.addChild(tool(woken));
  const store = new TurnStore(); turnStore.set(store);
  store.begin(1000); store.note(user, true); store.note(first, true); store.settle(false, 1500);
  store.begin(2000); store.note(woken, true); store.settle(false, 2500);
  const second = store.byMessage.get("assistant:2100:openai:test")!;
  second.open = true;
  const lines = frame(chat);
  assert.ok(lines.some((line) => /\b1 call\b/.test(line) && lines.indexOf(line) > lines.findIndex((l) => /▾ took/.test(l))),
    `the open run shows a group of its own calls:\n${lines.join("\n")}`);
});
