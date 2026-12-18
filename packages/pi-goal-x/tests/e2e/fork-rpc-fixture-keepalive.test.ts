import assert from "node:assert/strict";
import {mkdirSync} from "node:fs";
import path from "node:path";
import test from "node:test";
import {createGoal} from "../../extensions/goal-record.ts";
import {writeActiveGoalFile} from "../../extensions/storage/goal-files.ts";
import {sendSplitPost} from "../support/fork-fixture-http.mjs";
import {startPi} from "../support/pi-rpc.ts";

test("real pi RPC fixture reuses keep-alive connections across provider requests", {timeout: 60000}, async (t) => {
	const pi = await startPi(t, {
		seed: (projectDir) => {
			mkdirSync(path.join(projectDir, ".pi", "goals"), {recursive: true});
			writeActiveGoalFile({cwd: projectDir}, {
				...createGoal({objective: "Keep the fixture connection", autoContinue: true, sisyphus: false}),
				status: "paused",
			});
		},
		toolCalls: [
			{name: "get_goal", args: {}},
			{name: "get_goal", args: {}},
			{name: "get_goal", args: {}},
			{name: "update_goal", args: {status: "blocked", reason: "fixture finished", attempted_actions: []}},
		],
	});
	await pi.sync();
	await pi.send("/goal-resume");
	await pi.wait("four provider requests", () => pi.requests() >= 4);
	await pi.wait("blocked goal tool result", () => pi.events.some((event) => event.type === "tool_execution_end" && event.toolName === "update_goal"));
	assert.ok(pi.connections() < pi.requests(), "provider requests reuse keep-alive connections");
	assert.equal(pi.stderr().includes("UND_ERR_SOCKET"), false, pi.stderr());

	const body = Buffer.from(JSON.stringify({messages: [{role: "user", content: "目标🙂é"}]}), "utf8");
	const splitAt = body.indexOf(Buffer.from("🙂", "utf8")) + 2;
	assert.ok(splitAt > 2 && splitAt < body.length, "the split falls inside the four-byte emoji");
	const response = await sendSplitPost(pi.providerUrl(), body, splitAt);
	assert.match(response, /^HTTP\/1\.1 200 /);
	assert.deepEqual(pi.requestBodies.at(-1), JSON.parse(body.toString("utf8")));
});
