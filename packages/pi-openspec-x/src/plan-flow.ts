import { flowPlanSteps } from "./skills.ts";
import {
  DELEGATION_HEADING,
  POST_DELIVERY_SELF_CHECK,
} from "./plan-revision.ts";
import {
  renderAppliedWriteBoundary,
  type AppliedSandboxPolicy,
} from "./policy-display.ts";

/** The mode-contract message appended once when the plan mode is entered. */
export function renderPlanModeContract(
  changeId: string,
  policy?: AppliedSandboxPolicy,
  configured?: readonly string[],
  agentPlanning = false,
): string {
  return [
    `[OPSX PLAN MODE change=${changeId}]`,
    `You are in the planning flow for change "${changeId}" (requested opsx-planner sandbox profile). Follow the planning discipline and the actual policy, which can have operator overrides.`,
    ...(configured
      ? [
          `Configured write allowlist requested by opsx: ${JSON.stringify(configured)}.`,
        ]
      : []),
    renderAppliedWriteBoundary(policy),
    "Read requirements.md first. If absent or zero bytes, extract confirmed intent from existing artifacts and use opsx_update_requirements with body for full user confirmation before proceeding. Only use that tool with local edits for changes, even after ask_user. Never bypass rejection. Ask about unresolved product behavior, scope, significant ongoing costs, conflicts and what vague constraints actually exclude. Decide routine implementation details yourself.",
    flowPlanSteps(changeId),
    `For intermediate gap analysis call opsx_review_spec with kind=gap; check the independent findings against confirmed scope; advice never authorizes new behavior. ${agentPlanning ? "When all artifacts are complete, use the confirmed review for the current version if it covers delegation; otherwise call opsx_review_spec with kind=review." : "For non-delegation planning only, call opsx_review_spec with kind=review when all artifacts are complete. For delegation planning follow the delegation review conditions instead."} The tool obtains the native structured verdict; never transcribe or fabricate it. Revise actual blockers and re-review. Compare prior findings for recurring root causes and defensive cascades. Stop automatic iteration on scope growth or repeated blockers: explain original intent, problem and options including simplification; ask the user. Never re-ask a rejected direction without new facts. Decide the order of independent fixes and questions yourself.`,
    "Do not implement code in plan mode. `/opsx:flow implement` cannot start without a confirmed independent `OKAY` for the current plan revision. Passing strict validation, an older revision's `OKAY`, or user consent is not a substitute. Even after `OKAY`, only the user explicitly starts implementation.",
    "Write decision-complete artifacts: exact paths, dependencies, explicit non-goals and verifiable acceptance. Ask the user about decisions that block implementation.",
    ...(agentPlanning ? [renderDelegationPlanningInstructions()] : []),
    `If the plan includes an optional user self-check after delivery, include ${POST_DELIVERY_SELF_CHECK} on its own line in proposal.md beside the optional instructions. This is not an approval or acceptance gate.`,
  ].join("\n");
}

export function renderDelegationPlanningInstructions(
  supplementId?: string,
): string {
  return [
    "These delegation instructions are active for this request. Proceed now; do not wait or poll for further instructions.",
    ...(supplementId
      ? [
          "Read requirements.md first; use only opsx_update_requirements for changes. If other artifacts are complete:",
          flowPlanSteps(supplementId, true),
          "Otherwise continue the full existing plan in dependency order using the same steps for missing artifacts.",
        ]
      : []),
    `Prepare a single \`## ${DELEGATION_HEADING}\` section in design.md. Use existing tasks.md IDs. Separate required predecessors and their outputs from optional batching and worker context reuse. Identify independent parallel work with disjoint writes and mutable resources, or say to run serially if none is safe. Do not write runtime IDs.`,
    "If the other planning artifacts are already complete, add or revise only this section: preserve the other design text, specifications, and tasks. Otherwise continue the existing plan and fill missing artifacts. If an unrelated blocker prevents supplementation, report it rather than expanding the requested scope.",
    "Address any explicitly requested adjustments first. If the section is complete, no changes are needed, the revision is unchanged and a confirmed OKAY covers delegation for this revision, report that no changes are needed and end this turn without repeating successful checks or review.",
    "Submit the resulting revision to opsx_review_spec for independent review if it changed or lacks a confirmed OKAY covering delegation. Do not request another review solely because this command was repeated. This request prepares delegation only: do not start implementation, create a goal or dispatch implementation workers.",
  ].join("\n");
}
