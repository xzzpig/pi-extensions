import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveChangePaths, validateChangeId } from "./change-paths.ts";
import { IncompletePlanError, readPlanRevision } from "./plan-revision.ts";
import { projectRecords } from "./project-records.ts";

export type ImplementationChoice = "agent" | "direct";
type AdmissionContext = Pick<
  ExtensionContext,
  "cwd" | "sessionManager" | "hasUI" | "ui"
>;
type ProjectContext = Pick<ExtensionContext, "cwd" | "sessionManager">;

export function parseImplementationArguments(args: string) {
  let mode: ImplementationChoice | undefined, changeId: string | undefined;
  for (const token of args.trim().split(/\s+/).filter(Boolean)) {
    if (token === "--agent" || token === "--direct") {
      if (mode) throw new Error("Choose exactly one implementation mode.");
      mode = token === "--agent" ? "agent" : "direct";
    } else {
      if (changeId) throw new Error("Expected one OpenSpec change ID.");
      changeId = validateChangeId(token);
    }
  }
  return { changeId, mode };
}

export function parseImplementationRequest(args: string) {
  const { changeId, mode } = parseImplementationArguments(args);
  if (!changeId)
    throw new Error(
      "Usage: /opsx:flow implement [--agent|--direct] <change-id>",
    );
  return { changeId, mode };
}

const noMode = "Do not start implementation";
const direct = "Direct — implement in this session";
const agent = "Agent — delegate implementation";
async function choose(
  ctx: AdmissionContext,
): Promise<ImplementationChoice | undefined> {
  if (!ctx.hasUI) return;
  // Pi's picker initially highlights its first item. Keep both modes opt-in.
  const picked = await ctx.ui.select("Choose an implementation mode", [
    noMode,
    direct,
    agent,
  ]);
  if (picked === direct) return "direct";
  if (picked === agent) return "agent";
}

export function retryPreparedImplementation(changeId: string): string {
  return `Restore the planning artifacts to the prepared successor's reviewed version, then run /opsx:flow implement ${changeId} again in the original session.`;
}

function reviewedVersion(
  cwd: string,
  changeId: string,
  preparedRevision?: string,
) {
  let plan: ReturnType<typeof readPlanRevision>;
  try {
    plan = readPlanRevision(cwd, changeId, { captureTasks: true });
  } catch (error) {
    if (
      !preparedRevision ||
      (!(error instanceof IncompletePlanError) &&
        (error as NodeJS.ErrnoException).code !== "ENOENT")
    )
      throw error;
    throw new Error(
      `A planning artifact for the prepared successor is missing. ${retryPreparedImplementation(changeId)}`,
      { cause: error },
    );
  }
  if (preparedRevision && plan.revisionHash !== preparedRevision)
    throw new Error(
      `The current specification no longer matches the prepared successor. ${retryPreparedImplementation(changeId)}`,
    );
  const decision = projectRecords(plan.projectRoot).readReview(
    changeId,
    plan.revisionHash,
  );
  if (decision?.verdict !== "OKAY")
    throw new Error(
      `The current specification for ${changeId} has no confirmed independent OKAY. Review it before implementing.`,
    );
  return { plan, decision };
}

/** Only establishes the launch request; mode and native goal creation happen afterwards. */
export async function prepareImplementation(
  args: string,
  ctx: AdmissionContext,
  replan?: { id: string; preparedRevision?: string },
) {
  const { changeId, mode: explicit } = parseImplementationRequest(args);
  const start = reviewedVersion(ctx.cwd, changeId, replan?.preparedRevision);
  const sid = ctx.sessionManager.getSessionId();
  const leaf = ctx.sessionManager.getLeafId();
  const prefix = ctx.sessionManager.getBranch().map(({ id }) => id);
  const assertProject = (current: ProjectContext) => {
    const branch = current.sessionManager.getBranch();
    if (
      current.sessionManager.getSessionId() !== sid ||
      resolveChangePaths(current.cwd, changeId).projectRoot !==
        start.plan.projectRoot
    )
      throw new Error("Implementation session or project changed.");
    if (!prefix.every((id, index) => branch[index]?.id === id))
      throw new Error("Implementation branch changed before startup.");
  };
  const mode = explicit ?? (await choose(ctx));
  if (!mode) return;
  assertProject(ctx);
  if (ctx.sessionManager.getLeafId() !== leaf)
    throw new Error("Implementation branch changed during mode selection.");
  const assertReviewed = (current: ProjectContext) => {
    assertProject(current);
    const now = reviewedVersion(
      current.cwd,
      changeId,
      replan?.preparedRevision,
    );
    if (
      now.plan.revisionHash !== start.plan.revisionHash ||
      !isDeepStrictEqual(now.decision, start.decision)
    )
      throw new Error(
        "Independent review changed before implementation startup; retry against the current version.",
      );
    if (replan && now.decision.replanId !== replan.id)
      throw new Error(
        "Independent review does not cover this replan. Submit the current planning version for a new review.",
      );
    if (mode === "agent" && now.decision.scope !== "delegation")
      throw new Error(
        `No current OKAY covering delegation for ${changeId}. Run /opsx:flow plan --agent ${changeId} and request a new independent review.`,
      );
    return now.plan;
  };
  const plan = assertReviewed(ctx);
  return { changeId, mode, plan, assertReviewed };
}
