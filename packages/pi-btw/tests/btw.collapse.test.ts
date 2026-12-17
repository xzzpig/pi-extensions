import { describe, expect, it } from "vitest";
import type { BtwOverlayComponent } from "../extensions/btw";
import {
  clickAt,
  fillerRows,
  makeOverlay as makeBaseOverlay,
  pinTerminalRows,
  transcriptRows,
  twoTurnThinkingThread,
  type OverlayOptions,
} from "./helpers/overlay-harness";

/** Overlay over the shared two-turn thread unless the test names its own entries. */
function makeOverlay(options: OverlayOptions = {}): BtwOverlayComponent {
  return makeBaseOverlay({ entries: twoTurnThinkingThread(), ...options });
}

/** Screen rows (inside the overlay frame) that show a Thinking badge in the rendered frame. */
function thinkingRowsInFrame(overlay: BtwOverlayComponent): number[] {
  return overlay
    .render(80)
    .map((line, row) => (line.includes("Thinking") ? row : -1))
    .filter((row) => row >= 0);
}

// The shared renderer replaces the collapsed label with native thinking text.
function thinkingFolds(overlay: BtwOverlayComponent): string[] {
  const frame = overlay.render(80).join("\n");
  return ["THINK-ONE", "THINK-TWO"].map(text => frame.includes(text) ? "" : "...");
}

/**
 * Thread ending in a 3-row thinking block, so collapsing it shortens the transcript.
 * A pinned 30-row terminal gives a 14-row viewport, which keeps the block on screen.
 */
function threadEndingInThinking(): any[] {
  return [
    { id: 1, turnId: 1, type: "user-message", text: "q1" },
    { id: 2, turnId: 1, type: "assistant-text", text: fillerRows(40), streaming: false },
    { id: 3, turnId: 2, type: "user-message", text: "q2" },
    { id: 4, turnId: 2, type: "thinking", text: "ONE\nTWO\nTHREE", streaming: false },
  ];
}

/** Thread whose thinking block sits far above the bottom, so collapsing it cannot clamp the view there. */
function threadWithThinkingAboveBottom(filler: number): any[] {
  return [
    { id: 1, turnId: 1, type: "user-message", text: "q1" },
    { id: 2, turnId: 1, type: "thinking", text: "ONE\nTWO\nTHREE", streaming: false },
    { id: 3, turnId: 1, type: "assistant-text", text: fillerRows(filler), streaming: false },
  ];
}

/**
 * One-turn thread with a single thinking block. Replacing one of these with
 * another models /btw:new / btw:clear: ids restart, so the new thread reuses the
 * id of the block that was clicked. Thinking renders visible, so a per-entry
 * click is a collapse override.
 */
function singleThinkingThread(thinking: string): any[] {
  return [
    { id: 1, turnId: 1, type: "user-message", text: "q1" },
    { id: 2, turnId: 1, type: "thinking", text: thinking, streaming: false },
  ];
}

pinTerminalRows(30);

