import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { obj, str } from "@earendil-works/pi-schema";
import { resolveProjectRoot, validateChangeId } from "./change-paths.ts";
import { resolveOpenspecBinary, runOpenspecJson } from "./cli.ts";
import { SANDBOX_DEPENDENCY } from "./dependencies.ts";
import { READ_ONLY_TOOLS } from "./flow-explore.ts";
import type { registerPlanEntry } from "./plan-entry.ts";

export const CREATE_PLAN_CHANGE = "opsx_create_plan_change";
const START = "pi-openspec-x/plan-create-start";
const INSTRUCTIONS = `Start formal OpenSpec planning from this conversation. If essential requirements are unclear, ask the user and stop; after clarification the user must explicitly run /opsx:flow plan again. Otherwise propose one lowercase kebab-case change ID and call ${CREATE_PLAN_CHANGE} with it. Do not create a directory yourself or reuse an existing change. Continue planning and request independent review in this same run only after the tool confirms the bound planner. Do not start implementation or a Goal-X goal.`;

type Planner = Pick<
  ReturnType<typeof registerPlanEntry>,
  "assertCanCreate" | "createInRun"
>;
interface Permit {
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

/** Do not fall back to Pi's unwrapped bash or an unrelated tool override. */
function sandboxBashRegistered(pi: ExtensionAPI) {
  const source = pi.getAllTools().find(({ name }) => name === "bash")
    ?.sourceInfo.path;
  if (!source || !path.isAbsolute(source)) return false;
  const entry = realpathSync(source);
  if (path.basename(entry) !== "index.ts") return false;
  const manifest = JSON.parse(
    readFileSync(path.join(path.dirname(entry), "package.json"), "utf8"),
  ) as { name?: string };
  return manifest.name === SANDBOX_DEPENDENCY;
}

function quote(arg: string) {
  return `'${arg.replaceAll("'", `'\\''`)}'`;
}

function guardCreationTool(permit: Permit | undefined, event: ToolCallEvent) {
  if (
    !permit?.live ||
    READ_ONLY_TOOLS.has(event.toolName) ||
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
  const listing = await runOpenspecJson<{
    root?: { path?: string };
    changes?: unknown[];
  }>(["list", "--json"], { cwd: project, signal });
  if (listing.root?.path !== project || !Array.isArray(listing.changes))
    throw new Error(
      "OpenSpec CLI did not resolve the current project as its planning root.",
    );
  const binary = resolveOpenspecBinary();
  if (!binary || !sandboxBashRegistered(pi))
    throw new Error(
      "The registered pi-sandbox bash tool and OpenSpec CLI are required for isolated creation.",
    );
  const command = `cd ${quote(project)} && ${quote(binary)} new change ${quote(change)} --json`;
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
      "Create and bind one new OpenSpec change. Only the current explicit /opsx:flow plan without an ID can authorize this tool.",
    parameters: obj({ changeId: str() }),
    async execute(toolCallId, { changeId }, signal, _update, ctx) {
      const id = sid(ctx);
      const permit = permits.get(id);
      if (!permit?.live || permit.used)
        throw new Error(
          "No unused explicit OpenSpec creation request in this run.",
        );
      permit.used = true;
      const assertRequest = () => {
        if (
          signal?.aborted ||
          sid(ctx) !== id ||
          permits.get(id) !== permit ||
          !isCurrent(ctx, permit)
        )
          throw new Error(
            "OpenSpec creation request expired. Explicitly retry /opsx:flow plan.",
          );
      };
      const change = validateChangeId(changeId);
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
  return (ctx: ExtensionContext) => {
    if (!ctx.isIdle())
      throw new Error("Pi is busy. Wait, then retry /opsx:flow plan.");
    planner.assertCanCreate(ctx);
    const id = sid(ctx);
    const permit: Permit = {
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
          content: INSTRUCTIONS,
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
