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
  loadGoalWorkflowControlFacet,
  loadVersionedSandboxService,
  readAppliedSandboxPolicy,
  readGoalWorkflowService,
} from "./dependencies.ts";

import { EXPLORE_PROFILE, sandboxBashRegistered } from "./sandbox-profiles.ts";
import { CREATE_PLAN_CHANGE } from "./plan-create.ts";
import { OPSX_REVIEW_SPEC_TOOL } from "./plan-review-tool.ts";

const EXPLORE_INPUT = "pi-openspec-x/explore-input";
const FLOW_TOOLS = new Set([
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
const INSTRUCTIONS = [
  "OpenSpec exploration: discuss the supplied topic. Clarify requirements, non-goals, and observable acceptance criteria.",
  "Bash queries such as git diff are available under Sandbox. Prefer inspection; Sandbox decides file access and its native session grants survive this exploration. A file permission does not authorize creating or reviewing a change, starting implementation, delegating, or changing a goal.",
  "Do not create an OpenSpec change during exploration, even if Sandbox permits writing to openspec/.",
  "When the user is ready to turn the discussion into a specification, point them to /opsx:flow plan.",
].join("\n");

const sessionId = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();

const KEEP_FOCUS = "Keep focus; do not explore";
const UNFOCUS_AND_EXPLORE = "Unfocus and continue exploring";

function exploreContext(ctx: ExtensionContext) {
  return {
    sessionId: sessionId(ctx),
    sessionFile: ctx.sessionManager.getSessionFile(),
    leafId: ctx.sessionManager.getLeafId(),
    cwd: ctx.cwd,
  };
}

async function readExploreFocus(pi: ExtensionAPI, ctx: ExtensionContext) {
  const goalXVisible =
    pi.getAllTools().some(({ name }) => name === "update_goal") ||
    pi.getCommands().some(({ name }) => name === "goal-unfocus");
  const before = exploreContext(ctx);
  const assertCurrent = () => {
    if (!isDeepStrictEqual(before, exploreContext(ctx)))
      throw new Error("Session or branch changed; retry OpenSpec explore.");
  };
  const peer = await loadGoalWorkflowControlFacet().catch((error) => {
    if (goalXVisible) throw error;
    return undefined;
  });
  assertCurrent();
  // A loaded Goal-X session can own a focus even if the host excluded its tools.
  if (
    !peer ||
    (!goalXVisible && !peer.getGoalWorkflowControl(before.sessionId))
  )
    return;
  const readControl = () => readGoalWorkflowService(peer, before.sessionId);
  const control = readControl();
  const focus = control.getFocus?.();
  if (focus === undefined)
    throw new Error("Cannot confirm Goal-X focus for OpenSpec explore.");
  return { before, assertCurrent, readControl, control, focus };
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

type ExploreEntry = {
  id: string;
  token: string;
  service?: Awaited<ReturnType<typeof loadVersionedSandboxService>>;
  previousProfile?: string;
  selecting: boolean;
  waitForIdle: () => Promise<void>;
  started?: boolean;
  release?: Promise<boolean>;
};

function assertExplorePolicy(
  pi: ExtensionAPI,
  entry: ExploreEntry,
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

// Keep launch identity through Pi's asynchronous input pipeline and across
// session rebinds without marking the text or matching a later identical prompt.
const userLaunch = new AsyncLocalStorage<{
  entry: ExploreEntry;
  before: ReturnType<typeof exploreContext>;
  service: NonNullable<ExploreEntry["service"]>;
  claimed?: boolean;
}>();

/** Keep the Sandbox profile and workflow guard scoped to this exploration. */
export function registerFlowExplore(pi: ExtensionAPI) {
  const entries = new Map<string, ExploreEntry>();

  async function acquire(
    entry: ExploreEntry,
    service: NonNullable<ExploreEntry["service"]>,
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

  function release(
    entry: ExploreEntry,
    ctx: ExtensionContext,
  ): Promise<boolean> {
    return (entry.release ??= (async () => {
      try {
        if (entry.service?.getProfile() === EXPLORE_PROFILE) {
          const result = await entry.service.setProfile(entry.previousProfile);
          if (
            !result.ok ||
            entry.service.getProfile() !== entry.previousProfile
          )
            throw new Error(
              result.message ?? "Previous profile could not be restored.",
            );
        }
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
      if (entries.get(entry.id) === entry) await release(entry, ctx);
    });
  }

  pi.on("input", (event, ctx) => {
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
    const pending = userLaunch.getStore();
    const launch =
      event.messageType === "user" && !pending?.claimed ? pending : undefined;
    const custom =
      "message" in event && event.message.customType === EXPLORE_INPUT
        ? event.message
        : undefined;
    const active = entries.get(sessionId(ctx));
    if (!launch && !custom) {
      if (active && (active.selecting || !(await release(active, ctx))))
        ctx.abort();
      return;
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
        await acquire(entry, launch.service);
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
      return { systemPrompt: `${event.systemPrompt}\n\n${INSTRUCTIONS}` };
    } catch (error) {
      ctx.abort();
      await release(entry, ctx);
      ctx.ui.notify(describeError(error), "warning");
    }
  });

  pi.on("tool_call", (event, ctx) => {
    const entry = entries.get(sessionId(ctx));
    if (!entry) return;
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
  pi.on("agent_settled", async (_event, ctx) => {
    const entry = entries.get(sessionId(ctx));
    if (entry?.started) await release(entry, ctx);
  });
  async function beforeLeaving(_event: unknown, ctx: ExtensionContext) {
    const entry = entries.get(sessionId(ctx));
    if (!entry) return;
    if (!entry.selecting && !ctx.isIdle()) {
      // Pi emits the switch hook before its own abort. Stop the round here
      // so the policy stays applied until no exploration work is running.
      ctx.abort();
      await entry.waitForIdle();
    }
    if (entry.selecting || !ctx.isIdle() || !(await release(entry, ctx))) {
      ctx.ui.notify(
        "Finish or retry OpenSpec explore cleanup before leaving the current context.",
        "warning",
      );
      return { cancel: true };
    }
  }
  pi.on("session_before_switch", beforeLeaving);
  pi.on("session_before_fork", beforeLeaving);
  pi.on("session_before_tree", beforeLeaving);

  return {
    isInProgress: (ctx: ExtensionContext) => entries.has(sessionId(ctx)),
    async start(topic: string, ctx: ExtensionCommandContext) {
      const before = exploreContext(ctx);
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
          await acquire(entry, service);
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
