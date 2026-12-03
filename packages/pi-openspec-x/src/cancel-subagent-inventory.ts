import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { cancelSubagentRequest } from "./cancel-subagent-rpc.ts";
import type { CancelStopTarget } from "./cancel-stop-picker.ts";

const ASYNC_STARTED = "subagent:async-started";
const MAX_CURRENT_LAUNCHES = 512;
type Context = Pick<ExtensionContext, "sessionManager">;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Only positive, exact current-session launch observations may authorize a stop.
 * Subagents' public inventory includes inherited runs; its inclusion is not an ownership proof.
 */
export function registerCancelSubagentInventory(pi: ExtensionAPI) {
  let active: Context["sessionManager"] | undefined;
  const launched = new Map<string, string>();
  let incomplete = false;
  let generation = 0;
  pi.on("session_start", (_event, ctx) => {
    active = ctx.sessionManager;
    launched.clear();
    generation++;
    incomplete = false;
  });
  pi.on("session_shutdown", () => {
    active = undefined;
    generation++;
  });
  pi.events.on(ASYNC_STARTED, (raw) => {
    const fact = record(raw);
    if (
      !active ||
      fact?.lifecycleArtifactVersion !== 3 ||
      (fact.sessionId !== active.getSessionId() &&
        fact.sessionId !== active.getSessionFile()) ||
      typeof fact.sessionId !== "string" ||
      typeof fact.id !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(fact.id)
    )
      return;
    generation++;
    if (launched.size >= MAX_CURRENT_LAUNCHES) {
      incomplete = true;
      return;
    }
    launched.set(fact.id, fact.sessionId);
  });

  function assertSession(ctx: Context, sessionId: string) {
    if (
      !active ||
      ctx.sessionManager.getSessionId() !== sessionId ||
      active.getSessionId() !== sessionId
    )
      throw new Error("The current Subagents session could not be confirmed.");
  }

  async function status(ctx: Context) {
    const sessionId = ctx.sessionManager.getSessionId();
    assertSession(ctx, sessionId);
    const peer = await cancelSubagentRequest(pi.events, "ping");
    if (
      record(peer.session)?.sessionId !== sessionId ||
      record(peer.capabilities)?.stop !== true
    )
      throw new Error(
        "Subagents did not advertise stop in this exact session.",
      );
    const response = await cancelSubagentRequest(pi.events, "status");
    assertSession(ctx, sessionId);
    const snapshot = record(response.asyncSnapshot);
    if (
      snapshot?.kind !== "pi-subagents.async-status-snapshot" ||
      snapshot.version !== 1 ||
      !Array.isArray(snapshot.runs) ||
      snapshot.runs.length > 256
    )
      throw new Error(
        "Subagents did not return a supported current-session run snapshot.",
      );
    return { snapshot, fleet: record(response.fleet) };
  }

  function ownsLaunch(ctx: Context, id: string) {
    const owner = launched.get(id);
    return (
      owner !== undefined &&
      (owner === ctx.sessionManager.getSessionId() ||
        owner === ctx.sessionManager.getSessionFile())
    );
  }

  async function list(ctx: Context) {
    const { snapshot } = await status(ctx);
    const omitted = record(snapshot.omitted);
    let limited =
      incomplete || omitted?.runs !== 0 || omitted.byteLimitExceeded !== false;
    const targets: CancelStopTarget[] = [];
    for (const raw of snapshot.runs as unknown[]) {
      const run = record(raw);
      if (run?.state !== "running" && run?.state !== "queued") continue;
      if (typeof run.id !== "string" || !ownsLaunch(ctx, run.id)) {
        limited = true;
        continue;
      }
      if (targets.some((target) => target.id === run.id))
        throw new Error("Duplicate native run ID.");
      targets.push({
        id: run.id,
        label:
          typeof run.label === "string"
            ? run.label.replace(/[^\x20-\x7E]/g, "?").slice(0, 160)
            : "",
      });
    }
    return { targets, limited };
  }

  async function stop(
    ctx: Context,
    run: CancelStopTarget,
    assertCurrent: () => void,
  ) {
    const sessionId = ctx.sessionManager.getSessionId();
    const { targets } = await list(ctx);
    assertCurrent();
    assertSession(ctx, sessionId);
    if (!targets.some(({ id }) => id === run.id))
      throw new Error(
        "This run is no longer confirmed active in this session.",
      );
    const reply = await cancelSubagentRequest(pi.events, "stop", {
      id: run.id,
    });
    if (reply.runId !== run.id || reply.state !== "stopping")
      throw new Error(
        "No matching native acknowledgement of the stop request.",
      );
  }
  async function prepareRollback(ctx: Context, assertCurrent: () => void) {
    const initial = generation;
    const known = new Set(launched.keys());
    function assertUnchanged() {
      assertCurrent();
      if (generation !== initial)
        throw new Error(
          "New Subagents work appeared during rollback preparation.",
        );
    }
    const { targets, limited } = await list(ctx);
    assertUnchanged();
    if (limited)
      throw new Error(
        "Cannot confirm all active stop targets in this session.",
      );
    for (const target of targets) known.add(target.id);

    async function assertSettled() {
      assertUnchanged();
      const { snapshot, fleet } = await status(ctx);
      assertUnchanged();
      const omitted = record(snapshot.omitted);
      if (
        fleet?.version !== 1 ||
        fleet.totalActive !== 0 ||
        omitted?.runs !== 0 ||
        omitted.children !== 0 ||
        omitted.byteLimitExceeded !== false
      )
        throw new Error(
          "Subagents work is active or the native inventory is incomplete.",
        );
      const ids = new Set(known);
      for (const value of snapshot.runs as unknown[]) {
        const run = record(value);
        if (!validTerminalRun(run))
          throw new Error(
            "The native inventory contains unconfirmed terminal work.",
          );
        ids.add(run.id);
      }
      for (const id of ids) {
        const result = await cancelSubagentRequest(pi.events, "status", { id });
        assertUnchanged();
        if (!hasObservedExit(result, id))
          throw new Error(`Subagents has not confirmed that run ${id} exited.`);
      }
    }
    return { targets, assertUnchanged, assertSettled };
  }
  return { list, stop, prepareRollback };
}

function validTerminalRun(
  run: Record<string, unknown> | undefined,
): run is { id: string } {
  return (
    typeof run?.id === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(run.id) &&
    ["complete", "failed", "partial", "paused", "stopped", "rejected"].some(
      (state) => state === run.state,
    )
  );
}

function hasObservedExit(result: Record<string, unknown>, id: string) {
  const details = record(result.details);
  if (details?.runId !== id) return false;
  const process = record(record(details.lifecycleStatus)?.processTerminal);
  if (
    process?.version === 1 &&
    process.runId === id &&
    process.state === "observed"
  )
    return true;
  const workflow = record(details.workflowTerminalProof);
  return (
    workflow?.version === 1 &&
    workflow.kind === "workflow" &&
    workflow.runId === id &&
    workflow.state === "observed" &&
    workflow.dispatchClosed === true
  );
}
