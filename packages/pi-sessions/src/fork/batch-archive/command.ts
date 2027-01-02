import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { parseBatch } from "./time.ts";
import { createLocalHost } from "./plan.ts";
import { BatchUiController } from "./progress.ts";
import type { BatchPreviewSummary } from "./protocol.ts";

function confirmationMessage(
  ctx: ExtensionCommandContext,
  summary: BatchPreviewSummary,
  all: boolean,
  cutoff: number,
): string {
  const reasons = summary.skipped.length
    ? `Skipped ${summary.skipped.length}: ${[...new Set(summary.skipped)].join(", ")}`
    : "";
  const deferred = summary.descriptor.capabilities.batchPreview === "deferred";
  const target = deferred ? summary.descriptor.displayName : summary.target;
  const lines = [
    `Scope: ${all ? "all" : ctx.cwd}`,
    `Before: ${new Date(cutoff).toString()}`,
    `Archive: ${target}`,
    `${summary.treeCount} trees, ${summary.sessionCount} sessions`,
  ];
  if (deferred)
    lines.push(
      "Remote archive target is not verified yet; the counts above are a local candidate upper bound. Remote parent relations and target conflicts are checked per tree after confirmation, so the actual archived count may be lower.",
    );
  lines.push(reasons);
  lines.push(
    "Other Pi instances may have idle sessions open. Coordinate before archiving. Writes can race after the final check; this is not transactional and partial moves are not rolled back.",
  );
  return lines.filter(Boolean).join("\n");
}

export async function batchCommand(
  ctx: ExtensionCommandContext,
  args: string,
  pickerAll?: boolean,
  factory?: import("../storage/factory.ts").ArchiveFactory,
) {
  try {
    const parsed = parseBatch(args);
    if (pickerAll !== undefined && parsed.all)
      throw new Error("Enter only a date or duration");
    if (!ctx.hasUI || typeof ctx.ui.confirm !== "function")
      throw new Error("Interactive confirmation required");
    const all = pickerAll ?? parsed.all;
    const cutoff = parsed.cutoff;
    const host = createLocalHost(
      {
        cwd: ctx.cwd,
        current: () => ctx.sessionManager.getSessionFile(),
        all,
        cutoff,
      },
      factory,
    );
    const controller = new BatchUiController({
      ctx,
      request: { cwd: ctx.cwd, all, cutoff },
      host,
      factory,
    });
    try {
      const summary = await controller.preview();
      if (!summary) return;
      const { skipped } = summary;
      const reasons = skipped.length
        ? `Skipped ${skipped.length}: ${[...new Set(skipped)].join(", ")}`
        : "";
      if (!summary.treeCount) {
        ctx.ui.notify(`No matching sessions. ${reasons}`, "info");
        return;
      }
      if (
        !(await ctx.ui.confirm(
          "Archive sessions?",
          confirmationMessage(ctx, summary, all, cutoff),
        ))
      )
        return;
      const r = await controller.execute();
      if (!r) return;
      ctx.ui.notify(
        `Trees: completed ${r.completed}, skipped ${r.skipped}, failed ${r.failed}, not attempted ${r.remaining}. ${r.reasons.join(", ")} ${r.error}`,
        r.error ? "error" : "info",
      );
    } finally {
      await controller.close();
    }
  } catch (error) {
    ctx.ui.notify(String(error), "error");
  }
}
