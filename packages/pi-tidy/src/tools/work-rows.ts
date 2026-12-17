/**
 * The rows of work a call launched (launched-work.ts), hung under the call:
 * one row each, whatever ran it.
 *
 *   ▸ ◐ 󰒓 ticker      running 12s · READY matched
 *     · matched stdout: ready on :3000
 *   ▸ ✗ 󰡉 reviewer    failed
 *
 * A click on a row opens it: a pi-processes job opens to its command and the
 * tail of its log, anything else to the text of the messages that reported on
 * it, which are no longer drawn where they arrived. What it opens to is text to
 * select, not a switch. In a folded group only what still runs, or was opened,
 * keeps a row; what ended is on the group's summary instead.
 */

import { CustomMessageComponent, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown, visibleWidth } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { clipToWidth } from "../draw/frame-draw.ts";
import { TOOL_ICONS, toolKindIcon } from "../draw/icons.ts";
import { paint } from "../draw/paint.ts";
import { hoverBand, type HoverRow } from "../hover.ts";
import type { ThemeLike } from "../theme-access.ts";
import { tidyEnabled } from "../live.ts";
import { isOpen, reportsHidden, spinnerFrame, takeReport, workLogs, type LaunchedWork } from "./launched-work.ts";
import { RUNNING_ROW_DELAY_MS } from "./tool-groups.ts";
import { formatElapsed, toolColor } from "./tool-lines.ts";

export interface WorkRows {
  rows: string[];
  /** Each record's rows, so a click or the pointer finds the record it landed on. */
  spans: Array<{ from: number; to: number; key: string }>;
}

export interface WorkRowOptions {
  width: number;
  /** What every row starts with: the rail, and the column rows hang on under this call. */
  pad: string;
  icons: boolean;
  /** The group is folded: only what is still running keeps its row. */
  folded: boolean;
  /** The launching call's tool, for a record that does not know its own. */
  tool: string;
  hovered: HoverRow | null;
  now?: number;
}

/** Whether a record has a row in a folded group: running, and past its first second. */
function showsFolded(work: LaunchedWork, now = Date.now()): boolean {
  return work.status === "running" && (work.startTime === undefined || now - work.startTime >= RUNNING_ROW_DELAY_MS);
}

/** `running 12s · READY matched` / `exited 0 · 20s` / `killed SIGTERM · 3s` / `completed` */
export function describeWork(work: LaunchedWork, now = Date.now()): string {
  const end = work.status === "running" ? now : work.endTime;
  const took = work.startTime !== undefined && end !== undefined ? formatElapsed(end - work.startTime) : "";
  const parts: string[] = [];
  switch (work.status) {
    case "running":
      parts.push(took ? `running ${took}` : "running");
      break;
    case "done":
      parts.push(work.kind === "job" ? `exited ${work.exitCode ?? 0}` : work.said ?? "completed");
      break;
    case "failed":
      parts.push(typeof work.exitCode === "number" ? `exit ${work.exitCode}` : work.said ?? "failed");
      break;
    case "stopped":
      parts.push([work.said ?? "stopped", work.signal].filter(Boolean).join(" "));
      break;
    case "gone":
      return "not running";
  }
  if (work.status !== "running" && took) parts.push(took);
  if (work.note) parts.push(work.note);
  return parts.join(" · ");
}

function glyph(work: LaunchedWork, theme: ThemeLike, now: number): string {
  switch (work.status) {
    case "running":
      return theme.fg("accent", spinnerFrame(work, now));
    case "done":
      return theme.fg("success", "✓");
    case "failed":
      return theme.fg("error", "✗");
    case "stopped":
      return theme.fg("warning", "⊘");
    default:
      return theme.fg("muted", "⊘");
  }
}

/** Logs and reports are plain text here: no cursor moves, OSC payloads, tabs or embedded rows. */
function plain(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ");
}

/** At most a few rows: a watcher that matches every second must not grow the group. */
const LINE_ROWS = 3;

/** A report's text, laid out once per width and report count: Markdown is not cheap per frame. */
const reportLayout = new WeakMap<LaunchedWork, { width: number; count: number; theme: ThemeLike; rows: string[] }>();

function reportRows(work: LaunchedWork, theme: ThemeLike, width: number): string[] {
  const cached = reportLayout.get(work);
  if (cached && cached.width === width && cached.count === work.reports.length && cached.theme === theme) return cached.rows;
  const text = work.reports.map((report) => plain(report.text).trim()).filter(Boolean).join("\n\n");
  const rows: string[] = text
    ? [...new Markdown(text, 0, 0, getMarkdownTheme(), { color: (line: string) => theme.fg("customMessageText", line) }).render(Math.max(8, width))]
    : [];
  reportLayout.set(work, { width, count: work.reports.length, theme, rows });
  return rows;
}

