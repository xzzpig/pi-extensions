import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { parseBatch } from "./time.ts";
import { preview } from "./plan.ts";
import { execute } from "./execute.ts";
export async function batchCommand(
  ctx: ExtensionCommandContext,
  args: string,
  pickerAll?: boolean,
) {
  try {
    const parsed = parseBatch(args);
    if (pickerAll !== undefined && parsed.all)
      throw new Error("Enter only a date or duration");
    if (!ctx.hasUI || typeof ctx.ui.confirm !== "function")
      throw new Error("Interactive confirmation required");
    const all = pickerAll ?? parsed.all;
    const batch = await preview({
      cwd: ctx.cwd,
      current: () => ctx.sessionManager.getSessionFile(),
      cutoff: parsed.cutoff,
      all,
    });
    const { trees, location, skipped } = batch;
    const reasons = skipped.length
      ? `Skipped ${skipped.length}: ${[...new Set(skipped)].join(", ")}`
      : "";
    if (!trees.length) {
      ctx.ui.notify(`No matching sessions. ${reasons}`, "info");
      return;
    }
    const message = [
      `Scope: ${all ? "all" : ctx.cwd}`,
      `Before: ${new Date(parsed.cutoff).toString()}`,
      `Archive: ${location.kind === "local" ? batch.target : "rclone://" + location.remote + "/" + location.directory}`,
      `${trees.length} trees, ${trees.reduce((n, t) => n + t.snapshot.size, 0)} sessions`,
      reasons,
      "Other Pi instances may have idle sessions open. Coordinate before archiving. Writes can race after the final check; this is not transactional and partial moves are not rolled back.",
    ]
      .filter(Boolean)
      .join("\n");
    if (!(await ctx.ui.confirm("Archive sessions?", message))) return;
    const r = await execute(batch);
    ctx.ui.notify(
      `Trees: completed ${r.completed}, skipped ${r.skipped}, failed ${r.failed}, not attempted ${r.remaining}. ${[...r.reasons].join(", ")} ${r.error}`,
      r.error ? "error" : "info",
    );
  } catch (error) {
    ctx.ui.notify(String(error), "error");
  }
}
