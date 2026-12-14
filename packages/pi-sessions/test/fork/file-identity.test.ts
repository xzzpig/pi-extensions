import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  linkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  sameFile,
  safeJoinTarget,
  twinInTree,
} from "../../src/fork/file-identity.ts";
import { beginMutation } from "../../src/fork/mutation-log.ts";

test("identity handles hard links, safe missing paths and unsafe ancestors", () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-identity-"));
  try {
    const live = join(dir, "live");
    const archive = join(dir, "archive");
    mkdirSync(join(live, "real"), { recursive: true });
    mkdirSync(join(archive, "other"), { recursive: true });
    const file = join(live, "real", "x.jsonl");
    writeFileSync(file, "{}\n");
    linkSync(file, join(live, "real", "hard.jsonl"));
    symlinkSync(join(live, "real"), join(live, "alias"));
    symlinkSync(join(archive, "other"), join(live, "escape"));
    assert.equal(sameFile(file, join(live, "real", "hard.jsonl")), true);
    assert.equal(sameFile(file, join(live, "alias", "x.jsonl")), true);
    assert.equal(
      twinInTree(join(live, "new", "nested", "x.jsonl"), live).kind,
      "missing",
    );
    assert.equal(
      twinInTree(join(live, "escape", "x.jsonl"), live).kind,
      "unsafe",
    );
    assert.equal(
      safeJoinTarget(join(live, "alias"), "x.jsonl", live).kind,
      "unsafe",
    );
    symlinkSync(file, join(live, "real", "file-link.jsonl"));
    assert.equal(
      twinInTree(join(live, "real", "file-link.jsonl"), live).kind,
      "unsafe",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mutation scopes isolate nested results and can only be drained once", () => {
  const outer = beginMutation();
  const inner = beginMutation();
  outer.noteWriteIntent("outer");
  inner.recordTouched("inner");
  inner.markPartial();
  inner.refuse("protected");
  const innerResult = inner.endMutation();
  assert.match(innerResult.operationId, /^mutation-/);
  assert.deepEqual(innerResult, {
    operationId: innerResult.operationId,
    touched: ["inner"],
    writeIntents: [],
    performed: true,
    partial: true,
    mutationUncertain: false,
    refusal: "protected",
    conflicts: [],
    successfulSessions: [],
  });
  const outerResult = outer.endMutation();
  assert.equal(outerResult.performed, false);
  assert.notEqual(outerResult.operationId, innerResult.operationId);
  assert.throws(() => inner.endMutation(), /already ended/);
});
