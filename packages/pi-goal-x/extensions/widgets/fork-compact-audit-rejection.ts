import type { Theme } from "@earendil-works/pi-coding-agent";
import type { DashboardFooterKeys } from "../fork-dashboard-key-routes.ts";
import type { GoalDashboardModel } from "./goal-dashboard-model.ts";
import {
  compactReasonLine,
  fitsCompactRejectionStatus,
  goalAuditFailureStatusRows,
  type GoalAuditFailureView,
} from "./fork-goal-audit-failure.ts";
import { blockerSummary } from "./fork-goal-blocker-preview.ts";
import { boxHeader, boxLine } from "./goal-dashboard-renderer.ts";
import {
  appendTaskDashboardFooter,
  taskFooterAuditorNote,
  type TaskFooterControls,
} from "./fork-task-dashboard-footer.ts";

/** The compact rejection branch has no task viewport or task hit targets. */
export function renderCompactAuditRejection(
  model: GoalDashboardModel,
  view: GoalAuditFailureView,
  theme: Theme,
  width: number,
  status: string,
  controls: (geometry: TaskFooterControls) => void,
  keys: DashboardFooterKeys | undefined,
): string[] {
  const lines: string[] = [];
  const cap = view.rowCap ?? Infinity;
  const blocker =
    model.status.code === "blocked" ? model.status.reason : undefined;
  const showBlocker = !!blocker && cap >= 3;
  // A shared status/rejection row, the footer and any separate current blocker
  // are the minimum. Give the remaining space to findings before adding chrome.
  const spare = Math.max(0, cap - 2 - Number(showBlocker));
  const extraRows = Math.min(
    spare,
    Math.max(0, (view.compactRejectionFindings?.length ?? 0) - 1),
  );
  const titleHeader = spare - extraRows >= 1;
  const separateStatus = spare - extraRows >= 2;
  const shortStatus = model.status.footerLabel
    .replace(/^sisyphus /, "")
    .replace(/ \(agent\)$/, "");
  const headerFits = fitsCompactRejectionStatus(view, shortStatus, width - 6);
  const heading =
    titleHeader || width < 18 || !headerFits ? boxLine : boxHeader;
  if (titleHeader) {
    lines.push(
      boxHeader(
        theme,
        width,
        `${theme.fg("accent", "pi-goal-x")} ─ ${model.title}`,
      ),
    );
  }
  const [first, ...rest] = goalAuditFailureStatusRows(
    separateStatus ? status : `goal: ${model.status.footerLabel}`,
    { ...view, shareStatusRow: !separateStatus },
    width - (heading === boxHeader ? 6 : 3),
    (text) => theme.fg("error", text),
    shortStatus,
  );
  lines.push(heading(theme, width, first!));
  for (const row of rest) lines.push(boxLine(theme, width, row));
  // Only the lead row shares its width with the goal status or top border.
  for (const finding of view.compactRejectionFindings?.slice(
    1,
    1 + extraRows,
  ) ?? [])
    lines.push(boxLine(theme, width, theme.fg("error", `• ${finding}`)));
  if (showBlocker) {
    lines.push(
      boxLine(
        theme,
        width,
        theme.fg(
          "muted",
          compactReasonLine(blockerSummary(blocker, 4096), width - 3, {
            preferred: "Blocker  ",
            bare: "Blocker:",
            mark: "!",
          }),
        ),
      ),
    );
  }
  const optional = (text: string) => {
    if (lines.length + 1 < cap) lines.push(boxLine(theme, width, text));
  };
  if (model.status.code === "paused" && model.status.reason)
    optional(`Reason  ${model.status.reason}`);
  if (model.taskProgress) {
    const { completed, total } = model.taskProgress;
    optional(theme.fg("muted", `Tasks ${completed}/${total}`));
  }
  if (cap >= 2) {
    const frame = (text: string) => theme.fg("muted", text);
    const dot = theme.fg(model.auditorEnabled ? "success" : "muted", "●");
    appendTaskDashboardFooter(lines, width, frame, controls, {
      expanded: false,
      hasCurrent: false,
      preserveThrough: lines.length - 1,
      keys: keys?.toggle ?? [],
      auditor: {
        dot,
        note: taskFooterAuditorNote(
          frame,
          dot,
          width >= 70 ? (keys?.toggleAuditor ?? []) : [],
        ),
      },
    });
  }
  return lines;
}
