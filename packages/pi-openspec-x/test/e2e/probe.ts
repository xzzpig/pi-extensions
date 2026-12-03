/** Read-only live evidence: no command/tool registrations or session mutations. */
import fs from "node:fs";
import path from "node:path";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { goalStorageRoot } from "../../../pi-goal-x/extensions/storage/goal-root.ts";
import { getGoalWorkflowControl } from "../../../pi-goal-x/extensions/goal-workflow-control.ts";
import { getSandboxService } from "../../../pi-sandbox/src/service.ts";
import { TEMP_ROOT_DIR } from "../../../pi-subagents/src/shared/types.ts";
import { OPSX_LIFECYCLE_CHANNEL } from "../../src/lifecycle.ts";
import { readPlanRevision } from "../../src/plan-revision.ts";
import { projectRecords } from "../../src/project-records.ts";

export const SURFACE_VERSION = 2;

/** The three role-scoped reporting tools this change is isolating. */
const REPORT_TOOLS = [
  "report_gap_analysis",
  "report_plan_review",
  "report_work",
];

const REVIEW_REQUEST = "opsx_review_spec";
const RETIRED_TOOLS = ["opsx_plan_gap_analysis", "opsx_plan_verdict"];

/**
 * Phrases that only appear when a reporting tool's `promptSnippet` or
 * `promptGuidelines` reached the system prompt. Hiding the tools must clear
 * these too, so their absence is asserted separately from the tool list.
 */
const REPORT_RULE_MARKERS = [
  "Submit the structured pre-planning gap analysis",
  "Submit the structured plan review",
  "Submit the structured completion report",
  "Call it again whenever the analysis changes",
  "REJECT carries at most 3 blocking issues",
];

export interface SurfaceSnapshot {
  version: number;
  reportSurface: {
    registered: string[];
    active: string[];
    promptMentions: string[];
  };
  reviewRequestRegistered: boolean;
  retiredParentToolsPresent: string[];
  systemPromptHasReportRules: boolean;
  registeredCount: number;
  activeCount: number;
  systemPromptLength: number;
}

function registeredNames(pi: ExtensionAPI): string[] {
  try {
    return pi.getAllTools().map((tool) => tool.name);
  } catch {
    return [];
  }
}

function activeNames(pi: ExtensionAPI): string[] {
  try {
    return pi.getActiveTools();
  } catch {
    return [];
  }
}

export function readSurface(
  pi: ExtensionAPI,
  systemPrompt?: string,
): SurfaceSnapshot {
  const registered = registeredNames(pi);
  const active = activeNames(pi);
  const text = typeof systemPrompt === "string" ? systemPrompt : "";
  return {
    version: SURFACE_VERSION,
    // Empty when isolation holds: the report tools must appear in none of these.
    reportSurface: {
      registered: registered.filter((name) => REPORT_TOOLS.includes(name)),
      active: active.filter((name) => REPORT_TOOLS.includes(name)),
      promptMentions: REPORT_TOOLS.filter((name) => text.includes(name)),
    },
    reviewRequestRegistered: registered.includes(REVIEW_REQUEST),
    retiredParentToolsPresent: RETIRED_TOOLS.filter((name) =>
      registered.includes(name),
    ),
    systemPromptHasReportRules: REPORT_RULE_MARKERS.some((marker) =>
      text.includes(marker),
    ),
    registeredCount: registered.length,
    activeCount: active.length,
    systemPromptLength: text.length,
  };
}

function observe(
  pi: ExtensionAPI,
  phase: string,
  ctx: ExtensionContext,
  systemPrompt?: string,
) {
  const manager = ctx.sessionManager;
  const id = manager.getSessionId();
  const policy = getSandboxService(id)?.getPolicySnapshot();
  const workflow = getGoalWorkflowControl(id);
  const goal = workflow?.getIdentity();
  const records = projectRecords(ctx.cwd);
  const binding = goal ? records.readBinding(goal.goalId) : undefined;
  const changeId = binding?.changeId ?? process.env.OPSX_E2E_CHANGE_ID;
  let reviewed;
  if (changeId) {
    try {
      const { revisionHash } = readPlanRevision(ctx.cwd, changeId);
      const decision = records.readReview(changeId, revisionHash);
      reviewed = {
        changeId,
        revisionHash,
        verdict: decision?.verdict,
        source: decision?.source,
      };
    } catch (error) {
      reviewed = {
        changeId,
        unavailable: error instanceof Error ? error.name : "unknown",
      };
    }
  }
  const branch = manager.getBranch();
  const retiredFlowEntryIds = branch.flatMap((entry) =>
    entry.type === "custom" && entry.customType === "pi-openspec-x/flow-event"
      ? [entry.id]
      : [],
  );
  return {
    phase,
    ...readSurface(pi, systemPrompt),
    paths: {
      cwd: ctx.cwd,
      agent: getAgentDir(),
      goal: workflow && goalStorageRoot(ctx),
      native: TEMP_ROOT_DIR,
      sessionDir: manager.getSessionDir(),
      sessionFile: manager.getSessionFile(),
    },
    commands: pi.getCommands().map(({ name, source }) => ({ name, source })),
    policy: policy && {
      version: policy.version,
      generation: policy.generation,
      selectedProfile: policy.selectedProfile,
      initialized: policy.initialized,
      filesystemEnforced: policy.filesystemEnforced,
      writeBoundary: policy.writeBoundary,
    },
    goal,
    binding,
    reviewed,
    workflowVersion: workflow?.version,
    hasLogicalSnapshot: typeof workflow?.getSnapshot === "function",
    retiredFlowEntryIds,
  };
}

export default function probeExtension(pi: ExtensionAPI): void {
  const evidence = process.env.OPSX_E2E_OBSERVATIONS;
  if (!evidence) return;
  const lifecycle: unknown[] = [];
  pi.events.on(OPSX_LIFECYCLE_CHANNEL, (event) => {
    if (lifecycle.length >= 256) return;
    if (!event || typeof event !== "object" || !("type" in event)) return;
    if (
      event.type === "plan_started" ||
      event.type === "implement_started" ||
      event.type === "mode_exited" ||
      event.type === "review_verdict"
    )
      lifecycle.push(event);
  });
  const write = (
    phase: string,
    ctx: ExtensionContext,
    systemPrompt?: string,
  ) => {
    try {
      const record = { ...observe(pi, phase, ctx, systemPrompt), lifecycle };
      fs.appendFileSync(
        path.join(evidence, "observations.jsonl"),
        `${JSON.stringify(record)}\n`,
        { mode: 0o600 },
      );
    } catch (error) {
      // Report the failed observation, without feeding it back to the model.
      ctx.ui.notify(
        `OPSX evidence probe: ${phase}: ${error instanceof Error ? error.name : "unknown error"}`,
        "warning",
      );
    }
  };
  pi.on("session_start", (_event, ctx) => write("session_start", ctx));
  pi.on("before_agent_start", (event, ctx) =>
    write("before_agent_start", ctx, event.systemPrompt),
  );
  pi.on("agent_start", (_event, ctx) => write("agent_start", ctx));
  pi.on("turn_end", (_event, ctx) => write("turn_end", ctx));
  pi.on("session_tree", (_event, ctx) => write("session_tree", ctx));
}
