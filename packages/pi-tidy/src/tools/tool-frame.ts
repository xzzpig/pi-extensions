/**
 * Rounded transparent frames for *every* tool box.
 *
 * Re-registering tools with `renderShell: "self"` only reaches tools this
 * extension registers itself — tools owned by other extensions (MCP via
 * pi-mcp-adapter, subagents, …) keep pi's default filled-background shell,
 * and the extension API exposes no way to wrap another extension's renderers
 * (`getAllTools()` returns name/description/parameters only).
 *
 * So the frame is applied one level lower, on ToolExecutionComponent — the
 * component pi builds for every tool call regardless of who registered it.
 * Extensions import the same live module instance as the host app, so
 * patching the prototype reaches every tool box in the session.
 *
 * The patches are installed once and read their options from a global slot,
 * so a `/reload` with new settings reaches them (see live.ts).
 */

import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import * as codingAgent from "@earendil-works/pi-coding-agent";
import { ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { blankEdges, drawFrame, labeledTopBorder, outsideHyperlink, removeLeadingWord, sameLines, shortenPath, stripBackgroundFills, trimTrailingSpaces, visibleIndexOf, visibleText } from "../draw/frame-draw.ts";
import {
  composeNestedBody,
  hasNestedBody,
  nestedSections,
  type ComposedNestedBody,
  type NestedBodyOptions,
  type NestedToggle,
} from "./nested-body.ts";
import { hostRecord, nestedRunOf, type NestedRun } from "./nested-calls.ts";
import { sliceByColumn } from "@earendil-works/pi-tui";
import { clipToWidth } from "../draw/frame-draw.ts";
import { fileIcon, PATH_ARG_TOOLS, toolKindIcon } from "../draw/icons.ts";
import { claimWork, closeWork, noteRenderedResult, setWorkOptions, tickFor, toggleWork, workFor } from "./launched-work.ts";
import { DEFAULT_BASH_RESULT_LINES } from "../config.ts";
import { liveSlot, optionsRevision, tidyEnabled } from "../live.ts";
import { expandTurnForTool, hideTurnTool, railTurnTool } from "../turns/turn-state.ts";
import { joinBoxCorners, railRows, TURN_RAIL_BOX_CELLS, TURN_RAIL_CELLS } from "../turns/turn-view.ts";
import { renderSplitDiff } from "./split-diff.ts";
import { PI_DIFF_CONTEXT, trimDiffContext } from "./diff-context.ts";
import { getTheme, type ThemeLike } from "../theme-access.ts";
import { CALL_PROMPT_CELLS } from "./command-text.ts";
import { groupIsOpen, pinnedJoints, noteSetExpanded, planFor, setGroupOpenDefault } from "./tool-groups.ts";
import { installReportHiding, workRows } from "./work-rows.ts";
import { formatToolLine, groupGutter, setToolColors } from "./tool-lines.ts";
import {
  installGroupBoundaries,
  hangColumn,
  nestedFoldAt,
  NOT_GROUPED,
  renderGroupedTool,
  routeNestedFold,
  routeGroupedMouse,
  setGroupingActive,
  setIconsEnabled,
  setThinkingColor,
  type NestedFoldSpan,
  type GroupedTool,
} from "./tool-group-view.ts";
import { nestedFoldHover, claimHover, hoverBand, hoveredRow, installHoverTracking, isRowHovered, requestHoverRender } from "../hover.ts";
import { canCopyText, copyText } from "../clipboard.ts";
import { COPIED_MS, chipLabels, chipWord, repaintChip } from "../turns/code-blocks.ts";

interface MouseTarget {
  render(width: number): string[];
  handleMouse?(event: unknown): unknown;
}

/**
 * Where the box's source rows sit in the framed output, so a click can be
 * translated back into the coordinates pi's own components expect.
 */
interface FrameGeometry {
  /** Output row of source row 0 (rows above it were trimmed padding). */
  top: number;
  /** Source rows rendered, and the width they were rendered at. */
  height: number;
  width: number;
  /** false when the frame was dropped (a body hanging under a group row): column 0 is the body. */
  bordered?: boolean;
}

interface ToolBoxInternals extends GroupedTool {
  __tidyTurnRendered?: boolean;
  hideComponent: boolean;
  toolName: string;
  result?: { isError: boolean; durationMs?: number; content?: unknown; details?: unknown };
  selfRenderContainer: MouseTarget;
  contentBox: MouseTarget;
  contentText: MouseTarget;
  /** The MouseRegion pi wraps around `contentText` (no renderer definition). */
  contentTextRegion?: MouseTarget;
  imageComponents: Array<{ render(width: number): string[] }>;
  imageSpacers: Array<{ render(width: number): string[] }>;
  /** The component pi wrapped around the call renderer's output (the edit Box). */
  callRendererComponent?: {
    preview?: { diff?: unknown; error?: unknown };
    children?: ReadonlyArray<{ render(width: number): string[] }>;
    /** A renderer that returns one component hands back its rows, not children. */
    render?(width: number): string[];
  };
  hasRendererDefinition(): boolean;
  getRenderShell(): "default" | "self";
  __frameCache?: {
    width: number;
    color: string;
    expanded: boolean;
    /** `optionsRevision()` when it was built: every option a frame reads, in one number. */
    revision: number;
    unframed: boolean;
    /** The framed call list's fold row wearing the hover band ("" for none). */
    hovered: string;
    raw: string[];
    out: string[];
    geometry: FrameGeometry;
  };
  __frameGeometry?: FrameGeometry;
  __railCells?: number;
  /** The chip label a file box draws, and the path it copies: set by the frame, measured below. */
  __pathChip?: string;
  __pathText?: string;
  /**
   * A file box's path chip, on the rows this component displays: where it is and what a
   * click copies. Measured there rather than on the frame's own rows, because a group
   * and a turn's rail put their cells in front of them.
   */
  __pathCopy?: { row: number; x: number; end: number; text: string };
  /** While the chip reads `copied`, after a click. */
  __pathCopyFlashUntil?: number;
  /**
   * The work hung under this call last frame (launched-work.ts): the row it
   * starts at in this component's output, and each record's rows.
   */
  __notices?: { from: number; height: number; spans: Array<{ from: number; to: number; key: string }> };
  /** The split diff last built for this box, and what it was built from. */
  __splitCache?: {
    /** Two panes, or the unified diff at a cut context. */
    panes: boolean;
    diff: string;
    width: number;
    maxLines: number | undefined;
    filePath: string | undefined;
    theme: ThemeLike;
    call: string[];
    value: { raw: string[]; bgRows: ReadonlySet<number> } | undefined;
  };
  /** Row indices of a call list's fold labels in the last framed body. */
  __nestedToggles?: NestedToggle[];
  /** Rows of a call list's body whose fill belongs to the content (a nested diff). */
  __callListFills?: ReadonlySet<number>;
  /** A framed call list's fold rows, in its own output rows; unset for every other box. */
  __nestedFolds?: NestedFoldSpan[];
  /** The last composed call list, and what it was composed from. */
  __nestedComposed?: {
    args: unknown;
    details: unknown;
    host: unknown;
    content: unknown;
    isError: boolean;
    script: boolean;
    output: boolean;
    icons: boolean;
    revision: number;
    width: number | undefined;
    hovered: string | undefined;
    theme: ThemeLike;
    value: ComposedNestedBody;
  };
  /** The framed list built on the last composed body. */
  __nestedList?: {
    composed: ComposedNestedBody;
    w: number;
    revision: number;
    value: { title: string; lines: string[]; toggles: NestedToggle[]; fills: ReadonlySet<number> };
  };
}

export interface ToolFrameOptions {
  /** Prepend a Nerd Font icon (tool kind or target file type) to the call row. */
  icons?: boolean;
  /** Per-tool-name border color for successful executions (theme fg color names). */
  toolColors?: Record<string, string>;
  /**
   * Collapse each assistant segment's tool calls into one summary line
   * (`▸ 4 calls · bash×3 read×1`), expanding to one row per call, then to the
   * full box. Click a line to step down a level; `ctrl+o` still expands all.
   */
  groupTools?: boolean;
  /**
   * Start each new group open (`▾` header, one row per call) instead of folded
   * to its summary line; a click on the header or `ctrl+o` still folds it.
   */
  groupOpen?: boolean;
  /** Tools that never fold into a group (default edit/write: the diff is the point). */
  alwaysShowTools?: string[];
  /**
   * Track background jobs a call started (pi-processes): the row shows the
   * job's live state instead of the call's.
   */
  backgroundJobs?: boolean;
  /** Skip drawing a job's notification messages when its row shows the same. */
  hideJobNotifications?: boolean;
  /** Render the edit diff as two panes (old | new) when the box is wide enough. */
  splitDiff?: boolean;
  /** Box width below which the split falls back to pi's unified diff (default 72). */
  splitDiffMinWidth?: number;
  /** Diff rows shown while the box is collapsed (default 20; `0` shows none). */
  diffLines?: number;
  /** Unchanged lines kept on each side of a change, at most pi's four (default 4). */
  diffContext?: number;
  /** Theme color for thinking rows and the expanded thinking box (default `warning`). */
  thinkingColor?: string;
  /** Syntax-highlight bash commands on group rows. */
  highlightBash?: boolean;
  /** Rows a group's call may take: 2 lets one that does not fit go on to a second. */
  toolRowLines?: number;
  /**
   * Rows of a nested call's own output a call list keeps under its row, the way
   * a bash box keeps this many of its own (default 1).
   */
  bashResultLines?: number;
}

interface ResolvedToolFrameOptions {
  icons: boolean;
  toolColors: Record<string, string>;
  groupTools: boolean;
  groupOpen: boolean;
  alwaysShow: Set<string>;
  splitDiff: boolean;
  splitDiffMinWidth: number;
  diffLines: number;
  diffContext: number;
  thinkingColor: string;
  highlightBash: boolean;
  toolRowLines: number;
  bashResultLines: number;
}

const toolOptions = liveSlot<ResolvedToolFrameOptions>("tool-frame-options", {
  icons: false,
  toolColors: {},
  groupTools: true,
  groupOpen: false,
  alwaysShow: new Set(["edit", "write"]),
  splitDiff: true,
  splitDiffMinWidth: 72,
  diffLines: 20,
  diffContext: PI_DIFF_CONTEXT,
  thinkingColor: "warning",
  highlightBash: true,
  toolRowLines: 1,
  bashResultLines: DEFAULT_BASH_RESULT_LINES,
});

export const forkFramesEnabled = liveSlot("fork-frames-enabled", true);
const grouping = () => forkFramesEnabled.get() && tidyEnabled.get() && toolOptions.get().groupTools;

/**
 * A file box's path chip, in its lit states: lit under the pointer, a tick for a moment
 * after a click. The rows are only copied when a state shows, so the frame cache still
 * holds what the box looks like at rest and an idle box costs one comparison.
 */
function withCopyChip(box: ToolBoxInternals, rows: string[], theme: ThemeLike): string[] {
  const copy = box.__pathCopy;
  const until = box.__pathCopyFlashUntil;
  const copied = until !== undefined && Date.now() < until;
  const hot = copy !== undefined && isRowHovered(box, "title");
  if (!copy || rows.length === 0 || (!copied && !hot)) return rows;
  const labels = chipLabels(toolOptions.get().icons);
  return repaintChip(rows, { row: copy.row, index: 0, x: copy.x, end: copy.end }, theme, copied ? labels.copied : labels.copy, hot);
}

/**
 * Where the chip landed on the rows the component displays. They carry the rail or the
 * group's gutter in front, and a pointer reports columns on the same rows, so this is
 * the only place the two agree.
 */
function measurePathChip(box: ToolBoxInternals, rows: readonly string[]): void {
  const chip = box.__pathChip;
  box.__pathCopy = undefined;
  if (!chip) return;
  for (let row = 0; row < rows.length; row++) {
    const plain = visibleText(rows[row]!);
    const at = plain.indexOf(chip);
    if (at < 0) continue;
    const x = visibleWidth(plain.slice(0, at));
    box.__pathCopy = { row, x, end: x + visibleWidth(chip), text: box.__pathText ?? "" };
    return;
  }
}

/** One frame of a box: its chip measured, and painted for the pointer or a copy. */
function finishBox(box: ToolBoxInternals, rows: string[], theme: ThemeLike): string[] {
  measurePathChip(box, rows);
  return withCopyChip(box, rows, theme);
}

/** A call-list box drawn in a frame of its own: grouping off, or its tool in `alwaysShowTools`. */
const framedCallList = (tool: ToolBoxInternals) =>
  forkFramesEnabled.get() && tidyEnabled.get() && (!toolOptions.get().groupTools || toolOptions.get().alwaysShow.has(tool.toolName));

/** The text blocks of a result, joined: what the model was handed. */
function resultText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

/**
 * What this box's program did, when its result records nested calls and there
 * is something to list (see nested-calls.ts): the box then reads as a call
 * list, whatever the tool is called. Undefined keeps the tool's own body — an
 * ordinary tool, or a program still being written.
 */
function nestedRun(tool: ToolBoxInternals): NestedRun | undefined {
  const run = nestedRunOf(tool.result?.details, tool.toolCallId);
  return run && hasNestedBody(run, resultText(tool.result?.content)) ? run : undefined;
}

/**
 * The two private methods that say which of pi's containers holds a box's body.
 * A pi build without them (Pi-Bolt 1.3 keeps one `shell` field instead, #93)
 * leaves the box to pi: render falls back on its own when frameBox throws, and
 * the mouse has no such catch, so it has to ask first.
 */
export function toolBodyInternalsAvailable(tool: object = ToolExecutionComponent.prototype): boolean {
  const internals = tool as Partial<ToolBoxInternals>;
  return typeof internals.hasRendererDefinition === "function" && typeof internals.getRenderShell === "function";
}

/** The component pi routes a box's clicks through (its result MouseRegions live inside). */
function mouseTarget(tool: ToolBoxInternals): MouseTarget | undefined {
  if (!toolBodyInternalsAvailable(tool)) return undefined;
  if (!tool.hasRendererDefinition()) return tool.contentTextRegion;
  return tool.getRenderShell() === "self" ? tool.selfRenderContainer : tool.contentBox;
}

export function patchToolBoxFrames(options: ToolFrameOptions = {}): void {
  const {
    icons = false,
    toolColors = {},
    groupTools = true,
    groupOpen = false,
    alwaysShowTools = ["edit", "write"],
    backgroundJobs = true,
    hideJobNotifications = true,
    splitDiff = true,
    splitDiffMinWidth = 72,
    diffLines = 20,
    diffContext = PI_DIFF_CONTEXT,
    thinkingColor = "warning",
    highlightBash = true,
    toolRowLines = 1,
    bashResultLines = DEFAULT_BASH_RESULT_LINES,
  } = options;
  toolOptions.set({
    icons,
    toolColors,
    groupTools,
    groupOpen,
    alwaysShow: new Set(alwaysShowTools),
    splitDiff,
    splitDiffMinWidth,
    diffLines,
    diffContext,
    thinkingColor,
    highlightBash,
    toolRowLines,
    bashResultLines,
  });
  setWorkOptions({ jobs: backgroundJobs, hide: hideJobNotifications });
  // Outermost on a custom message: a report its call already drew is not drawn twice.
  installReportHiding();
  // Value, not a closure: the patch runs again on `/reload`, which is what
  // pushes a changed `groupOpen` down to the grouping state machine.
  setGroupOpenDefault(groupOpen);

  const proto = ToolExecutionComponent.prototype as unknown as ToolBoxInternals & {
    render(width: number): string[];
    __toolboxFramed?: boolean;
  };
  if (proto.__toolboxFramed) return;
  proto.__toolboxFramed = true;

  const originalRender = proto.render;
  const anyProto = proto as unknown as Record<string, any>;
  const originalHandleMouse = anyProto.handleMouse;
  const originalSetExpanded = anyProto.setExpanded;

  setGroupingActive(grouping);
  setIconsEnabled(() => toolOptions.get().icons);
  setThinkingColor(() => toolOptions.get().thinkingColor);
  // The colour a box of this tool wears when it succeeded (see the border below).
  setToolColors((name) => toolOptions.get().toolColors[name] || "accent");
  installGroupBoundaries();
  installHoverTracking();

  // >0 while pi's own mouse handling runs: its box click reaches setExpanded
  // from in here, ctrl+o's expand/collapse-all from anywhere else.
  let pointerDepth = 0;
  const asPointer = <T>(fn: () => T): T => {
    pointerDepth++;
    try {
      return fn();
    } finally {
      pointerDepth--;
    }
  };

  /**
   * A click on a file box's path chip copies the path, and the pointer over it gets the
   * hand instead of the box's expand switch. The chip's row and columns were measured on
   * these rows, so the event needs no translation — which is what makes it work under a
   * group's header row and on a turn's rail, where a click belongs to someone else.
   */
  function pathChipMouse(this: ToolBoxInternals, event: any): unknown {
    const copy = this.__pathCopy;
    if (!copy || typeof event?.x !== "number" || typeof event?.y !== "number") return undefined;
    const over = event.y === copy.row && event.x >= copy.x && event.x < copy.end;
    if (event.type === "move") {
      // Only a row of ours is given back: a move over the box's body may belong to a job
      // row inside it, and this runs before the group has had its say.
      if (!over && !isRowHovered(this, "title")) return undefined;
      if (claimHover(this, over ? "title" : null)) requestHoverRender();
      return over ? { handled: true } : undefined;
    }
    if (!over || event.type !== "click" || (event.button !== "left" && event.button !== 0)) return undefined;
    const until = Date.now() + COPIED_MS;
    this.__pathCopyFlashUntil = until;
    void copyText(copy.text).catch(() => {
      if (this.__pathCopyFlashUntil === until) this.__pathCopyFlashUntil = undefined;
    });
    setTimeout(() => {
      if (this.__pathCopyFlashUntil !== until) return;
      this.__pathCopyFlashUntil = undefined;
      requestHoverRender();
    }, COPIED_MS).unref?.();
    return { handled: true, render: true };
  }

  /**
   * A click on the framed box, translated into the source component's own
   * coordinates. pi's handler would measure the *unframed* layout (and, for
   * `renderShell: "self"` tools, read a height only its own render records),
   * so clicks landed on the wrong row or — for edit and MCP boxes — nowhere.
   */
  function boxMouse(this: ToolBoxInternals, event: any, dx = 0, dy = 0): unknown {
    // A framed call list is tidy's own rows, not the tool's layout: its fold
    // rows open their section, and every other cell is the box's expand switch.
    const folds = this.__nestedFolds;
    if (folds) {
      const fold = nestedFoldAt(folds, event?.y - dy);
      if (fold) return routeNestedFold(this, event, fold.section);
      const click = event?.type === "click" && (event.button === "left" || event.button === 0);
      if (!click) return undefined;
      asPointer(() => this.setExpanded(!this.expanded));
      return { handled: true };
    }
    const geometry = this.__frameGeometry;
    const target = mouseTarget(this);
    if (!geometry || typeof target?.handleMouse !== "function") {
      return asPointer(() => originalHandleMouse?.call(this, event));
    }
    const y = event.y - dy - geometry.top;
    if (y >= 0 && y < geometry.height) {
      // Column 0 of the source sits right of the left border — unless the frame
      // was dropped, in which case the body starts where the row does.
      const x = event.x - dx - (geometry.bordered === false ? 0 : 1);
      const handled = asPointer(() =>
        target.handleMouse!({ ...event, x, y, width: geometry.width, height: geometry.height }),
      );
      if (handled !== undefined) return handled;
    }
    // Nothing under the pointer took it. The rows we draw are not always rows
    // pi's own layout knows about: a split diff is painted here, so pi's
    // sub-components keep the height they had before the preview arrived (a
    // streamed frame leaves them at two or three rows), and an unframed body is
    // shifted by the gutter. Every cell of the box is the expand switch, so a
    // click that found no owner toggles it here instead of doing nothing.
    const click = event?.type === "click" && (event.button === "left" || event.button === 0);
    if (!click) return undefined;
    asPointer(() => this.setExpanded(!this.expanded));
    return { handled: true };
  }

  anyProto.handleMouse = function (this: ToolBoxInternals, event: any) {
    if (!forkFramesEnabled.get() || !tidyEnabled.get()) return originalHandleMouse?.call(this, event);
    if (hideTurnTool(this.toolCallId)) return undefined;
    // The work hung under the call: a click opens or shuts the row it lands on,
    // and never reaches the box above them. The pointer lights the row's first line.
    const hung = this.__notices;
    if (hung && typeof event?.y === "number" && event.y >= hung.from && event.y < hung.from + hung.height) {
      const y = event.y - hung.from;
      const span = hung.spans.find((each) => y >= each.from && y <= each.to);
      if (event.type === "move") {
        if (claimHover(this, span && y === span.from ? `job:${span.key}` : null)) this.ui?.requestRender?.();
        return undefined;
      }
      if (event.type !== "click" || (event.button !== "left" && event.button !== 0)) return undefined;
      // What an opened row shows is text to select, not a switch.
      if (!span || y !== span.from) return undefined;
      toggleWork(span.key);
      return { handled: true, render: true };
    }
    // Before the rail is discounted and before a group gets its say: the chip is the one
    // cell range of the box that copies instead of opening, wherever the row came from.
    const chip = pathChipMouse.call(this, event);
    if (chip !== undefined) return chip;
    // Everything below measures from where the call starts, which is past the rail.
    if (railTurnTool(this.toolCallId) && typeof event?.x === "number") {
      const cells = this.__railCells ?? TURN_RAIL_CELLS;
      event = { ...event, x: Math.max(0, event.x - cells), width: event.width - cells };
    }
    if (grouping()) {
      const routed = routeGroupedMouse(this, event, {
        pinned: toolOptions.get().alwaysShow.has(this.toolName),
        asPointer,
        boxMouse: (shifted, dx, dy) => boxMouse.call(this, shifted, dx, dy),
      });
      if (routed !== NOT_GROUPED) return routed;
    }
    return boxMouse.call(this, event);
  };

  // ctrl+o 与 pi 自己的展开都走 setExpanded:先改层级,再让 pi 记自己的状态
  anyProto.setExpanded = function (this: ToolBoxInternals, expanded: boolean) {
    if (forkFramesEnabled.get() && tidyEnabled.get() && pointerDepth === 0 && (this.__tidyTurnRendered || expanded)) {
      expandTurnForTool(this.toolCallId, expanded);
    }
    if (grouping()) {
      if (!expanded && pointerDepth === 0 && !toolOptions.get().alwaysShow.has(this.toolName)) {
        closeWork(workFor(this.toolCallId).map((work) => work.key));
      }
      noteSetExpanded(this, expanded, pointerDepth > 0);
    }
    // A framed call list draws its rows whatever pi's flag says, so what
    // expanding opens there is the program and the output: ctrl+o shows
    // everything, and a click on the box does the same for that one box. Its
    // fold rows still open one section at a time.
    if (framedCallList(this) && nestedRun(this)) {
      const sections = nestedSections(this);
      sections.script = expanded;
      sections.output = expanded;
    }
    return originalSetExpanded.call(this, expanded);
  };

  /**
 * Tools whose body is a diff worth splitting. pi's write box previews the new
 * file as highlighted source, not a diff, so it is not one of them.
 */
const SPLIT_DIFF_TOOLS = new Set(["edit"]);

/**
 * The files a result reports, in the shape pi uses for a mutation.
 *
 * A tool that wraps `edit` can take something other than `{ path }` — aft's
 * hashline mode takes `{ patch }` and names the files it touched in its result
 * instead — so a box cannot assume the call arguments carry one.
 */
function resultFiles(details: unknown): Array<{ path?: unknown; sourcePath?: unknown }> {
  const files = (details as { files?: unknown } | undefined)?.files;
  return Array.isArray(files) ? files.filter((file) => file && typeof file === "object") : [];
}

/**
 * The file a box is about: the call's own `path`, or the one its result reports.
 *
 * Reading the result is what makes the path chip, the file-type icon and the
 * shortened title work for a tool that supplies its own renderers: those skip
 * pi's edit renderer, and with it `args.path` and the `preview` it keeps state on.
 * A result names files relative to the working directory (`aft` reports the
 * patch's own path), so those are resolved here: the box shows an absolute path
 * everywhere else, and a relative one would neither line up with it nor be worth
 * copying.
 */
function targetPath(tool: { args?: unknown; result?: { details?: unknown }; cwd?: string }, toolName: string): string | undefined {
  if (!PATH_ARG_TOOLS.has(toolName)) return undefined;
  const path = (tool.args as { path?: unknown } | undefined)?.path;
  if (typeof path === "string" && path) return path;
  for (const file of resultFiles(tool.result?.details)) {
    for (const candidate of [file.path, file.sourcePath]) {
      if (typeof candidate !== "string" || !candidate) continue;
      return isAbsolute(candidate) ? candidate : resolve(tool.cwd ?? process.cwd(), candidate);
    }
  }
  return undefined;
}

/**
 * The unified diff an edit box can draw.
 *
 * pi's edit renderer serialises it onto its call component (`preview.diff`),
 * which is the only source while the edit is still streaming. Once the result
 * is in, `details.diff` carries the same string — and it is the only one a tool
 * with renderers of its own leaves behind. Undefined means "keep what pi drew":
 * a preview error, or nothing to draw yet.
 */
function editDiff(tool: { callRendererComponent?: { preview?: unknown }; result?: { details?: unknown } }): string | undefined {
  const preview = tool.callRendererComponent?.preview as { diff?: unknown; error?: unknown } | undefined;
  if (preview) {
    if ("error" in preview) return undefined;
    if (typeof preview.diff === "string" && preview.diff) return preview.diff;
  }
  const diff = (tool.result?.details as { diff?: unknown } | undefined)?.diff;
  return typeof diff === "string" && diff ? diff : undefined;
}

/**
 * pi's unified diff renderer, where this pi exports it. Read off the module rather
 * than imported by name: a pi without it keeps its own rows instead of failing to
 * load the extension.
 */
const piRenderDiff = (codingAgent as unknown as { renderDiff?: (diff: string, options?: { filePath?: string }) => string }).renderDiff;

/**
 * The unified diff, drawn by pi's own renderer from the trimmed text, one cell in
 * from the box's sides as the panes are. Null when this pi has no renderer to lend.
 */
function unifiedDiff(diff: string, width: number, filePath: string | undefined): { lines: readonly string[]; bgRows: number[] } | null {
  if (typeof piRenderDiff !== "function") return null;
  const text = piRenderDiff(diff, filePath ? { filePath } : {});
  return { lines: new Text(text, 1, 0).render(width), bgRows: [] };
}

/**
 * Rebuild an edit box's rows: as two panes, or as pi's unified diff, both with
 * `diffContext` lines around each change.
 *
 * pi's edit renderer keeps the unified diff string on its call component
 * (`preview.diff`) and renders it with `renderDiff`; the coloured lines are not
 * reversible, so both are built from that string instead. Undefined means
 * "keep what pi drew": no preview yet (streaming), a preview error, no renderer
 * to lend, or a diff that cannot be laid out.
 */
function splitEditBody(
  tool: ToolBoxInternals,
  innerWidth: number,
  callWidth: number,
  theme: ThemeLike,
): { raw: string[]; bgRows: ReadonlySet<number> } | undefined {
  const { splitDiff, splitDiffMinWidth, diffLines, diffContext } = toolOptions.get();
  if (!SPLIT_DIFF_TOOLS.has(tool.toolName)) return undefined;
  const panes = splitDiff && innerWidth >= splitDiffMinWidth;
  // The unified diff is pi's renderer on the trimmed text, laid out as the panes are, so
  // its title and columns stay put whatever `diffContext` says. A pi that does not lend
  // its renderer keeps its own rows, at its own context.
  if (!panes && typeof piRenderDiff !== "function") return undefined;
  const component = tool.callRendererComponent;
  const preview = component?.preview;
  if (preview && "error" in preview) return undefined;
  const full = editDiff(tool);
  if (!full) return undefined;
  const diff = trimDiffContext(full, diffContext);
  const filePath = targetPath(tool, tool.toolName);
  // Collapsed, the body is a window on the diff; `ctrl+o` draws all of it.
  const maxLines = tool.expanded ? undefined : diffLines;
  // Row 0 is the call row (`edit ~/x.ts`), which keeps pi's rendering so the
  // icon prefix and path shortening still apply; the body starts with its own
  // summary row (`↳ diff +1 -1 [...]`). pi's edit renderer keeps the row as the
  // first child of a container; a renderer that hands back one component (aft's
  // hashline `edit`) has no children, and its own first row is the call row.
  const child = component?.children?.[0];
  const call = child ? child.render(callWidth) : (component?.render?.(callWidth) ?? []).slice(0, 1);
  // pi renders the whole transcript every frame — every wheel tick, every
  // streamed token — so each edit box in the history comes through here each
  // time. Rebuilding (and re-highlighting) its panes is what made scrolling a
  // long session crawl; the panes only change with these inputs. getTheme()
  // returns the actual instance, which pi replaces on theme switches/reloads.
  // Compare it directly: different themes may share the same added-text colour.
  // Unlike a cache over rendered rows, which compares coloured
  // body rows, this cache starts from an uncoloured diff, so it must track the theme.
  const cache = tool.__splitCache;
  if (
    cache &&
    cache.panes === panes &&
    cache.diff === diff &&
    cache.width === innerWidth &&
    cache.maxLines === maxLines &&
    cache.filePath === filePath &&
    cache.theme === theme &&
    sameLines(cache.call, call)
  ) {
    return cache.value;
  }
  const body = panes ? renderSplitDiff({ diff, width: innerWidth, theme, filePath, maxLines }) : unifiedDiff(diff, innerWidth, filePath);
  const offset = call.length;
  const value = body
    ? { raw: [...call, ...body.lines], bgRows: new Set(body.bgRows.map((row) => row + offset)) }
    : undefined;
  tool.__splitCache = { panes, diff, width: innerWidth, maxLines, filePath, theme, call, value };
  return value;
}

/**
 * `composeNestedBody`, kept per box. Every framed call list in the history is
 * composed on every frame, and every grouped one once it is open (all of them
 * after ctrl+o); a nested diff re-highlights each changed line when rebuilt.
 */
function composedNested(tool: ToolBoxInternals, run: NestedRun, theme: ThemeLike, options: NestedBodyOptions): ComposedNestedBody {
  const state = nestedSections(tool);
  const details = tool.result?.details;
  const content = tool.result?.content;
  const isError = tool.result?.isError === true;
  const host = hostRecord(tool.toolCallId);
  const revision = optionsRevision();
  const cache = tool.__nestedComposed;
  if (
    cache &&
    cache.args === tool.args &&
    cache.details === details &&
    cache.host === host &&
    cache.content === content &&
    cache.isError === isError &&
    cache.script === state.script &&
    cache.output === state.output &&
    cache.icons === options.icons &&
    cache.revision === revision &&
    cache.width === options.width &&
    cache.hovered === options.hovered &&
    cache.theme === theme
  ) {
    return cache.value;
  }
  const { bashResultLines, diffLines, diffContext, splitDiff, splitDiffMinWidth } = toolOptions.get();
  const failure = (details as { error?: unknown } | undefined)?.error;
  const value = composeNestedBody({
    args: tool.args,
    run,
    output: resultText(content),
    ...(typeof failure === "string" && failure ? { failure } : {}),
    isError,
    diffLines,
    diffContext,
    splitDiff,
    splitDiffMinWidth,
    outputLines: bashResultLines,
    state,
    theme,
    options,
  });
  tool.__nestedComposed = {
    args: tool.args,
    details,
    host,
    content,
    isError,
    script: state.script,
    output: state.output,
    icons: options.icons,
    revision,
    width: options.width,
    hovered: options.hovered,
    theme,
    value,
  };
  return value;
}

/**
 * A framed call list: the row a group would show for the call
 * (`✓ codemode bash×2 read×1 · 0.1s`) in place of the tool's title, then its
 * rows, with the program and the output folded to one row each. The row is
 * handed back apart from the body: every other framed tool puts its title in
 * the top border, and this one had no title of its own to put there.
 */
function composeFramedCallList(
  tool: ToolBoxInternals,
  run: NestedRun,
  w: number,
  theme: ThemeLike,
  icons: boolean,
): { title: string; lines: string[]; toggles: NestedToggle[]; fills: ReadonlySet<number> } | undefined {
  // The rules and the title stop a cell short of the right border, as a box's
  // body keeps a cell of padding on the left.
  const composed = composedNested(tool, run, theme, { icons, width: w - 3, hovered: nestedFoldHover(tool) });
  if (composed.lines.length === 0) return undefined;
  // The title reads the result, which the body was drawn from: a new result is
  // a new body, and so a new composition.
  const revision = optionsRevision();
  const cache = tool.__nestedList;
  if (cache && cache.composed === composed && cache.w === w && cache.revision === revision) return cache.value;
  // The row goes into the top border, so it has to pay for the border's own
  // `╭─ ` and ` ─╮` cells before the body does: laid out at the full width it
  // would be clipped there, and the clip takes the duration first.
  const title = formatToolLine(tool, theme, { icons, width: Math.max(1, w - 6) });
  const value = { title, lines: composed.lines, toggles: composed.toggles, fills: new Set(composed.fills) };
  tool.__nestedList = { composed, w, revision, value };
  return value;
}

/** The rounded box at width `w` (what pi would draw, reframed). */
  function frameBox(this: ToolBoxInternals, w: number, theme: ThemeLike, unframed = false): string[] {
    const { icons, toolColors } = toolOptions.get();
    const source = !this.hasRendererDefinition()
      ? this.contentText
      : this.getRenderShell() === "self"
        ? this.selfRenderContainer
        : this.contentBox;
    // The icon cells come off the call row's render width so nothing
    // truncates. Layout: ` <kind> <file> /tmp/x.ts` — the kind icon leads
    // (replacing the tool-name word, which is removed as redundant), the
    // file-type icon sits directly in front of the path (the same role
    // `$` plays for bash). When the path can't be located in the rendered
    // row, the file icon falls back into the prefix.
    let kindPrefix = "";
    let fileGlyph = "";
    let filePath = "";
    const pathArg = targetPath(this, this.toolName);
    // Read whether the icons are on or not: the path is also what the border's chip
    // copies, and that is not an icon.
    if (typeof pathArg === "string" && pathArg) filePath = pathArg;
    if (icons) {
      kindPrefix = ` ${toolKindIcon(this.toolName)} `;
      if (filePath) fileGlyph = fileIcon(filePath);
    }
    const iconCells = (kindPrefix ? visibleWidth(kindPrefix) : 0) + (fileGlyph ? visibleWidth(fileGlyph) + 1 : 0);
    const sourceWidth = w - 2 - iconCells;
    // A command's own lines hang on its first word: after `$ ` in a box of its own.
    // A group row carries the command at a column of its own and writes that one
    // before asking for the body (see renderGroupedTool), so only this path resets.
    if (!unframed && this.rendererState) this.rendererState.tidyCommandIndent = CALL_PROMPT_CELLS;
    const split = splitEditBody(this, w - 2, sourceWidth, theme);
    // Inside a group a program's body is a call list: the script and the output
    // fold to one row each (they open on click, see tool-group-view.ts), and
    // every row sits one rail deeper than the call it belongs to. In a frame of
    // its own it is the same list, under the row a group would show for it.
    const run = nestedRun(this);
    const collapse = run !== undefined && unframed;
    const listed = run !== undefined && !unframed ? composeFramedCallList(this, run, w, theme, icons) : undefined;
    const railCells = collapse ? 2 : 0;
    const nestedRows: NestedToggle[] = [];
    let raw: string[];
    let listFills: ReadonlySet<number> | undefined;
    if (collapse) {
      const composed = composedNested(this, run, theme, { icons, width: sourceWidth - railCells, hovered: nestedFoldHover(this) });
      const rail = `${theme.fg("borderMuted", "│")} `;
      raw = composed.lines.map((line) => rail + line);
      nestedRows.push(...composed.toggles);
      listFills = new Set(composed.fills);
    } else if (listed) {
      raw = listed.lines;
      listFills = listed.fills;
    } else {
      raw = split ? split.raw : source.render(sourceWidth);
    }
    this.__nestedToggles = nestedRows;
    this.__callListFills = listFills;
    // The framed list's fold rows, as rows of this box's output: the top border
    // is row 0 and the body starts under it, so every row is one deeper.
    this.__nestedFolds = listed?.toggles.map((toggle) => ({ row: toggle.row + 1, section: toggle.section }));
    // An open fold row reads the same hovered or not; only the band tells.
    const hovered = listed ? (nestedFoldHover(this) ?? "") : "";

    // The whole returned array is cached, not just the framed body.
    // pi-powerline-footer's compositor re-renders the entire root on every
    // mouse packet while scrolling, so an unchanged box must cost a key
    // check and nothing more — no re-framing its lines.
    //
    // Border color tracks tool state, then per-tool identity: pending is
    // grey and error is red no matter what; a successful box takes its
    // tool's configured color, falling back to the theme accent.
    const color = this.isPartial ? "borderMuted" : this.result?.isError ? "error" : toolColors[this.toolName] || "accent";
    // Image boxes skip the cache entirely: the line key says nothing about
    // an image component being swapped in (kitty PNG conversion finishes
    // asynchronously and rebuilds them), so a hit would freeze the box on
    // its pre-conversion frame.
    const cacheable = this.imageComponents.length === 0;
    const revision = optionsRevision();
    const cache = this.__frameCache;
    if (
      cacheable &&
      cache &&
      cache.width === w &&
      cache.color === color &&
      cache.expanded === this.expanded &&
      cache.revision === revision &&
      cache.unframed === unframed &&
      cache.hovered === hovered &&
      sameLines(cache.raw, raw)
    ) {
      this.__frameGeometry = cache.geometry;
      return cache.out;
    }

    // pi's default shell pads content by one cell on every side; the frame
    // supplies the vertical part, so only the blank padding rows are dropped.
    // `Text` hands back its own cached array — never write into `raw`.
    const edges = blankEdges(raw);
    let content = edges.start === 0 && edges.end === raw.length ? raw : raw.slice(edges.start, edges.end);
    // The kind icon prefixes the call row that pi drew first. A composed call
    // list has no call row: its first row is the script's fold label, which the
    // row above already introduces, and prefixing it pushed that row off the
    // body's rail (issue #31 review).
    if (icons && content.length > 0 && !collapse && !listed) {
      let first = content[0];
      // The kind icon already names the tool — drop the redundant word.
      if (PATH_ARG_TOOLS.has(this.toolName)) {
        const stripped = removeLeadingWord(first, this.toolName);
        if (stripped !== first) first = stripped.replace(/^ +/, "");
      }
      let row = kindPrefix + first;
      if (fileGlyph) {
        // renderToolPath shortens $HOME to `~` in the display text — try
        // the raw path first, then its shortened form.
        const home = homedir();
        const candidates = filePath.startsWith(home) ? [filePath, `~${filePath.slice(home.length)}`] : [filePath];
        let at = -1;
        for (const candidate of candidates) {
          const idx = visibleIndexOf(row, candidate);
          if (idx >= 0) {
            at = outsideHyperlink(row, idx);
            break;
          }
        }
        row = at >= 0 ? row.slice(0, at) + fileGlyph + " " + row.slice(at) : kindPrefix + fileGlyph + " " + first;
      }
      content = [row, ...content.slice(1)];
    }
    // Unframed means the call row is already the row above it: the body is the
    // output, not the command again. The blank row that separated them goes too.
    // A composed call list has no call row of its own, and its first
    // row is the script's fold label, which is the body's to keep.
    if (unframed && content.length > 0 && !collapse) {
      content = content.slice(1);
      const rest = blankEdges(content);
      content = rest.start === 0 && rest.end === content.length ? content : content.slice(rest.start, rest.end);
    }
    // A file tool's call row is a title (`󰛦 󰈔 path`), not body: the frame's top
    // border is where a title belongs. So is a framed call list's summary
    // row, which a group draws above the box — the same row, one line up. Only
    // framed boxes have a border; inside a group the row above already carries
    // the call.
    const pathTitle = !unframed && !collapse && !listed && PATH_ARG_TOOLS.has(this.toolName) && content.length > 1
      ? trimTrailingSpaces(stripBackgroundFills(content[0])).trim()
      : "";
    let titleShift = 0;
    if (pathTitle) {
      // The write preview puts a blank row between its title and the text;
      // the border already separates them, so the body never starts with one.
      let lead = 1;
      while (lead < content.length && !visibleText(content[lead]).trim()) lead++;
      content = content.slice(lead);
      titleShift = lead;
    }
    const title = pathTitle || (listed?.title.trim() ?? "");
    // The fold row under the pointer wears the hover band, inside the frame.
    let banded: ReadonlySet<number> | undefined;
    const bandRow = hovered ? listed?.toggles.find((toggle) => toggle.section === hovered)?.row : undefined;
    if (bandRow !== undefined && bandRow < content.length) {
      content = content.slice();
      content[bandRow] = hoverBand(content[bandRow]!, w - 2, theme);
      banded = new Set([bandRow]);
    }
    const drawn: string[] = [];
    this.__pathChip = undefined;
    if (content.length > 0) {
      // Split-diff rows carry their own tint, as does a hovered fold row;
      // everything else stays transparent.
      const splitBg = split && edges.start > 0
        ? new Set([...split.bgRows].map((row) => row - edges.start).filter((row) => row >= 0))
        : split?.bgRows;
      // A call list's own tinted rows (a nested diff) are indexed in the body it
      // drew; the same trimming that moved everything else moved them.
      const listBg = this.__callListFills && edges.start > 0
        ? new Set([...this.__callListFills].map((row) => row - edges.start).filter((row) => row >= 0))
        : this.__callListFills;
      const contentBg = splitBg && listBg ? new Set([...splitBg, ...listBg]) : (splitBg ?? listBg);
      const bgRows = banded ?? (contentBg && titleShift
        ? new Set([...contentBg].map((row) => row - titleShift).filter((row) => row >= 0))
        : contentBg);
      const framed = drawFrame(content, w, theme, color, bgRows);
      // A border that names a file carries a chip: the path is the one thing a reader
      // wants out of a write or edit box, and dragging its border for it is not obvious.
      const chipText = pathTitle && filePath && canCopyText() ? chipLabels(icons).copy : "";
      const paintedChip = chipText ? chipWord(theme, chipText, false) : "";
      const label = chipText
        ? `${clipToWidth(title, Math.max(1, w - 6 - visibleWidth(chipText) - 1), "…")} ${paintedChip}`
        : clipToWidth(title, Math.max(1, w - 6), "…");
      if (title) framed[0] = labeledTopBorder(w, theme, color, label);
      // The chip is measured on the rows this component displays, not on this frame:
      // a group's header row and a turn's rail sit in front of it.
      this.__pathChip = chipText && visibleText(framed[0]!).includes(chipText) ? chipText : undefined;
      this.__pathText = chipText ? shortenPath(filePath) : undefined;
      // Unframed: the row above already carries the frame of reference (the
      // group rail), so only the body is drawn — borders dropped, cells kept.
      if (unframed) {
        // Borders dropped, cells kept: the body is the content columns only.
        for (const line of framed.slice(1, -1)) drawn.push(sliceByColumn(line, 1, Math.max(1, w - 2)));
      } else {
        for (const line of framed) drawn.push(line);
      }
    }
    // No leading spacer: the box butts against whatever came before it. pi
    // puts one there for its own unframed shell, which we replaced with the
    // frame — inside a transcript it just reads as a stray blank row.
    const out: string[] = drawn;
    // Output: [spacer, top border, content…, bottom border] — content row 0
    // is source row `edges.start`. Unframed drops the spacer and both borders,
    // so the body starts on the first line.
    const geometry: FrameGeometry = unframed
      ? { top: -(edges.start + 1), height: raw.length, width: sourceWidth - 2, bordered: false }
      : { top: 1 - edges.start - titleShift, height: raw.length, width: sourceWidth };
    this.__frameGeometry = content.length > 0 ? geometry : undefined;
    // Images stay outside the frame: their lines carry terminal graphics
    // payloads that padding/truncation would corrupt.
    for (let i = 0; i < this.imageComponents.length; i++) {
      const spacer = this.imageSpacers[i];
      if (spacer) for (const line of spacer.render(w)) out.push(line);
      const image = this.imageComponents[i];
      if (image) for (const line of image.render(w)) out.push(line);
    }

    if (out.length === 0) return [];
    if (cacheable) this.__frameCache = { width: w, color, expanded: this.expanded, revision, unframed, hovered, raw, out, geometry };
    return out;
  }

  proto.render = function (this: ToolBoxInternals, width: number): string[] {
    const theme = getTheme();
    if (!theme || !forkFramesEnabled.get() || !tidyEnabled.get()) {
      this.__frameGeometry = undefined;
      this.__pathChip = undefined;
      measurePathChip(this, []);
      return originalRender.call(this, width);
    }
    try {
      this.__tidyTurnRendered = true;
      this.__notices = undefined;
      if (this.hideComponent) {
        measurePathChip(this, []);
        return [];
      }
      // The work this call launched (launched-work.ts) hangs under it, and the
      // messages reporting on it draw nothing this frame: folded or not, this
      // call is on screen and owns them.
      noteRenderedResult(this);
      installReportHiding();
      const work = claimWork(this.toolCallId, this.ui);
      const withNotices = (rows: string[], w: number, pad: string, folded: boolean, rail?: string): string[] => {
        if (work.length === 0) return rows;
        tickFor(work);
        const drawn = workRows(work, theme, { width: w, pad, icons: toolOptions.get().icons, folded, tool: this.toolName, hovered: hoveredRow(this) });
        if (drawn.rows.length === 0) return rows;
        this.__notices = { from: rows.length, height: drawn.rows.length, spans: drawn.spans };
        return [...rows, ...(rail === undefined ? drawn.rows : railRows(drawn.rows, theme, rail))];
      };
      if (hideTurnTool(this.toolCallId)) {
        // A folded turn forgets which of its calls were open, the way folding a group
        // forgets the boxes inside it (see closeGroup): reopening either starts from the
        // plain rows it started with. Nothing of the box is on screen while its turn is
        // folded, so this is the frame that has to do it. The reset is made as a pointer
        // would, so it leaves the group's level and the turn's own fold alone.
        if (this.expanded) asPointer(() => this.setExpanded(false));
        // Carriers still register while the turn is folded. Its tools must
        // register too, especially the pinned boundaries that split groups.
        if (grouping()) planFor(this, toolOptions.get().alwaysShow.has(this.toolName));
        measurePathChip(this, []);
        return [];
      }
      const railed = railTurnTool(this.toolCallId);
      const w = Math.max(4, railed ? width - TURN_RAIL_CELLS : width);
      if (grouping()) {
        const { icons, alwaysShow, highlightBash, toolRowLines } = toolOptions.get();
        const grouped = renderGroupedTool(
          this,
          w,
          theme,
          { icons, pinned: alwaysShow.has(this.toolName), highlight: highlightBash, rowLines: toolRowLines },
          (boxWidth, unframed) => frameBox.call(this, boxWidth, theme, unframed),
        );
        if (grouped) {
          this.__railCells = TURN_RAIL_CELLS;
          const rows = finishBox(this, railed ? railRows(grouped, theme) : grouped, theme);
          // Under the call's row, on its arguments' column like everything else
          // hung under a row. A folded group shows no rows to line up with: its
          // failures sit just inside the gutter, under the summary line.
          const open = groupIsOpen(this);
          const pad = open ? " ".repeat(hangColumn(this, icons)) : "  ";
          return withNotices(rows, w, `${groupGutter(theme)}${pad}`, !open, railed ? "" : undefined);
        }
      }
      if (!railed) return withNotices(finishBox(this, frameBox.call(this, w, theme), theme), w, "  ", false);
      this.__railCells = TURN_RAIL_BOX_CELLS;
      const box = frameBox.call(this, Math.max(4, width - TURN_RAIL_BOX_CELLS), theme);
      // On the rail a box's corner sits in its neighbouring groups' rail column. With
      // grouping off nothing has registered, so there is nothing to meet.
      const { above, below } = pinnedJoints(this);
      const rows = finishBox(this, railRows(joinBoxCorners(box, above, below), theme, " "), theme);
      return withNotices(rows, Math.max(4, width - TURN_RAIL_BOX_CELLS), "  ", false, " ");
    } catch {
      this.__frameGeometry = undefined;
      measurePathChip(this, []);
      return originalRender.call(this, width);
    }
  };
}
