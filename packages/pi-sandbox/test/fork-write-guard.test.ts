import test from "node:test";
import assert from "node:assert/strict";
import { createWriteGuards } from "../src/fork-write-guard.ts";
import type { SandboxConfig } from "../src/config.ts";

test("temporary denyWrite composes with the operator and independent owners", async () => {
  const guards = createWriteGuards(async () => {});
  const base = { filesystem: { denyWrite: ["original"] } } as SandboxConfig;
  const first = await guards.acquire("/file");
  const second = await guards.acquire("/file");
  await first();
  assert.deepEqual(guards.apply(base).filesystem?.denyWrite, ["original", "/file"]);
  await second();
  assert.equal(guards.apply(base), base);
  await assert.rejects(guards.acquire("/glob/*"));
});
