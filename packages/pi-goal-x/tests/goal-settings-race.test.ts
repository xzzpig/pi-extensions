/**
 * Settings race test (plan §31): two real OS threads edit DIFFERENT keys of
 * the same global settings file concurrently. The locked mutation path must
 * serialize the writers so no key is lost.
 *
 * Run via: npm run test:settings-race
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Worker } from "node:worker_threads";

const WORKER = new URL("settings-race-worker.mjs", import.meta.url).pathname;

test("two concurrent processes editing different keys never lose an update", async () => {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goal-settings-race-")));
	try {
		const globalFile = path.join(dir, "g.json");
		fs.writeFileSync(globalFile, "{}", "utf8");

		const rounds = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
		const runWriter = (key: string, slot: number, iterations: number) =>
			new Promise<void>((resolve, reject) => {
				const worker = new Worker(WORKER, { workerData: { globalFile, key, iterations, rounds, slot } });
				let failure: Error | undefined;
				worker.on("error", (error: Error) => {
					failure = error;
				});
				worker.on("exit", (code) => {
					if (code === 0 && !failure) return resolve();
					Atomics.store(rounds, slot, -1);
					Atomics.notify(rounds, slot);
					reject(failure ?? new Error(`worker ${key} exited ${code}`));
				});
			});

		const ITERATIONS = 25;
		const results = await Promise.allSettled([
			runWriter("provider", 0, ITERATIONS),
			runWriter("model", 1, ITERATIONS),
		]);
		for (const result of results) if (result.status === "rejected") throw result.reason;

		const final = JSON.parse(fs.readFileSync(globalFile, "utf8"));
		assert.equal(final.auditor?.provider, `provider-${ITERATIONS - 1}`, "writer A's final value present");
		assert.equal(final.auditor?.model, `model-${ITERATIONS - 1}`, "writer B's final value present — no lost update");
		assert.ok(!fs.existsSync(`${globalFile}.lock`), "lock released");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
