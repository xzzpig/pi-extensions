import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

test("real SDK: effective audit replay preserves provider cache anchors", { timeout: 30_000 }, async () => {
  const { NODE_TEST_CONTEXT: _testContext, NODE_OPTIONS: _nodeOptions, ...env } = process.env;
  const worker = fileURLToPath(new URL("../fork-goal-audit-feedback-cache-sdk-worker.ts", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, ["--experimental-strip-types", "--test", worker], { env, timeout: 25_000 });
  assert.match(stdout, /(?:#|ℹ) pass 2\b/);
  assert.match(stdout, /(?:#|ℹ) fail 0\b/);
});
