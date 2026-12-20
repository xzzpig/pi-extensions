import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { fixture } from "./batch-fixture.ts";
import {
  createBatchIndex,
  preview,
  scan,
} from "../../src/fork/batch-archive/plan.ts";
import { execute } from "../../src/fork/batch-archive/execute.ts";
import { setReadProbe } from "../../src/fork/io-probe.ts";

function countScans(t: Parameters<typeof fixture>[0]) {
  const counts = new Map<string, number>();
  const stop = setReadProbe((event) => {
    if (event.kind === "scan")
      counts.set(event.path, (counts.get(event.path) ?? 0) + 1);
  });
  t.after(stop);
  return {
    count: (path: string) => counts.get(path) ?? 0,
    clear: () => counts.clear(),
  };
}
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

test("batch index reuses unchanged parses and rebuilds replaced, deleted, added and modified members", (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  const b = add("b");
  const c = add("c");
  const dir = dirname(a);
  const scans = countScans(t);
  const index = createBatchIndex();
  assert.deepEqual(
    scan(dir, req, index).map((tree) => tree.root),
    [a, b, c],
  );
  for (const path of [a, b, c]) assert.equal(scans.count(path), 1);

  scans.clear();
  assert.deepEqual(
    scan(dir, req, index).map((tree) => tree.root),
    [a, b, c],
  );
  assert.deepEqual(
    [a, b, c].map(scans.count),
    [0, 0, 0],
  );

  renameSync(a, `${a}.old`);
  add("a");
  scans.clear();
  scan(dir, req, index);
  assert.deepEqual([scans.count(a), scans.count(b), scans.count(c)], [1, 0, 0]);

  const child = add("child", b);
  scans.clear();
  const withChild = scan(dir, req, index);
  assert.deepEqual(
    [scans.count(a), scans.count(b), scans.count(c), scans.count(child)],
    [0, 0, 0, 1],
  );
  assert.equal(withChild.find((tree) => tree.root === b)?.snapshot.size, 2);

  unlinkSync(c);
  scans.clear();
  const withoutC = scan(dir, req, index);
  assert.equal(withoutC.some((tree) => tree.root === c), false);
  assert.deepEqual([...withoutC].flatMap((tree) => tree.members), [a, b, child]);
  assert.deepEqual([scans.count(a), scans.count(b), scans.count(child)], [0, 0, 0]);

  writeFileSync(
    b,
    JSON.stringify({
      ...JSON.parse(readFileSync(b, "utf8")),
      parentSession: a,
    }) + "\n",
  );
  scans.clear();
  const modified = scan(dir, req, index);
  assert.deepEqual(
    [scans.count(a), scans.count(b), scans.count(child)],
    [0, 1, 0],
  );
  assert.deepEqual(
    modified.map((tree) => [tree.root, tree.members]),
    [[a, [a, b, child]]],
  );

  scans.clear();
  const fresh = scan(dir, req, createBatchIndex());
  assert.deepEqual([scans.count(a), scans.count(b), scans.count(child)], [1, 1, 1]);
  assert.deepEqual(
    fresh.map((tree) => [tree.root, tree.members]),
    [[a, [a, b, child]]],
  );
});

test("preview and execute share one batch index and release it at batch end", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  const b = add("b");
  const scans = countScans(t);
  const batch = await preview(req);
  assert.deepEqual([scans.count(a), scans.count(b)], [1, 1]);
  assert.equal(batch.index.entries.size, 2);

  scans.clear();
  const otherBatch = await preview(req);
  assert.deepEqual([scans.count(a), scans.count(b)], [1, 1]);
  assert.equal(otherBatch.index.entries.size, 2);
  assert.notEqual(otherBatch.index, batch.index);

  scans.clear();
  const result = await execute(batch);
  assert.equal(result.completed, 2, result.error);
  assert.deepEqual([scans.count(a), scans.count(b)], [0, 0]);
  assert.equal(batch.index.entries.size, 0);
});
