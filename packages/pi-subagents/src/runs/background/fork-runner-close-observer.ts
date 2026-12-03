import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRuntimeModulePath } from "../../shared/runtime-module-path.ts";
import { currentPidNamespaceScope } from "./pid-namespace.ts";

/** Only a direct local runner with an independent Node observer is covered. */
export function runnerCloseObserver(input: {
	config: object;
	mode: string;
	binaryHost: boolean;
	canRunObserver: boolean;
	asyncDir: string | undefined;
	runId: string;
	instanceId: string;
}): { identityPath: string; argv: string[] } | undefined {
	if (process.platform !== "linux" || !currentPidNamespaceScope() || input.binaryHost || !input.canRunObserver || input.mode !== "single" || !input.asyncDir) return undefined;
	const cfg = input.config as { launcher?: unknown; revivalLease?: unknown; parentWorkflowRunId?: unknown; steps: Array<{ runner?: unknown; machine?: unknown }> };
	if (cfg.launcher || cfg.revivalLease || cfg.parentWorkflowRunId || cfg.steps.length !== 1 || cfg.steps[0]?.runner || cfg.steps[0]?.machine) return undefined;
	const entry = resolveRuntimeModulePath(path.dirname(fileURLToPath(import.meta.url)), "fork-runner-close-observer-entry");
	const identityPath = path.join(input.asyncDir, "runner-observer-startup.json");
	return {
		identityPath,
		argv: [...(entry.endsWith(".ts") ? ["--experimental-strip-types"] : []), entry, input.asyncDir, input.runId, input.instanceId, identityPath],
	};
}
