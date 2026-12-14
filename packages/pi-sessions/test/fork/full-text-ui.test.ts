import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  KeybindingsManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { PickerState } from "../../src/picker-state.ts";
import { SessionPicker } from "../../src/picker.ts";
import type { SessionRecord } from "../../src/types.ts";

test("Full toggles are independent of title hits and claim ctrl+f before the input", () => {
  const row: SessionRecord = {
    info: {
      path: "/x.jsonl",
      id: "id",
      cwd: "/project",
      created: new Date(),
      modified: new Date(),
      messageCount: 1,
      firstMessage: "matching title",
      allMessagesText: "matching title",
    },
    archived: false,
    archiveDate: new Date(),
  };
  const state = new PickerState([row], undefined, "/project"),
    modes: boolean[] = [];
  const theme = {
      fg: (_: string, s: string) => s,
      bg: (_: string, s: string) => s,
      bold: (s: string) => s,
    } as unknown as Theme,
    tui = { requestRender() {} } as unknown as TUI,
    keybindings = {
      matches: (data: string, action: string) =>
        action === "app.tools.expand" && data === "\u000f",
    } as unknown as KeybindingsManager;
  const picker = new SessionPicker({
    state,
    theme,
    tui,
    keybindings,
    onCancel() {},
    onResume() {},
    onToggleArchive() {},
    onTextModeChange: (value) => modes.push(value),
  });
  picker.handleInput("matching");
  assert.equal(state.rows().length, 1);
  assert.match(picker.render(120).join("\n"), /Text: Title/);
  const query = state.query;
  picker.handleInput("\u0006");
  assert.equal(state.fullText, true);
  assert.equal(state.query, query);
  assert.match(picker.render(120).join("\n"), /Text: Full/);
  picker.handleInput("\u000f");
  assert.equal(state.fullText, false);
  picker.handleInput("\u000f");
  assert.equal(state.fullText, true);
  assert.deepEqual(modes, [true, false, true]);
  for (let i = 0; i < query.length; i++) picker.handleInput("\u007f");
  assert.equal(state.query, "");
  assert.equal(state.fullText, false);
  assert.deepEqual(modes, [true, false, true, false]);
});

test("picker state auto-exits Full when query is cleared", () => {
  const state = new PickerState([], undefined, "/project");
  state.setQuery("term");
  state.toggleFullText();
  assert.equal(state.fullText, true);
  state.setQuery("");
  assert.equal(state.fullText, false);
});
