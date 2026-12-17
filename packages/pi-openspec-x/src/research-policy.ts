import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type loadVersionedSandboxService,
  readAppliedSandboxPolicy,
} from "./dependencies.ts";
import { EXPLORE_PROFILE, sandboxBashRegistered } from "./sandbox-profiles.ts";
import { OPSX_REVIEW_SPEC_TOOL } from "./plan-review-tool.ts";

export const CREATE_PLAN_CHANGE = "opsx_create_plan_change";
export const FLOW_TOOLS = new Set([
  CREATE_PLAN_CHANGE,
  OPSX_REVIEW_SPEC_TOOL,
  "create_goal",
  "update_goal",
  "set_goal_tasks",
  "update_goal_task",
  "propose_goal_draft",
  "set_goal_mode",
  "subagent",
]);
export interface ResearchPolicy {
  id: string;
  service?: Awaited<ReturnType<typeof loadVersionedSandboxService>>;
  previousProfile?: string;
}
export function assertExplorePolicy(
  pi: ExtensionAPI,
  entry: ResearchPolicy,
  selecting = false,
) {
  const policy = readAppliedSandboxPolicy(entry.id, entry.service);
  if (
    !policy.filesystemEnforced ||
    policy.startupError ||
    (!selecting && policy.selectedProfile !== EXPLORE_PROFILE) ||
    !sandboxBashRegistered(pi)
  )
    throw new Error(
      "OpenSpec explore requires effective Sandbox filesystem isolation and Sandbox-managed Bash.",
    );
}

export async function acquireResearch(
  pi: ExtensionAPI,
  entry: ResearchPolicy,
  service: NonNullable<ResearchPolicy["service"]>,
) {
  assertExplorePolicy(pi, { ...entry, service }, true);
  entry.previousProfile = service.getProfile();
  entry.service = service;
  const result = await service.setProfile(EXPLORE_PROFILE);
  if (!result.ok)
    throw new Error(
      result.message ?? "Sandbox refused the exploration profile.",
    );
}
export async function restoreResearch(entry: ResearchPolicy) {
  if (entry.service?.getProfile() === EXPLORE_PROFILE) {
    const result = await entry.service.setProfile(entry.previousProfile);
    if (!result.ok || entry.service.getProfile() !== entry.previousProfile)
      throw new Error(
        result.message ?? "Previous profile could not be restored.",
      );
  }
}