describe("BTW overlay thinking click hit-testing", () => {
  it.each(["window", "full"] as const)(
    "maps rendered badge rows to the right entries in %s width mode",
    (widthMode) => {
      const overlay = makeOverlay({ widthMode });
      const rows = thinkingRowsInFrame(overlay);
      expect(rows).toHaveLength(2);
      // Screen row -> entry id must line up with the badges actually drawn.
      overlay.handleMouse(clickAt(rows[0]));
      expect(thinkingFolds(overlay)).toEqual(["", "..."]);
      overlay.handleMouse(clickAt(thinkingRowsInFrame(overlay)[0]));
      expect(thinkingFolds(overlay)).toEqual(["", ""]);
    },
  );

  it("rejects stale click coordinates after a display revision until repaint", () => {
    const overlay = makeOverlay();
    const rows = thinkingRowsInFrame(overlay);
    overlay.handleInput("\x14");
    expect(overlay.handleMouse(clickAt(rows[1]))).toBeUndefined();
    expect(thinkingFolds(overlay)).toEqual(["", ""]);
  });

  it("ignores clicks on the reply and frame chrome", () => {
    const overlay = makeOverlay();
    const frame = overlay.render(80);
    const reply = frame.findIndex(line => line.includes("a1"));
    expect(reply).toBeGreaterThan(0);
    overlay.handleMouse(clickAt(reply));
    expect(overlay.handleMouse(clickAt(0))).toBeUndefined();
    expect(overlay.handleMouse(clickAt(frame.length - 5))).toBeUndefined();
    expect(thinkingFolds(overlay)).toEqual(["...", "..."]);
  });

  it("folds a thinking block from its native body", () => {
    const overlay = makeOverlay({ hideThinkingBlock: false });
    const row = overlay.render(80).findIndex(line => line.includes("THINK-ONE"));
    expect(overlay.handleMouse(clickAt(row))?.handled).toBe(true);
    expect(thinkingFolds(overlay)).toEqual(["...", ""]);
  });

  it("keeps both paragraphs within one native thinking block", () => {
    const overlay = makeOverlay({ hideThinkingBlock: false, entries: singleThinkingThread("PARA-ONE\n\nPARA-TWO") });
    const frame = overlay.render(80);
    const row = frame.findIndex(line => line.includes("PARA-TWO"));
    expect(frame[row - 2]).toContain("PARA-ONE");
    expect(overlay.handleMouse(clickAt(row - 1))?.handled).toBe(true);
    expect(overlay.render(80).join("\n")).not.toContain("PARA-");
  });

  it("toggles overlay-wide collapse on the thinking keybinding and clears per-entry clicks", () => {
    // The main-session setting hides thinking, so both badges paint collapsed.
    const overlay = makeOverlay();
    expect(thinkingFolds(overlay)).toEqual(["...", "..."]);

    // A click expands just that block and paints its body.
    overlay.handleMouse(clickAt(thinkingRowsInFrame(overlay)[0]));
    expect(thinkingFolds(overlay)).toEqual(["", "..."]);
    expect(transcriptRows(overlay).join("\n")).toContain("THINK-ONE");

    // ctrl+t while the overlay is focused expands the whole overlay.
    overlay.handleInput("\x14");
    expect(thinkingFolds(overlay)).toEqual(["", ""]);

    // The second press collapses everything, the block the click had opened
    // included: an overlay-wide toggle drops the per-entry clicks.
    overlay.handleInput("\x14");
    expect(thinkingFolds(overlay)).toEqual(["...", "..."]);
    expect(transcriptRows(overlay).join("\n")).not.toContain("THINK-ONE");
  });

  it("follows a remapped thinking keybinding and leaves ctrl+t alone", () => {
    // README promises ctrl+t follows a remapped `app.thinking.toggle`, so the
    // overlay asks the keybinding manager instead of matching a fixed byte.
    const overlay = makeOverlay({ thinkingKeys: "ctrl+g" });
    expect(thinkingFolds(overlay)).toEqual(["...", "..."]);

    overlay.handleInput("\x14");
    expect(thinkingFolds(overlay)).toEqual(["...", "..."]);

    overlay.handleInput("\x07");
    expect(thinkingFolds(overlay)).toEqual(["", ""]);
  });

  it("does not resubscribe to main settings after two toggles", () => {
    let hidden = false;
    const overlay = makeOverlay({ hideThinkingBlockSource: () => hidden });
    overlay.handleInput("\x14");
    expect(thinkingFolds(overlay)).toEqual(["...", "..."]);
    overlay.handleInput("\x14");
    hidden = true;
    overlay.refresh();
    expect(thinkingFolds(overlay)).toEqual(["", ""]);
  });

  it("reuses the memoized main setting when ctrl+t toggles instead of re-reading it", () => {
    let reads = 0;
    const overlay = makeOverlay({ hideThinkingBlockSource: () => { reads++; return false; } });
    overlay.render(80);
    const readsAfterRender = reads;

    overlay.handleInput("\x14");
    expect(reads).toBe(readsAfterRender);
    expect(thinkingFolds(overlay)).toEqual(["...", "..."]);
  });

  it("toggles only on a single click, leaving a double click to word selection", () => {
    const overlay = makeOverlay();
    const row = thinkingRowsInFrame(overlay)[0];

    // Absent count (older Pi) and count 1 are a first click.
    expect(overlay.handleMouse(clickAt(row))?.handled).toBe(true);
    expect(thinkingFolds(overlay)).toEqual(["", "..."]);
    expect(overlay.handleMouse(clickAt(row, 2))).toBeUndefined();
    expect(thinkingFolds(overlay)).toEqual(["", "..."]);
  });

  it("keeps following when a click expands a thinking block at the bottom", () => {
    // An expand only adds rows, so it must not pause follow: a paused view left
    // above the new, longer bottom can never re-arm on its own, and the rest of
    // the stream would scroll out of sight.
    const thread = threadEndingInThinking();
    const overlay = makeOverlay({ entries: thread }); // thinking hidden: the click expands

    const rows = thinkingRowsInFrame(overlay);
    expect(rows).toHaveLength(1);
    expect(overlay.handleMouse(clickAt(rows[0]))?.handled).toBe(true);

    thread.push({ id: 5, turnId: 2, type: "assistant-text", text: "STREAMED-LAST", streaming: false });
    overlay.refresh();

    const afterStream = transcriptRows(overlay).join("\n");
    expect(afterStream).toContain("STREAMED-LAST");
    // The click really did expand the block it followed onto.
    expect(afterStream).toContain("THREE");
  });

  it("keeps the reading position when a click expands thinking above the bottom", () => {
    // Mirror of the expand-at-bottom case: an expand must leave follow alone in
    // both scroll states. Re-arming follow on an expand would snap a view the
    // user parked above the bottom onto the new, longer bottom.
    const thread = threadWithThinkingAboveBottom(40);
    const overlay = makeOverlay({ entries: thread }); // thinking hidden: the click expands

    // First paint establishes the bottom-anchored offset that scroll starts from.
    overlay.render(80);
    (overlay as any).scrollTranscript(-40);
    overlay.render(80);
    const row = thinkingRowsInFrame(overlay)[0];
    expect(row).toBeGreaterThan(-1);
    expect(overlay.handleMouse(clickAt(row))?.handled).toBe(true);
    expect(transcriptRows(overlay).join("\n")).toContain("THREE");

    thread.push({ id: 4, turnId: 1, type: "assistant-text", text: "STREAMED-LAST", streaming: false });
    overlay.refresh();

    const after = transcriptRows(overlay).join("\n");
    // Still parked where the reading stopped, on the block that was expanded,
    // not dragged to the bottom by the rows the expand and the stream added.
    expect(after).toContain("THREE");
    expect(after).not.toContain("STREAMED-LAST");
  });

  it("keeps the reading position when a click collapses thinking above the bottom", () => {
    // The collapse direction is the one that shortens the transcript, so it is
    // where a stray follow change would surface: the parked view must stay put.
    const thread = threadWithThinkingAboveBottom(40);
    const overlay = makeOverlay({ entries: thread, hideThinkingBlock: false });

    overlay.render(80);
    (overlay as any).scrollTranscript(-40);
    expect(overlay.render(80).join("\n")).toContain("TWO"); // the block is on screen
    const row = overlay.render(80).findIndex(line => line.includes("TWO"));
    expect(row).toBeGreaterThan(-1);
    expect(overlay.handleMouse(clickAt(row))?.handled).toBe(true);

    thread.push({ id: 4, turnId: 1, type: "assistant-text", text: "STREAMED-LAST", streaming: false });
    overlay.refresh();

    const after = transcriptRows(overlay).join("\n");
    expect(after).not.toContain("TWO"); // the click did collapse it
    expect(after).not.toContain("STREAMED-LAST"); // and the view did not start following
  });

  it("resumes following when you submit while reading above the bottom", () => {
    const thread = threadEndingInThinking();
    const overlay = makeOverlay({ entries: thread, hideThinkingBlock: false });

    // Scrolling up is what pauses follow; park the view above the bottom first.
    overlay.render(80);
    (overlay as any).scrollTranscript(-40);
    overlay.render(80);

    // Submitting re-arms follow, so the next line is scrolled into view.
    (overlay as any).input.onSubmit?.("next question");
    thread.push({ id: 5, turnId: 2, type: "assistant-text", text: "STREAMED-LAST", streaming: false });
    overlay.refresh();

    expect(transcriptRows(overlay).join("\n")).toContain("STREAMED-LAST");
  });

  it("keeps following when ctrl+t expands thinking blocks at the bottom", () => {
    // The keybinding sibling of the click path: un-hiding grows the transcript,
    // and a bottom-anchored view keeps following it to the new bottom.
    const thread = threadEndingInThinking();
    const overlay = makeOverlay({ entries: thread }); // thinking hidden: ctrl+t shows it
    overlay.render(80);

    overlay.handleInput("\x14");

    thread.push({ id: 5, turnId: 2, type: "assistant-text", text: "STREAMED-LAST", streaming: false });
    overlay.refresh();

    const afterStream = transcriptRows(overlay).join("\n");
    expect(afterStream).toContain("STREAMED-LAST");
    // The keybinding really did expand the blocks it followed onto.
    expect(afterStream).toContain("THREE");
  });

  it("resets the thinking state when the thread is replaced", () => {
    // Entry ids restart at 1, so a surviving per-block click or overlay-wide
    // override would hide a block of the new thread that the user never
    // collapsed. The two kinds of state are seeded in turn: ctrl+t clears the
    // per-block clicks itself, which would leave that reset nothing to lose.
    const fresh = () => makeOverlay({ entries: singleThinkingThread("NEW-THINK"), hideThinkingBlock: false });
    const overlay = fresh();
    const row = overlay.render(80).findIndex(line => line.includes("NEW-THINK"));
    overlay.handleMouse(clickAt(row));
    expect(transcriptRows(overlay).join("\n")).not.toContain("NEW-THINK");
    const replacement = fresh();
    expect(transcriptRows(replacement).join("\n")).toContain("NEW-THINK");
    replacement.handleInput("\x14");
    expect(transcriptRows(replacement).join("\n")).not.toContain("NEW-THINK");
    expect(transcriptRows(fresh()).join("\n")).toContain("NEW-THINK");
  });
});
