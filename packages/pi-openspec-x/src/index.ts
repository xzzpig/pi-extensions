import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createOpsxAgentsSessionStartHandler,
  registerOpsxAgents,
} from "./agents.ts";
import {
  describeError,
  noteSandboxUnavailable,
  probeGoalXDependency,
  probeSandboxDependency,
  probeSubagentsDependency,
} from "./dependencies.ts";
import { createResourcesDiscoverHandler } from "./discover.ts";
import { registerOpsxAuditorResolver } from "./final-gate.ts";
import { registerFlowChangeSelection } from "./flow-change-selection.ts";
import { registerFlowCommand } from "./flow-command.ts";
import { registerFlowExplore } from "./flow-explore.ts";
import { registerImplementationEntry } from "./implementation-entry.ts";
import { registerSessionRoleCleanup } from "./session-role.ts";
import { registerPlanEntry } from "./plan-entry.ts";
import { registerRequirements } from "./requirements.ts";
import { registerPlanCreate } from "./plan-create.ts";
import { registerProjectFlowCancel } from "./project-flow-cancel.ts";
import { registerCancelSubagentInventory } from "./cancel-subagent-inventory.ts";
import { registerFlowStatusPill } from "./flow-status-pill.ts";
import {
  createCurrentChangeReader,
  createProjectFlowSnapshot,
  createProjectFlowStatus,
} from "./project-flow-status.ts";
import { registerNativePlanReviewTool } from "./plan-review-tool.ts";
import { loadOpsxConfig } from "./config.ts";
import { buildSandboxProfiles } from "./sandbox-profiles.ts";

export default async function piOpenspecX(pi: ExtensionAPI) {
  const sandbox = await probeSandboxDependency();
  if (sandbox.module) {
    try {
      sandbox.module.registerSandboxProfiles(
        buildSandboxProfiles(loadOpsxConfig()),
      );
    } catch (error) {
      noteSandboxUnavailable(
        `registering OpenSpec sandbox profiles failed: ${describeError(error)}`,
      );
    }
  }
  const runtime = registerPlanEntry(pi);
  const beginReview = registerFlowStatusPill(
    pi,
    createProjectFlowSnapshot(runtime),
  );
  registerRequirements(pi, runtime);
  registerNativePlanReviewTool(pi, runtime, beginReview);
  const inventory = registerCancelSubagentInventory(pi);
  const implementation = registerImplementationEntry(pi, runtime, inventory);
  const planNew = registerPlanCreate(
    pi,
    runtime,
    implementation.assertAgentCreation,
  );
  const explore = registerFlowExplore(pi, runtime);
  runtime.explore = explore;
  registerFlowCommand(pi, {
    explore: explore.start,
    exploreTransition: explore.isTransitioning,
    planNew,
    selectChange: registerFlowChangeSelection(
      pi,
      createCurrentChangeReader(pi, runtime),
    ),
    isActivePlan: (ctx, changeId) => {
      const observed = runtime.observeActivity(ctx);
      return observed?.mode === "plan" && observed.changeId === changeId;
    },
    replan: implementation.replan,
    plan(changeId, ctx, agentPlanning, message) {
      return runtime.start(
        changeId,
        ctx,
        undefined,
        agentPlanning,
        undefined,
        message,
      );
    },
    implement: (args, ctx) => implementation.start(args, ctx),
    status: createProjectFlowStatus(runtime),
    resume: implementation.resume,
    cancel: registerProjectFlowCancel(
      pi,
      implementation.prepareClear,
      inventory,
    ),
  });

  await probeSubagentsDependency();
  const goalX = await probeGoalXDependency();
  if (goalX.available) registerOpsxAuditorResolver(goalX.module);
  registerOpsxAgents(pi);
  pi.on("session_start", createOpsxAgentsSessionStartHandler(pi));
  pi.on("resources_discover", createResourcesDiscoverHandler(pi));
  registerSessionRoleCleanup(pi, (ctx) => !!runtime.activity(ctx));
}
