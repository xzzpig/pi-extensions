/**
 * A copy chip set into a top edge: a reply's, your message's.
 *
 * The chip is painted at rest into the edge's label, so the rows a cache keeps are
 * what the edge looks like with nobody pointing at it. Each frame it is found again
 * on the rows the component displays (`measureChip`): those are the rows a pointer
 * reports columns on, after any indent or rail in front. Lit and `copied` states are
 * painted over a copy of the rows only while they show (`paintChip`), so an idle
 * edge costs one row scan.
 */

import { visibleWidth } from "@earendil-works/pi-tui";
import { copyText } from "../clipboard.ts";
import { claimHover, isRowHovered, requestHoverRender, type HoverRow } from "../hover.ts";
import type { ThemeLike } from "../theme-access.ts";
import { COPIED_MS, chipLabels, repaintChip } from "../turns/code-blocks.ts";
import { visibleText } from "./frame-draw.ts";

/** Where a chip sits on the displayed rows, and what a click on it copies. */
export interface ChipSpot {
  row: number;
  x: number;
  end: number;
  text: string;
}

/** A component's chip: where it is this frame, and until when it reads `copied`. */
export interface ChipState {
  spot?: ChipSpot;
  flashUntil?: number;
  /** The rows and row the spot was looked for on: a cached frame hands back the same array. */
  measured?: readonly string[];
  measuredRow?: number;
}

/** The hover kind a top-edge chip claims on its component. */
const CHIP_HOVER: HoverRow = "title";

/** Find the resting chip on one row of what the component displays. */
export function measureChip(state: ChipState, rows: readonly string[], row: number, icons: boolean, text: string): void {
  // Every frame passes here, once per message on screen and off it. Reading a row back
  // is what costs, and the rows only change when the component drew them anew.
  if (state.measured === rows && state.measuredRow === row) return;
  state.measured = rows;
  state.measuredRow = row;
  state.spot = undefined;
  const line = rows[row];
  if (line === undefined) return;
  const label = chipLabels(icons).copy;
  const plain = visibleText(line);
  const at = plain.lastIndexOf(label);
  if (at < 0) return;
  const x = visibleWidth(plain.slice(0, at));
  state.spot = { row, x, end: x + visibleWidth(label), text };
}

/** The rows with the chip lit under the pointer, or reading `copied` after a click. */
export function paintChip(owner: object, state: ChipState, rows: readonly string[], theme: ThemeLike, icons: boolean): readonly string[] {
  const spot = state.spot;
  if (!spot) return rows;
  const copied = state.flashUntil !== undefined && Date.now() < state.flashUntil;
  const hot = isRowHovered(owner, CHIP_HOVER);
  if (!copied && !hot) return rows;
  const labels = chipLabels(icons);
  return repaintChip(rows, { row: spot.row, index: 0, x: spot.x, end: spot.end }, theme, copied ? labels.copied : labels.copy, hot);
}

/**
 * The pointer on a chip: a move over it takes the hand, a left click copies. Anything
 * else is not the chip's, and gets `undefined` so the component's own handler runs.
 */
export function chipMouse(owner: object, state: ChipState, event: any): { handled: true; render?: true } | undefined {
  const spot = state.spot;
  if (!spot || typeof event?.x !== "number" || typeof event?.y !== "number") return undefined;
  const over = event.y === spot.row && event.x >= spot.x && event.x < spot.end;
  if (event.type === "move") {
    if (!over && !isRowHovered(owner, CHIP_HOVER)) return undefined;
    if (claimHover(owner, over ? CHIP_HOVER : null)) requestHoverRender();
    return over ? { handled: true } : undefined;
  }
  if (!over || event.type !== "click" || (event.button !== "left" && event.button !== 0)) return undefined;
  const until = Date.now() + COPIED_MS;
  state.flashUntil = until;
  void copyText(spot.text).catch(() => {
    if (state.flashUntil === until) state.flashUntil = undefined;
  });
  setTimeout(() => {
    if (state.flashUntil !== until) return;
    state.flashUntil = undefined;
    requestHoverRender();
  }, COPIED_MS).unref?.();
  return { handled: true, render: true };
}
