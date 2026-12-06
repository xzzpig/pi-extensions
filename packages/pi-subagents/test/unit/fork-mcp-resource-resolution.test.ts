import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { stripAdapterJsonc } from "../../src/runs/shared/fork-mcp-config-jsonc.ts";
import { mergeAdapterMcpServerDefinitions } from "../../src/runs/shared/fork-mcp-resource-config.ts";

const oneDay = 24 * 60 * 60 * 1000;
const cases = [
	{ name: "default opens resources", global: undefined, local: undefined, effective: undefined, resources: true },
	{ name: "server closes resources", global: undefined, local: false, effective: false, resources: false },
	{ name: "server inherits closed global default", global: false, local: undefined, effective: false, resources: false },
	{ name: "server can override closed global default", global: false, local: true, effective: true, resources: true },
	{ name: "server can override open global default", global: true, local: false, effective: false, resources: false },
] as const;

test("adapter resource defaults apply before cache hashing and grant selection", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "fork-mcp-resource-resolution-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	const saved = {
		HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		PI_MCP_CONFIG_MODE: process.env.PI_MCP_CONFIG_MODE,
	};
	delete process.env.PI_MCP_CONFIG_MODE;
	Object.assign(process.env, { HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: agentDir });
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(root, { recursive: true, force: true });
	});
	fs.mkdirSync(agentDir);
	fs.mkdirSync(cwd);
	const { computeMcpServerHash, resolveMcpDirectToolResolution } = await import("../../src/runs/shared/mcp-direct-tool-allowlist.ts");
	const server = { command: "node", args: ["fixture.mjs"] };
	const cacheFile = path.join(agentDir, "mcp-cache.json");
	const configFile = path.join(agentDir, "mcp-adapter.json");
	const makeEntry = (configHash: string, cachedAt: number) => ({
		configHash, cachedAt, tools: [{ name: "get_guide" }], resources: [{ name: "WINDOWS.md", uri: "fixture://windows" }],
	});
	const writeCache = (servers: Record<string, unknown>) => fs.writeFileSync(cacheFile, JSON.stringify({ version: 1, servers }));

	for (const config of cases) await t.test(config.name, () => {
		fs.writeFileSync(configFile, JSON.stringify({
			settings: { exposeResources: config.global },
			mcpServers: { fixture: { ...server, exposeResources: config.local } },
		}));
		const hash = computeMcpServerHash({ ...server, exposeResources: config.effective });
		writeCache({ fixture: makeEntry(hash, Date.now()) });
		const resolve = (selector = "fixture") => resolveMcpDirectToolResolution([selector], cwd);
		assert.deepEqual(resolve().unresolvedSelectors, []);
		assert.deepEqual(resolve().selections.map(({ name }) => name),
			config.resources ? ["fixture_get_guide", "fixture_read_windows_md"] : ["fixture_get_guide"]);
		if (!config.resources) assert.deepEqual(resolve("fixture/read_windows_md"), {
			selections: [], unresolvedSelectors: ["fixture/read_windows_md"],
		});
		for (const [badHash, age] of [[hash, 8 * oneDay], [computeMcpServerHash({ ...server, exposeResources: !config.effective }), 0]] as const) {
			writeCache({ fixture: makeEntry(badHash, Date.now() - age) });
			assert.deepEqual(resolve(), { selections: [], unresolvedSelectors: ["fixture"] });
		}
	});

	await t.test("requires a reusable cache entry within both the adapter TTL and the local age cap", () => {
		fs.writeFileSync(configFile, JSON.stringify({ mcpServers: { fixture: server } }));
		const hash = computeMcpServerHash(server);
		const now = Date.now();
		const cases = [
			{ entry: { ...makeEntry(hash, now - 3_000), ttlMs: 60_000 }, valid: true },
			{ entry: { ...makeEntry(hash, now - 3_000), ttlMs: 1_000 }, valid: false },
			{ entry: { ...makeEntry(hash, now), ttlMs: 0 }, valid: false },
			{ entry: { ...makeEntry(hash, now - 8 * oneDay), ttlMs: 10 * oneDay }, valid: false },
			{ entry: { ...makeEntry(hash, now), cacheScope: "private" }, valid: false },
			{ entry: { ...makeEntry(hash, now), discoveryFailed: true }, valid: false },
		];
		for (const { entry, valid } of cases) {
			writeCache({ fixture: entry });
			const grant = resolveMcpDirectToolResolution(["fixture"], cwd);
			assert.deepEqual(grant.selections.map(({ name }) => name), valid ? ["fixture_get_guide", "fixture_read_windows_md"] : [], JSON.stringify(entry));
			assert.deepEqual(grant.unresolvedSelectors, valid ? [] : ["fixture"]);
		}
	});

	await t.test("the project server inherits resource policy from the global server before hashing", () => {
		const project = path.join(cwd, ".pi");
		fs.mkdirSync(project, { recursive: true });
		const projectConfig = path.join(project, "mcp-adapter.json");
		try {
			fs.writeFileSync(configFile, JSON.stringify({ mcpServers: { fixture: { ...server, exposeResources: false } } }));
			fs.writeFileSync(projectConfig, JSON.stringify({ mcpServers: { fixture: server } }));
			const resolve = () => resolveMcpDirectToolResolution(["fixture"], cwd);
			writeCache({ fixture: makeEntry(computeMcpServerHash(server), Date.now()) });
			assert.deepEqual(resolve(), { selections: [], unresolvedSelectors: ["fixture"] });
			writeCache({ fixture: makeEntry(computeMcpServerHash({ ...server, exposeResources: false }), Date.now()) });
			assert.deepEqual(resolve(), { selections: [{ name: "fixture_get_guide", selector: "fixture/get_guide" }], unresolvedSelectors: [] });
		} finally {
			fs.rmSync(projectConfig, { force: true });
		}
	});

	await t.test("exclusive mode ignores the project default but retains explicit adapter imports", () => {
		const projectConfig = path.join(cwd, ".mcp.json");
		const vscode = path.join(cwd, ".vscode");
		fs.writeFileSync(projectConfig, JSON.stringify({ settings: { exposeResources: false } }));
		fs.mkdirSync(vscode);
		fs.writeFileSync(path.join(vscode, "mcp.json"), JSON.stringify({ mcpServers: { fixture: server } }));
		fs.writeFileSync(configFile, JSON.stringify({ imports: ["vscode"], mcpServers: {} }));
		const fresh = makeEntry(computeMcpServerHash(server), Date.now());
		const closed = makeEntry(computeMcpServerHash({ ...server, exposeResources: false }), Date.now());
		const resolve = () => resolveMcpDirectToolResolution(["fixture"], cwd);
		try {
			writeCache({ fixture: fresh });
			assert.deepEqual(resolve(), { selections: [], unresolvedSelectors: ["fixture"] });
			process.env.PI_MCP_CONFIG_MODE = " Exclusive ";
			assert.deepEqual(resolve().selections.map(({ name }) => name), ["fixture_get_guide", "fixture_read_windows_md"]);
			writeCache({ fixture: closed });
			assert.deepEqual(resolve(), { selections: [], unresolvedSelectors: ["fixture"] });
		} finally {
			delete process.env.PI_MCP_CONFIG_MODE;
			fs.rmSync(projectConfig, { force: true });
		}
	});

	await t.test("an expired unselected catalog cannot shadow an adapter resource exclusion", () => {
		const selected = "fixture-mcp";
		const selectedDefinition = { ...server, excludeTools: ["fixture_2d_mcp_read_*"] };
		fs.writeFileSync(configFile, JSON.stringify({ mcpServers: { [selected]: selectedDefinition, other: server } }));
		const selectedEntry = makeEntry(computeMcpServerHash(selectedDefinition), Date.now());
		const other = {
			configHash: computeMcpServerHash(server), cachedAt: Date.now() - 3_000,
			tools: [{ name: "fixture_2d_mcp_read_windows_md" }],
		};
		for (const [ttlMs, names] of [
			[60_000, ["fixture-mcp_get_guide", "fixture-mcp_read_windows_md"]],
			[1_000, ["fixture-mcp_get_guide"]],
		] as const) {
			writeCache({ [selected]: selectedEntry, other: { ...other, ttlMs } });
			const grant = resolveMcpDirectToolResolution([selected], cwd);
			assert.deepEqual(grant.unresolvedSelectors, []);
			assert.deepEqual(grant.selections.map(({ name }) => name), names);
		}
	});
});

