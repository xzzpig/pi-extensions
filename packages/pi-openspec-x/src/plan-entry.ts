import type { registerFlowExplore } from "./flow-explore.ts";
import { withPlanMessage } from "./plan-message.ts";
import { protectRequirements } from "./sandbox-profiles.ts";
import { writeInitialRequirements } from "./requirements.ts";
import { randomUUID } from "node:crypto";
import type {
  AgentEndEvent,
  ContextEvent,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  prepareChangeDirectory,
  resolveChangePaths,
  resolveProjectRoot,
} from "./change-paths.ts";
import { sendObservation } from "./command-util.ts";
import { readSessionRole, SESSION_ROLE_ENTRY } from "./session-role.ts";
import { loadVersionedSandboxService } from "./dependencies.ts";
import { publishLifecycle } from "./lifecycle.ts";
import { ModeTransaction, type TransactionMode } from "./mode-transaction.ts";
import type { AppliedSandboxPolicy } from "./policy-display.ts";
import {
  renderDelegationPlanningInstructions,
  renderPlanModeContract,
} from "./plan-flow.ts";

const CONTRACT = "pi-openspec-x/plan-mode-contract";
const NOTICE = "pi-openspec-x/plan-notice";
const DELEGATION_START = "pi-openspec-x/delegation-start";

type PlanContext = Pick<ExtensionContext, "cwd" | "sessionManager"> &
  Partial<Pick<ExtensionContext, "hasUI" | "ui">>;
type PlanningStartContext = PlanContext & Pick<ExtensionContext, "isIdle">;

function assertIdleForDelegation(ctx: PlanningStartContext) {
  if (!ctx.isIdle())
    throw new Error(
      "Pi is busy. Wait for the current operation to finish, then retry plan --agent.",
    );
}

interface PlanEntryOptions {
  service?: typeof loadVersionedSandboxService;
  /** Caller's view of an already-bound implementation. */
  implementationActive?(ctx: PlanContext): boolean;
}
interface ImplementationStart {
  mode: "direct" | "agent";
  assertReviewed(ctx: PlanContext): void;
  instructions(policy?: AppliedSandboxPolicy): string;
  onFailed?(): void;
}
interface Replanning {
  id: string;
  assertPaused(): void;
}
interface Entry {
  id: string;
  root: string;
  changeId: string;
  prefix: string[];
  token: string;
  text: string;
  mode: TransactionMode;
  implementation?: ImplementationStart;
  replan?: Replanning;
  agentPlanning?: boolean;
  supplement?: { text: string; prefix: string[] };
  previousPlan?: Entry;
  state: "queued" | "entering" | "active" | "cleanup-failed";
  expired: boolean;
  entered?: boolean;
  transaction?: ModeTransaction;
  protect?: () => Promise<void>;
  releaseGuard?: () => Promise<void>;
}

function matchesBranch(ctx: PlanContext, entry: Entry, allowExpired = false) {
  const branch = ctx.sessionManager.getBranch();
  return (
    (allowExpired || !entry.expired) &&
    ctx.sessionManager.getSessionId() === entry.id &&
    entry.prefix.every((id, i) => branch[i]?.id === id)
  );
}

function assertContext(ctx: PlanContext, entry: Entry, allowExpired = false) {
  if (
    !matchesBranch(ctx, entry, allowExpired) ||
    resolveChangePaths(ctx.cwd, entry.changeId).projectRoot !== entry.root
  )
    throw new Error("Planning context changed.");
}

function isStartupMessage(
  message:
    | { role: string; content?: unknown; customType?: unknown }
    | undefined,
  expected: string,
): boolean {
  if (message?.role === "custom")
    return (
      message.customType === DELEGATION_START && message.content === expected
    );
  if (message?.role !== "user") return false;
  if (typeof message.content === "string") return message.content === expected;
  if (!Array.isArray(message.content)) return false;
  return message.content.some(
    (block) => block?.type === "text" && block.text === expected,
  );
}

function respondedToDelegation(event: AgentEndEvent, text: string) {
  const start = event.messages.findIndex((message) =>
    isStartupMessage(message, text),
  );
  if (start === -1) return false;
  const first = event.messages
    .slice(start + 1)
    .find((message) => message.role === "assistant");
  return first?.stopReason === "stop" || first?.stopReason === "toolUse";
}

