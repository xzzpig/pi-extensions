import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [piRoot, adapterRoot, agentDir] = process.argv.slice(2);
const adapterUrl = pathToFileURL(`${adapterRoot}${path.sep}`).href;
const hostRequire = createRequire(path.join(piRoot, "package.json"));

// This check is read-only for the adapter. Load the same functions its native
// registration path uses, with the host's typebox peer rather than a stub.
registerHooks({
	resolve(specifier, context, next) {
		if (context.parentURL?.startsWith(adapterUrl) && /^typebox(?:\/|$)/.test(specifier)) {
			return { shortCircuit: true, url: pathToFileURL(hostRequire.resolve(specifier)).href };
		}
		return next(specifier, context);
	},
	load(url, context, next) {
		if (!url.startsWith(adapterUrl) || !url.endsWith(".ts")) return next(url, context);
		return { shortCircuit: true, format: "module", source: stripTypeScriptTypes(fs.readFileSync(new URL(url), "utf8")) };
	},
});

const { resolveDirectTools } = await import(new URL("direct-tool-surface.ts", adapterUrl));
const { loadMcpConfig } = await import(new URL("config.ts", adapterUrl));
const { computeServerHash } = await import(new URL("metadata-cache.ts", adapterUrl));
const { markBuiltInAgentPlugin } = await import(new URL("agent-plugin-provenance.ts", adapterUrl));
const { computeMcpServerHash, resolveMcpDirectToolResolution } = await import("../../dist-pkg/src/runs/shared/mcp-direct-tool-allowlist.js");
const { markLiteralAdapterFields } = await import("../../dist-pkg/src/runs/shared/fork-mcp-resource-config.js");
const configPath = path.join(agentDir, "mcp-adapter.json");
const projectDir = path.join(process.cwd(), ".pi");
const projectConfig = path.join(projectDir, "mcp-adapter.json");
const sharedProjectConfig = path.join(process.cwd(), ".mcp.json");
const nestedCwd = path.join(process.cwd(), "nested");
const nestedConfig = path.join(nestedCwd, ".mcp.json");
const originalMode = process.env.PI_MCP_CONFIG_MODE;
const agentSources = [path.join(process.env.HOME, ".agents", "mcp.json"), path.join(process.env.HOME, ".agents", "mcp", "mcp.json")];
const originalConfig = fs.readFileSync(configPath, "utf8");
const config = JSON.parse(originalConfig);
const cachePath = path.join(agentDir, "mcp-cache.json");
const original = fs.readFileSync(cachePath, "utf8");
const cache = JSON.parse(original);
const selectors = ["fixture-mcp"];
const guide = "fixture-mcp_get_guide";
const resource = "fixture-mcp_read_windows_md";
assert.equal(cache.servers["fixture-mcp"].ttlMs, 60_000, "selected TTL must have been persisted by the real adapter");
assert.equal(cache.servers.other.ttlMs, 60_000, "shadowing catalog must carry the adapter-persisted TTL");

function assertParity(label, expected, configText = JSON.stringify(config), cwd = process.cwd()) {
	fs.writeFileSync(cachePath, JSON.stringify(cache));
	fs.writeFileSync(configPath, configText);
	const adapterConfig = loadMcpConfig(undefined, cwd);
	const registered = resolveDirectTools(adapterConfig, cache, "server", selectors).map(({ prefixedName }) => prefixedName);
	const grant = resolveMcpDirectToolResolution(selectors, cwd);
	assert.deepEqual(registered, expected, `${label}: real adapter`);
	assert.deepEqual(grant.selections.map(({ name }) => name), expected, `${label}: subagent plan`);
	assert.deepEqual(grant.unresolvedSelectors, expected.length ? [] : selectors, label);
	console.log(`${label}: ${registered.join(", ") || "no tools"}`);
}

