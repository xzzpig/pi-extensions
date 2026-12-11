import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { commandPaths, type GoalCommands } from "../goal-controls.ts";
import type { goalAuditFailure } from "../fork-goal-audit-history.ts";
import type { GoalTask } from "../goal-record.ts";
import { truncateToWidth, wrapTextWithAnsi } from "./text-cache.ts";

export type GoalAuditFailure = NonNullable<ReturnType<typeof goalAuditFailure>>;

export type AuditFailureMinimumLayout =
  | "hide-progress"
  | "status-header-with-details"
  | "status-header-without-task-divider"
  | "status-header-bounded-details"
  | "hide-details"
  | "hide-task-header"
  | "status-header";

export const INFERRED_TASK_NOTE =
  "Inferred from the first pending task — no persisted current task.";

/** Keep the task title and inferred-focus explanation on one line when dock space is tight. */
export function inlineInferredTaskTitle(
  prefix: string,
  title: string,
  available: number,
  dim: (text: string) => string,
): string {
  const separator = " — ";
  const room = Math.max(1, available - visibleWidth(prefix));
  const note =
    [
      INFERRED_TASK_NOTE,
      "Inferred from the first pending task",
      "Inferred",
    ].find(
      (candidate) => visibleWidth(title + separator + candidate) <= room,
    ) ?? "Inferred";
  const titleRoom = room - visibleWidth(separator + note);
  if (titleRoom < 1) return prefix + truncateToWidth(title, room, "…");
  return (
    prefix + truncateToWidth(title, titleRoom, "…") + dim(separator + note)
  );
}

/** Reserve the footer before clipping the tail of the current-task block. */
export function fitCurrentTaskDetails(
  lines: string[],
  rows: number,
  columns: number,
  boxLine: (text: string) => string,
): string[] {
  if (lines.length <= rows) return lines;
  if (rows <= 0) return [];
  const visible = lines.slice(0, rows);
  const last = plainAuditReport(visible[rows - 1]!)
    .slice(2, -1)
    .trimEnd();
  visible[rows - 1] = boxLine(truncateToWidth(`${last}…`, columns, "…"));
  return visible;
}

export interface GoalAuditFailureView {
  failure: GoalAuditFailure;
  extraRows: number;
  shareStatusRow?: boolean;
  minimumLayout?: AuditFailureMinimumLayout;
  rowCap?: number;
  commands?: GoalCommands;
  compactRejectionFindings?: readonly string[];
}

/** Keep the report's lines, but never render control sequences supplied by it. */
export function plainAuditReport(report: string): string {
  return stripVTControlCharacters(report)
    .replace(/\r\n?/g, "\n")
    .replace(/\p{Cc}/gu, (char) =>
      char === "\n" || char === "\t" ? char : "",
    );
}

/** Presentation only: skipped items count as settled, including lightweight descendants. */
export function prefersCompactAuditRejection(
  tasks: readonly GoalTask[] | undefined,
  tasksDisabled: boolean | undefined,
  failure: GoalAuditFailure | undefined,
): boolean {
  return (
    failure?.verdict === "disapproved" &&
    !tasksDisabled &&
    !!tasks?.length &&
    allTasksSettled(tasks)
  );
}

function allTasksSettled(tasks: readonly GoalTask[]): boolean {
  return tasks.every(
    (task) =>
      (task.status === "complete" || task.status === "skipped") &&
      (!task.subtasks || allTasksSettled(task.subtasks)),
  );
}

const AUDIT_PREVIEW_CHARS = 4096;

/** A conservative projection of report text, not proof of structured findings. */
export function compactAuditRejectionFindings(report: string): string[] {
  const lines = plainAuditReport(report).trimEnd().split("\n");
  let header = -1;
  for (const [i, line] of lines.entries()) {
    if (line.trim() !== "Findings:") continue;
    if (
      header !== -1 ||
      line !== line.trimStart() ||
      (i > 0 && lines[i - 1]!.trim())
    )
      return [];
    header = i;
  }
  if (header === -1) return [];

  const findings: string[] = [];
  for (const line of lines.slice(header + 1)) {
    const entry = /^- \[(BLOCKER|SCOPE_QUESTION|ADVISORY)\] (.+)$/u.exec(line);
    const detail = entry?.[2]?.trim();
    if (!entry || !detail) return [];
    if (entry[1] !== "ADVISORY" && findings.length < 3) {
      const text = detail.replace(/\s+/g, " ");
      findings.push(
        text.length > AUDIT_PREVIEW_CHARS
          ? `${text.slice(0, AUDIT_PREVIEW_CHARS)}…`
          : text,
      );
    }
  }
  return findings;
}

export function verboseAuditFailureLines(failure: GoalAuditFailure): string[] {
  const label = failure.historical
    ? "Previous audit (historical)"
    : "Last audit";
  return [
    "",
    `${label} (${failure.at.slice(0, 10)}): ${failure.verdict}`,
    plainAuditReport(failure.report),
  ];
}

const shortestRejectionLabel = "Reject";
const statusSeparator = " · ";
const graphemes = new Intl.Segmenter();

function compactReasonWidth(view: GoalAuditFailureView): number {
  const reason =
    view.compactRejectionFindings?.[0] ??
    auditPreviewText(view.failure.report).replace(/\s+/g, " ");
  // The smallest textual form has no space after the colon or ellipsis.
  return visibleWidth(
    `${shortestRejectionLabel}:${firstReasonGrapheme(reason)}`,
  );
}

