/**
 * Race worker: performs a sequence of locked settings mutations on ONE key of
 * the shared global file. Used by tests/goal-settings-race.test.ts.
 */

import { workerData } from "node:worker_threads";
import { mutateSettingsLayer } from "../../extensions/goal-settings.ts";

const { globalFile, key, iterations, rounds, slot } = workerData;
const peer = 1 - slot;

for (let i = 0; i < iterations; i += 1) {
	// Compete once per round without letting either worker monopolize the
	// real lock across a burst of consecutive writes.
	Atomics.store(rounds, slot, i + 1);
	Atomics.notify(rounds, slot);
	for (;;) {
		const ready = Atomics.load(rounds, peer);
		if (ready < 0) throw new Error("The other settings writer failed.");
		if (ready > i) break;
		if (Atomics.wait(rounds, peer, ready, 30_000) === "timed-out") {
			throw new Error(`The other settings writer did not reach round ${i + 1}.`);
		}
	}
	mutateSettingsLayer({
		scope: "global",
		cwd: process.cwd(),
		env: { PI_GOAL_GLOBAL_SETTINGS_FILE: globalFile },
		mutation: { op: "set", path: ["auditor", key], value: `${key}-${i}` },
	});
}
