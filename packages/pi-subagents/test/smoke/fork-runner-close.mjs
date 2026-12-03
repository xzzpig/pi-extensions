import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { requestAsyncStop } from "../../src/api/control-channel.ts";
import { readProcessTerminal } from "../../src/runs/background/process-terminal.ts";

assert.equal(process.platform, "linux");
const sdk = fs.realpathSync(process.argv[2]);
const launch = fileURLToPath(new URL("./fork-runner-close-parent.mjs", import.meta.url));
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

async function waitFor(check, message) {
	const deadline = Date.now() + 12_000;
	do {
		const result = check();
		if (result) return result;
		await delay(30);
	} while (Date.now() < deadline);
	throw new Error(message);
}

function procStat(pid) {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		const [state, ppid, ...fields] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return { state, ppid: Number(ppid), start: fields[17] };
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	}
}

async function waitUntilRunnerExited(pid, start) {
	const deadline = Date.now() + 12_000;
	while (Date.now() < deadline) {
		const current = procStat(pid);
		if (current?.start !== start || current.state === "Z") return;
		await delay(50);
	}
	throw new Error("Disposable fixture runner is still active.");
}

for (const scenario of process.argv.slice(3).length ? process.argv.slice(3) : ["natural", "stop", "observer-lost", "wrong-instance"]) {
	assert.ok(["natural", "stop", "observer-lost", "wrong-instance"].includes(scenario));
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "production-runner-close-"));
	const runId = randomUUID();
	let checked = false;
	try {
		const parent = spawn(process.execPath, ["--experimental-strip-types", launch, sdk, root, runId], { stdio: "inherit" });
		const parentExit = await new Promise((resolve, reject) => {
			parent.once("error", reject);
			parent.once("close", (code, signal) => resolve({ code, signal }));
		});
		assert.deepEqual(parentExit, { code: 0, signal: null });
		const { asyncDir, parentPid } = read(path.join(root, "parent-launch.json"));
		assert.equal(parentPid, parent.pid);
		assert.ok(asyncDir.startsWith(`${root}${path.sep}`));
		const statusFile = path.join(asyncDir, "status.json");
		const proofFile = path.join(asyncDir, "process-terminal.json");
		const descriptor = read(path.join(asyncDir, "runner-observer-startup.json"));
		const during = read(statusFile);
		assert.equal(during.state, "running");
		assert.equal(during.pid, descriptor.pid);
		assert.equal(during.pid, Number(fs.readFileSync(path.join(root, "waiting"), "utf8")));
		assert.equal(read(proofFile).state, "pending");
		if (scenario === "observer-lost") {
			const child = procStat(during.pid);
			assert.ok(child?.start && child.ppid > 1);
			const argv = fs.readFileSync(`/proc/${child.ppid}/cmdline`, "utf8").split("\0");
			assert.ok(argv.some((argument) => /\/fork-runner-close-observer-entry\.[jt]s$/.test(argument)));
			assert.ok(argv.includes(asyncDir) && argv.includes(descriptor.token));
			process.kill(child.ppid, "SIGTERM");
			await waitFor(() => procStat(during.pid)?.ppid !== child.ppid, "Observer did not exit.");
			fs.writeFileSync(path.join(root, "release"), "release");
			// Kernel bookkeeping is only fixture cleanup; do not supply it to the proof reader.
			await waitUntilRunnerExited(during.pid, child.start);
			checked = true;
			assert.equal(read(statusFile).state, "complete");
			assert.equal(readProcessTerminal(asyncDir, { runId, runnerProcessInstanceId: descriptor.token }).state, "pending");
			console.log(JSON.stringify({ scenario, exitedParent: parentPid, runner: during.pid, proof: "pending", status: "complete" }));
			continue;
		}
		if (scenario === "stop") requestAsyncStop(asyncDir, { source: "isolated-production-test" });
		else fs.writeFileSync(path.join(root, "release"), "release");
		const proof = await waitFor(() => {
			const current = read(proofFile);
			return current.state !== "pending" && current;
		}, `No close observed at ${proofFile}`);
		assert.equal(proof.state, "observed", JSON.stringify(proof));
		await waitFor(() => fs.readFileSync(path.join(asyncDir, "events.jsonl"), "utf8").includes('"type":"subagent.run.process_terminal"'), "No durable terminal event.");
		checked = true;
		assert.equal(proof.runId, runId);
		assert.equal(proof.runnerProcessInstanceId, descriptor.token);
		assert.equal(proof.instances.find(({ kind }) => kind === "runner").processInstanceId, descriptor.token);
		assert.equal(read(statusFile).processTerminal.state, "observed");
		assert.equal(read(statusFile).state, scenario === "stop" ? "stopped" : "complete");
		if (scenario === "wrong-instance") assert.equal(readProcessTerminal(asyncDir, { runId, runnerProcessInstanceId: randomUUID() }).state, "unknown");
		console.log(JSON.stringify({ scenario, exitedParent: parentPid, runner: during.pid, proof: proof.state, status: read(statusFile).state }));
	} finally {
		if (checked) fs.rmSync(root, { recursive: true, force: true });
		else console.error(`Retained unverified runner fixture: ${root}`);
	}
}
