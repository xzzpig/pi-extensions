import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { resolveChangePaths, validateChangeId } from "./change-paths.ts";
import { sendObservation } from "./command-util.ts";
import { describeError } from "./dependencies.ts";
import {
  completeFlowCommand,
  FLOW_SUBCOMMANDS,
} from "./flow-command-completion.ts";
import type { registerFlowChangeSelection } from "./flow-change-selection.ts";
import { parseImplementationArguments } from "./implementation-admission.ts";

export const OPSX_FLOW_COMMAND_NAME = "opsx:flow";
export const FLOW_COMMAND_NOTICE = "pi-openspec-x/flow-command-notice";
const FLOW_USAGE = `Usage: /opsx:flow <${FLOW_SUBCOMMANDS.join(" | ")}> [arguments]`;

type ReadOrManage = (
  ctx: ExtensionCommandContext,
  changeId?: string,
) => Promise<string>;
interface FlowActions {
  exploring?(ctx: ExtensionCommandContext): boolean;
  explore?(topic: string, ctx: ExtensionCommandContext): void | Promise<void>;
  replan?(
    changeId: string,
    ctx: ExtensionCommandContext,
    message?: string,
  ): Promise<boolean>;
  planNew?(
    ctx: ExtensionCommandContext,
    changeId?: string,
    agentPlanning?: boolean,
    message?: string,
  ): void | Promise<void>;
  selectChange?: ReturnType<typeof registerFlowChangeSelection>;
  isActivePlan?(ctx: ExtensionCommandContext, changeId: string): boolean;
  plan(
    changeId: string,
    ctx: ExtensionCommandContext,
    agentPlanning: boolean,
    message?: string,
  ): void | boolean | Promise<void | boolean>;
  implement(args: string, ctx: ExtensionCommandContext): void | Promise<void>;
  status?: ReadOrManage;
  resume?: ReadOrManage;
  cancel?: ReadOrManage;
}

function parseFlowCommand(args: string) {
  const [, kind, body] =
    /^(\S+)(?:\s([\s\S]*))?$/u.exec(args.trimStart()) ?? [];
  if (!kind) return { kind: "status", usage: true } as const;
  if (kind === "explore") {
    if (!body?.trim()) throw new Error("Usage: /opsx:flow explore <topic>");
    return { kind, topic: body } as const;
  }
  const separator =
    kind === "plan" && body ? /(?:^|\s)--(?=\s|$)/u.exec(body) : null;
  const prefix = separator ? body!.slice(0, separator.index) : body;
  const rest = prefix?.trim().split(/\s+/u).filter(Boolean) ?? [];
  const [id] = rest;
  if (kind === "plan") {
    const ids = rest.filter((value) => value !== "--agent");
    const flagCount = rest.length - ids.length;
    const usage = "Usage: /opsx:flow plan [--agent] [change-id] [-- <消息>]";
    const message = separator
      ? body!.slice(separator.index + separator[0].length).trim()
      : undefined;
    if (message === "") throw new Error(usage);
    if (ids.length > 1 || flagCount > 1) throw new Error(usage);
    try {
      return {
        kind,
        changeId: ids.length ? validateChangeId(ids[0]) : undefined,
        agentPlanning: flagCount === 1,
        message,
      } as const;
    } catch (error) {
      throw new Error(`${describeError(error)} ${usage}`);
    }
  }
  if (kind === "implement") {
    return { kind, ...parseImplementationArguments(rest.join(" ")) } as const;
  }
  if (
    (kind === "status" || kind === "resume" || kind === "cancel") &&
    rest.length <= 1
  )
    return {
      kind,
      changeId: id === undefined ? undefined : validateChangeId(id),
    } as const;
  throw new Error(FLOW_USAGE);
}

function readStatus(
  actions: FlowActions,
  ctx: ExtensionCommandContext,
  changeId?: string,
) {
  if (!actions.status) throw new Error("OpenSpec status is unavailable.");
  return actions.status(ctx, changeId);
}

function assertNotExploring(
  actions: FlowActions,
  ctx: ExtensionCommandContext,
) {
  if (actions.exploring?.(ctx))
    throw new Error(
      "Finish OpenSpec exploration before starting or changing a flow.",
    );
}

type TargetedCommand = Extract<
  ReturnType<typeof parseFlowCommand>,
  { kind: "plan" | "implement" }
>;