type CreateChange = (
  project: string,
  directory: string,
  assertPolicy: () => void,
  markCreated: () => void,
) => Promise<void>;
interface CreatePlanPorts {
  entries: Map<string, Entry>;
  assertCanCreate(ctx: PlanContext): void;
  acquirePolicy(
    ctx: PlanContext,
    entry: Entry,
    check: (allowExpired?: boolean) => void,
    creating: true,
  ): Promise<AppliedSandboxPolicy | undefined>;
  activate(entry: Entry): void;
  release(
    entry: Entry,
    options: { preserveIdentity: boolean; keepOperatorPolicy: boolean },
  ): Promise<boolean>;
}

async function createPlanInRun(
  ports: CreatePlanPorts,
  ctx: PlanContext,
  changeId: string,
  assertRequest: () => void,
  create: CreateChange,
  requirements: string,
  agentPlanning: boolean,
) {
  assertRequest();
  ports.assertCanCreate(ctx);
  const destination = prepareChangeDirectory(ctx.cwd, changeId);
  const entry: Entry = {
    id: ctx.sessionManager.getSessionId(),
    root: destination.root,
    changeId,
    mode: "plan",
    agentPlanning,
    prefix: ctx.sessionManager.getBranch().map(({ id }) => id),
    token: randomUUID(),
    text: "",
    state: "entering",
    expired: false,
  };
  ports.entries.set(entry.id, entry);
  function check(allowExpired = false) {
    const branch = ctx.sessionManager.getBranch();
    if (entry.entered) return assertContext(ctx, entry, allowExpired);
    if (!allowExpired) assertRequest();
    if (
      (!allowExpired && entry.expired) ||
      ports.entries.get(entry.id) !== entry ||
      ctx.sessionManager.getSessionId() !== entry.id ||
      resolveProjectRoot(ctx.cwd) !== entry.root ||
      !entry.prefix.every((id, i) => branch[i]?.id === id)
    )
      throw new Error("OpenSpec change creation context changed.");
  }
  function assertPolicy() {
    check();
    if (!entry.transaction?.hasValidLease())
      throw new Error("OpenSpec planning policy changed during creation.");
  }
  let created = false;
  try {
    const policy = await ports.acquirePolicy(ctx, entry, check, true);
    await create(
      entry.root,
      destination.directory,
      () => {
        assertPolicy();
        destination.assertAbsent();
      },
      () => {
        created = true;
      },
    );
    assertPolicy();
    destination.confirm().readText(".openspec.yaml");
    writeInitialRequirements(entry.root, changeId, requirements);
    await entry.protect?.();
    assertPolicy();
    const instructions = renderPlanModeContract(
      changeId,
      entry.transaction?.currentLease()?.expectedPolicy ?? policy,
      undefined,
      agentPlanning,
    );
    ports.activate(entry);
    return instructions;
  } catch (error) {
    await ports.release(entry, {
      preserveIdentity: entry.expired,
      keepOperatorPolicy: true,
    });
    if (created)
      throw new Error(
        `Created OpenSpec change ${changeId}, but planning did not activate. Retry with /opsx:flow plan${agentPlanning ? " --agent" : ""} ${changeId}.`,
        { cause: error },
      );
    throw error;
  }
}

