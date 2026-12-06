import type { PiCodingAgentModule } from "./child-session.ts";
import { evaluateChildToolDiagnostic, type ChildRuntimeConfig } from "./child-runtime-config.ts";
import { formatChildToolDiagnostic } from "./tool-availability.ts";

type NativeChildSession = Awaited<ReturnType<PiCodingAgentModule["createAgentSession"]>>["session"];
type RequiredTools = Pick<ChildRuntimeConfig, "agent" | "requiredTools" | "mcpDirectTools" | "toolDiagnostic">;

export function guardFirstChildModelCall(runtime: RequiredTools, session: NativeChildSession, summaryRuntime?: RequiredTools): void {
	if (!runtime.requiredTools?.length && !summaryRuntime?.requiredTools?.length) return;
	const agent = session.agent;
	const stream = agent.streamFunction;
	let passed = false;
	// Pi treats event-handler errors as diagnostics, not provider barriers.
	// Pi sends summaries through the same stream function with a different ID.
	// Adapter launches also check the summary path. Explicit npm extensions
	// may register their other tools later, during normal prompt preparation.
	agent.streamFunction = (...args) => {
		if (passed) return stream(...args);
		const turn = args[2]?.sessionId === session.sessionId;
		const requirements = turn ? runtime : summaryRuntime;
		if (!requirements) return stream(...args);
		const diagnostic = evaluateChildToolDiagnostic(requirements, session.getAllTools().map(({ name }) => name));
		if (diagnostic) {
			requirements.toolDiagnostic?.(diagnostic);
			throw new Error(formatChildToolDiagnostic(diagnostic));
		}
		if (turn) {
			passed = true;
			agent.streamFunction = stream;
		}
		return stream(...args);
	};
}

export function childMcpGuardOptions(
	launch: { host: "parent" | "runner"; machine?: unknown },
	toolPlan: { builtinMcpTools?: readonly unknown[]; effectiveMcpTools: readonly string[] },
): { guardAdapterMcpTools?: true } {
	return launch.host === "runner" && !launch.machine && !toolPlan.builtinMcpTools && toolPlan.effectiveMcpTools.length > 0
		? { guardAdapterMcpTools: true }
		: {};
}

export function installChildModelToolGuard(
	launch: { runtime: RequiredTools; guardAdapterMcpTools?: true },
	session: NativeChildSession,
	npmGuard: typeof guardFirstChildModelCall | undefined,
): void {
	const { runtime } = launch;
	if (!launch.guardAdapterMcpTools) return npmGuard?.(runtime, session);
	if (!npmGuard) return guardFirstChildModelCall(runtime, session, runtime);

	const directTools = new Set(runtime.mcpDirectTools);
	const requiredTools = runtime.requiredTools?.filter((name) => directTools.has(name));
	npmGuard(runtime, session, { ...runtime, requiredTools });
}