function firstReasonGrapheme(reason: string): string {
  return graphemes.segment(reason).containing(0)?.segment ?? "";
}

/** Preserve a complete reason glyph before spending space on padding or an ellipsis. */
export function compactReasonLine(
  reason: string,
  available: number,
  labels: { preferred: string; bare: string; mark: string },
): string {
  const first = firstReasonGrapheme(reason);
  const readable = visibleWidth(first) + Number(first.length < reason.length);
  const prefix = [labels.preferred, labels.bare].find(
    (candidate) => visibleWidth(candidate) + readable <= available,
  );
  if (prefix) return truncateToWidth(prefix + reason, available, "…");
  if (visibleWidth(labels.bare + first) <= available)
    return labels.bare + first;
  if (visibleWidth(labels.mark) + readable <= available)
    return truncateToWidth(labels.mark + reason, available, "…");
  return truncateToWidth(labels.mark + first, available, "");
}

export function fitsCompactRejectionStatus(
  view: GoalAuditFailureView,
  status: string,
  available: number,
): boolean {
  return (
    visibleWidth(status + statusSeparator) + compactReasonWidth(view) <=
    available
  );
}

function auditPreviewText(report: string): string {
  return (
    plainAuditReport(report.slice(0, AUDIT_PREVIEW_CHARS)).trim() ||
    "No report recorded."
  );
}

export function goalAuditFailureStatusRows(
  status: string,
  view: GoalAuditFailureView | undefined,
  available: number,
  paint: (row: string) => string,
  shortStatus?: string,
): string[] {
  if (!view?.shareStatusRow)
    return [status, ...goalAuditFailureRows(view, available).map(paint)];
  const separatorWidth = visibleWidth(statusSeparator);
  const minimumReportWidth = view.failure.verdict === "error" ? 10 : 11;
  const statusBudget = available - separatorWidth - minimumReportWidth;
  const label =
    shortStatus && visibleWidth(status) > statusBudget ? shortStatus : status;
  const reportFloor =
    label === shortStatus && view.compactRejectionFindings
      ? compactReasonWidth(view)
      : minimumReportWidth;
  const labelWidth = visibleWidth(label);
  const statusWidth = Math.min(
    labelWidth,
    available - separatorWidth - reportFloor,
  );
  if (statusWidth < 1 || (shortStatus && statusWidth < labelWidth))
    return goalAuditFailureRows(view, available).map(paint);
  const reportWidth = available - statusWidth - separatorWidth;
  const [first, ...continuation] = goalAuditFailureRows(view, reportWidth);
  return [
    `${truncateToWidth(label, statusWidth, "…")}${statusSeparator}${paint(first!)}`,
    ...continuation.map(paint),
  ];
}

function goalAuditFailureRows(
  view: GoalAuditFailureView | undefined,
  available: number,
): string[] {
  if (!view) return [];
  const { failure, extraRows, commands } = view;
  const label =
    failure.verdict === "error" ? "Last audit error" : "Last audit rejected";
  const short = failure.verdict === "error" ? "Audit error" : "Rejected";
  const findings = view.compactRejectionFindings;
  // The complete report is available via /goal-status verbose, not the dock.
  const preview = findings?.length
    ? ""
    : failure.report.slice(0, AUDIT_PREVIEW_CHARS);
  const report = findings?.length ? "" : auditPreviewText(preview);
  const summary = findings?.[0] ?? report.replace(/\s+/g, " ");
  const reasonWidth = Math.min(4, visibleWidth(summary));
  const smallest =
    failure.verdict === "error" ? "Error" : shortestRejectionLabel;
  const heading =
    [label, short].find((name) => name.length + 2 + reasonWidth <= available) ??
    smallest;
  if (findings)
    return [
      compactReasonLine(summary, available, {
        preferred: `${heading}: `,
        bare: `${shortestRejectionLabel}:`,
        mark: "✗",
      }),
    ];
  if (!extraRows)
    return [truncateToWidth(`${heading}: ${summary}`, available, "…")];

  const maxRows = 1 + extraRows;
  const expanded = `${heading}: ${report.replace(/\t/g, " ")}`;
  const rows = wrapTextWithAnsi(expanded, available);
  if (rows.length <= maxRows && preview.length === failure.report.length)
    return rows;
  // Preview only: blank separators must not consume the report budget. The
  // verbose command still prints the original line breaks.
  const meaningful = rows.filter((row) => row.trim());
  if (meaningful.length <= maxRows && preview.length === failure.report.length)
    return meaningful;
  const command = commandPaths(commands, "goal-status")[0];
  const hint = command ? `… /${command} verbose` : "";
  const showHint = extraRows >= 3 && hint && visibleWidth(hint) <= available;
  const bodyRows = maxRows - (showHint ? 1 : 0);
  // If many short paragraphs expose no more evidence than compact mode,
  // reflow the preview before allocating a row to the hint.
  const compact = truncateToWidth(
    expanded.replace(/\s+/g, " "),
    available,
    "…",
  );
  const contents = (text: string) => visibleWidth(text.replace(/[\s…]/g, ""));
  const body =
    contents(meaningful.slice(0, bodyRows).join("")) <= contents(compact)
      ? wrapTextWithAnsi(expanded.replace(/\s+/g, " "), available)
      : meaningful;
  if (body.length <= maxRows && preview.length === failure.report.length)
    return body;
  if (showHint) return [...body.slice(0, bodyRows), hint];
  return [
    ...body.slice(0, bodyRows - 1),
    truncateToWidth(`${body[bodyRows - 1] ?? ""}…`, available, "…"),
  ];
}
