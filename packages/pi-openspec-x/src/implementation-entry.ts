import { flowApplySteps } from "./skills.ts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  GoalWorkflowResumeEvent,
  GoalWorkflowResumePreparation,
} from "@xzzpig/pi-goal-x/extensions/goal-workflow-resume.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  loadGoalWorkflowPeerFacet,
  loadGoalWorkflowControlFacet,
  readGoalWorkflowService,
  readLogicalGoalSnapshot,
  requireGoalXSupport,
} from "./dependencies.ts";
import type { registerCancelSubagentInventory } from "./cancel-subagent-inventory.ts";
import { sendObservation } from "./command-util.ts";
import { GOAL_AUTO_CONTINUE_GATE_EVENT } from "./goal-workflow-events.ts";
import type { GoalWorkflowTweakRequest } from "@xzzpig/pi-goal-x/extensions/goal-workflow-tweak.ts";
import {
  parseImplementationRequest,
  prepareImplementation,
  retryPreparedImplementation,
} from "./implementation-admission.ts";
import {
  confirmOriginalWindow,
  loadOpenGoalBindingCheck,
} from "./implementation-replan.ts";
import { installImplementationAudit } from "./implementation-audit.ts";
import type { registerPlanEntry } from "./plan-entry.ts";
import { renderAppliedWriteBoundary } from "./policy-display.ts";
import { readPlanRevision } from "./plan-revision.ts";
import { projectRecords, type ProjectGoalBinding } from "./project-records.ts";
import { duplicateTaskIds, parseNativeTasksMarkdown } from "./task-markdown.ts";

const BEFORE_RESUME = "pi-goal:before-workflow-resume:v1";
const RESUME_MODULE: string =
  "@xzzpig/pi-goal-x/extensions/goal-workflow-resume.ts";
const NOTICE = "pi-openspec-x/implement-notice";
type Entry = ReturnType<typeof registerPlanEntry>;
type Peer = Awaited<ReturnType<typeof loadGoalWorkflowPeerFacet>>;
interface PendingBinding {
  project: string;
  changeId: string;
  mode: "agent" | "direct";
  revisionHash: string;
  objective: string;
  postDeliverySelfCheck: boolean;
  peer: Peer;
  call?: { id: string; previousGoalId?: string; prefix: string[] };
  goalId?: string;
  successor?: ProjectGoalBinding["successor"];
  assertOriginalWindow?: () => void;
  removeAudit?: () => void;
}

function readObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function createdGoal(details: unknown): string | undefined {
  const result = readObject(details);
  const goalId = readObject(result?.goal)?.id;
  return result?.version === 3 && typeof goalId === "string" && goalId
    ? goalId
    : undefined;
}

function isHandoffHeld(binding: ProjectGoalBinding) {
  return !!binding.replan || binding.successor?.ready === false;
}

function preparedSuccessor(
  records: ReturnType<typeof projectRecords>,
  source: ProjectGoalBinding,
) {
  const replan = source.replan;
  if (!replan?.successorId) return;
  const next = records.readBinding(replan.successorId);
  if (
    !next ||
    next.changeId !== source.changeId ||
    next.mode !== source.mode ||
    next.successor?.sourceId !== source.goalId ||
    next.successor.handoffId !== replan.id
  )
    throw new Error("The exact prepared successor could not be confirmed.");
  return next;
}

function matchesDurableBinding(
  local: PendingBinding | undefined,
  durable: ProjectGoalBinding | undefined,
): boolean {
  return (
    local?.removeAudit !== undefined &&
    durable !== undefined &&
    !isHandoffHeld(durable) &&
    local.goalId === durable.goalId &&
    local.changeId === durable.changeId &&
    local.mode === durable.mode &&
    local.revisionHash === durable.revisionHash &&
    isDeepStrictEqual(local.successor, durable.successor)
  );
}

function tasksFrom(markdown: string | undefined) {
  if (!markdown) throw new Error("The reviewed change has no tasks.md.");
  const tasks = parseNativeTasksMarkdown(markdown);
  if (!tasks.length || tasks.length > 50 || duplicateTaskIds(tasks).length)
    throw new Error(
      "The reviewed change must contain 1–50 tasks with unique IDs.",
    );
  return tasks.map(({ id, title, verificationContract }) => ({
    id,
    title,
    ...(verificationContract
      ? { verification_contract: verificationContract }
      : {}),
  }));
}

function executionSteps(changeId: string, mode: ProjectGoalBinding["mode"]) {
  return [
    flowApplySteps(changeId),
    mode === "agent"
      ? [
          "Read the reviewed 委托编排 section in design.md. Delegate changes to opsx-worker and do not edit source in the main session.",
          "Pass applicable apply constraints and dependencies to each worker. Delegate project-writing checks too. Batch related tasks when useful. Explicitly name every assigned task ID, order, allowed scope and verification. Check required predecessor outputs before dispatching dependent work.",
          "After inspecting predecessor outputs, use native Subagents status and resume only by the exact owned run ID and worktree to continue the same worker context. If it cannot be resumed, hand the checked outputs, decisions and verification to a new worker; never guess a run ID.",
          "Parallelize only ready tasks whose actual writes and mutable resources do not overlap. Verify the integration of isolated work; when independence cannot be confirmed, run serially.",
          "Before updating a Goal-X task, verify that task against observable evidence such as actual changes, relevant check results or native run records. Use whatever evidence fits the task; leave it open if its own outcome cannot be confirmed. A successful batch does not automatically verify every task.",
        ].join(" ")
      : "Implement and verify directly in task order; update the original tasks through native Goal-X tools.",
    "Read requirements.md as the approved scope. Read the reviewed proposal, design and specs from disk before work. Never change it or request changes through planning tools during implementation; stop and report any conflict.",
    "Do not use a separate approval, per-task acceptance, or reporter tool.",
  ].join("\n\n");
}