/** What an opened row shows: a job's command and log tail, or what its messages said. */
function openRows(work: LaunchedWork, theme: ThemeLike, width: number): string[] {
  const rows: string[] = [];
  if (work.kind === "job") rows.push(theme.fg("muted", `id: ${plain(work.id)}`));
  const logs = workLogs(work);
  const command = logs?.command ?? work.command;
  const cwd = logs?.cwd ?? work.cwd;
  if (command) rows.push(theme.fg("toolOutput", `$ ${plain(command)}`));
  if (cwd) rows.push(theme.fg("muted", `cwd: ${plain(cwd)}`));
  if (work.live) {
    if (!logs?.logs) rows.push(theme.fg("muted", "Logs unavailable."));
    else if (logs.logs.length === 0) rows.push(theme.fg("muted", "No output yet."));
    else for (const entry of logs.logs) rows.push(theme.fg(entry.type === "stderr" ? "error" : "toolOutput", `${entry.type}: ${plain(entry.text)}`));
    return rows;
  }
  // What its messages said, once they are no longer drawn where they arrived.
  return reportsHidden() ? [...rows, ...reportRows(work, theme, width)] : rows;
}

/** The rows for these records under one call, or none. */
export function workRows(list: readonly LaunchedWork[], theme: ThemeLike, options: WorkRowOptions): WorkRows {
  const rows: string[] = [];
  const spans: WorkRows["spans"] = [];
  const now = options.now ?? Date.now();
  const { width, pad } = options;
  const inner = `${pad}    `;
  const room = Math.max(8, width - visibleWidth(inner));
  for (const work of list) {
    const open = isOpen(work);
    // An opened row stays where it was clicked, ended or not.
    if (options.folded && !open && !showsFolded(work, now)) continue;
    const from = rows.length;
    const hot = options.hovered === `job:${work.key}`;
    const arrow = theme.fg("muted", open ? "▾" : hot ? "▶" : "▸");
    const tool = work.tool ?? options.tool;
    const icon = options.icons ? `${paint(theme, toolColor(tool), work.kind === "sub-agent" ? TOOL_ICONS.subagent! : toolKindIcon(tool))} ` : "";
    const color = work.status === "failed" ? "error" : work.status === "running" ? "warning" : "muted";
    const head = `${pad}${arrow} ${glyph(work, theme, now)} ${icon}${theme.fg("toolOutput", work.name.replace(/\s+/g, " "))}  ${theme.fg(color, describeWork(work, now).replace(/\s+/g, " "))}`;
    rows.push(hot ? hoverBand(head, width, theme) : clipToWidth(head, width, "…"));
    if (open) {
      for (const line of openRows(work, theme, room)) rows.push(clipToWidth(`${inner}${line}`, width, "…"));
    } else if (!options.folded && work.lines?.length && reportsHidden()) {
      // What the job matched since it started: the pattern is on its row, the
      // line itself has nowhere else to go.
      const shown = work.lines.slice(-LINE_ROWS);
      const earlier = work.lines.length - shown.length;
      if (earlier > 0) rows.push(clipToWidth(`${inner}${theme.fg("muted", `· +${earlier} earlier`)}`, width, "…"));
      for (const line of shown) rows.push(clipToWidth(`${inner}${theme.fg("muted", `· ${line.text}`)}`, width, "…"));
    }
    spans.push({ from, to: rows.length - 1, key: work.key });
  }
  return { rows, spans };
}

const HIDES = Symbol.for("pi-tidy:launched-work-reports");

/**
 * A report whose call drew it this frame draws nothing where it arrived. One
 * layer on the custom message, outside every other patch of it (message frames
 * draw a notice from the message itself, not from what is under them), so the
 * same rule holds with frames, groups or turn folding off. Called again from
 * renders: another extension may wrap the method on top of this one since.
 */
export function installReportHiding(): void {
  const proto = (CustomMessageComponent as unknown as { prototype?: { render?: (...args: unknown[]) => string[] } } | undefined)?.prototype;
  const render = proto?.render as ((...args: unknown[]) => string[]) & { [HIDES]?: boolean } | undefined;
  if (!proto || typeof render !== "function" || render[HIDES]) return;
  const wrapped = function (this: { message?: unknown }, ...args: unknown[]): string[] {
    if (tidyEnabled.get() && takeReport(this.message)) return [];
    return render.apply(this, args);
  } as typeof render;
  wrapped[HIDES] = true;
  proto.render = wrapped;
}
