import test from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fixture } from "./batch-fixture.ts";
import {
  createBatchIndex,
  preview,
  scan,
} from "../../src/fork/batch-archive/plan.ts";
import { execute } from "../../src/fork/batch-archive/execute.ts";
import { setReadProbe } from "../../src/fork/io-probe.ts";
import { sessionsRoot } from "../../src/paths.ts";
import { verifiedDirectoryEntries } from "../../src/fork/session-catalog.ts";
import {
  isSessionName,
  readLiteSessionInfoSync,
} from "../../src/fork/lite-session-info.ts";
import { regularSession, sameFile } from "../../src/fork/file-identity.ts";
import {
  matchesParentCandidate,
  parentCandidatePaths,
} from "../../src/fork/parent-candidates.ts";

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
  assert.deepEqual([a, b, c].map(scans.count), [0, 0, 0]);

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
  assert.equal(
    withoutC.some((tree) => tree.root === c),
    false,
  );
  assert.deepEqual(
    [...withoutC].flatMap((tree) => tree.members),
    [a, b, child],
  );
  assert.deepEqual(
    [scans.count(a), scans.count(b), scans.count(child)],
    [0, 0, 0],
  );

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
  assert.deepEqual(
    [scans.count(a), scans.count(b), scans.count(child)],
    [1, 1, 1],
  );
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
  assert.equal(batch.index.relation.partitions.size, 0);
});

type OracleRequest = {
  cwd: string;
  current: () => string | undefined;
  all: boolean;
  cutoff: number;
};
/** The original complete scan matching, kept as an independent oracle. */
function fullScanOracle(dir: string, req: OracleRequest) {
  const root = sessionsRoot();
  const paths = verifiedDirectoryEntries(dir, root)
    .filter((e) => isSessionName(e.name))
    .map((e) => join(dir, e.name))
    .filter((p) => regularSession(p, root))
    .sort();
  const members = paths.map((path) => {
    let parent: string | undefined;
    const info = readLiteSessionInfoSync(path, root, {
      strictIO: true,
      onParent: (value) => {
        parent = value;
      },
    });
    const activity = info?.modified.getTime();
    const current = req.current();
    const reason =
      current && sameFile(path, current)
        ? "current session"
        : info?.activitySource === undefined ||
            info.activitySource === "mtime" ||
            !Number.isFinite(activity)
          ? "unknown activity"
          : activity! >= req.cutoff
            ? "recent activity"
            : undefined;
    return {
      path,
      parent,
      keys: new Set(parentCandidatePaths(path)),
      reason,
    };
  });
  const edges = new Map(paths.map((p) => [p, new Set<string>()]));
  const children = new Set<string>();
  const uncertain = new Set<string>();
  let candidatePairs = 0;
  let pairEvents = 0;
  for (const child of members) {
    if (!child.parent) continue;
    pairEvents++;
    for (const parent of members) {
      candidatePairs++;
      let ambiguous = false;
      const matched = matchesParentCandidate(child.parent, parent.keys, () => {
        ambiguous = true;
      });
      if (ambiguous) uncertain.add(child.path);
      if (!matched && !ambiguous) continue;
      edges.get(child.path)!.add(parent.path);
      edges.get(parent.path)!.add(child.path);
      children.add(child.path);
    }
  }
  const seen = new Set<string>();
  const groups = [];
  for (const path of paths) {
    if (seen.has(path)) continue;
    const component = new Set([path]);
    for (const p of component) {
      seen.add(p);
      for (const q of edges.get(p)!) component.add(q);
    }
    const roots = [...component].filter((p) => !children.has(p));
    const group = members.filter((m) => component.has(m.path));
    groups.push({
      root: roots[0] ?? path,
      reason:
        roots.length !== 1 || group.some((m) => uncertain.has(m.path))
          ? "ambiguous parent"
          : group.find((m) => m.reason)?.reason,
      members: group.map((m) => m.path),
    });
  }
  groups.sort((a, b) => (a.root < b.root ? -1 : a.root > b.root ? 1 : 0));
  return { groups, candidatePairs, pairEvents };
}