function implementationObjective(
  changeId: string,
  mode: ProjectGoalBinding["mode"],
  revisionHash: string,
  launchId: string,
) {
  return [
    `Implement the OpenSpec change "${changeId}".`,
    `Reviewed specification: ${revisionHash}.`,
    `Implementation mode: ${mode}.`,
    `Launch identity: ${launchId}.`,
    "Read the reviewed proposal, design, specs and tasks. Verify your work and use Goal-X to track tasks. Goal-X's independent opsx-reviewer audits the actual execution window before completion. Treat user self-checks as delivery reminders, not user approval.",
  ].join("\n");
}

// A goal in a shared native pool may have no binding in this checkout. The
// existing generated objective is only a veto here, never proof of ownership.
function implementationHeader(objective: string) {
  return /^(Implement the OpenSpec change "([a-z0-9-]+)"\.\nReviewed specification: ([a-f0-9]{64})\.\nImplementation mode: (agent|direct)\.\nLaunch identity: [a-f0-9-]{36}\.)(?:\n|$)/.exec(
    objective,
  );
}

function isOpenSpecObjective(objective: string): boolean {
  return !!implementationHeader(objective);
}

function boundHeader(objective: string, binding: ProjectGoalBinding): string {
  const header = implementationHeader(objective);
  if (
    header?.[2] !== binding.changeId ||
    header[3] !== binding.revisionHash ||
    header[4] !== binding.mode
  )
    throw new Error(
      "The OpenSpec goal's identity header no longer matches its project binding.",
    );
  return header[1]!;
}

const MISSING_PROJECT_BINDING =
  "This Goal-X target belongs to an OpenSpec implementation, but its binding is missing in this project. Reopen its owning project and retry.";

type ControlFacet = Awaited<ReturnType<typeof loadGoalWorkflowControlFacet>>;
function missingBindingRefusal(
  facet: ControlFacet,
  sessionId: string,
  goalId: string,
): string | undefined {
  const control = facet.getGoalWorkflowControl(sessionId);
  if (!control)
    throw new Error("Could not confirm the native goal's project ownership.");
  if (control.getIdentity()?.goalId !== goalId) return;
  if (
    isOpenSpecObjective(readLogicalGoalSnapshot(sessionId, control).objective)
  )
    return MISSING_PROJECT_BINDING;
}

