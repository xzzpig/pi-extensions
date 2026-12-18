import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const BASELINE_MODULE: string =
  "@xzzpig/pi-goal-x/extensions/goal-change-baseline.ts";

/** Use Goal-X's reader and storage resolution; never create or copy a window. */
export async function confirmOriginalWindow(
  ctx: Pick<ExtensionContext, "cwd">,
  goalId: string,
) {
  const {
    readChangeBaseline,
  }: Pick<
    typeof import("@xzzpig/pi-goal-x/extensions/goal-change-baseline.ts"),
    "readChangeBaseline"
  > = await import(BASELINE_MODULE);
  const before = readChangeBaseline(ctx, goalId);
  if (!before || before.goalId !== goalId || !before.repos.length)
    throw new Error(
      "Cannot confirm the original Goal-X execution baseline; the goal was not resumed or replaced.",
    );
  return () => {
    if (!isDeepStrictEqual(readChangeBaseline(ctx, goalId), before))
      throw new Error(
        "The original Goal-X execution baseline changed; the goal was not resumed.",
      );
  };
}

const GOAL_FILES_MODULE: string =
  "@xzzpig/pi-goal-x/extensions/storage/goal-files.ts";

const GOAL_FORMAT_MODULE: string =
  "@xzzpig/pi-goal-x/extensions/storage/goal-file-format.ts";

const GOAL_ROOT_MODULE: string =
  "@xzzpig/pi-goal-x/extensions/storage/goal-root.ts";

/** Admission needs positive evidence of absence, not the UI's best-effort pool view. */
export async function loadOpenGoalBindingCheck() {
  const {
    GOALS_DIR,
  }: typeof import("@xzzpig/pi-goal-x/extensions/storage/goal-files.ts") =
    await import(GOAL_FILES_MODULE);
  const {
    parseGoalFileContent,
  }: typeof import("@xzzpig/pi-goal-x/extensions/storage/goal-file-format.ts") =
    await import(GOAL_FORMAT_MODULE);
  const {
    goalStoragePath,
  }: typeof import("@xzzpig/pi-goal-x/extensions/storage/goal-root.ts") =
    await import(GOAL_ROOT_MODULE);
  return (
    ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
    candidates: readonly { goalId: string }[],
  ) => {
    if (candidates.length === 0) return false;
    const ids = new Set(candidates.map(({ goalId }) => goalId));
    try {
      const root = goalStoragePath(ctx, GOALS_DIR);
      if (!fs.lstatSync(root).isDirectory())
        throw new Error(`Not a native goal directory: ${root}`);
      return fs.readdirSync(root).some((name) => {
        if (!/^active_goal_.*\.md$/.test(name)) return false;
        const file = path.join(root, name);
        const stat = fs.lstatSync(file);
        if (!stat.isFile()) throw new Error(`Not a native goal file: ${file}`);
        const goal = parseGoalFileContent(fs.readFileSync(file, "utf8"));
        if (!goal)
          throw new Error(`Cannot interpret native goal file: ${file}`);
        return goal.status !== "complete" && ids.has(goal.id);
      });
    } catch (error) {
      throw new Error(`Cannot verify open Goal-X bindings: ${String(error)}`, {
        cause: error,
      });
    }
  };
}
