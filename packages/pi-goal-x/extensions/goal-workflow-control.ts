import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalCore } from "./goal-state.ts";
import type { GoalStatus } from "./goal-record.ts";
import type { GoalWorkflowSuccessorRequest } from "./goal-workflow-successor.ts";

export const GOAL_WORKFLOW_CONTROL_VERSION = 1;
export interface GoalWorkflowIdentity {
  readonly sessionId: string;
  readonly goalId: string;
  readonly status: GoalStatus;
  readonly goalRevision: string;
  readonly focusRevision: number;
}
export interface GoalWorkflowSnapshot {
  readonly version: 1;
  readonly identity: GoalWorkflowIdentity;
  readonly objective: string;
  readonly turnBuffered: boolean;
}
export interface GoalWorkflowRequest {
  kind: "pause" | "resume";
  identity: GoalWorkflowIdentity;
  reason: string;
}
export type GoalWorkflowResult =
  | { readonly ok: true; readonly identity: GoalWorkflowIdentity }
  | { readonly ok: false; readonly code: string; readonly reason: string };
type RevisionCaller = Pick<ExtensionContext, "cwd"> & {
  readonly sessionManager: Pick<
    ExtensionContext["sessionManager"],
    "getSessionId" | "getSessionFile" | "getLeafId"
  >;
};

export interface GoalWorkflowControl {
  readonly version: 1;
  getIdentity(): GoalWorkflowIdentity | undefined;
  /** null confirms no focus; undefined means the service could not establish it. */
  getFocus?(): GoalWorkflowIdentity | null | undefined;
  unfocus?(identity: GoalWorkflowIdentity, branch: FocusBranch): boolean;
  getSnapshot(): GoalWorkflowSnapshot | undefined;
  request(input: GoalWorkflowRequest): Promise<GoalWorkflowResult>;
  handoffPaused?(
    ctx: RevisionCaller,
    input: GoalWorkflowSuccessorRequest,
  ): Promise<GoalWorkflowResult>;
}
/** Optional internal command seam; ordinary command invocations omit it. */
export interface GoalWorkflowActionHooks {
  isCurrent(): boolean;
  applied(): void;
}
type NativeAction = (
  ctx: ExtensionContext,
  hooks?: GoalWorkflowActionHooks,
) => Promise<void>;
const KEY = Symbol.for("@xzzpig/pi-goal-x/workflow-controls/v1");
function registry(): Map<string, GoalWorkflowControl> {
  const global = globalThis as typeof globalThis & {
    [KEY]?: Map<string, GoalWorkflowControl>;
  };
  return (global[KEY] ??= new Map());
}
export function getGoalWorkflowControl(
  sessionId: string,
): GoalWorkflowControl | undefined {
  return registry().get(sessionId);
}
/** A light session has no focused goal. Never authorize mutations without an engine. */
export function registerIdleWorkflowControl(sessionId: string): () => void {
  const unavailable = async () => failure("no-focus", "No focused Goal-X goal.");
  const service: GoalWorkflowControl = Object.freeze({
    version: GOAL_WORKFLOW_CONTROL_VERSION,
    getIdentity: () => undefined,
    getFocus: () => registry().get(sessionId) === service ? null : undefined,
    getSnapshot: () => undefined,
    unfocus: () => false,
    request: unavailable,
    handoffPaused: unavailable,
  });
  registry().set(sessionId, service);
  return () => {
    if (registry().get(sessionId) === service) registry().delete(sessionId);
  };
}
function failure(code: string, reason: string): GoalWorkflowResult {
  return Object.freeze({ ok: false, code, reason });
}
function revision(goal: NonNullable<GoalCore["state"]["goal"]>): string {
  const serialized = JSON.stringify(goal, (_key, value: unknown) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    }
    return value;
  });
  if (Buffer.byteLength(serialized) > 4 * 1024 * 1024)
    throw new Error("Goal identity budget exceeded");
  return createHash("sha256").update(serialized).digest("hex");
}
function copyRequest(
  input: GoalWorkflowRequest,
): GoalWorkflowRequest | undefined {
  if (
    !input ||
    (input.kind !== "pause" && input.kind !== "resume") ||
    typeof input.reason !== "string" ||
    !input.reason.trim() ||
    input.reason.length > 4096
  )
    return;
  const i = input.identity;
  if (
    !i ||
    typeof i.sessionId !== "string" ||
    !i.sessionId ||
    typeof i.goalId !== "string" ||
    !i.goalId ||
    !["active", "paused", "blocked", "budget_limited", "complete"].includes(
      i.status,
    ) ||
    typeof i.goalRevision !== "string" ||
    !/^[a-f0-9]{64}$/.test(i.goalRevision) ||
    !Number.isSafeInteger(i.focusRevision) ||
    i.focusRevision < 0
  )
    return;
  return {
    kind: input.kind,
    reason: input.reason,
    identity: Object.freeze({
      sessionId: i.sessionId,
      goalId: i.goalId,
      status: i.status,
      goalRevision: i.goalRevision,
      focusRevision: i.focusRevision,
    }),
  };
}
function sameScope(a: GoalWorkflowIdentity, b: GoalWorkflowIdentity): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.goalId === b.goalId &&
    a.focusRevision === b.focusRevision
  );
}
function sameIdentity(
  a: GoalWorkflowIdentity,
  b: GoalWorkflowIdentity,
): boolean {
  return (
    sameScope(a, b) &&
    a.status === b.status &&
    a.goalRevision === b.goalRevision
  );
}