/** Current startup only; completed bindings live with the project, not this map. */
export function registerImplementationEntry(
  pi: ExtensionAPI,
  entry: Entry,
  inventory?: ReturnType<typeof registerCancelSubagentInventory>,
) {
  const pending = new Map<string, PendingBinding>();
  type NativeLease = Awaited<ReturnType<Entry["prepareResume"]>>;
  type SuccessorLaunch = {
    held: ProjectGoalBinding;
    identity: NonNullable<GoalWorkflowResumeEvent["identity"]>;
    lease: NativeLease;
    assertCurrent(): void;
  };
  const successorLaunches = new Map<string, SuccessorLaunch>();
  let observed: ExtensionContext | undefined;
  const notice = (message: string) => sendObservation(pi, NOTICE, message);
  const observe = (_event: unknown, ctx: ExtensionContext) => {
    observed = ctx;
  };
  let controlFacet: ControlFacet | undefined;
  pi.on("session_start", async (event, ctx) => {
    observe(event, ctx);
    try {
      controlFacet ??= await loadGoalWorkflowControlFacet();
    } catch {
      // Goal-X is optional; a real checkpoint without readable ownership is deferred.
    }
  });
  pi.on("session_tree", observe);

  function retire(_event: unknown, ctx: ExtensionContext) {
    const id = ctx.sessionManager.getSessionId();
    pending.get(id)?.removeAudit?.();
    pending.delete(id);
  }
  pi.on("session_tree", retire);
  // A before-switch handler may veto the switch. Keep the binding installed
  // until the runtime is actually replaced.
  pi.on("session_shutdown", retire);

  function current(
    ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
    binding: PendingBinding,
  ) {
    const sessionId = ctx.sessionManager.getSessionId();
    const activity = entry.activity(ctx);
    if (
      pending.get(sessionId) !== binding ||
      activity?.mode !== binding.mode ||
      activity.changeId !== binding.changeId ||
      activity.project !== binding.project
    )
      throw new Error("Implementation mode or ownership changed.");
    activity.assertCurrent();
    binding.assertOriginalWindow?.();
    return sessionId;
  }

  function isCandidateGoal(
    ctx: ExtensionContext,
    binding: PendingBinding,
    goalId?: string,
  ): boolean {
    try {
      const id = ctx.sessionManager.getSessionId();
      const logical = readLogicalGoalSnapshot(
        id,
        readGoalWorkflowService(binding.peer, id),
      );
      return (
        (!goalId || logical.identity.goalId === goalId) &&
        logical.objective === binding.objective
      );
    } catch {
      return false;
    }
  }

  pi.events?.on(GOAL_AUTO_CONTINUE_GATE_EVENT, (data: unknown) => {
    const event = readObject(data);
    if (
      !observed ||
      event?.version !== 1 ||
      typeof event.sessionId !== "string" ||
      typeof event.goalId !== "string" ||
      typeof event.defer !== "function" ||
      observed.sessionManager.getSessionId() !== event.sessionId
    )
      return;
    const binding = pending.get(event.sessionId);
    const reply = event.defer;
    const defer = (reason: string) => reply({ owner: "pi-openspec-x", reason });
    let durable: ProjectGoalBinding | undefined;
    try {
      durable = projectRecords(observed.cwd).readBinding(event.goalId);
    } catch (error) {
      const reason =
        error instanceof Error
          ? error.message
          : "OpenSpec binding read failed.";
      // Register the synchronous veto before reporting: a UI error cannot permit dispatch.
      defer(reason);
      observed.ui.notify(reason, "error");
      return;
    }
    try {
      if (binding && matchesDurableBinding(binding, durable)) {
        current(observed, binding);
        return;
      }
      if (!durable) {
        if (!controlFacet) {
          defer("OpenSpec could not confirm the goal's project ownership.");
          return;
        }
        const reason = missingBindingRefusal(
          controlFacet,
          event.sessionId,
          event.goalId,
        );
        if (reason) {
          defer(reason);
          return;
        }
      }
      if (
        durable ||
        binding?.goalId === event.goalId ||
        (binding && isCandidateGoal(observed, binding, event.goalId))
      ) {
        defer(
          "The OpenSpec goal needs its confirmed implementation policy and native audit.",
        );
      }
    } catch {
      // Pi may swallow listener errors; register the veto synchronously.
      defer(
        "OpenSpec could not confirm the goal binding or implementation policy.",
      );
    }
  });

  pi.events?.on("pi-goal:before-workflow-tweak:v1", (raw) => {
    const event = raw as GoalWorkflowTweakRequest;
    if (event?.version !== 1 || typeof event.reject !== "function") return;
    try {
      const binding = projectRecords(event.cwd).readBinding(event.goalId);
      if (!binding && controlFacet) {
        const reason = missingBindingRefusal(
          controlFacet,
          event.sessionId,
          event.goalId,
        );
        if (reason) event.reject(reason);
      }
      if (!binding) return;
      if (isHandoffHeld(binding)) {
        event.reject(
          "This OpenSpec goal is paused for replanning. Use explicit implement after a current independent review.",
        );
        return;
      }
      if (!controlFacet)
        throw new Error(
          "Could not confirm the native goal's project ownership.",
        );
      const control = readGoalWorkflowService(controlFacet, event.sessionId);
      const snapshot = readLogicalGoalSnapshot(event.sessionId, control);
      if (
        snapshot.identity.goalId !== event.goalId ||
        typeof event.objective !== "string" ||
        boundHeader(snapshot.objective, binding) !==
          implementationHeader(event.objective)?.[1]
      )
        event.reject(
          "Native tweak must preserve the four-line OpenSpec goal identity header. Use /opsx:flow plan to change the reviewed specification.",
        );
    } catch (error) {
      event.reject(
        error instanceof Error
          ? error.message
          : "Could not confirm OpenSpec goal ownership; tweak was not applied.",
      );
    }
  });

  async function checkNativeMutation(
    ctx: ExtensionContext,
    completion: boolean,
  ) {
    const sessionId = ctx.sessionManager.getSessionId();
    const leaf = ctx.sessionManager.getLeafId();
    try {
      const records = projectRecords(ctx.cwd);
      const assertContext = () => {
        if (
          ctx.sessionManager.getSessionId() !== sessionId ||
          ctx.sessionManager.getLeafId() !== leaf
        )
          throw new Error(
            "Goal completion context changed; retry on the current branch.",
          );
      };
      const binding = pending.get(sessionId);
      let goalId: string | undefined;
      let peer: ControlFacet;
      try {
        peer =
          binding?.peer ??
          controlFacet ??
          (await loadGoalWorkflowControlFacet());
        assertContext();
        goalId = readGoalWorkflowService(peer, sessionId).getIdentity()?.goalId;
      } catch (error) {
        assertContext();
        // Report a binding storage fault even when the native peer is unavailable.
        records.hasBindings();
        const native = ctx.sessionManager
          .getBranch()
          .findLast(
            (row) =>
              row.type === "custom" && row.customType === "pi-goal-focus",
          );
        const focus =
          native?.type === "custom" ? readObject(native.data) : undefined;
        // Only an explicitly cleared focus can fall back without a native
        // snapshot; a branch ID alone cannot classify a shared-pool goal.
        if (!binding && focus?.version === 1 && focus.focusedGoalId === null)
          return;
        throw error;
      }
      // With no logical focus the original tool cannot complete a goal.
      if (!goalId) return;
      const durable = records.readBinding(goalId);
      if (!durable) {
        const reason = missingBindingRefusal(peer, sessionId, goalId);
        if (reason) throw new Error(reason);
      }
      if (
        !durable &&
        binding?.goalId !== goalId &&
        !(binding && isCandidateGoal(ctx, binding, goalId))
      )
        return;
      if (!completion) {
        if (durable && isHandoffHeld(durable))
          throw new Error(
            "This OpenSpec goal is paused for replanning; its history cannot be edited during handoff.",
          );
        return;
      }
      if (!binding || !matchesDurableBinding(binding, durable))
        throw new Error(
          "OpenSpec has not confirmed the native audit for this goal. Restore the bound implementation before requesting completion.",
        );
      current(ctx, binding);
    } catch (error) {
      return {
        block: true as const,
        reason:
          error instanceof Error
            ? error.message
            : "OpenSpec goal ownership could not be confirmed.",
      };
    }
  }

  pi.on("tool_call", (event, ctx) => {
    if (
      ["update_goal", "update_goal_task", "set_goal_tasks"].includes(
        event.toolName,
      )
    )
      return checkNativeMutation(
        ctx,
        event.toolName === "update_goal" &&
          readObject(event.input)?.status === "complete",
      );
    const sessionId = ctx.sessionManager.getSessionId();
    const binding = pending.get(sessionId);
    if (!binding) return;
    if (event.toolName !== "create_goal") return;
    const objective = readObject(event.input)?.objective;
    if (binding.goalId && objective !== binding.objective) return;
    try {
      current(ctx, binding);
      if (binding.call || binding.goalId || objective !== binding.objective)
        return {
          block: true,
          reason:
            "Use the single exact create_goal request from the committed implementation instructions.",
        };
      const previousGoalId = readGoalWorkflowService(
        binding.peer,
        sessionId,
      ).getIdentity()?.goalId;
      binding.call = {
        id: event.toolCallId,
        previousGoalId,
        prefix: ctx.sessionManager.getBranch().map((row) => row.id),
      };
    } catch (error) {
      return {
        block: true,
        reason:
          error instanceof Error
            ? error.message
            : "Implementation context could not be confirmed.",
      };
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "create_goal") return;
    const sessionId = ctx.sessionManager.getSessionId();
    const binding = pending.get(sessionId);
    const call = binding?.call;
    if (!binding || call?.id !== event.toolCallId) return;
    const goalId = !event.isError ? createdGoal(event.details) : undefined;
    if (!goalId || goalId === call.previousGoalId) {
      binding.call = undefined;
      return;
    }
    try {
      current(ctx, binding);
      const branch = ctx.sessionManager.getBranch();
      const focus = branch
        .slice(call.prefix.length)
        .findLast(
          (row) => row.type === "custom" && row.customType === "pi-goal-focus",
        );
      const data =
        focus?.type === "custom" ? readObject(focus.data) : undefined;
      const logical = readLogicalGoalSnapshot(
        sessionId,
        readGoalWorkflowService(binding.peer, sessionId),
      );
      if (
        !call.prefix.every((id, index) => branch[index]?.id === id) ||
        data?.reason !== "created" ||
        data.focusedGoalId !== goalId ||
        logical.identity.goalId !== goalId ||
        logical.objective !== binding.objective
      )
        throw new Error(
          "Cannot confirm that create_goal created the focused OpenSpec goal.",
        );
      const durable = {
        goalId,
        changeId: binding.changeId,
        mode: binding.mode,
        revisionHash: binding.revisionHash,
      };
      binding.goalId = goalId;
      projectRecords(binding.project).bindGoal(durable);
      binding.removeAudit = await installAudit(ctx, binding, durable, () =>
        current(ctx, binding),
      );
      binding.call = undefined;
    } catch (error) {
      // Pause only the freshly created goal, not an unrelated focus that may
      // have replaced it during installation. Never authorize it to run.
      let pauseReason: string | undefined;
      if (binding.goalId === goalId && isCandidateGoal(ctx, binding, goalId)) {
        const service = readGoalWorkflowService(binding.peer, sessionId);
        const identity = service.getIdentity();
        if (identity?.goalId === goalId && identity.status !== "complete") {
          const paused = await service.request({
            kind: "pause",
            identity,
            reason: "OpenSpec goal binding or audit was not confirmed.",
          });
          if (!paused.ok) pauseReason = paused.reason;
        }
      }
      ctx.abort();
      if (pauseReason) notice(`Could not confirm native pause: ${pauseReason}`);
      notice(
        `OpenSpec goal binding or audit is not ready: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
  });

  function installAudit(
    ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
    binding: PendingBinding,
    durable: ProjectGoalBinding,
    assertCurrent: () => void,
    preparingBinding?: ProjectGoalBinding,
  ) {
    const sessionId = ctx.sessionManager.getSessionId();
    return installImplementationAudit({
      sessionId,
      project: binding.project,
      binding: durable,
      preparingBinding,
      assertCurrent,
      onCompleted() {
        void entry
          .release(ctx, durable)
          .then((released) => {
            if (!released) {
              notice(
                `Goal-X completed ${binding.changeId}, but mode cleanup was not confirmed. OpenSpec archive guidance is withheld.`,
              );
              return;
            }
            binding.removeAudit?.();
            if (pending.get(sessionId) === binding) pending.delete(sessionId);
            notice(
              `Independent audit approved and Goal-X completed ${binding.changeId}. You may archive the OpenSpec change.` +
                (binding.postDeliverySelfCheck
                  ? "\nOptional post-delivery self-check: follow the reviewed proposal to verify the result yourself. User confirmation has not been recorded."
                  : ""),
            );
          })
          .catch((error: unknown) => {
            notice(
              `Goal-X completed ${binding.changeId}, but mode cleanup failed: ${error instanceof Error ? error.message : "unknown error"}`,
            );
          });
      },
    });
  }

  async function prepareResume(
    event: GoalWorkflowResumeEvent,
    stored: ProjectGoalBinding,
    launch?: SuccessorLaunch,
  ): Promise<GoalWorkflowResumePreparation> {
    const durable: ProjectGoalBinding =
      launch && stored.successor
        ? { ...stored, successor: { ...stored.successor, ready: true } }
        : stored;
    const { sessionManager, cwd, identity, signal, sessionId, goalId } = event;
    const records = projectRecords(cwd);
    const ctx = { sessionManager, cwd };
    const prefix = sessionManager.getBranch().map(({ id }) => id);
    const sessionFile = sessionManager.getSessionFile();
    const reviewed = readPlanRevision(cwd, durable.changeId);
    const project = reviewed.projectRoot;
    const peer = await loadGoalWorkflowPeerFacet();
    const service = readGoalWorkflowService(peer, sessionId);
    const snapshot = () => readLogicalGoalSnapshot(sessionId, service);
    const assertWindow = stored.successor
      ? await confirmOriginalWindow(event, goalId)
      : undefined;
    const assertBinding = () => {
      if (durable.mode === "direct")
        entry.explore?.assertDirectResume(sessionId);
      const logical = snapshot();
      launch?.assertCurrent();
      assertWindow?.();
      const branch = sessionManager.getBranch();
      if (
        signal.aborted ||
        sessionManager.getSessionId() !== sessionId ||
        sessionManager.getSessionFile() !== sessionFile ||
        !prefix.every((id, i) => branch[i]?.id === id) ||
        !identity ||
        logical.turnBuffered ||
        !isDeepStrictEqual(logical.identity, identity) ||
        !isDeepStrictEqual(records.readBinding(goalId), stored) ||
        readPlanRevision(cwd, durable.changeId).revisionHash !==
          durable.revisionHash ||
        projectRecords(cwd).readReview(durable.changeId, durable.revisionHash)
          ?.verdict !== "OKAY"
      )
        throw new Error(
          "The focused OpenSpec goal or reviewed specification could not be confirmed for recovery.",
        );
      return logical;
    };
    const logical = assertBinding();
    const existing = pending.get(sessionId);
    if (existing?.goalId === goalId && existing.removeAudit) {
      current(ctx, existing);
      return {
        ok: true,
        isCurrent: () => {
          assertBinding();
          current(ctx, existing);
          return true;
        },
        release() {},
      };
    }
    if (existing)
      throw new Error(
        "Another OpenSpec implementation is pending in this session.",
      );
    const binding: PendingBinding = {
      ...durable,
      project,
      assertOriginalWindow: assertWindow,
      objective: logical.objective,
      postDeliverySelfCheck:
        reviewed.revisionHash === durable.revisionHash &&
        reviewed.postDeliverySelfCheck === true,
      peer,
    };
    pending.set(sessionId, binding);
    let lease = launch?.lease;
    const release = async () => {
      binding.removeAudit?.();
      if (pending.get(sessionId) === binding) pending.delete(sessionId);
      if ((await lease?.release()) === false)
        throw new Error("OpenSpec recovery policy could not be restored.");
    };
    try {
      const prepared =
        lease ??
        (await entry.prepareResume(
          durable.changeId,
          durable.mode,
          ctx,
          signal,
        ));
      lease = prepared;
      assertBinding();
      binding.removeAudit = await installAudit(
        ctx,
        binding,
        durable,
        () => {
          prepared.assertCurrent();
          assertWindow?.();
          if (pending.get(sessionId) !== binding)
            throw new Error("OpenSpec recovery ownership changed.");
        },
        launch ? stored : undefined,
      );
      assertBinding();
      prepared.assertCurrent();
      return {
        ok: true,
        isCurrent() {
          assertBinding();
          prepared.assertCurrent();
          return pending.get(sessionId) === binding;
        },
        // A successor remains non-dispatchable until the explicit command has
        // confirmed both native persistence and the project binding.
        onResumed: launch ? undefined : prepared.activate,
        release,
      };
    } catch (error) {
      await release();
      throw error;
    }
  }

  pi.events?.on(BEFORE_RESUME, (raw) => {
    const event = raw as GoalWorkflowResumeEvent;
    if (event?.version !== 1 || typeof event.prepare !== "function") return;
    function refuse(reason: string) {
      event.prepare(async () => ({ ok: false, reason }));
    }
    let durable: ProjectGoalBinding | undefined;
    try {
      durable = projectRecords(event.cwd).readBinding(event.goalId);
      if (!durable && controlFacet) {
        const control = readGoalWorkflowService(controlFacet, event.sessionId);
        const native = readLogicalGoalSnapshot(event.sessionId, control);
        if (!isDeepStrictEqual(native.identity, event.identity))
          throw new Error(
            "Could not confirm the native goal's project ownership.",
          );
        if (isOpenSpecObjective(native.objective))
          refuse(MISSING_PROJECT_BINDING);
        return;
      }
    } catch (error) {
      refuse(
        error instanceof Error
          ? error.message
          : "OpenSpec goal ownership could not be confirmed.",
      );
      return;
    }
    if (!durable) {
      refuse("Could not confirm the native goal's project ownership.");
      return;
    }
    const selected = durable;
    const candidate = successorLaunches.get(event.sessionId);
    const launch =
      candidate &&
      isDeepStrictEqual(candidate.held, selected) &&
      isDeepStrictEqual(candidate.identity, event.identity)
        ? candidate
        : undefined;
    if (launch) successorLaunches.delete(event.sessionId);
    event.prepare(async () => {
      if (isHandoffHeld(selected) && !launch)
        return {
          ok: false,
          reason:
            "This OpenSpec goal is paused for replanning. Use explicit implement after a current independent review.",
        };
      return prepareResume(event, selected, launch);
    });
  });

  async function resume(ctx: ExtensionContext, changeId?: string) {
    const capability = await import(RESUME_MODULE);
    if (capability.GOAL_WORKFLOW_RESUME_VERSION !== 1)
      throw new Error(
        "Goal-X does not provide the supported pre-resume policy event.",
      );
    const sessionId = ctx.sessionManager.getSessionId();
    const service = readGoalWorkflowService(
      await loadGoalWorkflowPeerFacet(),
      sessionId,
    );
    const { identity } = readLogicalGoalSnapshot(sessionId, service);
    const durable = projectRecords(ctx.cwd).readBinding(identity.goalId);
    if (!durable || (changeId && durable.changeId !== changeId))
      throw new Error(
        "Focus the native Goal-X goal bound to this OpenSpec change before resuming.",
      );
    // The existing direct binding can resume without acquiring another lease.
    // Restore the operator selection before native scheduling in either path.
    const finish = await entry.explore?.begin(ctx);
    try {
      const result = await service.request({
        kind: "resume",
        identity,
        reason: "Explicit OpenSpec flow resume.",
      });
      if (!result.ok) throw new Error(result.reason);
      await finish?.(true);
      return `Goal-X resumed ${durable.changeId} (${durable.mode}).`;
    } catch (error) {
      await finish?.(false);
      throw error;
    }
  }

  async function inspectReplan(changeId: string, ctx: ExtensionContext) {
    const id = ctx.sessionManager.getSessionId();
    const file = ctx.sessionManager.getSessionFile();
    const branch = ctx.sessionManager.getBranch().map(({ id }) => id);
    const active = pending.get(id);
    const records = projectRecords(ctx.cwd);
    if (!active && !records.hasBindings()) return false;
    const peer = active?.peer ?? (await loadGoalWorkflowControlFacet());
    const service = peer.getGoalWorkflowControl(id);
    const focused = service?.getIdentity();
    const durable = focused && records.readBinding(focused.goalId);
    if (!active && (!durable || focused?.status === "complete")) {
      const hasOpenBinding = await loadOpenGoalBindingCheck();
      const now = ctx.sessionManager.getBranch();
      if (
        ctx.sessionManager.getSessionId() !== id ||
        ctx.sessionManager.getSessionFile() !== file ||
        !branch.every((entryId, i) => now[i]?.id === entryId) ||
        pending.has(id) ||
        !isDeepStrictEqual(service?.getIdentity(), focused)
      )
        throw new Error(
          "Replanning context changed; retry in the current session.",
        );
      const unfinished = records.findPendingReplan(changeId);
      if (unfinished?.replan?.successorId)
        throw new Error(
          `A successor is already prepared. ${retryPreparedImplementation(changeId)}`,
        );
      if (
        unfinished ||
        hasOpenBinding(ctx, records.bindingsForChange(changeId))
      )
        throw new Error(
          "Focus the existing OpenSpec goal for this change before replanning; resume its bound implementation first if needed.",
        );
      return false;
    }
    return { id, file, branch, active, records, service, focused, durable };
  }

  async function assertAgentCreation(changeId: string, ctx: ExtensionContext) {
    const cwd = ctx.cwd;
    const state = await inspectReplan(changeId, ctx);
    if (state) {
      if (
        state.durable?.successor?.ready === false ||
        state.durable?.replan?.successorId
      )
        throw new Error(retryPreparedImplementation(state.durable.changeId));
      throw new Error(
        "An implementation is bound or pending. Restore the original goal before replanning; cannot create a new change.",
      );
    }
    if (ctx.cwd !== cwd || pending.has(ctx.sessionManager.getSessionId()))
      throw new Error("OpenSpec creation context changed.");
  }

  async function replan(
    changeId: string,
    ctx: ExtensionContext,
    message?: string,
  ) {
    const state = await inspectReplan(changeId, ctx);
    if (!state) return false;
    const { id, file, branch, records, service, focused, durable } = state;
    let { active } = state;
    if (durable?.successor?.ready === false || durable?.replan?.successorId)
      throw new Error(
        `A successor is already prepared. ${retryPreparedImplementation(durable.changeId)}`,
      );
    if (
      !service ||
      !focused ||
      !durable ||
      durable.changeId !== changeId ||
      !inventory ||
      (active && active.goalId !== focused.goalId)
    )
      throw new Error(
        "Focus the current session's bound implementation of this change before replanning.",
      );
    if (!durable.replan && (!active || !matchesDurableBinding(active, durable)))
      throw new Error(
        "The current implementation binding cannot be confirmed. Restore the bound implementation before requesting replanning.",
      );
    if (durable.replan && durable.replan.sessionId !== id)
      throw new Error("Reopen the session that began replanning this goal.");
    let expected = durable;
    function assertContext() {
      const now = service?.getIdentity();
      const currentBranch = ctx.sessionManager.getBranch();
      if (
        ctx.sessionManager.getSessionId() !== id ||
        ctx.sessionManager.getSessionFile() !== file ||
        !branch.every((entryId, i) => currentBranch[i]?.id === entryId) ||
        pending.get(id) !== active ||
        !now ||
        now.goalId !== expected.goalId ||
        now.focusRevision !== focused?.focusRevision ||
        !["active", "paused"].includes(now.status) ||
        !isDeepStrictEqual(records.readBinding(expected.goalId), expected)
      )
        throw new Error(
          "Replanning context changed; the goal was not resumed.",
        );
      return now;
    }
    if (!ctx.isIdle())
      throw new Error(
        "Wait for this session to become idle before replanning.",
      );
    const before = assertContext();
    const source = readLogicalGoalSnapshot(id, service);
    if (!isDeepStrictEqual(source.identity, before))
      throw new Error(
        "The OpenSpec source identity changed before replanning.",
      );
    boundHeader(source.objective, durable);
    if (!durable.replan && active) current(ctx, active);
    const assertWindow = await confirmOriginalWindow(ctx, durable.goalId);
    const work = await inventory.prepareRollback(ctx, () => {
      assertContext();
      assertWindow();
    });
    // Reject known or unverifiable activity without requesting stops.
    await work.assertSettled();
    work.assertUnchanged();
    if (!ctx.isIdle() || !isDeepStrictEqual(assertContext(), before))
      throw new Error(
        "The native goal changed during preparation; retry replanning.",
      );
    if (!durable.replan) expected = records.beginReplan(durable, id);
    const paused = await service.request({
      kind: "pause",
      identity: before,
      reason: "Pause the original target for OpenSpec replanning.",
    });
    if (!paused.ok) throw new Error(paused.reason);
    await work.assertSettled();
    work.assertUnchanged();
    if (assertContext().status !== "paused")
      throw new Error("Native pause was not confirmed.");
    if (!(await entry.release(ctx, expected)))
      throw new Error(
        "The old implementation policy could not be released; the target stays paused.",
      );
    work.assertUnchanged();
    active?.removeAudit?.();
    pending.delete(id);
    active = undefined;
    const replan = expected.replan;
    if (!replan) throw new Error("The paused replan could not be confirmed.");
    entry.start(
      changeId,
      ctx,
      undefined,
      false,
      {
        id: replan.id,
        assertPaused() {
          work.assertUnchanged();
          if (assertContext().status !== "paused")
            throw new Error("The original goal is no longer paused.");
        },
      },
      message,
    );
    return true;
  }

  async function continueReplan(args: string, ctx: ExtensionContext) {
    const requested = parseImplementationRequest(args);
    const id = ctx.sessionManager.getSessionId();
    const records = projectRecords(ctx.cwd);
    if (!records.hasBindings()) return false;
    const prefix = ctx.sessionManager.getBranch().map(({ id }) => id);
    const file = ctx.sessionManager.getSessionFile();
    const control = await loadGoalWorkflowControlFacet();
    const assertContext = () => {
      const branch = ctx.sessionManager.getBranch();
      if (
        ctx.sessionManager.getSessionId() !== id ||
        ctx.sessionManager.getSessionFile() !== file ||
        !prefix.every((entry, i) => branch[i]?.id === entry)
      )
        throw new Error("The continuation session or branch changed.");
    };
    assertContext();
    const service = control.getGoalWorkflowControl(id);
    let identity = service?.getIdentity();
    const focused = identity && records.readBinding(identity.goalId);
    const candidate =
      focused?.changeId === requested.changeId && focused.replan
        ? focused
        : focused?.changeId === requested.changeId &&
            focused.successor?.ready === false
          ? records.readBinding(focused.successor.sourceId)
          : records.findPendingReplan(requested.changeId);
    if (!candidate?.replan) {
      if (focused && isHandoffHeld(focused))
        throw new Error("Focus the paused OpenSpec goal being replanned.");
      const hasOpenBinding = await loadOpenGoalBindingCheck();
      assertContext();
      const successors = records
        .bindingsForChange(requested.changeId)
        .filter((binding) => binding.successor !== undefined);
      if (hasOpenBinding(ctx, successors))
        throw new Error(
          "This change already has an open successor. Focus and resume that goal instead of creating another one.",
        );
      return false;
    }
    const { replan } = candidate;
    if (!service?.handoffPaused || !inventory)
      throw new Error(
        "Goal-X successor handoff or the Subagents inventory is unavailable.",
      );
    if (replan.sessionId !== id)
      throw new Error("Reopen the session that began replanning this goal.");
    if (
      candidate.changeId !== requested.changeId ||
      (requested.mode && requested.mode !== candidate.mode)
    )
      throw new Error(
        "Replanning must continue the same change and implementation mode.",
      );
    const sourceFocused = identity?.goalId === candidate.goalId;
    if (
      (sourceFocused && identity?.status !== "paused") ||
      (!sourceFocused &&
        (!replan.successorId ||
          (identity && identity.goalId !== replan.successorId)))
    )
      throw new Error(
        "Focus the original paused goal or its prepared successor before implementing.",
      );
    if (!ctx.isIdle())
      throw new Error("Wait for the session to become idle before handoff.");
    const prepared = preparedSuccessor(records, candidate);
    const reviewed = await prepareImplementation(
      `--${candidate.mode} ${candidate.changeId}`,
      ctx,
      { id: replan.id, preparedRevision: prepared?.revisionHash },
    );
    if (!reviewed || reviewed.plan.revisionHash === candidate.revisionHash)
      throw new Error(
        "A new reviewed specification is required for the successor.",
      );
    const tasks = tasksFrom(reviewed.plan.tasksMarkdown);
    const activity = entry.planning(ctx);
    if (
      activity &&
      (activity.changeId !== candidate.changeId ||
        activity.replanId !== replan.id)
    )
      throw new Error("Another OpenSpec plan owns this session.");
    if (focused?.successor && !sourceFocused) {
      if (
        !identity ||
        replan.successorId !== focused.goalId ||
        focused.successor.handoffId !== replan.id ||
        focused.successor.sourceId !== candidate.goalId ||
        focused.revisionHash !== reviewed.plan.revisionHash
      )
        throw new Error("The exact prepared successor could not be confirmed.");
      if (identity.status === "active" && !focused.successor.ready) {
        // Native resume may have committed before the process could finish the
        // binding. Its work remains gated. Retry from a native paused state.
        const paused = await service.request({
          kind: "pause",
          identity,
          reason: "Finish an interrupted OpenSpec successor handoff.",
        });
        if (!paused.ok) throw new Error(paused.reason);
        identity = paused.identity;
      }
      if (identity.status !== "paused")
        throw new Error("The prepared successor is not paused.");
    }
    let source = candidate;
    const assertReviewed = () => {
      assertContext();
      reviewed.assertReviewed(ctx);
      if (!isDeepStrictEqual(records.readBinding(source.goalId), source))
        throw new Error("The original goal's pending replan changed.");
    };
    const work = await inventory.prepareRollback(ctx, assertReviewed);
    await work.assertSettled();
    if (
      activity &&
      !(await entry.release(ctx, { changeId: source.changeId, mode: "plan" }))
    )
      throw new Error(
        "Planner cleanup is unconfirmed; the handoff did not start.",
      );
    const finish = await entry.explore?.begin(ctx);
    const lease = await entry
      .prepareResume(
        source.changeId,
        source.mode,
        ctx,
        new AbortController().signal,
      )
      .catch(async (error) => {
        await finish?.(false);
        throw error;
      });
    let succeeded = false;
    try {
      const assertCurrent = () => {
        work.assertUnchanged();
        assertReviewed();
        lease.assertCurrent();
      };
      await work.assertSettled();
      assertCurrent();
      let held: ProjectGoalBinding | undefined;
      const request = {
        version: 1 as const,
        handoffId: replan.id,
        objective: implementationObjective(
          source.changeId,
          source.mode,
          reviewed.plan.revisionHash,
          replan.id,
        ),
        tasks,
        assertCurrent,
        bindPrepared(goalId: string) {
          assertCurrent();
          const bound = records.bindSuccessor(
            source,
            goalId,
            reviewed.plan.revisionHash,
          );
          source = bound.original;
          held = bound.next;
        },
      };
      const result = await service.handoffPaused(
        ctx,
        sourceFocused && identity
          ? { ...request, source: identity }
          : {
              ...request,
              recover: true,
              source: { goalId: source.goalId, sessionId: id },
            },
      );
      if (!result.ok) throw new Error(result.reason);
      assertCurrent();
      if (
        held?.goalId !== result.identity.goalId ||
        result.identity.status !== "paused"
      )
        throw new Error("The prepared successor binding is unconfirmed.");
      successorLaunches.set(id, {
        held,
        identity: result.identity,
        lease,
        assertCurrent,
      });
      let resumed: Awaited<ReturnType<typeof service.request>>;
      try {
        resumed = await service.request({
          kind: "resume",
          identity: result.identity,
          reason: "Explicit implementation of the reviewed successor.",
        });
      } finally {
        successorLaunches.delete(id);
      }
      if (!resumed.ok) throw new Error(resumed.reason);
      assertCurrent();
      const installed = pending.get(id);
      if (
        resumed.identity.goalId !== held.goalId ||
        !installed?.removeAudit ||
        installed.goalId !== held.goalId
      )
        throw new Error("The bound successor launch is unconfirmed.");
      records.confirmSuccessor(held);
      lease.activate();
      await finish?.(true);
      succeeded = true;
      pi.sendMessage(
        {
          customType: "pi-openspec-x/implement-successor",
          display: true,
          content: executionSteps(source.changeId, source.mode),
        },
        { triggerTurn: false },
      );
      notice(
        `Goal-X archived the original goal without rollback and started successor ${held.goalId} for ${source.changeId} (${source.mode}).`,
      );
      return true;
    } finally {
      if (!succeeded) {
        const candidate = pending.get(id);
        if (candidate?.successor?.handoffId === replan.id) {
          candidate.removeAudit?.();
          pending.delete(id);
        }
        try {
          assertContext();
          const now = service.getIdentity();
          if (
            now?.status === "active" &&
            now.goalId === source.replan?.successorId
          ) {
            const paused = await service.request({
              kind: "pause",
              identity: now,
              reason: "The OpenSpec successor handoff did not commit.",
            });
            if (!paused.ok) notice(paused.reason);
          }
        } catch (error) {
          notice(
            `Could not recheck the interrupted successor: ${error instanceof Error ? error.message : String(error)}`,
          );
        } finally {
          if (!(await lease.release().finally(() => finish?.(false))))
            notice(
              "The successor did not start and mode cleanup could not be confirmed.",
            );
        }
      }
    }
  }

  async function start(args: string, ctx: ExtensionContext) {
    const sessionId = ctx.sessionManager.getSessionId();
    if (pending.has(sessionId))
      throw new Error(
        "An implementation is already active or pending in this session.",
      );
    if (await continueReplan(args, ctx)) return;
    const request = await prepareImplementation(args, ctx);
    if (!request) {
      notice("No implementation mode selected. Nothing started.");
      return;
    }
    const { changeId, mode, plan, assertReviewed } = request;
    requireGoalXSupport();
    const peer = await loadGoalWorkflowPeerFacet();
    const service = readGoalWorkflowService(peer, sessionId);
    const focused = service.getIdentity();
    const held = focused && projectRecords(ctx.cwd).readBinding(focused.goalId);
    if (held && isHandoffHeld(held))
      throw new Error(
        "The focused OpenSpec goal is paused for replanning; no replacement goal was created.",
      );
    const tasks = tasksFrom(assertReviewed(ctx).tasksMarkdown);
    if (pending.has(sessionId))
      throw new Error(
        "An implementation is already active or pending in this session.",
      );
    const objective = implementationObjective(
      changeId,
      mode,
      plan.revisionHash,
      randomUUID(),
    );
    const binding: PendingBinding = {
      project: plan.projectRoot,
      changeId,
      mode,
      revisionHash: plan.revisionHash,
      objective,
      postDeliverySelfCheck: plan.postDeliverySelfCheck === true,
      peer,
    };
    pending.set(sessionId, binding);
    try {
      const planner = entry.planning(ctx);
      if (planner && planner.changeId !== changeId)
        throw new Error("A different change is being planned.");
      assertReviewed(ctx);
      entry.start(changeId, ctx, {
        mode,
        assertReviewed,
        onFailed() {
          if (pending.get(sessionId) === binding) pending.delete(sessionId);
        },
        instructions(policy) {
          return [
            `Implement ${changeId} as ${mode}. ${mode === "agent" ? renderAppliedWriteBoundary(policy) : "Keep the operator's existing permissions."}`,
            "Create exactly one native goal using create_goal and the exact payload below. The user has explicitly requested this goal.",
            JSON.stringify({ objective }),
            "After Goal-X confirms the goal, set its task list with set_goal_tasks using:",
            JSON.stringify({ tasks, block_completion: true }),
            executionSteps(changeId, mode),
          ].join("\n\n");
        },
      });
    } catch (error) {
      if (pending.get(sessionId) === binding) pending.delete(sessionId);
      throw error;
    }
  }

  function prepareClear(ctx: ExtensionContext, goal: ProjectGoalBinding) {
    if (isHandoffHeld(goal))
      throw new Error(
        "OpenSpec successor handoff is pending; no stopping, rollback or archival was attempted.",
      );
    const id = ctx.sessionManager.getSessionId();
    const owned = pending.get(id);
    if (
      owned &&
      (owned.goalId !== goal.goalId ||
        owned.changeId !== goal.changeId ||
        owned.mode !== goal.mode ||
        owned.revisionHash !== goal.revisionHash)
    )
      throw new Error(
        "Another OpenSpec implementation owns this session; nothing was cleared.",
      );
    const token = entry.clearOwner(ctx, goal);
    const assertOwner = () => {
      if (
        ctx.sessionManager.getSessionId() !== id ||
        pending.get(id) !== owned ||
        entry.clearOwner(ctx, goal) !== token
      )
        throw new Error(
          "OpenSpec implementation ownership changed; nothing was cleared.",
        );
    };
    return {
      assertOwner,
      beginClear: () => entry.explore?.begin(ctx, "cancel"),
      async release() {
        assertOwner();
        const restored = await entry.release(ctx, goal);
        if (!restored || pending.get(id) !== owned) return false;
        owned?.removeAudit?.();
        pending.delete(id);
        return true;
      },
    };
  }

  return { start, resume, prepareClear, replan, assertAgentCreation };
}
