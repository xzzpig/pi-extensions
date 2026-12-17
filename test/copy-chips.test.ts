import assert from "node:assert/strict";
import { test } from "node:test";
import { AssistantMessageComponent, UserMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, visibleWidth } from "@earendil-works/pi-tui";
import { setClipboardWriter } from "../src/clipboard.ts";
import { cleanTranscriptRows } from "../src/clean-copy.ts";
import { visibleText } from "../src/draw/frame-draw.ts";
import { disableHoverForTests, enableHoverForTests, resetHover } from "../src/hover.ts";
import { patchContainerBoxes } from "../src/messages/message-frame.ts";
import { resetGroups } from "../src/tools/tool-groups.ts";
import { patchToolBoxFrames } from "../src/tools/tool-frame.ts";
import { chipLabels } from "../src/turns/code-blocks.ts";
import { TurnStore, turnOptions, turnStore } from "../src/turns/turn-state.ts";

initTheme("dark");
const W = 80;
const CHIP = chipLabels(true);
const REPLY = "Fixed it.\n\n```ts\nconst value = 2;\n```";

/** A user message and a framed final reply: the two top edges that carry a chip. */
function fixture(options: { width?: number; icons?: boolean; frame?: boolean; align?: "left" | "right" } = {}) {
  const width = options.width ?? W;
  const icons = options.icons ?? true;
  resetGroups(); resetHover();
  patchToolBoxFrames({ groupTools: true, groupOpen: false, icons, splitDiff: true });
  patchContainerBoxes({ user: "toolTitle", custom: "warning" }, { includeUser: true, icons, userAlign: options.align ?? "left" });
  turnOptions.set({ ...turnOptions.get(), collapseTurns: "afterRun", frameFinalReply: options.frame ?? true, replyStyle: "frame", icons, codeBlocks: false });
  const store = new TurnStore(); turnStore.set(store);
  const final: any = { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5", timestamp: 1500, durationMs: 40, stopReason: "stop", content: [{ type: "text", text: REPLY }] };
  store.begin(1000);
  store.note({ role: "user", content: "fix the value", timestamp: 1000 } as any);
  store.note(final);
  store.settle(false, 1800);
  const chat = new Container();
  chat.addChild(new UserMessageComponent("fix the value"));
  chat.addChild(new AssistantMessageComponent(final, true));
  let rows: readonly string[] = [];
  for (let pass = 0; pass < 3; pass++) rows = chat.render(width);
  return { chat, width, rows, plain: rows.map(visibleText) };
}
function chipAt(plain: readonly string[], match: (line: string) => boolean, label = CHIP.copy): { x: number; y: number } {
  const y = plain.findIndex((line) => match(line) && line.includes(label));
  assert.ok(y >= 0, plain.join("\n"));
  // Columns, not UTF-16 units: the glyph is outside the BMP.
  return { x: visibleWidth(plain[y]!.slice(0, plain[y]!.indexOf(label))), y };
}
const isReplyEdge = (line: string) => line.includes("claude-sonnet-4-5");
const isUserEdge = (line: string) => line.includes("\u{f007}") || (line.startsWith("╭") && !isReplyEdge(line));
function mouse(chat: Container, type: "click" | "move", x: number, y: number, width = W) {
  return chat.handleMouse({ type, button: type === "click" ? "left" : "none", x, y, screenX: x, screenY: y, width, height: 40, shift: false, alt: false, ctrl: false } as any);
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the reply's chip copies the reply as the model wrote it, and says so", async () => {
  const written: string[] = [];
  setClipboardWriter(async (text) => { written.push(text); });
  try {
    const fx = fixture();
    const { x, y } = chipAt(fx.plain, isReplyEdge);
    assert.match(fx.plain[y]!, new RegExp(`^╭─ \\S+ claude-sonnet-4-5 \\S+ \\S+ ${CHIP.copy} ─+╮$`, "u"), "the chip ends the label");
    mouse(fx.chat, "click", x, y);
    await settle();
    assert.deepEqual(written, [REPLY]);
    assert.ok(fx.chat.render(W).map(visibleText)[y]!.includes(CHIP.copied), "a tick for a moment");
  } finally {
    setClipboardWriter(undefined);
  }
});

test("your message's chip copies what you typed, wherever the message sits", async () => {
  const written: string[] = [];
  setClipboardWriter(async (text) => { written.push(text); });
  try {
    for (const align of ["left", "right"] as const) {
      const fx = fixture({ align });
      const { x, y } = chipAt(fx.plain, isUserEdge);
      mouse(fx.chat, "click", x - 1, y);
      await settle();
      assert.deepEqual(written, [], `the cell before the chip is not the chip (${align})`);
      mouse(fx.chat, "click", x, y);
      await settle();
      assert.deepEqual(written, ["fix the value"], align);
      written.length = 0;
    }
  } finally {
    setClipboardWriter(undefined);
  }
});

test("both chips light up under the pointer and go dark when it leaves", () => {
  enableHoverForTests(); resetHover();
  try {
    const fx = fixture();
    for (const edge of [isReplyEdge, isUserEdge]) {
      const { x, y } = chipAt(fx.plain, edge);
      mouse(fx.chat, "move", x, y);
      assert.ok(/\x1b\[48;/.test(fx.chat.render(W)[y]!), "lit");
      mouse(fx.chat, "move", x, y + 1);
      assert.ok(!/\x1b\[48;/.test(fx.chat.render(W)[y]!), "dark");
    }
  } finally {
    resetHover(); disableHoverForTests();
  }
});

test("with icons off the chip is the word", () => {
  const fx = fixture({ icons: false });
  const words = chipLabels(false);
  assert.ok(fx.plain.some((line) => isReplyEdge(line) && line.includes(` ${words.copy} `)), fx.plain.join("\n"));
  assert.ok(fx.plain.some((line) => line.startsWith("╭─ copy ")), "your message's edge carries the word alone");
});

test("the model's name comes before the chip: too narrow for both, the chip goes", () => {
  const narrow = fixture({ width: 30 });
  const edge = narrow.plain.find(isReplyEdge)!;
  assert.ok(edge, narrow.plain.join("\n"));
  assert.ok(!edge.includes(CHIP.copy), edge);
  assert.ok(narrow.plain.every((line) => visibleWidth(line) <= 30));
});

test("a reply without a top edge has no chip", () => {
  const fx = fixture({ frame: false });
  assert.ok(!fx.plain.some((line) => !isUserEdge(line) && line.includes(CHIP.copy)), fx.plain.join("\n"));
});

test("a selection across both messages leaves the chips behind", () => {
  const fx = fixture();
  const { rows } = cleanTranscriptRows(fx.rows, 0, fx.rows.length - 1);
  const text = rows.flatMap((row) => (row ? [row.text] : [])).join("\n");
  assert.ok(!text.includes(CHIP.copy), text);
  assert.ok(text.includes("fix the value") && text.includes("Fixed it."), text);
});
