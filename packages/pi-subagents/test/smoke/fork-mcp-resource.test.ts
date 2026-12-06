import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const piRoot = process.env.PI_SUBAGENTS_NATIVE_PI_ROOT;
const adapterRoot = process.env.PI_SUBAGENTS_MCP_ADAPTER_ROOT;
const fixture = (file: string) => fileURLToPath(new URL(`../fixtures/fork-mcp-resource-${file}`, import.meta.url));
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const guide = "fixture_get_guide";
const resource = "fixture_read_windows_md";
const jitCache = fs.mkdtempSync(path.join(os.tmpdir(), "fork-mcp-resource-jiti-"));
after(() => fs.rmSync(jitCache, { recursive: true, force: true }));

for (const scenario of [
	{ name: "default", tools: [guide, resource] },
	{ name: "server-disabled", server: false, tools: [guide] },
	{ name: "exclusive-ignores-project", mode: " Exclusive ", tools: [guide, resource] },
	{ name: "nested-cwd-resource-policy", nested: true, tools: [guide] },
	{ name: "global-disabled", global: false, tools: [guide] },
	{ name: "server-overrides-global", global: false, server: true, tools: [guide, resource] },
	{ name: "resource-only", selector: "fixture/read_windows_md", tools: [resource] },
	{ name: "filters-legacy-hex-exclude", serverName: "fixture-mcp", excludeTools: ["fixture_2d_mcp_read_*"], tools: ["fixture-mcp_get_guide"] },
	{ name: "filters-do-not-invent-mcp-alias", includeTools: ["get_guide", "mcp_read_*"], tools: [guide] },
	{ name: "cache-ttl-and-alias-shadow", serverName: "fixture-mcp", excludeTools: ["fixture_2d_mcp_read_*"], tools: ["fixture-mcp_get_guide", "fixture-mcp_read_windows_md"], compareTtl: true },
	{ name: "missing-registration", tools: [guide, resource], omitResourceRegistration: true },
	{ name: "missing-registration-before-compaction", tools: [guide, resource], omitResourceRegistration: true, forkHistory: true },
	{ name: "mixed-missing-local-tool", tools: [guide, resource], missingLocalTool: true },
	{ name: "mixed-missing-local-tool-before-compaction", tools: [guide, resource], missingLocalTool: true, forkHistory: true },
]) {
	test(`real adapter background child: ${scenario.name}`, { timeout: 190_000 }, (t) => {
		assert.ok(piRoot && adapterRoot, "Set PI_SUBAGENTS_NATIVE_PI_ROOT and PI_SUBAGENTS_MCP_ADAPTER_ROOT to isolated test package roots");
		assert.equal(readJson(path.join(adapterRoot, "package.json")).version, "7.0.1");
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "fork-mcp-resource-smoke-"));
		const projectDir = path.join(root, "project");
		const cwd = scenario.nested ? path.join(projectDir, "nested") : projectDir;
		const agentDir = path.join(root, "agent");
		const realAdapter = path.join(adapterRoot, "index.ts");
		const adapter = scenario.omitResourceRegistration ? fixture("restricted-adapter.ts") : realAdapter;
		const provider = fixture("provider.ts");
		const serverName = scenario.serverName ?? "fixture";
		const runLog = path.join(root, "run.json");
		const modelLog = path.join(root, "model.jsonl");
		const compactionLog = scenario.forkHistory ? path.join(root, "compaction.log") : undefined;
		const settings = {
			extensions: [adapter, provider],
			compaction: scenario.forkHistory ? { enabled: true, reserveTokens: 4000, keepRecentTokens: 1000 } : { enabled: false },
			retry: { enabled: false },
		};
		fs.mkdirSync(cwd, { recursive: true });
		if (scenario.nested) fs.mkdirSync(path.join(projectDir, ".pi"));
		if (scenario.mode || scenario.nested) fs.writeFileSync(path.join(cwd, ".mcp.json"), JSON.stringify({ settings: { exposeResources: false } }));
		fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
		fs.mkdirSync(path.join(agentDir, "extensions", "subagent"), { recursive: true });
		fs.writeFileSync(path.join(agentDir, "extensions", "subagent", "config.json"), JSON.stringify({ toolActivation: "eager" }));
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(settings));
		fs.writeFileSync(path.join(agentDir, "mcp-adapter.json"), JSON.stringify({
			settings: { exposeResources: scenario.global },
			mcpServers: {
				[serverName]: {
					command: process.execPath, args: scenario.compareTtl ? [fixture("server.cjs"), "get_guide", "60000"] : [fixture("server.cjs")],
					lifecycle: "eager", exposeResources: scenario.server, includeTools: scenario.includeTools, excludeTools: scenario.excludeTools,
				},
				other: scenario.compareTtl ? {
					command: process.execPath, args: [fixture("server.cjs"), "fixture_2d_mcp_read_windows_md", "60000"], lifecycle: "eager",
				} : undefined,
				closed: scenario.compareTtl ? {
					command: process.execPath, args: [fixture("server.cjs"), "get_guide", "60000"], lifecycle: "eager",
					exposeResources: false, excludeTools: scenario.excludeTools,
				} : undefined,
			},
		}));
		fs.writeFileSync(path.join(agentDir, "agents", "mcp-resource-smoke.md"), [
			"---", "name: mcp-resource-smoke", "description: Test native background MCP resource registration", "async: true",
			"model: mcp-resource-fixture/local", `tools: mcp:${scenario.selector ?? serverName}${scenario.missingLocalTool ? ", unregistered_local_tool" : ""}`,
			"inheritGlobalContext: false", "inheritProjectContext: false", "inheritSkills: false", "---", "Only call the local MCP fixture tools.",
		].join("\n"));

		const env = {
			PATH: process.env.PATH, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root,
			TMPDIR: root, JITI_FS_CACHE: jitCache, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SUBAGENTS_TEMP_ROOT: path.join(root, "runs"),
			PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT: piRoot, PI_MCP_RESOURCE_REAL_ADAPTER: realAdapter,
			PI_MCP_CONFIG_MODE: scenario.mode, PI_MCP_RESOURCE_COMPACTION_LOG: compactionLog,
			PI_MCP_RESOURCE_EXPECTED: JSON.stringify(scenario.tools), PI_MCP_RESOURCE_RUN_LOG: runLog, PI_MCP_RESOURCE_MODEL_LOG: modelLog,
		};
		const run = spawnSync(process.execPath, [path.join(piRoot, "dist/cli.js"),
			"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes",
			"--session-dir", path.join(root, "sessions"), "-e", adapter, "-e", provider, "-e", fixture("parent.ts"),
			"--model", "mcp-resource-fixture/local", "-p", "Finish the fixture.",
		], { cwd, encoding: "utf8", timeout: 180_000, env });
		try {
			const output = `${run.stdout}\n${run.stderr}`;
			assert.equal(run.status, 0, `${run.error ?? ""}\n${output}`);
			assert.ok(fs.existsSync(runLog), output);
			const observed = readJson(runLog);
			assert.equal(observed.error, undefined, `${JSON.stringify(observed)}\n${output}`);
			const messages = fs.existsSync(modelLog) ? fs.readFileSync(modelLog, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
			if (scenario.omitResourceRegistration || scenario.missingLocalTool) {
				assert.deepEqual(messages, [], "no model call, including compaction, may happen when a required tool is missing");
				assert.equal(observed.status.state, "failed", JSON.stringify(observed));
				const expectedError = scenario.missingLocalTool
					? /requested unavailable child tools: unregistered_local_tool\./
					: /Resolved MCP direct tools missing from the child registry: fixture_read_windows_md\./;
				assert.match(observed.status.error, expectedError);
				if (compactionLog) {
					assert.match(fs.readFileSync(compactionLog, "utf8"), /compaction prepared/);
					t.diagnostic("restored history reached Pi's compaction preparation");
				}
				t.diagnostic(`${scenario.missingLocalTool ? "unregistered_local_tool" : "fixture_read_windows_md"} was diagnosed before any model call`);
			} else {
				assert.equal(observed.status.state, "complete", `${JSON.stringify(observed.status)}\n${output}`);
				assert.deepEqual(messages.map(({ tools, results }) => tools ?? results), [scenario.tools,
					scenario.tools.map((name) => name.endsWith("_get_guide") ? "FIXTURE_GUIDE_CONTENT" : "FIXTURE_WINDOWS_CONTENT"),
				]);
				t.diagnostic(`${scenario.tools.join(", ")} returned ${messages[1].results.join(", ")}`);
			}
			if (scenario.compareTtl) {
				const parity = spawnSync(process.execPath, [fixture("cache-parity.mjs"), piRoot, adapterRoot, agentDir], {
					cwd, env, encoding: "utf8", timeout: 10_000,
				});
				assert.equal(parity.status, 0, `${parity.error ?? ""}\n${parity.stdout}\n${parity.stderr}`);
				t.diagnostic(parity.stdout.trim());
			}
		} finally {
			if (process.env.PI_SUBAGENTS_KEEP_MCP_SMOKE === "1") t.diagnostic(`Fixture data: ${root}`);
			else fs.rmSync(root, { recursive: true, force: true });
		}
	});
}
