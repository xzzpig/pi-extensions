import { flowCreateSteps } from "./skills.ts";
import { withPlanMessage } from "./plan-message.ts";
import { prepareSchema } from "./requirements-schema.ts";
import { randomUUID } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { confirmRequirements } from "./requirements.ts";
import { obj, str } from "@earendil-works/pi-schema";
import { resolveProjectRoot, validateChangeId } from "./change-paths.ts";
import {
  requireProjectChangeList,
  resolveOpenspecBinary,
  runOpenspecJson,
} from "./cli.ts";
import { sandboxBashRegistered } from "./sandbox-profiles.ts";
import type { registerPlanEntry } from "./plan-entry.ts";

import { describeError, loadVersionedSandboxService } from "./dependencies.ts";
import {
  CREATE_PLAN_CHANGE,
  FLOW_TOOLS,
  acquireResearch,
  restoreResearch,
  assertExplorePolicy,
  type ResearchPolicy,
} from "./research-policy.ts";
export { CREATE_PLAN_CHANGE };
const START = "pi-openspec-x/plan-create-start";
const INSTRUCTIONS = `Start formal OpenSpec planning from this conversation. ${flowCreateSteps} Use Sandbox-managed Bash for investigation only. File permissions do not authorize creating a change. Use ask_user to clarify unresolved behavior, scope, real long-term costs or existing contract conflicts. Ask what vague preferences exclude in this actual design. Continue here after clarification. Call ${CREATE_PLAN_CHANGE} with a lowercase kebab-case changeId and requirements (full Markdown for user approval, only confirmed intent, constraints, non-goals, technical choices and observable results; no empty sections, open questions or inferred tests). Do not create a directory yourself or reuse an existing change. Continue planning and request independent review in this same run only after the tool confirms the bound planner. Do not start implementation or a Goal-X goal.`;

type Planner = Pick<
  ReturnType<typeof registerPlanEntry>,
  "assertCanCreate" | "createInRun" | "explore" | "endResearch"
>;
interface Permit extends ResearchPolicy {
  running: Set<string>;
  handoff: boolean;
  restore?: Promise<void>;
  finishExplore?: (committed: boolean) => Promise<void>;
  waitForIdle: () => Promise<void>;
  selecting: boolean;
  requestedId?: string;
  agentPlanning: boolean;
  token: string;
  root: string;
  sessionFile?: string;
  prefix: string[];
  live: boolean;
  used: boolean;
  activated: boolean;
  bash?: { toolCallId: string; command: string; check: () => void };
}

function isCurrent(ctx: ExtensionContext, permit: Permit) {
  const branch = ctx.sessionManager.getBranch();
  try {
    return (
      resolveProjectRoot(ctx.cwd) === permit.root &&
      (!permit.sessionFile ||
        ctx.sessionManager.getSessionFile() === permit.sessionFile) &&
      permit.prefix.every((id, i) => branch[i]?.id === id)
    );
  } catch {
    return false;
  }
}