function confirmPersistedAction({
  service,
  ctx,
  input,
  before,
  after,
  current,
}: {
  service: GoalCore["goalService"];
  ctx: ExtensionContext;
  input: GoalWorkflowRequest;
  before: GoalWorkflowIdentity;
  after: GoalWorkflowIdentity;
  current: () => GoalWorkflowIdentity | undefined;
}): GoalWorkflowResult {
  // Escape can leave native accounting buffered even though the goal
  // is already paused. Only an explicit, still-bound idle pause may
  // settle that transaction; a read or a busy request must not.
  const canSettlePaused =
    input.kind === "pause" &&
    before.status === "paused" &&
    sameIdentity(before, after) &&
    ctx.isIdle();
  if (
    (service.isTurnBuffered() && !canSettlePaused) ||
    service.flushForAudit(ctx) ||
    service.isTurnBuffered()
  ) {
    return failure(
      "not-persisted",
      "Native goal changes have not been confirmed on disk.",
    );
  }
  const persisted = current();
  if (
    !persisted ||
    !sameScope(after, persisted) ||
    persisted.status !== after.status
  )
    return failure(
      "stale-identity",
      "Context changed while confirming the persisted native goal.",
    );
  return Object.freeze({ ok: true, identity: persisted });
}

export interface FocusBranch {
  readonly sessionFile: ReturnType<
    ExtensionContext["sessionManager"]["getSessionFile"]
  >;
  readonly leafId: ReturnType<ExtensionContext["sessionManager"]["getLeafId"]>;
}

function unfocusConfirmedGoal(
  core: GoalCore,
  ctx: ExtensionContext,
  getFocus: () => GoalWorkflowIdentity | null | undefined,
  nativeUnfocus: (ctx: ExtensionContext, assertCurrent: () => void) => void,
  expected: GoalWorkflowIdentity,
  branch: FocusBranch,
): boolean {
  const sameBranch = () =>
    ctx.sessionManager.getSessionFile() === branch.sessionFile &&
    ctx.sessionManager.getLeafId() === branch.leafId;
  const assertCurrent = () => {
    const focus = getFocus();
    if (
      !focus ||
      !sameIdentity(expected, focus) ||
      !sameBranch() ||
      !ctx.isIdle()
    )
      throw new Error("The focused goal or session changed before unfocus.");
    if (
      core.goalService.isTurnBuffered() ||
      core.state.activeAudit ||
      core.state.auditAbortController
    )
      throw new Error(
        "Native goal work has not settled; retry unfocus after it settles.",
      );
  };
  assertCurrent();
  nativeUnfocus(ctx, assertCurrent);
  // The native focus entry advances the leaf; do not expect its old value here.
  return (
    ctx.sessionManager.getSessionFile() === branch.sessionFile &&
    getFocus() === null
  );
}

