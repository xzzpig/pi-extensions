import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { validateChangeId } from "./change-paths.ts";
import { sendObservation } from "./command-util.ts";
import { describeError } from "./dependencies.ts";
import {
  completeFlowCommand,
  FLOW_SUBCOMMANDS,
} from "./flow-command-completion.ts";
import { parseImplementationRequest } from "./implementation-admission.ts";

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
  planNew?(ctx: ExtensionCommandContext): void | Promise<void>;
  isActivePlan?(ctx: ExtensionCommandContext, changeId: string): boolean;
  plan(
    changeId: string,
    ctx: ExtensionCommandContext,
    agentPlanning: boolean,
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
  const rest = body?.trim().split(/\s+/u).filter(Boolean) ?? [];
  const [id] = rest;
  if (kind === "plan") {
    if (!id) return { kind: "plan-new" } as const;
    const ids = rest.filter((value) => value !== "--agent");
    if (ids.length !== 1 || rest.length > 2 || ids[0].startsWith("--"))
      throw new Error("Usage: /opsx:flow plan [--agent] <change-id>");
    try {
      return {
        kind,
        changeId: validateChangeId(ids[0]),
        agentPlanning: rest.length === 2,
      } as const;
    } catch (error) {
      throw new Error(
        `${describeError(error)} Usage: /opsx:flow plan [--agent] <change-id>`,
      );
    }
  }
  if (kind === "implement") {
    const { mode, changeId } = parseImplementationRequest(rest.join(" "));
    return { kind, args: mode ? `--${mode} ${changeId}` : changeId } as const;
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
      let agentPlanning = false;
      try {
        const command = parseFlowCommand(args);
        agentPlanning = command.kind === "plan" && command.agentPlanning;
        if (command.kind === "explore") {
          if (!actions.explore)
            throw new Error("OpenSpec explore is unavailable.");
          await actions.explore(command.topic, ctx);
          return;
        }
        if (command.kind !== "status" && actions.exploring?.(ctx))
          throw new Error(
            "Finish OpenSpec exploration before starting or changing a flow.",
          );
        if (command.kind === "plan-new") {
          if (!actions.planNew)
            throw new Error("OpenSpec change creation is unavailable.");
          await actions.planNew(ctx);
          return;
        }
        if (command.kind === "implement") {
          await actions.implement(command.args, ctx);
          return;
        }
        if (command.kind === "resume" || command.kind === "cancel") {
          const manage = actions[command.kind];
          if (!manage)
            throw new Error(`OpenSpec ${command.kind} is unavailable.`);
          notice(await manage(ctx, command.changeId));
          return;
        }
        if (
          command.kind === "plan" &&
          (command.agentPlanning ||
            !actions.isActivePlan?.(ctx, command.changeId))
        ) {
          const started = await actions.plan(
            command.changeId,
            ctx,
            command.agentPlanning,
          );
          if (started !== false) return;
        }
        if (!actions.status) throw new Error("OpenSpec status is unavailable.");
        const text = await actions.status(
          ctx,
          "changeId" in command ? command.changeId : undefined,
        );
        ctx.ui.notify(
          "usage" in command ? `${text}\n\n${FLOW_USAGE}` : text,
          "info",
        );
      } catch (error) {
        const reason = `OpenSpec flow command refused: ${describeError(error)}`;
        // A queued transcript notice would not report a busy refusal immediately.
        if (agentPlanning) ctx.ui.notify(reason, "error");
        else notice(reason);
      }
    },
  });
}
