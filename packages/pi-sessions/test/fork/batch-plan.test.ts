import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./batch-fixture.ts";
import { preview } from "../../src/fork/batch-archive/plan.ts";
test("full disk trees, activity, scope and current descendant", async (t) => {
  const { req, add, dir } = fixture(t);
  const a = add("a");
  const b = add("b", a.replace(dir, "/foreign"));
  add("other", a, undefined, "/else");
  add("equal", add("root"), new Date(req.cutoff).toISOString());
  add("unknown", undefined, "invalid");
  utimesSync(add("missing", undefined, ""), 1, 1);
  const p = await preview(req);
  assert.deepEqual(
    p.trees.map((x) => [x.root, x.snapshot.size]),
    [[a, 2]],
  );
  assert.equal((await preview({ ...req, all: true })).trees.length, 2);
  assert.equal((await preview({ ...req, current: () => b })).trees.length, 0);
  process.env.PI_SESSIONS_ARCHIVE_DIR = dir + "/sessions";
  await assert.rejects(preview(req));
});
import { utimesSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
test("complete headers protect the parent, candidates ordered by root, invalid destination refused", async (t) => {
  const { add, req } = fixture(t);
  const z = add("z");
  add("a", z);
  const m = add("m");
  const child = add("long", add("old"), "2026-01-01");
  writeFileSync(
    child,
    JSON.stringify({
      padding: "x".repeat(5000),
      ...JSON.parse(readFileSync(child, "utf8")),
    }) + "\n",
  );
  const dest = add("bad").replace("/sessions/", "/sessions-archive/");
  mkdirSync(dirname(dest), { recursive: true });
  mkdirSync(dest);
  const p = await preview(req);
  assert.deepEqual(
    p.trees.map((x) => x.root),
    [m, z],
  );
  assert.ok(p.skipped.includes("recent activity"));
  assert.ok(p.skipped.includes("invalid-destination"));
});
test("conflicting local twins exclude both possible parent and foreign child", async (t) => {
  const { dir, add, req } = fixture(t);
  const a = add("a");
  add("child", a.replace(dir, "/foreign"));
  const twin = a.replace("/sessions/", "/sessions-archive/");
  mkdirSync(dirname(twin), { recursive: true });
  writeFileSync(
    twin,
    JSON.stringify({
      ...JSON.parse(readFileSync(a, "utf8")),
      id: "different",
    }) + "\n",
  );
  const p = await preview(req);
  assert.equal(p.trees.length, 0);
  assert.deepEqual(p.skipped, ["ambiguous parent"]);
  assert.equal((await preview({ ...req, current: () => a })).trees.length, 0);
});
