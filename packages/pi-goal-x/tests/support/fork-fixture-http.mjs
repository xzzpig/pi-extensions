/**
 * Fork-only HTTP helpers shared by the Goal-X test fixtures.
 *
 * Collect the bytes before decoding so a multibyte UTF-8 character split
 * across HTTP chunks stays intact. The fixture servers also need an explicit
 * keep-alive lifetime above the client's idle timeout: a synchronous cold
 * load must not leave Undici holding a socket the server already closed.
 */
import net from "node:net";

export const FIXTURE_KEEP_ALIVE_TIMEOUT_MS = 60_000;
export const FIXTURE_HEADERS_TIMEOUT_MS = 65_000;

/** Read a request/stream to completion and decode the combined bytes as UTF-8 once. */
export async function readUtf8Body(stream) {
	const chunks = [];
	for await (const chunk of stream) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** Give a fixture server an explicit keep-alive lifetime and a matching headers timeout. */
export function configureFixtureHttpServer(server) {
	server.keepAliveTimeout = FIXTURE_KEEP_ALIVE_TIMEOUT_MS;
	server.headersTimeout = FIXTURE_HEADERS_TIMEOUT_MS;
}

/** Count accepted TCP connections so a fixture test can verify keep-alive reuse. */
export function observeFixtureConnections(server) {
	let count = 0;
	server.on("connection", () => { count += 1; });
	return () => count;
}

/** Send a POST body split at `splitAt` bytes across two TCP writes; returns the raw HTTP response. */
export async function sendSplitPost(url, body, splitAt) {
	const target = new URL(url);
	const socket = net.connect(Number(target.port), target.hostname);
	try {
		await new Promise((resolve, reject) => {
			socket.once("connect", resolve);
			socket.once("error", reject);
		});
		socket.setNoDelay(true);
		socket.write(Buffer.from(
			`POST ${target.pathname}${target.search} HTTP/1.1\r\nHost: ${target.host}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`,
			"ascii",
		));
		socket.write(body.subarray(0, splitAt));
		await new Promise((resolve) => setTimeout(resolve, 20));
		socket.write(body.subarray(splitAt));
		socket.setEncoding("utf8");
		let response = "";
		for await (const chunk of socket) response += chunk;
		return response;
	} finally {
		socket.destroy();
	}
}
