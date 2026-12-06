const readline = require("node:readline");

const uri = "fixture://windows";
const toolName = process.argv[2] ?? "get_guide";
const ttlMs = process.argv[3] === undefined ? undefined : Number(process.argv[3]);
const tools = [{ name: toolName, description: "Read the fixture guide", inputSchema: { type: "object" } }];
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const message = JSON.parse(line);
	if (!Object.hasOwn(message, "id")) return;
	const result = {
		initialize: () => ({ protocolVersion: message.params.protocolVersion, serverInfo: { name: "fixture", version: "1" }, capabilities: { tools: {}, resources: {} } }),
		"tools/list": () => ({ tools, ttlMs }),
		"tools/call": () => message.params.name === toolName ? { content: [{ type: "text", text: "FIXTURE_GUIDE_CONTENT" }] } : undefined,
		"resources/list": () => ({ resources: [{ name: "WINDOWS.md", uri, mimeType: "text/plain" }] }),
		"resources/templates/list": () => ({ resourceTemplates: [] }),
		"resources/read": () => message.params.uri === uri ? { contents: [{ uri, mimeType: "text/plain", text: "FIXTURE_WINDOWS_CONTENT" }] } : undefined,
		ping: () => ({}),
	}[message.method]?.();
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id,
		...(result ? { result } : { error: { code: -32601, message: "Unsupported fixture request" } }),
	})}\n`);
});