function createActivityReader(activeEntry: (id: string) => Entry | undefined) {
  function assertActiveEntry(
    ctx: PlanContext,
    entry: Entry,
    purpose: "lease" | "planning",
  ) {
    assertContext(ctx, entry);
    const policyConfirmed =
      purpose === "planning"
        ? entry.transaction?.hasCurrentPlanningPolicy()
        : entry.mode === "direct" || entry.transaction?.hasValidLease();
    if (
      activeEntry(entry.id) !== entry ||
      entry.state !== "active" ||
      !policyConfirmed
    )
      throw new Error("The active planning policy or ownership changed.");
  }

  function checkedActivity(ctx: PlanContext, purpose: "lease" | "planning") {
    const entry = activeEntry(ctx.sessionManager.getSessionId());
    if (!entry || entry.state !== "active") return;
    const assertCurrent = () => assertActiveEntry(ctx, entry, purpose);
    assertCurrent();
    return {
      changeId: entry.changeId,
      project: entry.root,
      mode: entry.mode,
      token: entry.token,
      assertCurrent,
    };
  }

  function observeActivity(ctx: PlanContext) {
    const entry = activeEntry(ctx.sessionManager.getSessionId());
    if (
      !entry ||
      entry.state !== "active" ||
      !matchesBranch(ctx, entry) ||
      resolveProjectRoot(ctx.cwd) !== entry.root
    )
      return;
    return {
      changeId: entry.changeId,
      mode: entry.mode,
      token: entry.token,
      replanId: entry.replan?.id,
      canContinue:
        entry.mode === "plan"
          ? entry.transaction?.hasCurrentPlanningPolicy() === true
          : entry.mode === "direct" ||
            entry.transaction?.hasValidLease() === true,
    };
  }
  return { assertActiveEntry, checkedActivity, observeActivity };
}

type DelegationRun = {
  text: string;
  planner?: Entry;
  responded?: boolean;
  projection?: { id: string; contracts: ContextEvent["messages"] };
};

// Pi rebuilds context and may deliver the ordinary contract after a tool.
// Reposition only this run's contracts; a compacted start is not a new request.
function projectDelegation(
  messages: ContextEvent["messages"],
  run: DelegationRun,
) {
  if (!run.projection) return messages;
  const { id, contracts } = run.projection;
  const anchor = messages.find(
    (m) => m.role === "custom" && isStartupMessage(m, run.text),
  );
  if (!anchor) return messages;
  const view = messages.filter(
    (m) =>
      !(
        m.role === "custom" &&
        m.customType === CONTRACT &&
        (m.details as { delegationId?: string } | undefined)?.delegationId ===
          id
      ),
  );
  view.splice(view.indexOf(anchor) + 1, 0, ...contracts);
  return view;
}

