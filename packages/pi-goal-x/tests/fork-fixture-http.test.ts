import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import {
	FIXTURE_HEADERS_TIMEOUT_MS,
	FIXTURE_KEEP_ALIVE_TIMEOUT_MS,
	configureFixtureHttpServer,
	observeFixtureConnections,
	readUtf8Body,
	sendSplitPost,
} from "./support/fork-fixture-http.mjs";
// @ts-ignore plain JS helper
import { startMockAnthropic } from "./support/mock-anthropic-cache.mjs";

test("readUtf8Body decodes a multibyte sequence split across every chunk boundary", async () => {
	const text = JSON.stringify({ objective: "保持 UTF-8：中文🙂é" });
	const bytes = Buffer.from(text, "utf8");
	const stream = (async function* () {
		for (const byte of bytes) yield Buffer.from([byte]);
	})();
	assert.equal(await readUtf8Body(stream), text);
});

test("mock Anthropic fixture decodes a request body split inside a multibyte character", async (t) => {
	let received: unknown;
	const mock = await startMockAnthropic({
		onRequest: (body: unknown) => {
			received = body;
			return { text: "ok" };
		},
	});
	t.after(() => mock.close());
	assert.equal(mock.server.keepAliveTimeout, FIXTURE_KEEP_ALIVE_TIMEOUT_MS);
	assert.equal(mock.server.headersTimeout, FIXTURE_HEADERS_TIMEOUT_MS);

	const body = Buffer.from(JSON.stringify({
		model: "fixture",
		messages: [{ role: "user", content: [{ type: "text", text: "目标🙂é" }] }],
	}), "utf8");
	const splitAt = body.indexOf(Buffer.from("🙂", "utf8")) + 2;
	assert.ok(splitAt > 2 && splitAt < body.length, "the split falls inside the four-byte emoji");
	const response = await sendSplitPost(mock.url, body, splitAt);
	assert.match(response, /^HTTP\/1\.1 200 /);
	assert.deepEqual(received, JSON.parse(body.toString("utf8")));
});

test("fixture HTTP server keeps an explicit lifetime and reuses one keep-alive connection", async (t) => {
	const server = http.createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("ok");
		});
	});
	configureFixtureHttpServer(server);
	const connections = observeFixtureConnections(server);
	assert.equal(server.keepAliveTimeout, FIXTURE_KEEP_ALIVE_TIMEOUT_MS);
	assert.equal(server.headersTimeout, FIXTURE_HEADERS_TIMEOUT_MS);
	assert.ok(server.keepAliveTimeout > 6000, "the lifetime exceeds the old server default that raced SDK cold loads");
	assert.ok(server.headersTimeout > server.keepAliveTimeout, "the headers timeout covers the keep-alive lifetime");
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
	t.after(async () => {
		agent.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
	for (let index = 0; index < 3; index++) {
		const body = await new Promise<string>((resolve, reject) => {
			http.get(url, { agent }, (res) => {
				let data = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => { data += chunk; });
				res.on("end", () => resolve(data));
			}).on("error", reject);
		});
		assert.equal(body, "ok");
	}
	assert.equal(connections(), 1, "sequential requests reuse the same keep-alive socket");
});
