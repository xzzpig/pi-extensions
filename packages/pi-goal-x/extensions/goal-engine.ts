import { isStaleExtensionContextError } from "./goal-session-safety.ts";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { runGoalCompletionAuditor } from "./goal-auditor.ts";
import { commandProblems, type GoalCommands } from "./goal-command-table.ts";
import { installGoalWorkflowControl } from "./goal-workflow-control.ts";
import { installGoalWorkflowClear } from "./goal-workflow-clear.ts";
import { unfocusGoalCommand } from "./fork-unfocus.ts";
import { registerGoalEvents } from "./goal-events.ts";
import { GOAL_EVENT_NAMES, type GoalEventName } from "./goal-startup.ts";
import { renderGoalAuditEvent, renderGoalEvent, renderGoalResult } from "./goal-format.ts";
import { createGoalCore, type GoalCore } from "./goal-state.ts";
import { lateRender } from "./goal-tool-defs.ts";
import { goalTerminalInput } from "./goal-widget.ts";

type Handler = (event: never, ctx: ExtensionContext) => unknown;

type Tool = Pick<ToolDefinition, "renderCall" | "renderResult" | "execute">;

/**
 * Everything that works on a goal. All state lives in the GoalCore
 * (goal-state.ts). The engine registers its handlers and tools on a stand-in
 * for the host, so the shell (goal.ts) can register the same names at startup
 * and call these when the work is needed. The command handlers and most tools
 * load on first use, so a session that only talks to a goal does not load them.
 */
export interface GoalEngine {
	core: GoalCore;
	handlers: ReadonlyMap<GoalEventName, Handler>;
	/** The tool's code, at once when it is loaded. */
	tool(name: string): Tool | Promise<Tool>;
	loadedTool(name: string): Tool | undefined;
	/** The keyboard hook, for a key that arrived before the engine was loaded. */
	keyHandler(ctx: ExtensionContext): (data: string) => unknown;
	/** Loads the command handlers and every tool. */
	preload(): Promise<void>;
}

export function createGoalEngine(
	pi: ExtensionAPI,
	dependencies: { runCompletionAuditor?: typeof runGoalCompletionAuditor },
	commands: GoalCommands | undefined,
): GoalEngine {
	const handlers = new Map<GoalEventName, Handler>();
	const tools = new Map<string, Tool>();
	const standIn: ExtensionAPI = Object.create(pi);
	// SAFETY: the shell forwards the original host event and context by event name.
	standIn.on = ((name: GoalEventName, handler: Handler) => {
		const previous = handlers.get(name);
		if (previous && (name === "session_start" || name === "session_shutdown")) {
			handlers.set(name, async (event, ctx) => {
				try { await previous(event, ctx); }
				catch (error) { if (!isStaleExtensionContextError(error)) throw error; }
				finally {
					try { await handler(event, ctx); }
					catch (error) { if (!isStaleExtensionContextError(error)) throw error; }
				}
			});
			return;
		}
		if (previous) throw new Error(`Two handlers for ${name}.`);
		handlers.set(name, handler);
	}) as unknown as ExtensionAPI["on"];
	// SAFETY: each shell definition forwards arguments only to the matching named tool.
	standIn.registerTool = ((tool: ToolDefinition) => { tools.set(tool.name, tool); }) as unknown as ExtensionAPI["registerTool"];

	const core = createGoalCore(standIn, dependencies);
	const problems = commandProblems(commands);
	core.loadedCommands = problems.length ? undefined : commands;
	core.controlWarnings = problems;
	// Install workflow listeners before replaying the shell's session_start.
	const register = () => import("./goal-commands.ts").then(m => m.registerGoalCommands(core, false));
	let commandsReady: ReturnType<typeof register> | undefined;
	const loadCommands = () => commandsReady ??= register();
	core.invokeGoalCommand = async (...args) => (await loadCommands()).invoke(...args);
	installGoalWorkflowControl(core, {
		pause: async (...args) => (await loadCommands()).pause(...args),
		resume: async (...args) => (await loadCommands()).resume(...args),
		unfocus: (ctx, check) => unfocusGoalCommand(core, ctx, check),
	});
	installGoalWorkflowClear(core, async (...args) => (await loadCommands()).clear(...args));

	// A draft loads the tools before its first request (see loadTools), so the proposal shows its call in full.
	let toolsReady: Promise<void> | undefined;
	const loadTools = () => toolsReady ??= Promise.all([import("./goal-core-tools.ts"), import("./goal-task-tools.ts"), import("./goal-drafting.ts")])
		.then(([{ registerCoreTools }, { registerTaskTools }, { registerDraftingTools }]) => {
			registerCoreTools(core, {
				async runGoalCompletionFlow(target, ctx, summary) {
					// Loading the auditor must not transfer a completion request to a new focus.
					const owner = target.sessionOwner;
					const revision = target.state.focusRevision;
					const { runGoalCompletionFlow } = await import("./goal-completion.ts");
					if (owner !== target.sessionOwner || revision !== target.state.focusRevision || target.state.goalDraftActive) {
						return { content: [{ type: "text", text: "Goal completion cancelled: session, focus or draft changed. No goal was completed." }], details: {} };
					}
					return runGoalCompletionFlow(target, ctx, summary);
				},
			});
			registerTaskTools(core);
			registerDraftingTools(core);
		});
	core.loadTools = loadTools;

	registerGoalEvents(core);
	for (const name of GOAL_EVENT_NAMES) if (!handlers.has(name)) throw new Error(`No handler for ${name}.`);
	lateRender.result = renderGoalResult;
	lateRender.goalEvent = renderGoalEvent;
	lateRender.goalAuditEvent = renderGoalAuditEvent;
	return {
		core,
		handlers,
		keyHandler: ctx => goalTerminalInput(core, ctx),
		loadedTool: name => tools.get(name),
		tool: name => tools.get(name) ?? loadTools().then(() => tools.get(name)!),
		preload: async () => { await Promise.all([loadCommands(), loadTools()]); },
	};
}
