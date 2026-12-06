import assert from "node:assert/strict";
import fs from "node:fs";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const compactionLog = process.env.PI_MCP_RESOURCE_COMPACTION_LOG;
	if (compactionLog && process.env.PI_SUBAGENT_CHILD === "1") {
		pi.on("session_before_compact", ({ preparation }) => {
			if (preparation.messagesToSummarize.length > 0) fs.appendFileSync(compactionLog, "compaction prepared\n");
		});
	}
	const faux = fauxProvider({
		provider: "mcp-resource-fixture",
		models: [compactionLog ? { id: "local", contextWindow: 16_000, maxTokens: 1024 } : { id: "local" }],
		tokensPerSecond: 100_000,
	});
	faux.setResponses([
		(context) => {
			if (process.env.PI_SUBAGENT_CHILD !== "1") {
				return fauxAssistantMessage("Parent fixture ended.");
			}
			if (compactionLog && context.messages.some((message) => message.role === "user" && JSON.stringify(message.content).includes("<conversation>"))) {
				fs.appendFileSync(process.env.PI_MCP_RESOURCE_MODEL_LOG!, `${JSON.stringify({ pid: process.pid, call: "summary" })}\n`);
				return fauxAssistantMessage("Earlier fixture history summarized.");
			}
			const tools = getCurrentTools(context.messages).map(({ name }) => name).filter((name) => /^fixture(?:-mcp)?_/.test(name)).sort();
			fs.appendFileSync(process.env.PI_MCP_RESOURCE_MODEL_LOG!, `${JSON.stringify({ pid: process.pid, tools })}\n`);
			const expected = JSON.parse(process.env.PI_MCP_RESOURCE_EXPECTED!) as string[];
			assert.deepEqual(tools, expected);
			return fauxAssistantMessage(tools.map((name) => fauxToolCall(name, {})), { stopReason: "toolUse" });
		},
		(context) => {
			if (process.env.PI_SUBAGENT_CHILD !== "1") return fauxAssistantMessage("Parent fixture ended.");
			const results = context.messages.filter((message) => message.role === "toolResult");
			const texts = results.map((message) => {
				assert.equal(message.isError, false);
				const expected = message.toolName.endsWith("_get_guide") ? "FIXTURE_GUIDE_CONTENT" : message.toolName.endsWith("_read_windows_md") ? "FIXTURE_WINDOWS_CONTENT" : undefined;
				assert.ok(expected);
				assert.ok(message.content.some((part) => part.type === "text" && part.text.includes(expected)), JSON.stringify(message));
				return expected;
			});
			assert.equal(texts.length, (JSON.parse(process.env.PI_MCP_RESOURCE_EXPECTED!) as string[]).length);
			fs.appendFileSync(process.env.PI_MCP_RESOURCE_MODEL_LOG!, `${JSON.stringify({ pid: process.pid, results: texts.sort() })}\n`);
			return fauxAssistantMessage("MCP fixture received all expected tool results.");
		},
	]);
	pi.registerProvider(faux.provider);
}