function batchProbeCounters(t: Parameters<typeof fixture>[0]) {
  const counters = { candidatePairs: 0, candidateEvents: 0, components: 0 };
  const componentPaths: string[] = [];
  const stop = setReadProbe((event) => {
    if (event.kind === "batchCandidatePairs") {
      counters.candidatePairs += event.count;
      counters.candidateEvents++;
    } else if (event.kind === "batchComponent") {
      counters.components++;
      componentPaths.push(event.path);
    }
  });
  t.after(stop);
  return {
    counters,
    componentPaths,
    reset() {
      counters.candidatePairs = 0;
      counters.candidateEvents = 0;
      counters.components = 0;
      componentPaths.length = 0;
    },
  };
}
function treeShape(trees: ReturnType<typeof scan>) {
  return trees.map((tree) => ({
    root: tree.root,
    reason: tree.reason,
    members: tree.members,
  }));
}

test("relation index matches complete matching for trees, same-parent, and cycles without all-pairs work", (t) => {
  const { add, req } = fixture(t);
  add("a-root");
  const parent = add("b-parent");
  const first = add("c-child", parent);
  add("d-child", parent);
  add("e-grandchild", first);
  add("f-solo");
  const cycleA = add("g-cycle-a");
  const cycleB = add("h-cycle-b", cycleA);
  writeFileSync(
    cycleA,
    JSON.stringify({
      ...JSON.parse(readFileSync(cycleA, "utf8")),
      parentSession: cycleB,
    }) + "\n",
  );
  const scanDir = dirname(parent);
  const probes = batchProbeCounters(t);
  const index = createBatchIndex();
  const actual = scan(scanDir, req, index);
  const oracle = fullScanOracle(scanDir, req);
  assert.deepEqual(treeShape(actual), oracle.groups);
  // Only the four ordinary direct parent references are matched, one candidate each.
  assert.deepEqual(probes.counters, {
    candidatePairs: 5,
    candidateEvents: 5,
    components: oracle.groups.length,
  });
  assert.ok(probes.counters.candidatePairs < oracle.candidatePairs);
  assert.ok(
    actual.some(
      (tree) =>
        tree.reason === "ambiguous parent" && new Set(tree.members).size === 2,
    ),
  );

  probes.reset();
  assert.deepEqual(treeShape(scan(scanDir, req, index)), oracle.groups);
  assert.deepEqual(probes.counters, {
    candidatePairs: 0,
    candidateEvents: 0,
    components: 0,
  });
  assert.deepEqual(
    scan(scanDir, req, createBatchIndex()).map((tree) => tree.root),
    oracle.groups.map((group) => group.root),
  );
});

test("relation index keeps strict alias and hardlink semantics", (t) => {
  const { add, req } = fixture(t);
  const parent = add("a-parent");
  add("b-child", parent);
  const hardlink = join(dirname(parent), "c-hardlink.jsonl");
  linkSync(parent, hardlink);
  const scanDir = dirname(parent);
  const probes = batchProbeCounters(t);
  const actual = scan(scanDir, req, createBatchIndex());
  const oracle = fullScanOracle(scanDir, req);
  assert.deepEqual(treeShape(actual), oracle.groups);
  assert.ok(actual.some((tree) => tree.reason === "ambiguous parent"));
  assert.ok(actual.some((tree) => tree.members.includes(hardlink)));
  // Hardlink aliases cannot be proven complete from a single candidate key.
  assert.equal(probes.counters.candidatePairs, oracle.candidatePairs);
  assert.equal(probes.counters.candidateEvents, oracle.pairEvents);
  assert.equal(probes.counters.components, oracle.groups.length);
});

test("relation index preserves directory alias matching through strict fallback", (t) => {
  const { add, req } = fixture(t);
  const parent = add("a-parent");
  add("b-child", parent);
  const slugDir = dirname(parent);
  const aliasDir = join(sessionsRoot(), "--alias--");
  symlinkSync(slugDir, aliasDir);
  const actual = scan(aliasDir, { ...req, cwd: "/alias" }, createBatchIndex());
  const oracle = fullScanOracle(aliasDir, { ...req, cwd: "/alias" });
  assert.deepEqual(treeShape(actual), oracle.groups);
  assert.equal(actual.length, 1);
  assert.equal(
    actual[0]!.root,
    join(aliasDir, "2020-01-01T00-00-00-000Z_a-parent.jsonl"),
  );
});