/** Internal installation only: the published facade never returns core or ctx. */
export function installGoalWorkflowControl(
  core: GoalCore,
  actions: {
    pause: NativeAction;
    resume: NativeAction;
    unfocus: (ctx: ExtensionContext, assertCurrent: () => void) => void;
  },
): void {
  let dispose: (() => void) | undefined;
  core.pi.on("session_start", async (_event, ctx) => {
    dispose?.();
    const sessionId = ctx.sessionManager.getSessionId();
    let alive = true;
    let busy = false;
    function current(): GoalWorkflowIdentity | undefined {
      try {
        if (
          !alive ||
          registry().get(sessionId) !== service ||
          ctx.sessionManager.getSessionId() !== sessionId
        )
          return;
        const goal = core.state.goal;
        if (!goal || core.state.focusedGoalId !== goal.id) return;
        return Object.freeze({
          sessionId,
          goalId: goal.id,
          status: goal.status,
          focusRevision: core.state.focusRevision,
          goalRevision: revision(goal),
        });
      } catch {
        return undefined;
      }
    }
    const getFocus = () => {
      if (
        !alive ||
        registry().get(sessionId) !== service ||
        ctx.sessionManager.getSessionId() !== sessionId
      )
        return;
      if (core.state.focusedGoalId === null && !core.state.goal) return null;
      return current();
    };
    const service: GoalWorkflowControl = Object.freeze({
      version: GOAL_WORKFLOW_CONTROL_VERSION,
      getIdentity: current,
      getFocus,
      unfocus(identity: GoalWorkflowIdentity, branch: FocusBranch): boolean {
        if (busy) return false;
        busy = true;
        try {
          return unfocusConfirmedGoal(
            core,
            ctx,
            getFocus,
            actions.unfocus,
            identity,
            branch,
          );
        } finally {
          busy = false;
        }
      },
      getSnapshot(): GoalWorkflowSnapshot | undefined {
        try {
          const identity = current();
          if (!identity) return;
          const goal = core.state.goal;
          if (
            !goal ||
            goal.id !== identity.goalId ||
            typeof goal.objective !== "string"
          )
            return;
          const objective = goal.objective,
            turnBuffered = core.goalService.isTurnBuffered();
          const after = current();
          if (!after || !sameIdentity(identity, after)) return;
          return Object.freeze({
            version: 1,
            identity,
            objective,
            turnBuffered,
          });
        } catch {
          return undefined;
        }
      },
      async handoffPaused(
        commandContext: RevisionCaller,
        input: GoalWorkflowSuccessorRequest,
      ): Promise<GoalWorkflowResult> {
        if (busy)
          return failure(
            "busy",
            "Another workflow control request is in progress.",
          );
        const ownsCommand = () =>
          alive &&
          commandContext.cwd === ctx.cwd &&
          commandContext.sessionManager.getSessionId() === sessionId &&
          commandContext.sessionManager.getSessionFile() ===
            ctx.sessionManager.getSessionFile() &&
          commandContext.sessionManager.getLeafId() ===
            ctx.sessionManager.getLeafId();
        if (!ownsCommand())
          return failure(
            "stale-identity",
            "The command does not belong to this workflow session.",
          );
        busy = true;
        try {
          const { handoffPausedGoal } = await import(
            "./goal-workflow-successor.ts"
          );
          if (!ownsCommand())
            return failure("stale-identity", "The workflow session changed.");
          const identity = await handoffPausedGoal(core, ctx, input, current);
          return { ok: true, identity };
        } catch (error) {
          return failure(
            "handoff-refused",
            error instanceof Error
              ? error.message
              : "The successor handoff could not be confirmed.",
          );
        } finally {
          busy = false;
        }
      },
      async request(raw: GoalWorkflowRequest): Promise<GoalWorkflowResult> {
        let input: GoalWorkflowRequest | undefined;
        try {
          input = copyRequest(raw);
        } catch {
          /* Invalid public input. */
        }
        if (!input)
          return failure(
            "invalid-request",
            "Invalid workflow control request.",
          );
        if (busy)
          return failure(
            "busy",
            "Another workflow control request is in progress.",
          );
        const before = current();
        if (!before)
          return failure(
            "unavailable",
            "No live focused goal is available in this session.",
          );
        if (!sameIdentity(before, input.identity))
          return failure(
            "stale-identity",
            "Session, goal or revision changed; read a fresh identity.",
          );
        if (before.status === "complete")
          return failure("complete", "The bound goal is complete.");
        busy = true;
        let applied = false;
        try {
          await actions[input.kind](ctx, {
            isCurrent() {
              const now = current();
              return !!now && sameIdentity(before, now);
            },
            applied() {
              applied = true;
            },
          });
          const after = current();
          if (!after || !sameScope(before, after))
            return failure(
              "stale-identity",
              "Context changed during native goal control.",
            );
          if (
            !applied ||
            after.status !== (input.kind === "pause" ? "paused" : "active")
          ) {
            return failure(
              "native-rejected",
              "The native goal action did not confirm the requested transition.",
            );
          }
          return confirmPersistedAction({
            service: core.goalService,
            ctx,
            input,
            before,
            after,
            current,
          });
        } catch {
          return failure(
            "native-error",
            "Native goal control failed; inspect current goal state before retrying.",
          );
        } finally {
          busy = false;
        }
      },
    });
    registry().set(sessionId, service);
    dispose = () => {
      alive = false;
      if (registry().get(sessionId) === service) registry().delete(sessionId);
    };
  });
  core.pi.on("session_shutdown", async () => {
    dispose?.();
    dispose = undefined;
  });
}