async function runTargeted(
  command: TargetedCommand,
  ctx: ExtensionCommandContext,
  actions: FlowActions,
  show: (text: string, level: "info" | "error") => void,
) {
  let { changeId } = command;
  const extra: [] | [string] =
    command.kind === "plan" && command.message ? [command.message] : [];
  const agentPlanning = command.kind === "plan" && command.agentPlanning;
  if (agentPlanning && !ctx.isIdle())
    throw new Error(
      "Pi is busy. Wait for the current operation to finish, then retry plan --agent.",
    );
  if (!changeId) {
    if (!actions.selectChange)
      throw new Error(
        "OpenSpec change selection is unavailable. Pass an explicit change ID.",
      );
    const allowNew = command.kind === "plan";
    let selection;
    try {
      selection = await actions.selectChange(ctx, allowNew);
      if (!selection) return;
      assertNotExploring(actions, ctx);
      // This re-read must be synchronous at the handoff, not a resolved
      // snapshot from before the selection promise settled.
      selection.assertCurrent();
    } catch (error) {
      show(`OpenSpec flow command refused: ${describeError(error)}`, "error");
      return;
    }
    if (selection.kind === "new") {
      if (!allowNew || !actions.planNew)
        throw new Error("OpenSpec change creation is unavailable.");
      if (agentPlanning || extra.length)
        await actions.planNew(ctx, undefined, agentPlanning, ...extra);
      else await actions.planNew(ctx);
      return;
    }
    changeId = selection.changeId;
    show(`OpenSpec ${command.kind}: ${changeId}`, "info");
  }
  if (command.kind === "implement") {
    await actions.implement(
      command.mode ? `--${command.mode} ${changeId}` : changeId,
      ctx,
    );
    return;
  }
  if (command.agentPlanning || !actions.isActivePlan?.(ctx, changeId)) {
    if (!command.agentPlanning) {
      if (await actions.replan?.(changeId, ctx, ...extra)) return;
    }
    // A stale selection or inferred binding must never authorize recreation.
    if (
      command.changeId &&
      (!command.agentPlanning || ctx.hasUI) &&
      actions.planNew &&
      !resolveChangePaths(ctx.cwd, changeId).exists
    ) {
      if (agentPlanning || extra.length)
        await actions.planNew(ctx, changeId, agentPlanning, ...extra);
      else await actions.planNew(ctx, changeId);
      return;
    }
    const started = await actions.plan(
      changeId,
      ctx,
      command.agentPlanning,
      ...extra,
    );
    if (started !== false) return;
  }
  show(await readStatus(actions, ctx, changeId), "info");
}

export function registerFlowCommand(
  pi: Pick<ExtensionAPI, "registerCommand" | "sendMessage">,
  actions: FlowActions,
): void {
  const notice = (text: string) =>
    sendObservation(pi, FLOW_COMMAND_NOTICE, text);
  pi.registerCommand(OPSX_FLOW_COMMAND_NAME, {
    description: "Inspect or manage the current OpenSpec flow.",
    getArgumentCompletions: completeFlowCommand,
    async handler(args, ctx) {
      const headlessTargeted =
        !ctx.hasUI && /^(?:plan|implement)(?:\s|$)/u.test(args.trimStart());
      // Pi's text output has no UI and does not emit custom messages. Use stderr
      // so diagnostics are visible without polluting stdout or the model context.
      const headlessOutput = (text: string) =>
        process.stderr.write(`${text}\n`);
      let agentPlanning = false;
      let named = false;
      try {
        const command = parseFlowCommand(args);
        agentPlanning = command.kind === "plan" && command.agentPlanning;
        named = "changeId" in command && command.changeId !== undefined;
        if (command.kind === "explore") {
          if (!actions.explore)
            throw new Error("OpenSpec explore is unavailable.");
          await actions.explore(command.topic, ctx);
          return;
        }
        if (command.kind !== "status") assertNotExploring(actions, ctx);
        if (command.kind === "plan" || command.kind === "implement") {
          await runTargeted(command, ctx, actions, (text, level) => {
            if (ctx.hasUI) ctx.ui.notify(text, level);
            else headlessOutput(text);
          });
          return;
        }
        if (command.kind === "resume" || command.kind === "cancel") {
          const manage = actions[command.kind];
          if (!manage)
            throw new Error(`OpenSpec ${command.kind} is unavailable.`);
          notice(await manage(ctx, command.changeId));
          return;
        }
        const text = await readStatus(
          actions,
          ctx,
          "changeId" in command ? command.changeId : undefined,
        );
        ctx.ui.notify(
          "usage" in command ? `${text}\n\n${FLOW_USAGE}` : text,
          "info",
        );
      } catch (error) {
        const reason = `OpenSpec flow command refused: ${describeError(error)}`;
        if (headlessTargeted && (!named || agentPlanning))
          headlessOutput(reason);
        // A transcript notice would wait for the busy turn to settle.
        else if (agentPlanning) ctx.ui.notify(reason, "error");
        else notice(reason);
      }
    },
  });
}
