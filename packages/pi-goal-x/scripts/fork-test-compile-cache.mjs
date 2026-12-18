import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Isolated, disposable NODE_COMPILE_CACHE for one test group run. */
export function createTestCompileCache(prefix = "pi-goal-x-compile-cache-") {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	return {
		dir,
		cleanup() {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		},
	};
}