function quote(arg: string) {
  return `'${arg.replaceAll("'", `'\\''`)}'`;
}

function guardCreationTool(
  pi: ExtensionAPI,
  permit: Permit | undefined,
  event: ToolCallEvent,
) {
  if (!permit) return;
  if (!permit.live)
    return { block: true, reason: "OpenSpec creation is not active." };
  if (!permit.handoff) {
    try {
      assertExplorePolicy(pi, permit);
    } catch (error) {
      return { block: true, reason: describeError(error) };
    }
    if (
      event.toolName !== CREATE_PLAN_CHANGE &&
      (FLOW_TOOLS.has(event.toolName) ||
        event.toolName === "opsx_update_requirements")
    )
      return {
        block: true,
        reason: "OpenSpec research does not authorize workflow operations.",
      };
    return;
  }
  if (permit.activated) {
    if (
      [
        "create_goal",
        "update_goal",
        "set_goal_tasks",
        "update_goal_task",
        "propose_goal_draft",
        "set_goal_mode",
      ].includes(event.toolName)
    )
      return {
        block: true,
        reason: "Planning does not create or change implementation goals.",
      };
    return;
  }
  const bash = permit.bash;
  if (
    bash &&
    event.toolName === "bash" &&
    event.parentToolCallId === bash.toolCallId &&
    event.input.command === bash.command
  ) {
    try {
      bash.check();
      return;
    } catch {
      return {
        block: true,
        reason:
          "OpenSpec creation policy or request changed before CLI execution.",
      };
    }
  }
  return {
    block: true,
    reason: "OpenSpec is switching to the authorized creation policy.",
  };
}

interface CliCreation {
  pi: ExtensionAPI;
  ctx: ExtensionToolContext;
  toolCallId: string;
  permit: Permit;
  change: string;
  project: string;
  directory: string;
  signal?: AbortSignal;
  assertPolicy(): void;
  markCreated(): void;
}

async function invokeCreation({
  pi,
  ctx,
  toolCallId,
  permit,
  change,
  project,
  directory,
  signal,
  assertPolicy,
  markCreated,
}: CliCreation) {
  const listing = await runOpenspecJson<unknown>(["list", "--json"], {
    cwd: project,
    signal,
  });
  requireProjectChangeList(listing, project);
  const binary = resolveOpenspecBinary();
  if (!binary || !sandboxBashRegistered(pi))
    throw new Error(
      "The registered pi-sandbox bash tool and OpenSpec CLI are required for isolated creation.",
    );
  let schema: string | undefined;
  try {
    schema = await prepareSchema(project, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (
      !(await ctx.ui.confirm(
        "无法准备 OPSX Schema",
        `${String(error)}\n沿用原 Schema 和受控 requirements.md 继续创建？`,
      ))
    )
      throw new Error("已取消创建。");
  }
  const command = `cd ${quote(project)} && ${quote(binary)} new change ${quote(change)}${schema ? " --schema opsx-spec-driven" : ""} --json`;
  assertPolicy();
  permit.bash = { toolCallId, command, check: assertPolicy };
  try {
    const outcome = await ctx.executeTool(
      "bash",
      { command, timeout: 30 },
      { signal },
    );
    const output = outcome.result.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");
    if (outcome.isError)
      throw new Error(`OpenSpec CLI creation failed: ${output.slice(0, 2048)}`);
    const created = JSON.parse(output) as {
      change?: { id?: string; path?: string };
      root?: { path?: string };
    };
    if (created.change?.id === change && created.change?.path === directory)
      markCreated();
    if (
      created.root?.path !== project ||
      created.change?.id !== change ||
      created.change?.path !== directory
    )
      throw new Error(
        "OpenSpec CLI did not confirm creation in the expected project and directory.",
      );
  } finally {
    delete permit.bash;
  }
}

/** The caller owns a confirmed planner lease for the entire nested command. */
export function registerPlanCreate(
  pi: ExtensionAPI,
  planner: Planner,
  assertAgentCreation: (
    changeId: string,
    ctx: ExtensionContext,
  ) => Promise<void>,
) {
  const permits = new Map<string, Permit>();
  const sid = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();
  function restore(permit: Permit) {
    permit.restore ??= restoreResearch(permit);
    return permit.restore;
  }
  async function release(permit: Permit, ctx: ExtensionContext) {
    if (permits.get(permit.id) !== permit) return;
    permit.live = false;
    try {
      await restore(permit);
    } catch (error) {
      ctx.ui.notify(
        `OpenSpec research cleanup failed: ${describeError(error)}`,
        "warning",
      );
    } finally {
      if (permits.get(permit.id) === permit) {
        permits.delete(permit.id);
        await permit.finishExplore?.(permit.activated);
      }
    }
  }
  const clear = async (_event: unknown, ctx: ExtensionContext) => {
    const permit = permits.get(sid(ctx));
    if (permit) await release(permit, ctx);
  };
  // The planner context hook runs first. Return a live research permit before
  // a queued startup takes a policy snapshot, not when the whole run settles.
  planner.endResearch = async (ctx) => {
    const permit = permits.get(sid(ctx));
    if (permit && !permit.activated) await release(permit, ctx);
  };
  // Provider retries continue after agent_end without a new start hook.
  pi.on("agent_settled", clear);
  pi.on("session_shutdown", clear);
  async function beforeLeaving(_event: unknown, ctx: ExtensionContext) {
    const permit = permits.get(sid(ctx));
    if (!permit) return;
    if (permit.selecting) return { cancel: true };
    if (!ctx.isIdle()) {
      ctx.abort();
      await permit.waitForIdle();
    }
    await release(permit, ctx);
  }
  pi.on("session_before_switch", beforeLeaving);
  pi.on("session_before_tree", beforeLeaving);
  pi.on("session_before_fork", beforeLeaving);
  pi.on("before_agent_start", async (event, ctx) => {
    const id = sid(ctx);
    const permit = permits.get(id);
    if (!("message" in event) || event.message.customType !== START) {
      if (permit?.selecting) ctx.abort();
      else if (permit) await release(permit, ctx);
      return;
    }
    if (
      !permit ||
      permit.live ||
      event.message.details !== permit.token ||
      !isCurrent(ctx, permit)
    ) {
      ctx.abort();
      ctx.ui.notify(
        "OpenSpec creation request expired. Retry the original /opsx:flow plan command.",
        "warning",
      );
      return;
    }
    try {
      assertExplorePolicy(pi, permit);
      permit.live = true;
    } catch (error) {
      ctx.abort();
      ctx.ui.notify(describeError(error), "warning");
      await release(permit, ctx);
    }
  });
  pi.on("context", async (event, ctx) => {
    const id = sid(ctx);
    const permit = permits.get(id);
    const latestInput = event.messages.findLast(
      (message) =>
        message.role === "user" ||
        (message.role === "custom" && message.customType === START),
    );
    if (
      permit?.live &&
      (latestInput?.role !== "custom" || latestInput.details !== permit.token)
    ) {
      permit.live = false;
      if (permit.activated || permit.finishExplore) await release(permit, ctx);
    }
    return {
      messages: event.messages.filter(
        (message) =>
          message.role !== "custom" ||
          message.customType !== START ||
          (permit?.live && permit.token === message.details),
      ),
    };
  });
  pi.on("tool_execution_start", (event, ctx) => {
    permits.get(sid(ctx))?.running.add(event.toolCallId);
  });
  pi.on("tool_execution_end", (event, ctx) => {
    permits.get(sid(ctx))?.running.delete(event.toolCallId);
  });
  pi.on("tool_call", (event, ctx) =>
    guardCreationTool(pi, permits.get(sid(ctx)), event),
  );
  pi.registerTool({
    name: CREATE_PLAN_CHANGE,
    label: "Create OpenSpec plan",
    description:
      "Create and bind one new OpenSpec change. Only for /opsx:flow plan with a new explicit ID or a Create a new change selection. Use the exact requested ID when supplied.",
    parameters: obj({ changeId: str(), requirements: str() }),
    async execute(
      toolCallId,
      { changeId, requirements },
      signal,
      _update,
      ctx,
    ) {
      const id = sid(ctx);
      const permit = permits.get(id);
      if (!permit?.live || permit.used)
        throw new Error(
          "No unused explicit OpenSpec creation request in this run.",
        );
      const change = validateChangeId(changeId);
      if (permit.requestedId && change !== permit.requestedId)
        throw new Error(`Use the requested change ID: ${permit.requestedId}.`);
      permit.used = true;
      const assertRequest = () => {
        if (
          signal?.aborted ||
          !permit.live ||
          sid(ctx) !== id ||
          permits.get(id) !== permit ||
          !isCurrent(ctx, permit)
        )
          throw new Error(
            "OpenSpec creation request expired. Retry the original /opsx:flow plan command.",
          );
      };
      assertRequest();
      if (permit.agentPlanning && !permit.requestedId) {
        await assertAgentCreation(change, ctx);
        assertRequest();
      }
      const refused = await confirmRequirements(ctx, change, requirements);
      assertRequest();
      if (refused) {
        if (refused.startsWith("未批准")) permit.used = false;
        return {
          content: [{ type: "text", text: refused }],
          details: { changeId: change },
        };
      }
      if (permit.agentPlanning) {
        await assertAgentCreation(change, ctx);
        assertRequest();
      }
      assertExplorePolicy(pi, permit);
      if ([...permit.running].some((call) => call !== toolCallId)) {
        permit.used = false;
        throw new Error(
          "Wait for parallel research to finish, then resubmit for approval.",
        );
      }
      permit.handoff = true;
      await restore(permit);
      assertRequest();
      const instructions = await planner.createInRun(
        ctx,
        change,
        assertRequest,
        (project, directory, assertPolicy, markCreated) =>
          invokeCreation({
            pi,
            ctx,
            toolCallId,
            permit,
            change,
            project,
            directory,
            signal,
            assertPolicy,
            markCreated,
          }),
        requirements,
        permit.agentPlanning,
      );
      permit.activated = true;
      await permit.finishExplore?.(true);
      return {
        content: [
          {
            type: "text",
            text: `Created and bound OpenSpec change ${change}.\n\n${instructions}`,
          },
        ],
        details: { changeId: change },
      };
    },
  });
  return async (
    ctx: ExtensionCommandContext,
    requestedId?: string,
    agentPlanning = false,
    message?: string,
  ) => {
    if (!ctx.isIdle())
      throw new Error(
        "Pi is busy. Wait, then retry the original /opsx:flow plan command.",
      );
    planner.assertCanCreate(ctx);
    const id = sid(ctx);
    if (permits.has(id)) throw new Error("OpenSpec creation already pending.");
    const permit: Permit = {
      id,
      running: new Set(),
      handoff: false,
      selecting: true,
      waitForIdle: () => ctx.waitForIdle(),
      requestedId,
      agentPlanning,
      token: randomUUID(),
      root: resolveProjectRoot(ctx.cwd),
      sessionFile: ctx.sessionManager.getSessionFile(),
      prefix: ctx.sessionManager.getBranch().map(({ id }) => id),
      live: false,
      used: false,
      activated: false,
    };
    permits.set(id, permit);
    try {
      if (agentPlanning && requestedId) {
        await assertAgentCreation(requestedId, ctx);
        if (
          !ctx.isIdle() ||
          sid(ctx) !== id ||
          !isCurrent(ctx, permit) ||
          permits.get(id) !== permit
        )
          throw new Error("OpenSpec creation context changed.");
      }
      const service = await loadVersionedSandboxService(id);
      permit.finishExplore = await planner.explore?.begin(ctx, "research");
      await acquireResearch(
        pi,
        permit,
        planner.explore?.ownedService(id, service) ?? service,
      );
      if (
        !ctx.isIdle() ||
        sid(ctx) !== id ||
        !isCurrent(ctx, permit) ||
        permits.get(id) !== permit
      )
        throw new Error("OpenSpec creation context changed.");
      planner.assertCanCreate(ctx);
      assertExplorePolicy(pi, permit);
      permit.selecting = false;
      pi.sendMessage(
        {
          customType: START,
          content: withPlanMessage(
            requestedId
              ? `${INSTRUCTIONS} The user specified changeId: ${requestedId}. Use exactly this ID.`
              : INSTRUCTIONS,
            message,
          ),
          display: true,
          details: permit.token,
        },
        { triggerTurn: true },
      );
      void permit.waitForIdle().then(() => release(permit, ctx));
    } catch (error) {
      await release(permit, ctx);
      throw error;
    }
  };
}
