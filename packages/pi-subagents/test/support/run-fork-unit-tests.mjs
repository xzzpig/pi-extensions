import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const args = process.argv.slice(2);
const env = { ...process.env };
let cache;
try {
	// The same SDK and runner modules are loaded in hundreds of subprocesses.
	// Share bytecode for this invocation, not across developer or CI runs.
	if (!env.NODE_COMPILE_CACHE && !env.NODE_DISABLE_COMPILE_CACHE &&
		!env.NODE_V8_COVERAGE && !args.includes("--experimental-test-coverage")) {
		cache = fs.mkdtempSync(path.join(os.tmpdir(), "ps-cache-"));
		env.NODE_COMPILE_CACHE = cache;
	}
	const result = spawnSync(process.execPath, [
		"--experimental-strip-types",
		"--import", "./test/support/isolated-temp-root.mjs",
		"--import", "./test/support/fork-test-environment.mjs",
		"--test", "--test-concurrency=3", ...args,
		"test/unit/*.test.ts",
	], { env, stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.signal) console.error(`pi-subagents unit test runner stopped by ${result.signal}`);
	process.exitCode = result.status ?? 1;
} finally {
	if (cache) fs.rmSync(cache, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
