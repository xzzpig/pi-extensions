import { createHash } from "node:crypto";
import { statusLabel } from "./goal-display.ts";
import { goalModelDetailedSummary } from "./goal-model-view.ts";
import type { GoalRecord, GoalStateEntry } from "./goal-record.ts";

// Locate the generated summary while the complete task tree is still available.
// Keep only its insertion point and a fingerprint, never a copy of the report.
function digest(text: string): string {
  return createHash("sha256").update(text).digest("base64url");
}

export function usageAnchor(text: string, goal: GoalRecord) {
  const summary = goalModelDetailedSummary(goal);
  const header = `Goal: ${goal.objective}\nStatus: ${statusLabel(goal)}\nAuto-continue: ${goal.autoContinue ? "on" : "off"}`;
  const start = text.lastIndexOf(summary);
  if (start < 0 || !summary.startsWith(header)) return undefined;
  return { offset: start + header.length, digest: digest(text) };
}

export function restoreDisplayUsage(
  text: string,
  details: GoalStateEntry,
  usage: string,
): string {
  const goal = details.goal;
  if (!goal) return text;
  const createdResult = text.startsWith("Goal confirmed and created.");
  const completionResult =
    text.startsWith("Goal audit approved.") ||
    text.startsWith("Goal audit skipped.") ||
    text.startsWith("Goal complete.");
  if (!createdResult && !completionResult) return text;
  // Old sessions can reconstruct the anchor from their full record.
  const anchor = details.usageAnchor ?? ("createdAt" in goal ? usageAnchor(text, goal) : undefined);
  if (!anchor || anchor.digest !== digest(text)) return text;
  const insertAt = anchor.offset;
  if (!Number.isSafeInteger(insertAt) || insertAt <= 0 || insertAt > text.length) return text;
  const tail = text.slice(insertAt);
  if (tail !== "" && !tail.startsWith("\n")) return text;
  if (tail === `\n${usage}` || tail.startsWith(`\n${usage}\n`)) return text;
  return `${text.slice(0, insertAt)}\n${usage}${tail}`;
}