/** In-memory plan admission. No OpenSpec workflow state is read from or written to session JSONL. */
export function registerPlanEntry(
  pi: ExtensionAPI,
  options: PlanEntryOptions = {},
) {
  const entries = new Map<string, Entry>();
  const queuedInputs = new Map<string, "delegation" | "follow-up">();
  const delegationRuns = new Map<string, DelegationRun>();
  const delegationContract = (planner: Entry) => ({
    customType: CONTRACT,
    display: true,
    content: renderDelegationPlanningInstructions(
      planner.supplement ? planner.changeId : undefined,
    ),
  });
  const isAgentPlanning = (entry: Entry) =>
    entry.agentPlanning === true ||
    delegationRuns.get(entry.id)?.planner === entry;

  const activeEntry = (id: string) => {
    const entry = entries.get(id);
    return entry?.state === "queued" && entry.previousPlan
      ? entry.previousPlan
      : entry;
  };
  const service = options.service ?? loadVersionedSandboxService;
  const report = (reason: string) => sendObservation(pi, NOTICE, reason);

  const { assertActiveEntry, checkedActivity, observeActivity } =
    createActivityReader(activeEntry);

  async function release(
    entry: Entry,
    options: { preserveIdentity?: boolean; keepOperatorPolicy?: boolean } = {},
  ) {
    try {
      const transaction = entry.transaction;
      if (entry.releaseGuard) {
        if (transaction) await transaction.withWriteGuard(entry.releaseGuard);
        else await entry.releaseGuard();
        entry.releaseGuard = undefined;
      }
      if (transaction && options.keepOperatorPolicy)
        await runtime.explore?.releaseCovered(entry.id, transaction);
      const lease = transaction?.currentLease();
      const offer = options.keepOperatorPolicy
        ? transaction?.keepSelectionOffer(options.preserveIdentity)
        : undefined;
      // Reapplying the same profile also advances the policy generation.
      // Preserve the operator's effective selection in either case.
      const keepSelection =
        offer &&
        lease &&
        (offer.policy.generation !== lease.expectedPolicy.generation ||
          offer.policy.selectedProfile !== lease.expectedPolicy.selectedProfile)
          ? offer
          : undefined;
      const result = await transaction?.release({
        preserveIdentity: options.preserveIdentity,
        preserveReplacedIdentity: options.keepOperatorPolicy,
        keepSelection,
      });
      if (result && !result.ok) throw new Error(result.reason);
      if (result?.keptPolicy)
        report(
          "OpenSpec released its lease without changing the operator's current policy.",
        );
    } catch (error) {
      entry.state = "cleanup-failed";
      report(
        `OpenSpec mode cleanup was not confirmed: ${error instanceof Error ? error.message : "unknown error"}`,
      );
      return false;
    }
    if (entries.get(entry.id) === entry) {
      if (entry.previousPlan) entries.set(entry.id, entry.previousPlan);
      else entries.delete(entry.id);
    }
    if (entry.entered) {
      entry.entered = false;
      publishLifecycle(pi.events, {
        type: "mode_exited",
        mode: entry.mode,
        change: entry.changeId,
      });
    } else entry.implementation?.onFailed?.();
    return true;
  }

  async function invalidate(ctx: PlanContext, preserveIdentity: boolean) {
    const id = ctx.sessionManager.getSessionId();
    delegationRuns.delete(id);
    const entry = entries.get(id);
    if (!entry) return true;
    // The in-flight context handler owns the policy until it settles.
    if (entry.state === "entering") {
      if (preserveIdentity) entry.expired = true;
      return false;
    }
    entry.expired = true;
    const releaseOptions = { preserveIdentity, keepOperatorPolicy: true };
    if (!(await release(entry, releaseOptions))) return false;
    const previous = entry.previousPlan;
    if (!previous) return true;
    previous.expired = true;
    return release(previous, releaseOptions);
  }

  async function acquirePolicy(
    ctx: PlanContext,
    entry: Entry,
    check = (allowExpired = false) => assertContext(ctx, entry, allowExpired),
    creating = false,
  ) {
    const assertPolicyContext = (allowExpired = false) => {
      check(allowExpired);
      if (!allowExpired) entry.replan?.assertPaused();
    };
    let policy: AppliedSandboxPolicy | undefined;
    const sandbox = await service(entry.id).catch((error) => {
      if (entry.mode !== "direct") throw error;
      return undefined;
    });
    assertPolicyContext();
    if (entry.mode !== "direct") {
      if (!sandbox) throw new Error("Sandbox service missing");
      assertPolicyContext();
      if (entry.agentPlanning && options.implementationActive?.(ctx))
        throw new Error("An implementation is already active.");
      const restrictedRole =
        entry.mode === "plan" ? "opsx-planner" : "opsx-agent";
      entry.transaction = new ModeTransaction({
        context: () => ({
          sessionId: entry.id,
          flowInstanceId: entry.token,
          contextEpoch: 0,
        }),
        service: runtime.explore?.ownedService(entry.id, sandbox) ?? sandbox,
        readIdentity: () => readSessionRole(ctx),
        writeIdentity: (identity) => {
          assertPolicyContext(identity !== restrictedRole);
          pi.appendEntry(SESSION_ROLE_ENTRY, { name: identity });
        },
        commit: async () => assertPolicyContext(),
      });
      const mode = await entry.transaction.enter(entry.mode);
      assertPolicyContext();
      if (!mode.ok) throw new Error(mode.reason);
      policy = mode.policy;
      if (!policy?.filesystemEnforced || !entry.transaction.hasValidLease())
        throw new Error("The restricted policy is no longer valid.");
    }
    entry.protect = async () => {
      const file = resolveChangePaths(entry.root, entry.changeId).file(
        "requirements.md",
      );
      const guard = () => protectRequirements(ctx, file, sandbox);
      entry.releaseGuard = entry.transaction
        ? await entry.transaction.withWriteGuard(guard)
        : await guard();
      if (entry.mode === "direct" && entry.releaseGuard)
        runtime.explore?.acceptDirectGuard(entry.id, file);
      assertPolicyContext();
      if (entry.transaction && !entry.transaction.hasValidLease())
        throw new Error("Sandbox policy changed while protecting requirements");
    };
    // A denial on a nonexistent ancestor would prevent CLI creation on Linux.
    if (!creating) await entry.protect();
    return entry.transaction?.currentLease()?.expectedPolicy ?? policy;
  }

  function activate(entry: Entry) {
    entry.state = "active";
    entry.entered = true;
    publishLifecycle(pi.events, {
      type: entry.mode === "plan" ? "plan_started" : "implement_started",
      change: entry.changeId,
      mode: entry.mode,
    });
  }

  pi.on("session_tree", async (_event, ctx) => {
    await invalidate(ctx, true);
  });
  async function beforeLeaving(_event: unknown, ctx: PlanContext) {
    if (!(await invalidate(ctx, false))) {
      report(
        "Session switch was not started: OpenSpec could not confirm lease cleanup.",
      );
      return { cancel: true };
    }
  }
  pi.on("session_before_switch", beforeLeaving);
  pi.on("session_before_fork", beforeLeaving);
  pi.on("session_shutdown", async (_event, ctx) => {
    await invalidate(ctx, false);
  });
  function sendPlanningInput(text: string, idleOnly = false) {
    if (queuedInputs.size >= 32)
      throw new Error(
        "Too many invalidated planning inputs; reload before starting another plan.",
      );
    queuedInputs.set(text, idleOnly ? "delegation" : "follow-up");
    try {
      if (idleOnly) {
        // An idle custom trigger claims the native run without the asynchronous
        // user-input pipeline. This path never uses a follow-up queue.
        pi.sendMessage(
          { customType: DELEGATION_START, content: text, display: true },
          { triggerTurn: true },
        );
      } else pi.sendUserMessage(text, { deliverAs: "followUp" });
    } catch (error) {
      queuedInputs.delete(text);
      throw error;
    }
  }

  function assertSupplementOwner(entry: Entry, ctx: PlanContext) {
    assertActiveEntry(ctx, entry, "planning");
    if (options.implementationActive?.(ctx))
      throw new Error("The active planning policy or ownership changed.");
  }

  function startSupplement(entry: Entry, ctx: PlanContext, message?: string) {
    assertSupplementOwner(entry, ctx);
    if (entry.supplement) return false;
    const prefix = ctx.sessionManager.getBranch().map(({ id }) => id);
    const text = withPlanMessage(
      `[OPSX PLAN SUPPLEMENT ${randomUUID()}]\nSupplement the plan for ${entry.changeId} using the instructions attached to this request.`,
      message,
    );
    entry.supplement = {
      text,
      prefix,
    };
    try {
      sendPlanningInput(text, true);
    } catch (error) {
      entry.supplement = undefined;
      throw error;
    }
    return true;
  }

  pi.on("before_agent_start", (event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    delegationRuns.delete(id);
    if (!("message" in event) || event.message.customType !== DELEGATION_START)
      return;
    const text = event.message.content;
    if (typeof text !== "string" || queuedInputs.get(text) !== "delegation") {
      ctx.abort();
      return;
    }
    delegationRuns.set(id, { text });
  });

  function retireDelegation(id: string, text: string) {
    delegationRuns.delete(id);
    queuedInputs.delete(text);
    const pending = entries.get(id);
    if (pending?.state === "queued" && pending.text === text)
      entries.delete(id);
    const planner = activeEntry(id);
    if (planner?.supplement?.text === text) planner.supplement = undefined;
  }

  pi.on("agent_end", (event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    const run = delegationRuns.get(id);
    if (!run || run.responded) return;
    // Pi can fail before context and still continue ordinary follow-ups before
    // agent_settled. Retire the exact delegation input at the failed loop's end.
    if (run.planner && respondedToDelegation(event, run.text))
      run.responded = true;
    else retireDelegation(id, run.text);
  });

  pi.on("agent_settled", (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    const run = delegationRuns.get(id);
    if (!run) return;
    const contract = run.planner && delegationContract(run.planner);
    retireDelegation(id, run.text);
    const entry = activeEntry(id);
    if (
      entry &&
      contract &&
      run.planner === entry &&
      !entry.expired &&
      run.responded === true
    ) {
      entry.agentPlanning = true;
      pi.sendMessage(contract, { triggerTurn: false });
    }
  });

  pi.on("context", async (event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    const entry = entries.get(id);
    const run = delegationRuns.get(id);
    const messages = event.messages.filter(
      (message) =>
        message.role !== "custom" ||
        message.customType !== DELEGATION_START ||
        message.content === run?.text,
    );
    function deliver(
      run: DelegationRun,
      planner: Entry,
      ordinary?: ReturnType<typeof delegationContract>,
    ) {
      const details = { delegationId: randomUUID() };
      const timestamp = Date.now();
      run.planner = planner;
      run.projection = {
        id: details.delegationId,
        contracts: [
          ...(ordinary ? [ordinary] : []),
          delegationContract(planner),
        ].map((contract) => ({
          ...contract,
          role: "custom" as const,
          timestamp,
          details,
        })),
      };
      if (ordinary)
        pi.sendMessage({ ...ordinary, details }, { triggerTurn: false });
      return { messages: projectDelegation(messages, run) };
    }
    // Keep the ordinary path's latest-user semantics. Historical startup inputs
    // can remain in the transcript even if Pi failed before delivering context.
    const lastUser = messages.findLast((message) => message.role === "user");
    const deliveredInputs = [...queuedInputs].flatMap(([text, kind]) => {
      const delivered =
        kind === "delegation"
          ? text === run?.text &&
            messages.some((message) => isStartupMessage(message, text))
          : isStartupMessage(lastUser, text);
      return delivered ? [text] : [];
    });
    if (!deliveredInputs.length) {
      const planner = activeEntry(id);
      if (run?.planner && run.planner === planner && !planner.expired)
        return { messages: projectDelegation(messages, run) };
      return messages.length === event.messages.length
        ? undefined
        : { messages };
    }
    // Later context handlers still run after abort; do not reclassify this
    // exact latest-user delivery as a discussion question on rollback.
    if (deliveredInputs.some((text) => queuedInputs.get(text) === "follow-up"))
      runtime.explore?.markFormalDelivery(id);
    for (const text of deliveredInputs) queuedInputs.delete(text);
    if (deliveredInputs.length !== 1) {
      ctx.abort();
      report(
        "OpenSpec plan aborted: multiple queued startup inputs arrived together.",
      );
      return;
    }
    const [delivered] = deliveredInputs;
    // A queued implementation does not own the planner's current turn.
    const planningOwner = activeEntry(id);
    const supplement = planningOwner?.supplement;
    if (planningOwner && supplement?.text === delivered) {
      try {
        assertSupplementOwner(planningOwner, ctx);
        const branch = ctx.sessionManager.getBranch();
        if (!supplement.prefix.every((id, index) => branch[index]?.id === id))
          throw new Error("Planning context changed.");
        if (!run || run.text !== delivered)
          throw new Error(
            "The planning request was not delivered to this run.",
          );
        return deliver(run, planningOwner);
      } catch (error) {
        planningOwner.supplement = undefined;
        ctx.abort();
        report(
          `OpenSpec plan supplement aborted: ${error instanceof Error ? error.message : "unknown error"}`,
        );
        return;
      }
    }
    if (!entry || entry.state !== "queued" || entry.text !== delivered) {
      ctx.abort();
      report("OpenSpec plan aborted: queued startup was invalidated.");
      return;
    }
    entry.state = "entering";
    let finish: ((committed: boolean) => Promise<void>) | undefined;
    try {
      assertContext(ctx, entry);
      if (options.implementationActive?.(ctx))
        throw new Error("An implementation is already active.");
      entry.implementation?.assertReviewed(ctx);
      await runtime.endResearch?.(ctx);
      finish = await runtime.explore?.begin(ctx);
      assertContext(ctx, entry);
      const previous = entry.previousPlan;
      if (previous) {
        assertContext(ctx, previous);
        if (!(await release(previous)))
          throw new Error(
            "Cannot confirm cleanup of the previous planner policy.",
          );
        entry.previousPlan = undefined;
        assertContext(ctx, entry);
        entry.implementation?.assertReviewed(ctx);
      }
      const policy = await acquirePolicy(ctx, entry);
      entry.implementation?.assertReviewed(ctx);
      const message = {
        customType: entry.implementation
          ? "pi-openspec-x/implement-start"
          : CONTRACT,
        display: true,
        content: entry.implementation
          ? entry.implementation.instructions(policy)
          : renderPlanModeContract(entry.changeId, policy),
      };
      let result: { messages: ContextEvent["messages"] };
      if (run?.text === delivered) {
        // Only the running request can review delegation until settlement.
        entry.agentPlanning = false;
        result = deliver(run, entry, message);
      } else {
        pi.sendMessage(message, { triggerTurn: false });
        result = {
          messages: [
            ...messages,
            { ...message, role: "custom", timestamp: Date.now() },
          ],
        };
      }
      activate(entry);
      await finish?.(true);
      return result;
    } catch (error) {
      ctx.abort();
      await release(entry, { preserveIdentity: entry.expired });
      await finish?.(false);
      report(
        `OpenSpec ${entry.implementation ? "implementation" : "plan"} aborted: ${error instanceof Error ? error.message : "startup failed"}`,
      );
    }
  });

  function assertCanCreate(ctx: PlanContext) {
    if (
      entries.has(ctx.sessionManager.getSessionId()) ||
      options.implementationActive?.(ctx)
    )
      throw new Error(
        "An OpenSpec plan or implementation is already active or pending.",
      );
  }

  const runtime = {
    explore: undefined as ReturnType<typeof registerFlowExplore> | undefined,
    endResearch: undefined as
      | ((ctx: ExtensionContext) => Promise<void>)
      | undefined,
    coveredMode(ctx: ExtensionContext) {
      const entry = activeEntry(ctx.sessionManager.getSessionId());
      if (
        entry?.state !== "active" ||
        !matchesBranch(ctx, entry, false) ||
        !entry.transaction?.hasValidLease()
      )
        return;
      return entry.transaction;
    },
    isStartup(id: string, text: unknown) {
      const entry = entries.get(id);
      return (
        typeof text === "string" &&
        queuedInputs.has(text) &&
        (entry?.text === text || entry?.supplement?.text === text)
      );
    },
    assertCanCreate,
    createInRun(
      ctx: PlanContext,
      changeId: string,
      assertRequest: () => void,
      create: CreateChange,
      requirements: string,
      agentPlanning = false,
    ) {
      return createPlanInRun(
        { entries, assertCanCreate, acquirePolicy, activate, release },
        ctx,
        changeId,
        assertRequest,
        create,
        requirements,
        agentPlanning,
      );
    },
    start(
      changeId: string,
      ctx: PlanningStartContext,
      implementation?: ImplementationStart,
      agentPlanning = false,
      replan?: Replanning,
      message?: string,
    ) {
      if (agentPlanning) assertIdleForDelegation(ctx);
      const root = resolveChangePaths(ctx.cwd, changeId).projectRoot;
      const id = ctx.sessionManager.getSessionId();
      let prior = entries.get(id);
      // A native custom run claims busy synchronously. An idle explicit retry
      // can replace a submission that never made it through run preparation.
      if (
        agentPlanning &&
        prior?.supplement &&
        queuedInputs.delete(prior.supplement.text)
      )
        prior.supplement = undefined;
      if (
        agentPlanning &&
        prior?.state === "queued" &&
        prior.mode === "plan" &&
        prior.agentPlanning &&
        queuedInputs.delete(prior.text)
      ) {
        entries.delete(id);
        prior = undefined;
      }
      if (
        agentPlanning &&
        prior?.mode === "plan" &&
        prior.changeId === changeId &&
        prior.root === root
      ) {
        if (prior.state === "queued" && prior.agentPlanning) return false;
        return startSupplement(prior, ctx, message);
      }
      const previousPlan =
        implementation &&
        prior?.state === "active" &&
        prior.mode === "plan" &&
        prior.changeId === changeId
          ? prior
          : undefined;
      if ((prior && !previousPlan) || options.implementationActive?.(ctx))
        throw new Error(
          "An OpenSpec plan or implementation is already active or pending.",
        );
      const token = randomUUID();
      const text = implementation
        ? `[OPSX IMPLEMENT START ${token}]\nImplement ${changeId} only after this request receives its committed startup instructions.`
        : withPlanMessage(
            `[OPSX PLAN START ${token}]\nPrepare the OpenSpec plan for ${changeId} using the applied planning instructions.`,
            message,
          );
      const entry: Entry = {
        id,
        root,
        changeId,
        prefix: ctx.sessionManager.getBranch().map((row) => row.id),
        token,
        text,
        mode: implementation?.mode ?? "plan",
        implementation,
        replan,
        previousPlan,
        agentPlanning,
        state: "queued",
        expired: false,
      };
      entries.set(id, entry);
      try {
        sendPlanningInput(text, agentPlanning);
      } catch (error) {
        if (previousPlan) entries.set(id, previousPlan);
        else entries.delete(id);
        throw error;
      }
      return true;
    },
    observeActivity,
    activity(ctx: PlanContext) {
      return checkedActivity(ctx, "lease");
    },
    async prepareResume(
      changeId: string,
      mode: "agent" | "direct",
      ctx: PlanContext,
      signal: AbortSignal,
    ) {
      const id = ctx.sessionManager.getSessionId();
      if (entries.has(id))
        throw new Error("Another OpenSpec flow owns this session's policy.");
      const entry: Entry = {
        id,
        root: resolveChangePaths(ctx.cwd, changeId).projectRoot,
        changeId,
        mode,
        prefix: ctx.sessionManager.getBranch().map(({ id }) => id),
        token: randomUUID(),
        text: "",
        state: "entering",
        expired: false,
      };
      const assertCurrent = () => {
        assertContext(ctx, entry);
        if (
          signal.aborted ||
          entries.get(id) !== entry ||
          (mode === "agent" && !entry.transaction?.hasValidLease())
        )
          throw new Error(
            "The implementation recovery policy could not be confirmed.",
          );
      };
      const releasePrepared = async () => {
        if (entries.get(id) !== entry) return true;
        return release(entry, { preserveIdentity: entry.expired });
      };
      entries.set(id, entry);
      try {
        if (signal.aborted) throw new Error("Implementation recovery expired.");
        const staleRole = readSessionRole(ctx);
        if (staleRole === "opsx-agent" || staleRole === "opsx-planner")
          pi.appendEntry(SESSION_ROLE_ENTRY, { name: null });
        await acquirePolicy(ctx, entry);
        assertCurrent();
        return {
          assertCurrent,
          activate: () => activate(entry),
          release: releasePrepared,
        };
      } catch (error) {
        await releasePrepared();
        throw error;
      }
    },
    planning(ctx: PlanContext, purpose: "lease" | "planning" = "lease") {
      if (activeEntry(ctx.sessionManager.getSessionId())?.mode !== "plan")
        return;
      const activity = checkedActivity(ctx, purpose);
      const entry = activeEntry(ctx.sessionManager.getSessionId());
      if (!activity || !entry) return;
      const agentPlanning = isAgentPlanning(entry);
      return {
        ...activity,
        ...(agentPlanning ? { agentPlanning: true as const } : {}),
        ...(entry.replan ? { replanId: entry.replan.id } : {}),
        assertCurrent() {
          activity.assertCurrent();
          entry.replan?.assertPaused();
          if (isAgentPlanning(entry) !== agentPlanning)
            throw new Error(
              "The requested planning mode changed; request a new review.",
            );
        },
      };
    },
    clearOwner(
      ctx: PlanContext,
      target: { changeId: string; mode: TransactionMode },
    ) {
      const entry = entries.get(ctx.sessionManager.getSessionId());
      if (
        entry &&
        (entry.state === "entering" ||
          entry.changeId !== target.changeId ||
          entry.mode !== target.mode)
      )
        throw new Error(
          "Another OpenSpec mode owns this session; nothing was cleared.",
        );
      if (entry) assertContext(ctx, entry, true);
      return entry?.token;
    },
    async release(
      ctx: PlanContext,
      target?: { changeId: string; mode: TransactionMode },
    ) {
      const entry = entries.get(ctx.sessionManager.getSessionId());
      if (!entry) return true;
      if (entry.state === "entering") return false;
      if (
        target &&
        (entry.changeId !== target.changeId || entry.mode !== target.mode)
      )
        return false;
      // Do not require a valid lease to clean a policy the operator replaced.
      // Do require the owning branch before touching its role.
      assertContext(ctx, entry, true);
      return release(entry, { keepOperatorPolicy: true });
    },
  };
  return runtime;
}