try {
	// Change only the timestamps of the adapter-produced catalogs to model age.
	const now = Date.now();
	const selected = cache.servers["fixture-mcp"];
	const other = cache.servers.other;
	selected.cachedAt = other.cachedAt = now;
	assertParity("fresh adapter cache", [guide, resource]);
	other.cachedAt = now - 61_000;
	assertParity("expired alias-shadowing catalog", [guide]);
	selected.cachedAt = now - 61_000;
	assertParity("expired selected catalog", []);
	selected.cachedAt = other.cachedAt = now;

	config.mcpServers.other.openUi = false;
	assertParity("wrong hash in fresh alias-shadowing catalog", [guide]);
	delete config.mcpServers.other.openUi;
	config.mcpServers["fixture-mcp"].openUi = false;
	assertParity("wrong hash in fresh selected catalog", []);
	config.mcpServers["fixture-mcp"].openUi = true;
	assertParity("explicit openUi true keeps the original hash", [guide, resource]);

	for (const definition of [
		{ command: process.execPath },
		{ command: process.execPath, cwd: "~/fixtures", args: ["x"], env: { E: "${FIXTURE_UNSET:-fallback}" }, inheritEnv: false, literalEnv: true },
		{ command: process.execPath, cwd: "~\\fixtures", protocolVersion: "2025-11-25" },
		{ socket: "~/fixture.sock", exposeResources: false },
		{ url: "http://localhost/mcp", headers: { Accept: "text/plain" }, auth: "bearer", bearerToken: "!!local", openUi: false },
		{ url: "http://localhost/mcp", requestHeadersCommand: { command: "local", args: ["${FIXTURE_UNSET:-fixture}"], timeoutMs: 1000 } },
		{ ...config.mcpServers["fixture-mcp"], openUi: false },
	]) assert.equal(computeMcpServerHash(definition), computeServerHash(definition), "hash parity for configured stdio, HTTP and socket servers");
	for (const [definition, fields] of [
		[{ command: process.execPath, cwd: "/srv/${FIXTURE_UNSET}", env: { E: "${FIXTURE_UNSET}" }, literalEnv: true }, ["cwd", "env"]],
		[{ url: "http://localhost/mcp", headers: { Accept: "${FIXTURE_UNSET}" } }, ["headers"]],
	]) assert.equal(computeMcpServerHash(markLiteralAdapterFields({ ...definition }, fields)), computeServerHash(markBuiltInAgentPlugin({ ...definition }, fields)), "adapter plugin literal fields");
	console.log("configured server hash matrix agrees with adapter");

	// Both entries were generated by real MCP discovery with the same stdio
	// identity and filters; only the globally configured resource policy differs.
	const { command, args, excludeTools } = config.mcpServers["fixture-mcp"];
	const open = { ...selected };
	const closed = { ...cache.servers.closed, cachedAt: now };
	assert.equal(closed.tools?.[0]?.name, "get_guide");
	assert.notEqual(closed.configHash, open.configHash);
	fs.mkdirSync(projectDir, { recursive: true });
	fs.writeFileSync(projectConfig, JSON.stringify({ mcpServers: { "fixture-mcp": { command, args } } }));
	config.mcpServers = { "fixture-mcp": { command, args, excludeTools, exposeResources: false } };
	cache.servers = { "fixture-mcp": open };
	assertParity("project override inherits global closure: rejects open cache", []);
	cache.servers["fixture-mcp"] = closed;
	assertParity("project override inherits global closure: accepts closed cache", [guide]);
	fs.writeFileSync(projectConfig, JSON.stringify({ mcpServers: { "fixture-mcp": { exposeResources: true } } }));
	assertParity("project resource enable rejects closed cache", []);

	// In normal mode the standard project config affects the effective hash.
	// In exclusive mode adapter ignores the same file without changing its contents.
	fs.rmSync(projectConfig);
	delete config.mcpServers["fixture-mcp"].exposeResources;
	config.mcpServers.other = JSON.parse(originalConfig).mcpServers.other;
	cache.servers.other = other;
	fs.writeFileSync(sharedProjectConfig, JSON.stringify({ settings: { exposeResources: false } }));
	cache.servers["fixture-mcp"] = open;
	assertParity("normal config rejects open cache", []);
	cache.servers["fixture-mcp"] = closed;
	assertParity("normal config accepts closed cache", [guide]);
	process.env.PI_MCP_CONFIG_MODE = " Exclusive ";
	cache.servers["fixture-mcp"] = open;
	assertParity("exclusive config accepts open cache", [guide, resource]);
	cache.servers["fixture-mcp"] = closed;
	assertParity("exclusive config rejects closed cache", []);

	delete process.env.PI_MCP_CONFIG_MODE;
	fs.rmSync(sharedProjectConfig);
	for (const [index, source] of agentSources.entries()) {
		fs.mkdirSync(path.dirname(source), { recursive: true });
		fs.writeFileSync(source, JSON.stringify({ settings: { exposeResources: false } }));
		cache.servers["fixture-mcp"] = closed;
		assertParity(`shared agent source ${index + 1} accepts closed cache`, [guide]);
		cache.servers["fixture-mcp"] = open;
		assertParity(`shared agent source ${index + 1} rejects open cache`, []);
		fs.rmSync(source);
	}

	config.mcpServers["fixture-mcp"].exposeResources = false;
	const jsonc = `\uFEFF// closed resource fixture\n${JSON.stringify(config, null, "\t").slice(0, -2)}, /* trailing adapter setting */\n}`;
	cache.servers["fixture-mcp"] = closed;
	assertParity("JSONC adapter config accepts closed cache", [guide], jsonc);
	cache.servers["fixture-mcp"] = open;
	assertParity("JSONC adapter config rejects open cache", [], jsonc);

	delete config.mcpServers["fixture-mcp"].exposeResources;
	fs.mkdirSync(nestedCwd);
	fs.writeFileSync(nestedConfig, JSON.stringify({ settings: { exposeResources: false } }));
	cache.servers["fixture-mcp"] = closed;
	assertParity("nested cwd accepts closed cache", [guide], undefined, nestedCwd);
	cache.servers["fixture-mcp"] = open;
	assertParity("nested cwd rejects open cache", [], undefined, nestedCwd);
	fs.rmSync(nestedConfig);
	fs.writeFileSync(sharedProjectConfig, JSON.stringify({ settings: { exposeResources: false } }));
	assertParity("nested cwd does not auto-load ancestor config", [guide, resource], undefined, nestedCwd);
	config.settings.ancestorConfigRoots = [process.cwd()];
	cache.servers["fixture-mcp"] = closed;
	assertParity("user-opted ancestor config accepts closed cache", [guide], undefined, nestedCwd);
} finally {
	fs.writeFileSync(cachePath, original);
	fs.writeFileSync(configPath, originalConfig);
	fs.rmSync(projectConfig, { force: true });
	fs.rmSync(sharedProjectConfig, { force: true });
	fs.rmSync(nestedConfig, { force: true });
	for (const source of agentSources) fs.rmSync(source, { force: true });
	if (originalMode === undefined) delete process.env.PI_MCP_CONFIG_MODE;
	else process.env.PI_MCP_CONFIG_MODE = originalMode;
}