test("relation index refreshes missing and conflicting twin dependencies without file edits", (t) => {
  const { add, req } = fixture(t);
  const parent = add("a-parent");
  const archiveTwin = parent.replace("/sessions/", "/sessions-archive/");
  add("b-child", archiveTwin);
  const scanDir = dirname(parent);
  const index = createBatchIndex();
  const before = scan(scanDir, req, index);
  const oracleBefore = fullScanOracle(scanDir, req);
  assert.deepEqual(treeShape(before), oracleBefore.groups);
  assert.deepEqual(
    before.map((tree) => tree.root),
    [parent],
  );

  mkdirSync(dirname(archiveTwin), { recursive: true });
  writeFileSync(
    archiveTwin,
    JSON.stringify({
      type: "session",
      version: 3,
      id: "conflicting-twin",
      cwd: req.cwd,
      timestamp: "2020-01-01T00:00:00Z",
    }) + "\n",
  );
  const probes = batchProbeCounters(t);
  const after = scan(scanDir, req, index);
  const oracleAfter = fullScanOracle(scanDir, req);
  assert.deepEqual(treeShape(after), oracleAfter.groups);
  assert.equal(after.length, 2);
  // The child's parent reference is no longer matched by the conflicting twin;
  // strict fallback evaluated all members after refreshing the dependency.
  assert.equal(probes.counters.candidatePairs, oracleAfter.candidatePairs);
});

test("preview trees stay immutable while the shared index refreshes", async (t) => {
  const { add, req } = fixture(t);
  const parent = add("a-parent");
  const child = add("b-child", parent);
  const other = add("c-other");
  const batch = await preview(req);
  const before = treeShape(batch.trees);
  const previewTree = batch.trees.find((tree) => tree.root === parent)!;
  const previewMembers = [...previewTree.members];
  const previewSnapshot = [...previewTree.snapshot.entries()];
  assert.deepEqual(previewMembers, [parent, child]);
  writeFileSync(
    child,
    JSON.stringify({
      ...JSON.parse(readFileSync(child, "utf8")),
      parentSession: other,
    }) + "\n",
  );
  add("d-new");
  const refreshed = scan(dirname(parent), req, batch.index);
  assert.notDeepEqual(treeShape(refreshed), before);
  assert.deepEqual(treeShape(batch.trees), before);
  assert.deepEqual(previewTree.members, previewMembers);
  assert.deepEqual([...previewTree.snapshot.entries()], previewSnapshot);
});

test("relation index handles large independent, same-parent and cycle sets across refreshes", (t) => {
  const { add, req } = fixture(t);
  const independent: string[] = [];
  for (let index = 0; index < 64; index++)
    independent.push(add(`i-${String(index).padStart(3, "0")}`));
  const parent = add("p-shared");
  const children: string[] = [];
  for (let index = 0; index < 48; index++)
    children.push(add(`s-child-${String(index).padStart(3, "0")}`, parent));
  const cycleA = add("y-cycle-a");
  const cycleB = add("y-cycle-b", cycleA);
  writeFileSync(
    cycleA,
    JSON.stringify({
      ...JSON.parse(readFileSync(cycleA, "utf8")),
      parentSession: cycleB,
    }) + "\n",
  );
  const scanDir = dirname(parent);
  const index = createBatchIndex();
  const probes = batchProbeCounters(t);
  const initial = scan(scanDir, req, index);
  const oracle = fullScanOracle(scanDir, req);
  assert.deepEqual(treeShape(initial), oracle.groups);
  assert.equal(oracle.groups.length, 66);
  assert.deepEqual(probes.counters, {
    candidatePairs: children.length + 2,
    candidateEvents: children.length + 2,
    components: oracle.groups.length,
  });

  probes.reset();
  assert.deepEqual(treeShape(scan(scanDir, req, index)), oracle.groups);
  assert.deepEqual(probes.counters, {
    candidatePairs: 0,
    candidateEvents: 0,
    components: 0,
  });
  assert.equal(probes.componentPaths.length, 0);

  const moved = children[0]!;
  writeFileSync(
    moved,
    JSON.stringify({
      ...JSON.parse(readFileSync(moved, "utf8")),
      parentSession: independent[0],
    }) + "\n",
  );
  writeFileSync(
    cycleB,
    JSON.stringify({
      ...JSON.parse(readFileSync(cycleB, "utf8")),
      parentSession: independent[1],
    }) + "\n",
  );
  appendFileSync(independent[2]!, "\n");
  unlinkSync(independent[3]!);
  const added = add("z-new");

  probes.reset();
  const changed = scan(scanDir, req, index);
  const changedOracle = fullScanOracle(scanDir, req);
  assert.deepEqual(treeShape(changed), changedOracle.groups);
  assert.equal(probes.counters.candidatePairs, 3);
  assert.equal(probes.counters.candidateEvents, 3);
  assert.ok(probes.counters.components > 0);
  assert.ok(probes.counters.components < changedOracle.groups.length);
  assert.ok(probes.componentPaths.includes(added));
  assert.ok(!probes.componentPaths.includes(independent[10]!));

  probes.reset();
  assert.deepEqual(treeShape(scan(scanDir, req, index)), changedOracle.groups);
  assert.deepEqual(probes.counters, {
    candidatePairs: 0,
    candidateEvents: 0,
    components: 0,
  });
  assert.equal(probes.componentPaths.length, 0);
});