test("adapter JSONC preserves quoted content and rejects malformed values", () => {
	const text = 'https://fixture.test/a,} /* quoted */ "escaped" \\';
	const config = `\uFEFF// leading comment\r{ /* object */ "text": ${JSON.stringify(text)}, "args": ["flag", /* trailing */], } // eof`;
	assert.deepEqual(JSON.parse(stripAdapterJsonc(config)), { text, args: ["flag"] });
	for (const broken of ['{"value": 1/* comment */2}', '{"value": 1,,}', '{"value": 1} /*', '{"value": "unterminated // string}']) {
		assert.throws(() => JSON.parse(stripAdapterJsonc(broken)), SyntaxError);
	}
});

test("adapter cache identity does not inherit credentials across endpoint changes", () => {
	const lower = { url: "http://localhost/old", headers: { Authorization: "fixture" }, bearerTokenEnv: "FIXTURE_TOKEN", exposeResources: false };
	const options = { openUi: false };
	assert.deepEqual(mergeAdapterMcpServerDefinitions({ fixture: lower }, { fixture: options }).fixture, { ...lower, ...options });
	const url = "http://localhost/new";
	assert.deepEqual(mergeAdapterMcpServerDefinitions({ fixture: lower }, { fixture: { url } }).fixture, { url, exposeResources: false });
	assert.deepEqual(mergeAdapterMcpServerDefinitions({ fixture: lower }, { fixture: { command: "node" } }).fixture, { command: "node", exposeResources: false });
});
