import type {
  AgentToolResult,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { GoalCore } from "./goal-state.ts";
import {
  getGoalWorkflowControl,
  type GoalWorkflowControl,
  type GoalWorkflowIdentity,
} from "./goal-workflow-control.ts";

export const GOAL_WORKFLOW_GUARD_VERSION = 1;
export const GOAL_WORKFLOW_AUDIT_ADMISSION_VERSION = 1;
export interface GoalWorkflowAuditLaunch {
  readonly requestId: string;
  readonly ownerRunId: string;
  readonly nodeId: string;
  readonly agent: string;
}
export type GoalWorkflowAuditAdmission = (request: GoalWorkflowAuditLaunch) => boolean;
export const GOAL_WORKFLOW_GUARD_BUDGET_MS = 1000;
export type GoalWorkflowGuardDecision =
  | { readonly ok: true; readonly onCommitted?: () => void; readonly beforeAuditLaunch?: GoalWorkflowAuditAdmission }
  | { readonly ok: false; readonly reason: string };
type GuardCheck =
  | { readonly ok: true; stillCurrent(): boolean; committed(): void; admitAudit?: GoalWorkflowAuditAdmission }
  | { readonly ok: false; readonly reason: string };
export type GoalWorkflowGuardStage = "before-audit" | "before-commit";
/** Supplied only by the native successful audit path immediately before commit. */
export interface GoalWorkflowAuditApproval {
  readonly auditId: string;
  readonly agent: string;
}
export interface GoalWorkflowGuardContext {
  readonly sessionId: string;
  readonly cwd: string;
  readonly leafId: string | null;
  readonly stage: GoalWorkflowGuardStage;
  readonly auditApproval?: GoalWorkflowAuditApproval;
  readonly signal: AbortSignal;
}
export type GoalWorkflowGuardPredicate = (
  identity: GoalWorkflowIdentity,
  context: GoalWorkflowGuardContext,
) => GoalWorkflowGuardDecision | Promise<GoalWorkflowGuardDecision>;
interface Registration {
  predicate: GoalWorkflowGuardPredicate;
}
type Guards = Map<string, Map<string, Registration>>;
const KEY = Symbol.for("@xzzpig/pi-goal-x/workflow-guards/v1");
function registry(): WeakMap<GoalWorkflowControl, Guards> {
  const root = globalThis as typeof globalThis & {
    [KEY]?: WeakMap<GoalWorkflowControl, Guards>;
  };
  return (root[KEY] ??= new WeakMap());
}
function rejected(reason: string): Extract<GuardCheck, { ok: false }> {
  return Object.freeze({ ok: false, reason });
}

/** Cooperative completion precondition, not an authorization/tamper boundary. */
export function registerGoalWorkflowGuard(
  sessionId: string,
  goalId: string,
  owner: string,
  predicate: GoalWorkflowGuardPredicate,
): () => void {
  const service = getGoalWorkflowControl(sessionId);
  if (
    !sessionId ||
    !goalId ||
    !owner ||
    typeof predicate !== "function" ||
    !service ||
    service.getIdentity()?.goalId !== goalId
  ) {
    throw new Error(
      "A workflow guard requires a live, explicitly focused goal and owner.",
    );
  }
  let goals = registry().get(service);
  if (!goals) {
    goals = new Map();
    registry().set(service, goals);
  }
  let owners = goals.get(goalId);
  if (!owners) {
    owners = new Map();
    goals.set(goalId, owners);
  }
  if (!owners.has(owner) && owners.size >= 32)
    throw new Error("Workflow guard registration budget exceeded.");
  const registration = { predicate };
  owners.set(owner, registration);
  return () => {
    if (owners.get(owner) === registration) owners.delete(owner);
    if (owners.size === 0 && goals.get(goalId) === owners) goals.delete(goalId);
  };
}

/** undefined preserves the exact synchronous no-guard transaction path. */
export function checkGoalWorkflowGuards(
  core: GoalCore,
  ctx: ExtensionContext,
  goalId: string,
  stage: GoalWorkflowGuardStage,
  auditApproval?: GoalWorkflowAuditApproval,
): Promise<GuardCheck> | undefined {
  let sessionId: string | undefined;
  try {
    sessionId = ctx.sessionManager?.getSessionId?.();
  } catch {
    return Promise.resolve(
      rejected("Workflow completion context is no longer available."),
    );
  }
  if (!sessionId) return undefined;
  const service = getGoalWorkflowControl(sessionId);
  const owners = service && registry().get(service)?.get(goalId);
  if (!service || !owners?.size) return undefined;
  const entries = [...owners.entries()];
  const controller = new AbortController();
  const leafId = ctx.sessionManager.getLeafId();
  const prefix = ctx.sessionManager.getBranch().map((entry) => entry.id);
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<GuardCheck>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(rejected("Workflow completion check exceeded its time budget."));
    }, GOAL_WORKFLOW_GUARD_BUDGET_MS);
  });
  const run = async (): Promise<GuardCheck> => {
    core.reconcileFocusedGoalFromDisk(ctx);
    const before = service.getIdentity();
    if (!before || before.goalId !== goalId)
      return rejected("Workflow completion target is no longer focused.");
    const isCurrent = (checkSignal = true, launch = false) => {
      if (
        (checkSignal && controller.signal.aborted) ||
        (!launch && performance.now() - started > GOAL_WORKFLOW_GUARD_BUDGET_MS)
      )
        return false;
      const branch = launch ? ctx.sessionManager.getBranch() : [];
      if (
        getGoalWorkflowControl(sessionId) !== service ||
        ctx.sessionManager.getSessionId() !== sessionId ||
        (launch ? !prefix.every((id, i) => branch[i]?.id === id) : ctx.sessionManager.getLeafId() !== leafId)
      )
        return false;
      if (
        registry().get(service)?.get(goalId) !== owners ||
        entries.length !== owners.size ||
        entries.some(([owner, entry]) => owners.get(owner) !== entry)
      )
        return false;
      const now = service.getIdentity();
      return (
        !!now &&
        now.goalId === before.goalId &&
        now.focusRevision === before.focusRevision &&
        now.goalRevision === before.goalRevision &&
        now.status === before.status
      );
    };
    const onCommitted: (() => void)[] = [];
    const admissions: GoalWorkflowAuditAdmission[] = [];
    for (const [, entry] of entries) {
      if (!isCurrent())
        return rejected("Workflow completion context or registration changed.");
      const result = await entry.predicate(
        before,
        Object.freeze({
          sessionId,
          cwd: ctx.cwd,
          leafId,
          stage,
          auditApproval,
          signal: controller.signal,
        }),
      );
      if (controller.signal.aborted)
        return rejected("Workflow completion check was cancelled.");
      core.reconcileFocusedGoalFromDisk(ctx);
      if (!isCurrent())
        return rejected(
          "Workflow completion context or evidence changed during checking.",
        );
      if (!result || result.ok !== true)
        return rejected(
          result && result.ok === false && typeof result.reason === "string"
            ? result.reason.slice(0, 2000)
            : "Invalid workflow completion check result.",
        );
      if (typeof result.beforeAuditLaunch === "function") admissions.push(result.beforeAuditLaunch);
      if (typeof result.onCommitted === "function") onCommitted.push(result.onCommitted);
    }
    if (admissions.length > 1) return rejected("Conflicting workflow audit launch guards.");
    return Object.freeze({
      ok: true as const,
      ...(admissions.length ? {
        admitAudit(request: GoalWorkflowAuditLaunch) {
          try {
            const exact = Object.freeze({ ...request });
            return isCurrent(false, true) && admissions.every((admit) => admit(exact) === true);
          } catch {
            return false;
          }
        },
      } : {}),
      committed() {
        for (const callback of onCommitted.splice(0)) {
          try {
            callback();
          } catch (error) {
            // The native commit already succeeded. A missing observer receipt
            // is not approval and cannot roll back the committed goal.
            console.warn("Workflow completion receipt failed", error);
          }
        }
      },
      stillCurrent() {
        try {
          core.reconcileFocusedGoalFromDisk(ctx);
          return isCurrent(false);
        } catch {
          return false;
        }
      },
    });
  };
  return Promise.race([
    run().catch(() =>
      rejected(
        "Workflow completion check failed; the goal remains incomplete.",
      ),
    ),
    timeout,
  ]).finally(() => {
    clearTimeout(timer);
    controller.abort();
  });
}
export async function workflowGuardRejection(
  core: GoalCore,
  decision: GoalWorkflowGuardDecision,
): Promise<AgentToolResult<unknown> & { ok: false }> {
  // Capability discovery must not load the goal renderer and its UI graph.
  // Completion callers already await this failure result; retain native details.
  const { goalDetails } = await import("./goal-format.ts");
  return {
    ok: false,
    content: [
      {
        type: "text",
        text: `Workflow completion blocked: ${decision.ok ? "precondition unavailable" : decision.reason}`,
      },
    ],
    details: goalDetails(core.state.goal),
    terminate: false,
  };
}
export function guardGoalWorkflowCommit<
  T extends AgentToolResult<unknown> & { ok: boolean },
>(
  core: GoalCore,
  ctx: ExtensionContext,
  goalId: string,
  commit: () => T,
  auditApproval?: GoalWorkflowAuditApproval,
): T | Promise<T | (AgentToolResult<unknown> & { ok: false })> {
  const pending = checkGoalWorkflowGuards(core, ctx, goalId, "before-commit",
    auditApproval && Object.freeze({ ...auditApproval }));
  if (!pending) return commit();
  return pending.then<T | (AgentToolResult<unknown> & { ok: false })>((decision) => {
    if (!decision.ok || !decision.stillCurrent())
      return workflowGuardRejection(core, decision.ok ? rejected("Workflow context changed before commit.") : decision);
    const result = commit();
    if (result.ok) decision.committed();
    return result;
  });
}
