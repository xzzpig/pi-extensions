import { EventEmitter } from "node:events";
import { stripVTControlCharacters } from "node:util";
import {
  getMarkdownTheme,
  getSelectListTheme,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Editor,
  getKeybindings,
  matchesKey,
  type TuiMouseEvent,
  Markdown,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  renderAnchoredDiffEntries,
  type DiffTextEntry,
} from "@xzzpig/pi-components/diff";
import { structuredPatch } from "diff";

export function displayText(text: string) {
  return stripVTControlCharacters(text)
    .replace(/[^\S\n ]/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" ? c : "�"));
}

function changes(before: string, after: string) {
  const entries: DiffTextEntry[] = [];
  structuredPatch(
    "requirements.md",
    "requirements.md",
    before,
    after,
  ).hunks.forEach((h, hunkIndex) => {
    entries.push({
      kind: "hunk",
      hunkIndex,
      content: `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`,
    });
    for (const line of h.lines) {
      const sign = line[0];
      if (sign === "\\") {
        // Keep the marker on its own side without splitting a -/+ pair.
        const previous = entries.at(-1);
        if (previous?.kind === "line") previous.content += "\n" + line;
      } else
        entries.push({
          kind: "line",
          hunkIndex,
          lineKind: sign === "+" ? "add" : sign === "-" ? "remove" : "context",
          // Let the shared renderer escape non-ASCII whitespace instead of
          // collapsing it to an ordinary space before comparison.
          content: line
            .slice(1)
            .replace(/\\(?=u\{)|[\p{Cc}\p{Cf}]/gu, (c) =>
              c === "\\"
                ? "\\\\"
                : `\\u{${c.codePointAt(0)!.toString(16).toUpperCase()}}`,
            ),
        });
    }
  });
  return entries;
}

export function previewRows(
  body: string,
  original: string | undefined,
  width: number,
  theme: Theme,
) {
  if (original !== undefined)
    return renderAnchoredDiffEntries(changes(original, body), {
      width,
      splitMinWidth: 120,
      oldLabel: "修改前",
      newLabel: "修改后",
      theme,
    }).map((row) => row.text);
  const source = displayText(body);
  // Keep fenced examples intact. Ambiguous structures (tables, definitions,
  // HTML) are approval data even when the host parser would discard them.
  const rows: string[] = [];
  const markdown: string[] = [];
  function literal(lines: string[]) {
    for (const line of lines) {
      for (const row of wrapTextWithAnsi(line, width)) rows.push(row);
    }
  }
  function flush() {
    if (!markdown.length) return;
    const source = markdown.join("\n");
    let rendered: string[] | undefined;
    try {
      // Avoid exceeding the host renderer's argument limit for very large lists.
      if (source.length < 512 * 1024 && !/<!--|\]\s*[:(]|\|/.test(source)) {
        rendered = new Markdown(source, 0, 0, getMarkdownTheme()).render(width);
      }
    } catch {
      // A renderer failure must not prevent review of the approved source.
    }
    if (
      rendered?.length &&
      rendered.every((row) => visibleWidth(row) <= width)
    ) {
      for (const row of rendered) rows.push(row);
    } else literal(markdown);
    markdown.length = 0;
  }
  let comment = false;
  let fence: string | undefined;
  for (const line of source.split("\n")) {
    if (fence) {
      markdown.push(line);
      const closing = /^\s*(`{3,}|~{3,})\s*$/.exec(line)?.[1];
      if (closing?.startsWith(fence)) {
        flush();
        fence = undefined;
      }
      continue;
    }
    const opening =
      !comment && /^\s*(?:(?:[-+*]|\d+[.)])\s+)?(`{3,}|~{3,})/.exec(line);
    if (opening) {
      flush();
      fence = opening[1];
      markdown.push(line);
    } else if (comment || /<!--|\]\s*[:(]|\|/.test(line)) {
      flush();
      literal([line]);
      comment = (comment || line.includes("<!--")) && !line.includes("-->");
    } else markdown.push(line);
  }
  if (fence) literal(markdown);
  else flush();
  return rows;
}

export type Decision =
  | { kind: "approve" }
  | { kind: "cancel" }
  | { kind: "feedback"; text: string };
type Hit = { x: number; y: number; end: number; index: number };
export class RequirementsDialog {
  private top = 0;
  private last = 0;
  private page = 0;
  private selected = 0;
  private hits: Hit[] = [];
  private cache?: { width: number; rows: string[] };
  private armed?: number;
  private releaseFocusListener?: () => void;
  private editor?: Editor;
  private savedTop = 0;
  private active = false;
  private size = "";
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly title: string;
  private readonly body: string;
  private readonly original: string | undefined;
  private readonly done: (choice: Decision) => void;
  private readonly keys: Pick<ReturnType<typeof getKeybindings>, "matches">;

  constructor(
    tui: TUI,
    theme: Theme,
    title: string,
    body: string,
    original: string | undefined,
    done: (choice: Decision) => void,
    keys: RequirementsDialog["keys"] = getKeybindings(),
  ) {
    this.tui = tui;
    this.theme = theme;
    this.title = title;
    this.body = body;
    this.original = original;
    this.done = done;
    this.keys = keys;
  }
  get focused() {
    return this.active;
  }
  set focused(value: boolean) {
    this.releaseFocusListener?.();
    this.releaseFocusListener = undefined;
    if (value) {
      // Pi 1.5's alt screen consumes focus reports before TUI listeners.
      // Observe only parsed sequences, never raw chunks or pasted text.
      const terminal = this.tui.terminal;
      const buffer =
        "stdinBuffer" in terminal ? terminal.stdinBuffer : undefined;
      if (buffer instanceof EventEmitter) {
        const reset = (sequence: string) => {
          if (sequence === "\x1b[O" && this.armed !== undefined) {
            this.armed = undefined;
            this.tui.requestRender();
          }
        };
        buffer.prependListener("data", reset);
        this.releaseFocusListener = () => buffer.off("data", reset);
      }
    }
    this.active = value;
    this.armed = undefined;
    this.focusEditor();
  }
  private focusEditor() {
    if (this.editor) this.editor.focused = this.active && this.selected === -1;
  }
  invalidate() {
    this.cache = undefined;
    this.hits = [];
    this.armed = undefined;
    this.editor?.invalidate();
  }
  dispose() {
    this.focused = false;
    this.editor = undefined;
    this.hits = [];
  }
  private scroll(to: number) {
    this.armed = undefined;
    this.top = Math.max(0, Math.min(this.last, to));
  }
  private back() {
    this.editor = undefined;
    this.selected = 1;
    this.top = this.savedTop;
    this.hits = [];
    this.armed = undefined;
  }
  private execute(index: number) {
    this.armed = undefined;
    if (this.editor) {
      if (index === 0) return this.back();
      const text = this.editor.getExpandedText();
      if (text.trim()) this.done({ kind: "feedback", text });
      return;
    }
    if (index === 0) return this.done({ kind: "cancel" });
    if (index === 2) return this.done({ kind: "approve" });
    this.savedTop = this.top;
    this.hits = [];
    this.editor = new Editor(this.tui, {
      borderColor: (s) => this.theme.fg("dim", s),
      selectList: getSelectListTheme(),
    });
    this.selected = -1;
    this.focusEditor();
  }
  private editInput(input: string) {
    if (
      matchesKey(input, "enter") ||
      this.keys.matches(input, "tui.input.submit")
    )
      this.editor?.insertTextAtCursor("\n");
    else this.editor?.handleInput(input);
  }
  handleInput(input: string) {
    this.armed = undefined;
    const key = (id: Parameters<typeof matchesKey>[1]) => matchesKey(input, id);
    const match = (action: Parameters<typeof this.keys.matches>[1]) =>
      this.keys.matches(input, action);
    if (match("tui.select.cancel")) {
      if (this.editor) this.back();
      else return this.done({ kind: "cancel" });
    } else if (!this.hits.length || this.size !== this.terminalSize()) {
      // The terminal can deliver text and paste synchronously after Enter,
      // before the newly focused editor's first frame. Do not activate buttons.
      if (!this.editor || this.selected !== -1 || key("ctrl+enter")) return;
      this.editInput(input);
    } else if (this.editor && key("ctrl+enter")) this.execute(1);
    else if (
      key("tab") ||
      key("shift+tab") ||
      (this.selected !== -1 && (key("left") || key("right")))
    ) {
      const start = this.editor ? -1 : 0;
      this.selected =
        start +
        ((this.selected - start + (key("left") || key("shift+tab") ? 2 : 1)) %
          3);
      this.focusEditor();
    } else if (this.editor && this.selected === -1) {
      this.editInput(input);
    } else if (match("tui.select.confirm")) this.execute(this.selected);
    else if (match("tui.select.up")) this.scroll(this.top - 1);
    else if (match("tui.select.down")) this.scroll(this.top + 1);
    else if (match("tui.select.pageUp")) this.scroll(this.top - this.page);
    else if (match("tui.select.pageDown")) this.scroll(this.top + this.page);
    else if (key("home")) this.scroll(0);
    else if (key("end")) this.scroll(this.last);
    this.tui.requestRender();
  }
  private terminalSize() {
    const { columns, rows } = this.tui.terminal;
    return `${columns}:${rows}`;
  }
  handleMouse(event: TuiMouseEvent) {
    // Percent widths can round to the same value while the overlay moves.
    // No old target is valid between the resize and the next painted frame.
    if (this.size !== this.terminalSize()) {
      this.armed = undefined;
      this.hits = [];
      return { handled: true, render: true };
    }
    const hit = this.hits.find(
      (h) => event.y === h.y && event.x >= h.x && event.x < h.end,
    );
    if (event.type === "wheel") this.scroll(this.top + (event.wheelDelta ?? 0));
    else if (
      event.type === "drag" ||
      (event.type === "press" && hit?.index !== this.armed)
    )
      this.armed = undefined;
    // Pi synthesizes one click after a stationary press/release pair.
    else if (event.type === "click" && event.button === "left") {
      if (!hit) this.armed = undefined;
      else if (this.armed === hit.index) this.execute(hit.index);
      else {
        this.armed = this.selected = hit.index;
        this.focusEditor();
      }
    }
    return { handled: true, render: event.type !== "move" };
  }
  render(width: number) {
    const height = Math.max(1, this.tui.terminal.rows - 2);
    const inner = width - 4;
    const size = this.terminalSize();
    if (size !== this.size || this.cache?.width !== inner) {
      this.size = size;
      this.armed = undefined;
    }
    this.hits = [];
    const small = () => [truncateToWidth("请放大终端 · Esc 返回", width)];
    if (inner < 14 || height < 7) return small();
    const accent = (s: string) => this.theme.fg("accent", s);
    const frame = (s: string) => {
      const text = truncateToWidth(s, inner, "");
      return (
        accent("│ ") +
        text +
        " ".repeat(inner - visibleWidth(text)) +
        accent(" │")
      );
    };
    const border = "─".repeat(width - 2);
    const buttons = this.editor
      ? ["返回预览", "提交反馈"]
      : ["取消", "提供反馈", "确认写入"];
    const actions: string[] = [""];
    const hits: Hit[] = [];
    buttons.forEach((label, index) => {
      const text = `[ ${label} ]`;
      let x = visibleWidth(actions.at(-1)!);
      if (x && x + 2 + visibleWidth(text) > inner) {
        actions.push("");
        x = 0;
      }
      if (x) {
        actions[actions.length - 1] += "  ";
        x += 2;
      }
      hits.push({
        x: x + 2,
        end: x + 2 + visibleWidth(text),
        y: actions.length - 1,
        index,
      });
      actions[actions.length - 1] +=
        index === this.selected
          ? accent(this.theme.bold(text))
          : this.theme.fg("muted", text);
    });
    const header = wrapTextWithAnsi(this.title, inner);
    const edit = this.editor?.render(inner) ?? [];

    if (this.cache?.width !== inner)
      this.cache = {
        width: inner,
        rows: previewRows(this.body, this.original, inner, this.theme),
      };
    const { rows } = this.cache;
    // Reserve the same space before and after arming a button: the second
    // click should land in the same place, even at the end of a long file.
    const digits = String(rows.length).length;
    const splitPosition = 3 * digits + 2 > inner;
    const compact = inner < 3 * digits + 2 + 2 + 20;
    const splitRange = 2 * digits + 1 > inner;
    const statusHeight =
      1 + Number(compact) + Number(splitPosition) + Number(splitRange);
    this.page =
      height - header.length - actions.length - edit.length - 3 - statusHeight;
    if (this.page < 1) return small();
    this.last = Math.max(0, rows.length - this.page);
    this.top = Math.min(this.top, this.last);
    const end = Math.min(rows.length, this.top + this.page);
    const range = `${this.top + 1}–${end}`;
    const position = splitPosition
      ? [
          ...(splitRange ? [`${this.top + 1}–`, `${end}`] : [range]),
          `共 ${rows.length} 行`,
        ]
      : [`${range}/${rows.length}`];
    const hint =
      this.armed !== undefined
        ? "再次点击同一按钮执行"
        : this.editor
          ? this.selected === -1
            ? "Enter 换行 · Ctrl+Enter 提交 · Tab 切换 · Esc 返回"
            : `Enter ${buttons[this.selected]} · Tab 切换 · Esc 返回`
          : "↑↓/PgUp/PgDn 滚动 · Tab 选择 · Enter 确定 · Esc 取消";
    const shortHint =
      this.armed !== undefined
        ? "再点执行"
        : this.editor
          ? this.selected === -1
            ? "Enter 换行"
            : `Enter ${buttons[this.selected]}`
          : "Tab选 Enter定";
    const status = compact
      ? [...position, shortHint]
      : [truncateToWidth(position[0] + "  " + hint, inner)];
    const lines = [
      accent("╭" + border + "╮"),
      ...header.map((s) => frame(this.theme.bold(s))),
      frame("─".repeat(inner)),
      ...rows.slice(this.top, end).map(frame),
      ...status.map((line) => frame(this.theme.fg("dim", line))),
    ];
    lines.push(...edit.map(frame));
    this.hits = hits.map((h) => ({ ...h, y: h.y + lines.length }));
    return [...lines, ...actions.map(frame), accent("╰" + border + "╯")];
  }
}
