import { spawn } from "node:child_process";
import { writePrivateAtomicJson } from "../../shared/atomic-json.ts";
import { backgroundProcessOptions } from "../shared/background-process-options.ts";
import { currentPidNamespaceScope } from "./pid-namespace.ts";
import { finalizeProcessTerminal, readProcessTerminal } from "./process-terminal.ts";

// This process owns the actual ChildProcess, not a watcher of a PID or launcher.
// Keep its ChildProcess referenced even though the original Pi unrefs us.
function observeRunner([asyncDir, runId, instanceId, identityPath, command, ...args]: string[]): void {
	if (!asyncDir || !runId || !instanceId || !identityPath || !command) throw new Error("Invalid runner observer bootstrap.");
	const pidNamespaceScope = currentPidNamespaceScope();
	if (!pidNamespaceScope) throw new Error("Runner observer has no local PID namespace identity.");
	const runner = spawn(command, args, { ...backgroundProcessOptions(), stdio: ["ignore", "inherit", "inherit"] });
	let spawned = false;
	runner.once("spawn", () => {
		spawned = true;
		try {
			writePrivateAtomicJson(identityPath, { state: "identified", token: instanceId, pid: runner.pid, pidNamespaceScope });
		} catch (error) {
			// Without identity the owner will never open the runner's startup barrier.
			console.error("Failed to publish observed runner identity:", error);
			runner.kill("SIGTERM");
		}
	});
	runner.once("error", (error) => {
		console.error("Failed to spawn observed async runner:", error);
		process.exitCode = 1;
	});
	runner.once("close", (exitCode, signal) => {
		if (!spawned || (exitCode === null && signal === null)) return;
		const existing = readProcessTerminal(asyncDir, { runId, runnerProcessInstanceId: instanceId });
		if (!existing) return; // Parent never initialized this runner's lifecycle.
		finalizeProcessTerminal(asyncDir, runId, { processInstanceId: instanceId, closeObservedAt: Date.now(), exitCode, signal });
	});
}

observeRunner(process.argv.slice(2));
