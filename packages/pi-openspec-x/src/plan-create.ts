import { prepareSchema } from "./requirements-schema.ts";
import { randomUUID } from "node:crypto";
import type {
  ExtensionAPI,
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

export const CREATE_PLAN_CHANGE = "opsx_create_plan_change";
const CREATION_READ_TOOLS = new Set(["read", "grep", "find", "ls", "ask_user"]);
const START = "pi-openspec-x/plan-create-start";
const INSTRUCTIONS = `Start formal OpenSpec planning from this conversation. Use ask_user to clarify unresolved behavior, scope, real long-term costs or existing contract conflicts. Ask what vague preferences exclude in this actual design. Continue here after clarification. Call ${CREATE_PLAN_CHANGE} with a lowercase kebab-case changeId and requirements (full Markdown for user approval, only confirmed intent, constraints, non-goals, technical choices and observable results; no empty sections, open questions or inferred tests). Do not create a directory yourself or reuse an existing change. Continue planning and request independent review in this same run only after the tool confirms the bound planner. Do not start implementation or a Goal-X goal.`;

type Planner = Pick<
  ReturnType<typeof registerPlanEntry>,
  "assertCanCreate" | "createInRun"
>;
interface Permit {
  requestedId?: string;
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

function guardCreationTool(permit: Permit | undefined, event: ToolCallEvent) {
  if (
    !permit?.live ||
    CREATION_READ_TOOLS.has(event.toolName) ||
    event.toolName === CREATE_PLAN_CHANGE
  )
    return;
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
    reason:
      "Before OpenSpec creation is confirmed, only read tools and the single creation request are allowed.",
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
export function registerPlanCreate(pi: ExtensionAPI, planner: Planner) {
  const permits = new Map<string, Permit>();
  const sid = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();
  const clear = (_event: unknown, ctx: ExtensionContext) => {
    permits.delete(sid(ctx));
  };
  pi.on("agent_end", clear);
  pi.on("session_shutdown", clear);
  pi.on("session_tree", clear);
  pi.on("before_agent_start", (event, ctx) => {
    const id = sid(ctx);
    const permit = permits.get(id);
    if (!("message" in event) || event.message.customType !== START) {
      permits.delete(id);
      return;
    }
    if (
      !permit ||
      permit.live ||
      event.message.details !== permit.token ||
      !isCurrent(ctx, permit)
    ) {
      ctx.abort();
      return;
    }
    permit.live = true;
  });
  pi.on("context", (event, ctx) => {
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
    )
      permits.delete(id);
    return {
      messages: event.messages.filter(
        (message) =>
          message.role !== "custom" ||
          message.customType !== START ||
          permits.get(id)?.token === message.details,
      ),
    };
  });
  pi.on("tool_call", (event, ctx) =>
    guardCreationTool(permits.get(sid(ctx)), event),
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
          sid(ctx) !== id ||
          permits.get(id) !== permit ||
          !isCurrent(ctx, permit)
        )
          throw new Error(
            "OpenSpec creation request expired. Retry the original /opsx:flow plan command.",
          );
      };
      assertRequest();
      const refused = await confirmRequirements(ctx, change, requirements);
      assertRequest();
      if (refused) {
        if (refused.startsWith("未批准")) permit.used = false;
        return {
          content: [{ type: "text", text: refused }],
          details: { changeId: change },
        };
      }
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
      );
      permit.activated = true;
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
  return (ctx: ExtensionContext, requestedId?: string) => {
    if (!ctx.isIdle())
      throw new Error(
        "Pi is busy. Wait, then retry the original /opsx:flow plan command.",
      );
    planner.assertCanCreate(ctx);
    const id = sid(ctx);
    const permit: Permit = {
      requestedId,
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
      pi.sendMessage(
        {
          customType: START,
          content: requestedId
            ? `${INSTRUCTIONS} The user specified changeId: ${requestedId}. Use exactly this ID.`
            : INSTRUCTIONS,
          display: true,
          details: permit.token,
        },
        { triggerTurn: true },
      );
    } catch (error) {
      permits.delete(id);
      throw error;
    }
  };
}
