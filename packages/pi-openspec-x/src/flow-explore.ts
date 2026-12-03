import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  loadGoalWorkflowControlFacet,
  readGoalWorkflowService,
} from "./dependencies.ts";

const EXPLORE_INPUT = "pi-openspec-x/explore-input";
export const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const INSTRUCTIONS = [
  "OpenSpec exploration: discuss the supplied topic. Clarify requirements, non-goals, and observable acceptance criteria.",
  "This is discussion only. Use read-only inspection if useful. Do not write files, create or review a change, start implementation, delegate, or modify a goal.",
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

async function startUnfocusedExplore(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  launch: () => void,
) {
  const current = await readExploreFocus(pi, ctx);
  if (!current?.focus) {
    current?.assertCurrent();
    if (
      current &&
      (current.readControl() !== current.control ||
        current.control.getFocus?.() !== null)
    )
      throw new Error("Goal-X focus changed; retry OpenSpec explore.");
    return launch();
  }
  const { before, assertCurrent, readControl, control, focus } = current;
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
  if (choice !== UNFOCUS_AND_EXPLORE) return;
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
  launch();
}

/** Limit tool access only for the native loop started by this explicit input. */
export function registerFlowExplore(pi: ExtensionAPI) {
  const pending = new Map<string, string>();
  const active = new Set<string>();

  pi.on("before_agent_start", async (event, ctx) => {
    const id = sessionId(ctx);
    const token = pending.get(id);
    pending.delete(id);
    active.delete(id);
    if (!("message" in event) || event.message.customType !== EXPLORE_INPUT)
      return;
    if (!token || event.message.details !== token) {
      ctx.abort();
      return;
    }
    try {
      const current = await readExploreFocus(pi, ctx);
      if (current?.focus)
        throw new Error(
          "Goal-X focus changed before OpenSpec explore could start.",
        );
    } catch (error) {
      ctx.abort();
      ctx.ui.notify(
        error instanceof Error ? error.message : String(error),
        "warning",
      );
      return;
    }
    active.add(id);
    return { systemPrompt: `${event.systemPrompt}\n\n${INSTRUCTIONS}` };
  });

  pi.on("tool_call", (event, ctx) => {
    if (active.has(sessionId(ctx)) && !READ_ONLY_TOOLS.has(event.toolName))
      return { block: true, reason: "OpenSpec explore is read-only." };
  });
  pi.on("agent_end", (_event, ctx) => {
    active.delete(sessionId(ctx));
  });
  pi.on("session_shutdown", (_event, ctx) => {
    const id = sessionId(ctx);
    pending.delete(id);
    active.delete(id);
  });

  return async (topic: string, ctx: ExtensionContext) => {
    if (!ctx.isIdle()) throw new Error("Pi is busy. Wait, then retry explore.");
    await startUnfocusedExplore(pi, ctx, () => launchExplore(topic, ctx));
  };

  function launchExplore(topic: string, ctx: ExtensionContext): void {
    if (!ctx.isIdle()) throw new Error("Pi is busy. Wait, then retry explore.");
    const id = sessionId(ctx);
    const token = randomUUID();
    pending.set(id, token);
    try {
      pi.sendMessage(
        {
          customType: EXPLORE_INPUT,
          content: topic,
          display: true,
          details: token,
        },
        { triggerTurn: true },
      );
    } catch (error) {
      pending.delete(id);
      throw error;
    }
  }
}
