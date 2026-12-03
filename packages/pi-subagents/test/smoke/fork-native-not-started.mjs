// Run against the explicitly selected Pi 1.5.2 installation, with no network or auth.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const sdk = fs.realpathSync(process.argv[2]);
assert.equal(JSON.parse(fs.readFileSync(path.join(sdk, "package.json"), "utf8")).version, "1.5.2");
const hostAnchor = pathToFileURL(path.join(sdk, "package.json")).href;
registerHooks({ resolve(specifier, context, next) {
	if (specifier.startsWith("@earendil-works/")) {
		const anchor = context.parentURL && !context.parentURL.startsWith(pathToFileURL(path.join(sdk, "..")).href)
			? hostAnchor : context.parentURL;
		return next(specifier, { ...context, parentURL: anchor ?? hostAnchor });
	}
	return next(specifier, context);
} });
const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-not-started-smoke-"));
for (const name of Object.keys(process.env)) if (name.startsWith("PI_")) delete process.env[name];
const cwd = path.join(root, "project");
const agentDir = path.join(root, "agent");
Object.assign(process.env, { HOME: root, PI_CODING_AGENT_DIR: agentDir, PI_SUBAGENTS_TEMP_ROOT: path.join(root, "native"), TMPDIR: root });
fs.mkdirSync(cwd);
fs.mkdirSync(agentDir);

let session;
let runtime;
try {
	const host = await import(pathToFileURL(path.join(sdk, "dist/index.js")).href);
	const { DefaultResourceLoader, ModelRuntime, SessionManager, createAgentSession } = host;
	const { createDefaultChildSessionFactory, setChildSessionFactory } = await import("../../src/runs/shared/child-session.ts");
	setChildSessionFactory(createDefaultChildSessionFactory({ loadPiCodingAgent: async () => ({ ...host,
		ModelRuntime: new Proxy(host.ModelRuntime, { get(target, key) {
			return key === "create" ? (options) => target.create({ ...options, refreshOnCreate: false, allowModelNetwork: false, authPath: path.join(agentDir, "child-auth.json"), modelsPath: null, modelsStorePath: path.join(agentDir, "child-models.json") }) : Reflect.get(target, key);
		} }),
	}) }));
	const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
	const { default: subagents } = await import("../../index.ts");
	const received = [];
	const childTask = "RETIREMENT_STARTED_FAILURE_FIXTURE";
	const workflowTask = `${childTask}_WORKFLOW`;
	fs.writeFileSync(path.join(cwd, "partial.js"), `
		await runs.run("started-child", { agent: "scout", task: ${JSON.stringify(workflowTask)}, async: false, acceptance: false });
		throw new Error("Workflow refused after the first child ran");
	`);
	const issued = [
		["reject-timeout-a", { agent: "worker", task: "Offline rejection A", async: true, timeoutMs: "165000" }, "parameters"],
		["reject-timeout-b", { agent: "worker", task: "Offline rejection B", async: true, timeoutMs: "165000" }, "parameters"],
		["reject-reply", { workflow: true, args: { tasks: [{ agent: "worker", task: "Offline rejection" }] } }, "workflow-source"],
		["reject-options", { workflow: true, options: { script: "any source" } }, "parameters"],
		["reject-file", { workflow: "./missing-workflow.mjs" }, "workflow-source"],
		["unrelated-error", { action: "status", id: "nonexistent-run" }],
		["launched-error", { agent: "scout", task: childTask, async: false }],
		["partial-workflow-error", { workflow: "./partial.js", async: false }],
	];
	const manager = SessionManager.create(cwd, path.join(root, "sessions"));
	runtime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: path.join(agentDir, "models-store.json"), refreshOnCreate: false, allowModelNetwork: false });
	let step = 0;
	runtime.registerProvider("retirement-fixture", {
		api: "retirement-fixture", baseUrl: "http://127.0.0.1:1/unused", apiKey: "fixture", models: [
			{ id: "parent", name: "Offline parent", api: "retirement-fixture", input: ["text"], output: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64000, maxTokens: 256 },
		],
		streamSimple(model, context) {
			const child = context.messages.find((message) => message.role === "user" && JSON.stringify(message.content).includes(childTask));
			const childError = child && !JSON.stringify(child.content).includes(workflowTask);
			const call = child ? undefined : step++ === 0 ? ["enable", {}, "subagents_enable"] : issued[step - 2];
			const stream = createAssistantMessageEventStream();
			const message = {
				role: "assistant", api: model.api, provider: model.provider, model: model.id,
				content: call ? [{ type: "toolCall", id: call[0], name: call[0] === "enable" ? "subagents_enable" : "subagent", arguments: call[1] }] : [{ type: "text", text: child && !childError ? "First workflow child really reached the provider" : "done" }],
				stopReason: childError ? "error" : call ? "toolUse" : "stop", timestamp: Date.now(),
				...(childError ? { errorMessage: "Offline provider failed after native launch" } : {}),
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			};
			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
				if (childError) stream.push({ type: "error", reason: "error", error: message });
				else stream.push({ type: "done", reason: message.stopReason, message });
				stream.end(message);
			});
			return stream;
		},
	});
	const loader = new DefaultResourceLoader({ cwd, agentDir, noExtensions: true, noSkills: true, noPromptTemplates: true, noContextFiles: true, noThemes: true,
		extensionFactories: [subagents, (pi) => pi.events.on("subagent:native-not-started:v1", (fact) => received.push(fact))],
	});
	await loader.reload();
	({ session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model: runtime.getModel("retirement-fixture", "parent"), resourceLoader: loader, sessionManager: manager }));
	await session.bindExtensions({ mode: "print" });
	await session.prompt("Run only the offline rejection probes.");
	assert(manager.getSessionFile());
	const results = manager.getBranch().flatMap(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "subagent" ? [e.message] : []);
	assert.deepEqual(results.map(r => [r.toolCallId, r.isError]), issued.map(([id]) => [id, true]));
	assert.deepEqual(received, issued.filter((call) => call.length === 3).map(([dispatchToolCallId, , reason]) => ({ version: 1, parentSessionId: manager.getSessionId(), parentSessionFile: manager.getSessionFile(), dispatchToolCallId, reason })));
	assert.match(results.at(-2).content[0].text, /Offline provider failed after native launch/);
	assert.match(results.at(-1).content[0].text, /Workflow refused after the first child ran/);
	const transcripts = fs.readdirSync(path.join(root, "sessions"), { recursive: true })
		.filter((file) => file.endsWith(".jsonl"))
		.map((file) => path.join(root, "sessions", file))
		.filter((file) => file !== manager.getSessionFile());
	const nativeChildTasks = new Map(transcripts.flatMap((file) => {
		const entries = fs.readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
		const header = entries[0];
		if (header?.type !== "session" || !header.id) return [];
		if (entries.some(({ message }) => message?.role === "assistant" && message.errorMessage === "Offline provider failed after native launch")) return [[header.id, childTask]];
		if (entries.some(({ message }) => message?.role === "assistant" && JSON.stringify(message.content).includes("First workflow child really reached the provider"))) return [[header.id, workflowTask]];
		return [];
	}));
	assert.deepEqual([...nativeChildTasks.values()].sort(), [childTask, workflowTask]);
	console.log(JSON.stringify({ results: results.map(r => [r.toolCallId, r.isError]), nativeRefusals: received.map(r => [r.dispatchToolCallId, r.reason]), launchedFailureHasCanonicalChild: true, partialWorkflowHasCanonicalChild: true }));
} finally {
	if (session) {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
	await runtime?.settleCredentialWrites();
	fs.rmSync(root, { recursive: true, force: true });
}
