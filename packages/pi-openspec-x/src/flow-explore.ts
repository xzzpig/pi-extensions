import type { ModeTransaction, ModeLease } from "./mode-transaction.ts";
import { flowExploreSteps } from "./skills.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  describeError,
  loadVersionedSandboxService,
  readAppliedSandboxPolicy,
} from "./dependencies.ts";
import {
  readGoalFocus,
  readSessionPosition as exploreContext,
} from "./project-flow-status.ts";

import {
  FLOW_TOOLS,
  assertExplorePolicy,
  acquireResearch as acquire,
  restoreResearch,
  type ResearchPolicy,
} from "./research-policy.ts";
import { EXPLORE_PROFILE } from "./sandbox-profiles.ts";
const EXPLORE_INPUT = "pi-openspec-x/explore-input";
const INSTRUCTIONS = [
  "These instructions apply only to this exploration and its tool calls. They expire when this run ends and do not apply to subsequent requests.",
  "OpenSpec exploration: discuss the supplied topic. Clarify requirements, non-goals, and observable acceptance criteria.",
  "Bash queries such as git diff are available under Sandbox. Prefer inspection; Sandbox decides file access and its native session grants survive this exploration. A file permission does not authorize creating or reviewing a change, starting implementation, delegating, or changing a goal.",
  "Do not create an OpenSpec change during exploration, even if Sandbox permits writing to openspec/.",
  "When the user is ready to turn the discussion into a specification, point them to /opsx:flow plan and have them select Create a new change if there is no current change.",
  flowExploreSteps,
].join("\n");

const sessionId = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();

const KEEP_FOCUS = "Keep focus; do not explore";
const UNFOCUS_AND_EXPLORE = "Unfocus and continue exploring";

function readExploreFocus(pi: ExtensionAPI, ctx: ExtensionContext) {
  return readGoalFocus(pi, ctx, "OpenSpec explore");
}

async function confirmUnfocus(
  current: NonNullable<Awaited<ReturnType<typeof readExploreFocus>>>,
  ctx: ExtensionContext,
  acquire: () => Promise<void>,
): Promise<boolean> {
  const { before, assertCurrent, readControl, control, focus } = current;
  if (!focus) throw new Error("Goal-X focus changed; retry OpenSpec explore.");
  if (!ctx.hasUI || typeof ctx.ui.select !== "function")
    throw new Error(
      "A Goal-X goal is focused. Run /goal-unfocus manually, then retry explore.",
    );
  if (typeof control.unfocus !== "function")
    throw new Error(
      "Goal-X does not provide confirmed unfocus. Run /goal-unfocus manually, then retry explore.",
    );
  const choice = await ctx.ui.select(
    `Goal-X goal ${focus.goalId} is focused (${focus.status}).`,
    [KEEP_FOCUS, UNFOCUS_AND_EXPLORE],
  );
  if (choice !== UNFOCUS_AND_EXPLORE) return false;
  await acquire();
  assertCurrent();
  if (
    !ctx.isIdle() ||
    readControl() !== control ||
    !isDeepStrictEqual(control.getFocus?.(), focus)
  )
    throw new Error(
      "Goal-X focus or session changed while confirming; retry OpenSpec explore.",
    );
  if (!control.unfocus(focus, before) || control.getFocus?.() !== null)
    throw new Error(
      "Goal-X unfocus was not confirmed; exploration did not start.",
    );
  return true;
}

type ExploreEntry = ResearchPolicy & {
  token: string;
  selecting: boolean;
  waitForIdle: () => Promise<void>;
  started?: boolean;
  nativeRun?: boolean;
  transferring?: "switch" | "cancel" | "research";
  operatorChanged?: boolean;
  recoveryFailed?: boolean;
  lastSelection?: { name?: string; generation: number };
  resumePolicy?: ReturnType<typeof readAppliedSandboxPolicy>;
  covered?: {
    transaction: ModeTransaction;
    lease: ModeLease;
    generation: number;
  };
  release?: Promise<boolean>;
};

// Keep launch identity through Pi's asynchronous input pipeline and across
// session rebinds without marking the text or matching a later identical prompt.
const userLaunch = new AsyncLocalStorage<{
  entry: ExploreEntry;
  before: ReturnType<typeof exploreContext>;
  service: NonNullable<ExploreEntry["service"]>;
  claimed?: boolean;
}>();