test("non-normalized absolute parent references follow symlink retargets through strict fallback", (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  const b = add("b");
  const c = add("c");
  const scanDir = dirname(a);
  const via = join(scanDir, "via");
  const sub = join(scanDir, "sub");
  const inner = join(sub, "inner");
  mkdirSync(inner, { recursive: true });
  symlinkSync(sub, via);
  symlinkSync(b, join(sub, basename(a)));
  const rawParent = `${scanDir}/via/../${basename(a)}`;
  assert.notEqual(rawParent, resolve(rawParent));
  assert.equal(resolve(rawParent), a);
  writeFileSync(
    c,
    JSON.stringify({
      ...JSON.parse(readFileSync(c, "utf8")),
      parentSession: rawParent,
    }) + "\n",
  );
  const stableRoot = add("stable-root");
  const stableChild = add("stable-child", stableRoot);

  assert.equal(sameFile(rawParent, a), true);
  assert.equal(sameFile(rawParent, b), false);
  const index = createBatchIndex();
  const beforeOracle = fullScanOracle(scanDir, req);
  assert.deepEqual(treeShape(scan(scanDir, req, index)), beforeOracle.groups);
  assert.deepEqual(
    treeShape(scan(scanDir, req, createBatchIndex())),
    beforeOracle.groups,
  );
  assert.ok(
    beforeOracle.groups.some(
      (group) =>
        group.root === a &&
        group.reason === undefined &&
        group.members.includes(c) &&
        !group.members.includes(b),
    ),
  );

  unlinkSync(via);
  symlinkSync(inner, via);
  assert.equal(resolve(rawParent), a);
  assert.equal(sameFile(rawParent, b), true);
  const afterOracle = fullScanOracle(scanDir, req);
  assert.notDeepEqual(afterOracle.groups, beforeOracle.groups);
  assert.ok(
    afterOracle.groups.some(
      (group) =>
        group.root === a &&
        group.reason === "ambiguous parent" &&
        group.members.includes(a) &&
        group.members.includes(b) &&
        group.members.includes(c),
    ),
  );
  const after = treeShape(scan(scanDir, req, index));
  assert.deepEqual(after, afterOracle.groups);
  assert.deepEqual(
    treeShape(scan(scanDir, req, createBatchIndex())),
    afterOracle.groups,
  );
  assert.ok(
    after.some(
      (group) =>
        group.root === stableRoot &&
        group.members.includes(stableChild) &&
        group.reason === undefined,
    ),
  );
});

import { MemoryStore } from "./memory-backend.ts";
import { withLiveHandoff } from "../../src/fork/storage/handoff.ts";
test("M16: deferred preview snapshots cutoff and never queries the library", async (t) => {
  const { req, add } = fixture(t);
  add("a");
  const store = new MemoryStore();
  const factory = () =>
    new Proxy(withLiveHandoff(store), {
      get(target, key) {
        assert.equal(key, "descriptor");
        return target.descriptor;
      },
    });
  const batch = await preview(req, { factory });
  const cutoff = req.cutoff;
  req.cutoff = 0;
  assert.equal(batch.req.cutoff, cutoff);
  assert.equal(batch.trees.length, 1);
  assert.deepEqual(batch.descriptor, store.descriptor);
});
