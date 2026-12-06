import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerSubagents from "../../dist-pkg/bundle/index.js";

export default function (pi: ExtensionAPI) {
	let tool: Parameters<ExtensionAPI["registerTool"]>[0] | undefined;
	const host = new Proxy(pi, {
		get(target, key) {
			if (key === "registerTool") return (definition: Parameters<ExtensionAPI["registerTool"]>[0]) => {
				target.registerTool(definition);
				if (definition.name === "subagent") tool = definition;
			};
			if (key === "sendMessage") return (...args: Parameters<ExtensionAPI["sendMessage"]>) => {
				target.sendMessage(args[0], { ...args[1], triggerTurn: false });
			};
			if (key === "sendUserMessage") return () => {};
			return Reflect.get(target, key);
		},
	});
	registerSubagents(host);
	pi.on("session_start", async (_event, ctx) => {
		const resultFile = process.env.PI_MCP_RESOURCE_RUN_LOG!;
		try {
			const cache = path.join(process.env.PI_CODING_AGENT_DIR!, "mcp-cache.json");
			const cacheDeadline = Date.now() + 30_000;
			while (!fs.existsSync(cache)) {
				assert.ok(Date.now() < cacheDeadline, "eager adapter did not create its metadata cache");
				await delay(25);
			}
			assert.ok(tool, "the real subagent tool must be registered");
			const forkHistory = Boolean(process.env.PI_MCP_RESOURCE_COMPACTION_LOG);
			if (forkHistory) {
				const model = ctx.model;
				assert.ok(model);
				for (let i = 0; i < 3; i++) {
					ctx.sessionManager.appendMessage({ role: "user", content: `Earlier fixture turn ${i}: ${"prior context ".repeat(1500)}`, timestamp: Date.now() });
					const answer = fauxAssistantMessage("Earlier fixture reply.");
					ctx.sessionManager.appendMessage({
						...answer, model: model.id, provider: model.provider, api: model.api,
						usage: { ...answer.usage, input: 24_000, totalTokens: 24_001 },
					});
				}
			}
			const result = await tool.execute("mcp-resource-smoke", {
				agent: "mcp-resource-smoke", task: "Call the available fixture tools.",
				options: { context: forkHistory ? "fork" : "fresh", acceptance: false, timeoutMs: 60_000 },
			}, new AbortController().signal, undefined, ctx);
			assert.notEqual(result.isError, true, JSON.stringify(result));
			const { asyncDir } = result.details as { asyncDir: string };
			assert.ok(asyncDir, "agent frontmatter async:true must start the background runner");
			const statusFile = path.join(asyncDir, "status.json");
			const terminalFile = path.join(asyncDir, "process-terminal.json");
			const deadline = Date.now() + 90_000;
			while (Date.now() < deadline) {
				const status = JSON.parse(fs.readFileSync(statusFile, "utf8"));
				const terminal = fs.existsSync(terminalFile) ? JSON.parse(fs.readFileSync(terminalFile, "utf8")) : undefined;
				if (["complete", "failed"].includes(status.state) && terminal?.state === "observed") {
					fs.writeFileSync(resultFile, JSON.stringify({ status, terminal, asyncDir }));
					return;
				}
				await delay(25);
			}
			throw new Error(`Background runner never terminated: ${fs.readFileSync(statusFile, "utf8")}`);
		} catch (error) {
			fs.writeFileSync(resultFile, JSON.stringify({ error: String(error) }));
		}
	});
}