/** Keep the Sandbox profile and workflow guard scoped to this exploration. */
export function registerFlowExplore(
  pi: ExtensionAPI,
  planner: {
    isStartup(id: string, text: unknown): boolean;
    coveredMode(ctx: ExtensionContext): ModeTransaction | undefined;
  },
) {
  const entries = new Map<string, ExploreEntry>();
  // A profile switch ends the mode, but does not authorize tools already
  // requested by the exploration under a different policy.
  let running: ExploreEntry | undefined;
  // Sandbox announces even unsuccessful selections. Only notifications from
  // our exact setProfile call belong to the handoff (not the entire command).
  const selecting = new AsyncLocalStorage<ExploreEntry>();
  function ownedService(
    id: string,
    service: NonNullable<ExploreEntry["service"]>,
  ) {
    const entry = entries.get(id);
    if (!entry?.transferring) return service;
    return {
      ...service,
      setProfile: (name: string | undefined) =>
        selecting.run(entry, () => service.setProfile(name)),
    };
  }

  async function enter(
    ctx: ExtensionContext,
    entry: ExploreEntry,
    service: NonNullable<ExploreEntry["service"]>,
  ) {
    const transaction = planner.coveredMode(ctx);
    const lease = transaction?.currentLease();
    await acquire(pi, entry, service);
    if (
      transaction &&
      lease &&
      lease.expectedPolicy.selectedProfile === entry.previousProfile
    ) {
      const policy = readAppliedSandboxPolicy(entry.id, service);
      entry.covered = { transaction, lease, generation: policy.generation };
    }
  }

  // This record permits final disposal only. Never renew a revoked mode lease.
  function jointTarget(entry: ExploreEntry, transaction: ModeTransaction) {
    const covered = entry.covered;
    if (
      !covered ||
      covered.transaction !== transaction ||
      !isDeepStrictEqual(covered.lease, transaction.currentLease())
    )
      return false;
    const policy = readAppliedSandboxPolicy(entry.id, entry.service);
    if (
      policy.selectedProfile !== EXPLORE_PROFILE ||
      policy.generation < covered.generation
    )
      return false;
    if (policy.generation !== covered.generation)
      assertExplorePolicy(pi, entry);
    entry.previousProfile = covered.lease.baselinePolicy.selectedProfile;
    entry.covered = undefined;
    return true;
  }
  function rememberSelection(entry: ExploreEntry) {
    try {
      const policy = readAppliedSandboxPolicy(entry.id, entry.service);
      entry.lastSelection = {
        name: policy.selectedProfile,
        generation: policy.generation,
      };
    } catch {
      entry.lastSelection = undefined;
    }
  }
  function currentEntry(id: string) {
    const entry = entries.get(id);
    if (entry?.transferring) return;
    // getProfile() exposes the tentative name before asynchronous refresh.
    // Only the post-selection notification can confirm an exit. Meanwhile
    // request and tool checks reject the mismatched applied policy.
    return entry;
  }
  pi.events.on("pi-sandbox:profile-changed:v1", (raw) => {
    if (
      raw &&
      typeof raw === "object" &&
      "sessionId" in raw &&
      typeof raw.sessionId === "string"
    ) {
      const entry = entries.get(raw.sessionId);
      if (!entry) return;
      if (selecting.getStore() === entry) {
        rememberSelection(entry);
        return;
      }
      if (!entry.started || entry.release) return;
      try {
        const policy = readAppliedSandboxPolicy(entry.id, entry.service);
        if (policy.selectedProfile !== entry.service?.getProfile()) return;
        if (policy.selectedProfile === EXPLORE_PROFILE) {
          assertExplorePolicy(pi, entry);
          rememberSelection(entry);
          entry.recoveryFailed = false;
          return;
        }
        // Rejected selections also emit. Require a real change from the last
        // confirmed state, including after an unsuccessful handoff rollback.
        const previous = entry.lastSelection;
        if (
          !previous ||
          previous.name === policy.selectedProfile ||
          policy.generation <= previous.generation ||
          policy.startupError
        )
          return;
        if (entry.transferring) entry.operatorChanged = true;
        else entries.delete(entry.id);
      } catch {
        /* An unavailable snapshot never grants an exit. */
      }
    }
  });

  function release(
    entry: ExploreEntry,
    ctx: ExtensionContext,
    leaving = false,
  ): Promise<boolean> {
    return (entry.release ??= (async () => {
      try {
        if (leaving && entry.covered)
          jointTarget(entry, entry.covered.transaction);
        await restoreResearch(entry);
        return true;
      } catch (error) {
        ctx.ui.notify(
          `OpenSpec explore cleanup not confirmed: ${describeError(error)}. You can select your preferred profile manually.`,
          "warning",
        );
        return false;
      }
    })().finally(() => {
      // A failed restore is reported, but is not a running exploration.
      // Leave the operator free to select a profile and continue.
      if (entries.get(entry.id) === entry) entries.delete(entry.id);
    }));
  }

  function releaseWhenIdle(entry: ExploreEntry, ctx: ExtensionContext) {
    void entry.waitForIdle().then(async () => {
      if (!entry.started && entries.get(entry.id) === entry)
        await release(entry, ctx);
    });
  }

  pi.on("input", async (event, ctx) => {
    // A pending transition may own the policy, but until commit it does not
    // own ordinary user input. Extension launches and checkpoints are separate.
    const active = entries.get(sessionId(ctx));
    if (
      active?.started &&
      event.source !== "extension" &&
      !event.text.startsWith("/")
    ) {
      try {
        if (active.recoveryFailed)
          throw new Error(
            "Explore policy recovery failed. Select a Sandbox profile before continuing.",
          );
        if ((await readExploreFocus(pi, ctx))?.focus) {
          ctx.ui.notify(
            "Run /goal-unfocus before continuing OpenSpec exploration.",
            "warning",
          );
          return { action: "handled" };
        }
      } catch (error) {
        ctx.ui.notify(describeError(error), "warning");
        return { action: "handled" };
      }
    }
    const launch = userLaunch.getStore();
    if (
      event.source === "extension" &&
      launch &&
      !launch.claimed &&
      !isDeepStrictEqual(launch.before, exploreContext(ctx))
    )
      return { action: "handled" };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    running = undefined;
    const pending = userLaunch.getStore();
    const launch =
      event.messageType === "user" && !pending?.claimed ? pending : undefined;
    const custom =
      "message" in event && event.message.customType === EXPLORE_INPUT
        ? event.message
        : undefined;
    const active = currentEntry(sessionId(ctx));
    if (!launch && !custom) {
      if (
        !active ||
        planner.isStartup(
          sessionId(ctx),
          "message" in event ? event.message.content : event.prompt,
        )
      )
        return;
      if (!active.started || active.selecting) {
        ctx.abort();
        return;
      }
      active.nativeRun =
        "message" in event && event.message.customType === "pi-goal-event";
      if (active.nativeRun) return;
    }
    const entry = launch?.entry ?? active;
    if (!entry || (custom && custom.details !== entry.token)) {
      ctx.abort();
      return;
    }
    if (launch) launch.claimed = true;
    try {
      if (launch) {
        if (active || !isDeepStrictEqual(launch.before, exploreContext(ctx)))
          throw new Error("Session or branch changed; retry OpenSpec explore.");
        entries.set(entry.id, entry);
        releaseWhenIdle(entry, ctx);
      }
      const current = await readExploreFocus(pi, ctx);
      if (current?.focus || entries.get(entry.id) !== entry || entry.release)
        throw new Error(
          "Session or Goal-X focus changed before OpenSpec explore could start.",
        );
      if (launch) {
        // Claim the profile only after input hooks and authentication succeed.
        await enter(ctx, entry, launch.service);
        if (!isDeepStrictEqual(launch.before, exploreContext(ctx)))
          throw new Error("Session or branch changed; retry OpenSpec explore.");
        if (
          current &&
          (current.readControl() !== current.control ||
            current.control.getFocus?.() !== null)
        )
          throw new Error("Goal-X focus changed; retry OpenSpec explore.");
      }
      assertExplorePolicy(pi, entry);
      entry.selecting = false;
      entry.started = true;
      rememberSelection(entry);
      running = entry;
      // Append once after the topic. Replacing the system prompt would
      // invalidate the request prefix; removing this message later would too.
      return {
        message: {
          customType: "pi-openspec-x/explore-instructions",
          content: INSTRUCTIONS,
          display: false,
        },
      };
    } catch (error) {
      ctx.abort();
      if (!entry.started) await release(entry, ctx);
      ctx.ui.notify(describeError(error), "warning");
    }
  });

  // Queued user messages can join a running loop without before_agent_start.
  // Remember positions in the request copy, not prompt text (identical prompts
  // are distinct). Replay the projection while those messages remain in history.
  const projected = new Map<number, number>();
  let pendingUsers = 0;
  let formalDelivery: string | undefined;
  pi.on("message_start", ({ message }) => {
    if (message.role === "user") pendingUsers++;
  });
  pi.on("context", async ({ messages }, ctx) => {
    const entry = currentEntry(sessionId(ctx));
    const count = pendingUsers;
    const formal = formalDelivery === sessionId(ctx);
    formalDelivery = undefined;
    if (count && !entry && !entries.get(sessionId(ctx))?.transferring)
      running = undefined;
    pendingUsers = 0;
    if (!count && !projected.size) return;
    const positions = messages.flatMap((m, i) =>
      m.role === "user" ? [i] : [],
    );
    for (const [i, time] of projected) {
      const m = messages[i];
      if (m?.role !== "user" || m.timestamp !== time) projected.delete(i);
    }
    if (entry?.started && count) {
      for (const i of positions.slice(-count)) {
        if (formal && i === positions.at(-1)) continue;
        const next = messages
          .slice(i + 1)
          .find(
            (m) =>
              (m.role === "custom" &&
                m.customType === "pi-openspec-x/explore-instructions") ||
              m.role === "assistant" ||
              m.role === "user",
          );
        if (next?.role === "custom") continue;
        try {
          if ((await readExploreFocus(pi, ctx))?.focus)
            throw new Error(
              "Run /goal-unfocus before continuing OpenSpec exploration.",
            );
          assertExplorePolicy(pi, entry);
          entry.nativeRun = false;
          running = entry;
          projected.set(i, messages[i]!.timestamp);
        } catch (error) {
          ctx.abort();
          ctx.ui.notify(describeError(error), "warning");
          return;
        }
      }
    }
    if (!projected.size) return;
    const result = [...messages];
    for (const i of [...projected.keys()].sort((a, b) => b - a))
      result.splice(i + 1, 0, {
        role: "custom",
        customType: "pi-openspec-x/explore-instructions",
        display: false,
        content: INSTRUCTIONS,
        timestamp: messages[i]!.timestamp,
      });
    return { messages: result };
  });
  pi.on("tool_call", (event, ctx) => {
    const transition = entries.get(sessionId(ctx))?.transferring;
    if (transition && transition !== "research")
      return { block: true, reason: "OpenSpec policy handoff is pending." };
    const entry =
      currentEntry(sessionId(ctx)) ??
      (running?.id === sessionId(ctx) ? running : undefined);
    if (!entry || entry.nativeRun) return;
    if (entry.transferring || entry.recoveryFailed)
      return {
        block: true,
        reason:
          "OpenSpec exploration policy is not available during handoff or recovery.",
      };
    if (FLOW_TOOLS.has(event.toolName))
      return {
        block: true,
        reason: "OpenSpec exploration does not authorize workflow operations.",
      };
    try {
      assertExplorePolicy(pi, entry);
    } catch (error) {
      return { block: true, reason: describeError(error) };
    }
  });
  pi.on("agent_settled", (_event, ctx) => {
    running = undefined;
    formalDelivery = undefined;
    const entry = currentEntry(sessionId(ctx));
    if (entry) entry.nativeRun = false;
    pendingUsers = 0;
  });
  async function beforeLeaving(_event: unknown, ctx: ExtensionContext) {
    const entry = currentEntry(sessionId(ctx));
    if (!entry) return;
    if (!entry.selecting && !ctx.isIdle()) {
      // Pi emits the switch hook before its own abort. Stop the round here
      // so the policy stays applied until no exploration work is running.
      ctx.abort();
      await entry.waitForIdle();
    }
    if (
      entry.selecting ||
      !ctx.isIdle() ||
      !(await release(entry, ctx, true))
    ) {
      ctx.ui.notify(
        "Finish or retry OpenSpec explore cleanup before leaving the current context.",
        "warning",
      );
      return { cancel: true };
    }
  }
  pi.on("session_before_switch", beforeLeaving);
  pi.on("session_before_fork", beforeLeaving);
  async function clearContext(_event: unknown, ctx: ExtensionContext) {
    pendingUsers = 0;
    running = undefined;
    projected.clear();
    const entry = entries.get(sessionId(ctx));
    if (entry?.transferring) entries.delete(entry.id);
    else if (entry) await release(entry, ctx, true);
  }
  pi.on("session_tree", clearContext);
  pi.on("session_shutdown", clearContext);
  pi.on("session_start", () => {
    running = undefined;
    projected.clear();
    pendingUsers = 0;
  });

  // Only suspend at the target's policy boundary, never while a picker is open.
  // The owner calls finish after activation or after its own rollback.
  async function begin(
    ctx: ExtensionContext,
    kind: NonNullable<ExploreEntry["transferring"]> = "switch",
  ) {
    const id = sessionId(ctx);
    const entry = currentEntry(id);
    if (!entry?.started || !entry.service) return;
    const service = entry.service;
    const prefix = ctx.sessionManager.getBranch().map((row) => row.id);
    if (service.getProfile() !== EXPLORE_PROFILE)
      throw new Error("Sandbox selection is not confirmed.");
    if (kind === "cancel" && entry.covered)
      jointTarget(entry, entry.covered.transaction);
    if (entry.recoveryFailed)
      throw new Error("Select a Sandbox profile before changing modes.");
    entry.transferring = kind;
    entry.operatorChanged = false;
    try {
      await selecting.run(entry, () => restoreResearch(entry));
      entry.resumePolicy = readAppliedSandboxPolicy(id, service);
      rememberSelection(entry);
      if (
        entry.operatorChanged ||
        entry.resumePolicy.selectedProfile !== entry.previousProfile
      )
        throw new Error(
          "Operator changed the Sandbox selection during handoff.",
        );
    } catch (error) {
      entry.transferring = undefined;
      if (entry.operatorChanged) entries.delete(id);
      else if (service.getProfile() !== EXPLORE_PROFILE) {
        entry.recoveryFailed = true;
        rememberSelection(entry);
      }
      throw error;
    }
    return async (committed: boolean) => {
      if (entries.get(id) !== entry || !entry.transferring) return;
      const branch = ctx.sessionManager.getBranch();
      if (
        committed ||
        entry.operatorChanged ||
        sessionId(ctx) !== id ||
        !prefix.every((key, i) => branch[i]?.id === key)
      ) {
        if (committed && running === entry) running = undefined;
        entries.delete(id);
        return;
      }
      try {
        const profile = service.getProfile();
        if (profile !== entry.previousProfile && profile !== EXPLORE_PROFILE)
          throw new Error("Target policy cleanup could not be confirmed.");
        if (profile !== EXPLORE_PROFILE) {
          const result = await selecting.run(entry, () =>
            service.setProfile(EXPLORE_PROFILE),
          );
          if (!result.ok)
            throw new Error(
              result.message ?? "Cannot restore OpenSpec exploration",
            );
        }
        assertExplorePolicy(pi, entry);
      } catch (error) {
        entry.recoveryFailed = true;
        rememberSelection(entry);
        ctx.ui.notify(
          `Explore policy recovery failed: ${describeError(error)} Select a Sandbox profile before continuing.`,
          "warning",
        );
      } finally {
        entry.transferring = undefined;
      }
    };
  }
  return {
    begin,
    ownedService,
    markFormalDelivery(id: string) {
      formalDelivery = id;
    },
    acceptDirectGuard(id: string, file: string) {
      const entry = entries.get(id);
      const before = entry?.resumePolicy;
      if (!entry?.transferring || !before) return;
      const actual = readAppliedSandboxPolicy(id, entry.service);
      // Only the single additive change made by protectRequirements is ours.
      const expected = {
        ...before,
        generation: before.generation + 1,
        writeBoundary: {
          ...before.writeBoundary,
          denyWrite: [...before.writeBoundary.denyWrite, file],
        },
      };
      if (!entry.operatorChanged && isDeepStrictEqual(actual, expected))
        entry.resumePolicy = actual;
    },
    assertDirectResume(id: string) {
      const entry = entries.get(id);
      if (!entry?.transferring) return;
      const actual = readAppliedSandboxPolicy(id, entry.service);
      if (
        entry.operatorChanged ||
        !entry.resumePolicy ||
        actual.selectedProfile !== entry.previousProfile ||
        !isDeepStrictEqual(entry.resumePolicy, actual)
      )
        throw new Error("Operator policy changed during direct resume.");
    },
    async releaseCovered(id: string, transaction: ModeTransaction) {
      const entry = currentEntry(id);
      if (!entry || !jointTarget(entry, transaction)) return;
      entry.transferring = "switch";
      try {
        await restoreResearch(entry);
        entries.delete(id);
      } finally {
        entry.transferring = undefined;
      }
    },
    isTransitioning(ctx: ExtensionContext) {
      const entry = entries.get(sessionId(ctx));
      return (
        !!entry &&
        (!entry.started ||
          (entry.transferring !== undefined &&
            entry.transferring !== "research"))
      );
    },
    async start(topic: string, ctx: ExtensionCommandContext) {
      const before = exploreContext(ctx);
      const active = currentEntry(before.sessionId);
      if (ctx.isIdle() && active?.started && !active.selecting) {
        const check = () => {
          if (
            !ctx.isIdle() ||
            entries.get(active.id) !== active ||
            !isDeepStrictEqual(before, exploreContext(ctx))
          )
            throw new Error(
              "Session or branch changed; retry OpenSpec explore.",
            );
          assertExplorePolicy(pi, active);
        };
        const focus = await readExploreFocus(pi, ctx);
        check();
        if (!focus?.focus) {
          pi.sendUserMessage(topic);
          return;
        }
        if (await confirmUnfocus(focus, ctx, async () => check())) {
          pi.sendMessage(
            {
              customType: EXPLORE_INPUT,
              content: topic,
              display: true,
              details: active.token,
            },
            { triggerTurn: true },
          );
        }
        return;
      }
      if (!ctx.isIdle() || entries.has(before.sessionId))
        throw new Error("Pi is busy. Wait, then retry explore.");
      const entry: ExploreEntry = {
        id: before.sessionId,
        token: randomUUID(),
        selecting: true,
        waitForIdle: () => ctx.waitForIdle(),
      };
      entries.set(entry.id, entry);
      const assertReadyToStart = () => {
        if (!ctx.isIdle() || !isDeepStrictEqual(before, exploreContext(ctx)))
          throw new Error("Session or branch changed; retry OpenSpec explore.");
      };
      try {
        const current = await readExploreFocus(pi, ctx);
        if (!current?.focus) {
          const service = await loadVersionedSandboxService(entry.id);
          assertReadyToStart();
          assertExplorePolicy(pi, { ...entry, service }, true);
          entries.delete(entry.id);
          userLaunch.run({ entry, before, service }, () => {
            pi.sendUserMessage(topic);
          });
          return;
        }
        // Goal-X can only unfocus while Pi is idle. Preserve the confirmed
        // handoff (including Sandbox acquisition before unfocus) for this path.
        const ready = await confirmUnfocus(current, ctx, async () => {
          assertReadyToStart();
          const service = await loadVersionedSandboxService(entry.id);
          assertReadyToStart();
          await enter(ctx, entry, service);
          assertReadyToStart();
          assertExplorePolicy(pi, entry);
        });
        entry.selecting = false;
        if (!ready) {
          await release(entry, ctx);
          return;
        }
        pi.sendMessage(
          {
            customType: EXPLORE_INPUT,
            content: topic,
            display: true,
            details: entry.token,
          },
          { triggerTurn: true },
        );
        // Native startup can fail before any lifecycle hook fires.
        releaseWhenIdle(entry, ctx);
      } catch (error) {
        entry.selecting = false;
        await release(entry, ctx);
        throw error;
      }
    },
  };
}
