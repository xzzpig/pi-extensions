import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { threadId as mainThreadId } from "node:worker_threads";
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { fixture } from "./batch-fixture.ts";
import { createLocalHost, preview } from "../../src/fork/batch-archive/plan.ts";
import { execute } from "../../src/fork/batch-archive/execute.ts";
import {
  BatchCancelledError,
  startBatchRunner,
  type BatchRunner,
} from "../../src/fork/batch-archive/runner.ts";
import type {
  BatchProgressEvent,
  HostSnapshotProvider,
} from "../../src/fork/batch-archive/protocol.ts";
import { subscribeMutations } from "../../src/fork/mutation-events.ts";
import { cwdDirName } from "../../src/paths.ts";
import {
  clearProcessBrowseSummaryCache,
  processBrowseSummaryCache,
} from "../../src/fork/storage/browse-summary-cache.ts";
import {
  REMOTE_SUMMARY_VERSION,
  remoteSessionLayout,
  type RemoteSummary,
} from "../../src/fork/storage/remote.ts";
import type { MutationResult } from "../../src/fork/mutation-log.ts";

function requestFor(req: { cwd: string; all: boolean; cutoff: number }) {
  return { cwd: req.cwd, all: req.all, cutoff: req.cutoff };
}

test("real worker previews and executes a local batch using workerData agent dir", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  const b = add("b");
  const progress: BatchProgressEvent[] = [];
  const runner = startBatchRunner({
    request: requestFor(req),
    host: createLocalHost(req),
    progress: (event) => progress.push(event),
  });
  t.after(() => runner.close());
  assert.ok(runner.threadId > 0);
  assert.notEqual(runner.threadId, mainThreadId);
  const summary = await runner.preview();
  assert.equal(summary.treeCount, 2);
  assert.equal(summary.sessionCount, 2);
  assert.deepEqual(
    summary.trees.map((tree) => tree.root),
    [a, b],
  );
  assert.equal(summary.location?.kind, "local");
  assert.deepEqual(structuredClone(summary.descriptor), summary.descriptor);
  assert.equal(summary.descriptor.capabilities.batchPreview, "verified");
  assert.deepEqual(summary.skipped, []);
  const result = await runner.execute();
  assert.equal(result.completed, 2, result.error);
  assert.equal(result.skipped, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.remaining, 0);
  assert.deepEqual(result.reasons, []);
  await runner.closed;
  assert.ok(!existsSync(a) && !existsSync(b));
  assert.ok(existsSync(a.replace("/sessions/", "/sessions-archive/")));
  assert.ok(existsSync(b.replace("/sessions/", "/sessions-archive/")));
  assert.ok(
    progress.some(
      (event) =>
        event.phase === "preview" &&
        event.action === "scan" &&
        event.unit === "directory",
    ),
  );
  assert.ok(
    progress.some(
      (event) => event.phase === "execute" && event.action === "local-archive",
    ),
  );
});

test("real worker keeps stderr clean of ExperimentalWarning and completes the batch", async (t) => {
  const { add } = fixture(t);
  const a = add("a");
  const runnerUrl = pathToFileURL(
    join(import.meta.dirname, "../../src/fork/batch-archive/runner.ts"),
  ).href;
  const planUrl = pathToFileURL(
    join(import.meta.dirname, "../../src/fork/batch-archive/plan.ts"),
  ).href;
  const script = `
    const { startBatchRunner } = await import(${JSON.stringify(runnerUrl)});
    const { createLocalHost } = await import(${JSON.stringify(planUrl)});
    const req = { cwd: "/example", all: false, cutoff: Date.parse("2025-01-01Z"), current: () => undefined };
    const runner = startBatchRunner({ request: { cwd: req.cwd, all: req.all, cutoff: req.cutoff }, host: createLocalHost(req) });
    const summary = await runner.preview();
    const result = await runner.execute();
    await runner.closed;
    console.log(JSON.stringify({ trees: summary.treeCount, completed: result.completed, error: result.error }));
  `;
  const child = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    { cwd: process.cwd(), encoding: "utf8", env: { ...process.env } },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, "");
  assert.deepEqual(JSON.parse(child.stdout.trim()), {
    trees: 1,
    completed: 1,
    error: "",
  });
  assert.ok(!existsSync(a));
  assert.ok(existsSync(a.replace("/sessions/", "/sessions-archive/")));
});

test("local beforeWrite current switch to nested session skips the whole tree", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  const folder = a.slice(0, -6);
  mkdirSync(folder);
  const nested = join(folder, "nested.jsonl");
  copyFileSync(a, nested);
  const base = createLocalHost(req);
  let current: string | undefined;
  let flipped = false;
  const checkpoints: string[] = [];
  const host: HostSnapshotProvider = {
    snapshot(checkpoint) {
      if (checkpoint) checkpoints.push(checkpoint);
      if (checkpoint === "beforeWrite" && !flipped) {
        flipped = true;
        current = nested;
      }
      return { ...base.snapshot(checkpoint), current };
    },
  };
  const mutations: MutationResult[] = [];
  const unsubscribe = subscribeMutations((result) => mutations.push(result));
  t.after(unsubscribe);
  const runner = startBatchRunner({
    request: requestFor(req),
    host,
  });
  t.after(() => runner.close());
  const summary = await runner.preview();
  assert.equal(summary.treeCount, 1);
  assert.equal(summary.sessionCount, 1);
  const result = await runner.execute();
  assert.equal(flipped, true);
  assert.ok(checkpoints.includes("beforeWrite"));
  assert.equal(result.skipped, 1, result.error);
  assert.equal(result.completed, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.remaining, 0);
  assert.deepEqual(result.reasons, ["protected"]);
  assert.ok(mutations.every((mutation) => !mutation.performed));
  assert.ok(existsSync(a) && existsSync(nested));
  assert.ok(!existsSync(a.replace("/sessions/", "/sessions-archive/")));
  await runner.closed;
});

test("worker rejects approved target when its startup archive config differs", async (t) => {
  const { add, req, dir } = fixture(t);
  const a = add("a");
  const b = add("b");
  const workerArchive = join(dir, "archive-a");
  const hostArchive = join(dir, "archive-b");
  process.env.PI_SESSIONS_ARCHIVE_DIR = workerArchive;
  const runner = startBatchRunner({
    request: requestFor(req),
    host: createLocalHost(req),
  });
  t.after(() => runner.close());
  // The worker copied archive-a into its environment at startup; the host
  // now resolves archive-b for preview and confirmation.
  process.env.PI_SESSIONS_ARCHIVE_DIR = hostArchive;
  const summary = await runner.preview();
  assert.equal(summary.treeCount, 2);
  assert.equal(summary.location?.kind, "local");
  assert.equal(
    summary.target,
    createLocalHost(req).snapshot("preview").resolvedPath,
  );
  const result = await runner.execute();
  assert.equal(result.completed, 0);
  assert.equal(result.skipped, 0);
  assert.equal(result.failed, 1, result.error);
  assert.equal(result.remaining, 1);
  assert.match(result.error, /Archive target changed/);
  assert.ok(existsSync(a) && existsSync(b));
  assert.ok(!existsSync(workerArchive));
  assert.ok(!existsSync(hostArchive));
  await runner.closed;
});

test("target drift before permit leaves all trees remaining", async (t) => {
  const { add, req, dir } = fixture(t);
  const a = add("a");
  const b = add("b");
  const runner = startBatchRunner({
    request: requestFor(req),
    host: createLocalHost(req),
  });
  t.after(() => runner.close());
  const summary = await runner.preview();
  assert.equal(summary.treeCount, 2);
  process.env.PI_SESSIONS_ARCHIVE_DIR = join(dir, "other");
  const result = await runner.execute();
  assert.equal(result.completed, 0);
  assert.equal(result.skipped, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.remaining, 2);
  assert.match(result.error, /Archive target changed/);
  assert.ok(existsSync(a) && existsSync(b));
  assert.ok(!existsSync(join(dir, "other")));
  await runner.closed;
});

test("target drift after permit fails the started tree and leaves later trees remaining", async (t) => {
  const { add, req, dir } = fixture(t);
  const a = add("a");
  const b = add("b");
  const base = createLocalHost(req);
  let flipped = false;
  let targetChecks = 0;
  const host: HostSnapshotProvider = {
    snapshot(checkpoint) {
      if (checkpoint === "target") targetChecks++;
      if (checkpoint === "verify" && !flipped) {
        flipped = true;
        process.env.PI_SESSIONS_ARCHIVE_DIR = join(dir, "other");
        return base.snapshot(checkpoint);
      }
      return base.snapshot(checkpoint);
    },
  };
  const runner = startBatchRunner({
    request: requestFor(req),
    host,
  });
  t.after(() => runner.close());
  await runner.preview();
  const result = await runner.execute();
  assert.equal(flipped, true);
  assert.ok(targetChecks >= 2);
  assert.equal(result.completed, 0);
  assert.equal(result.skipped, 0);
  assert.equal(result.failed, 1);
  assert.equal(result.remaining, 1);
  assert.match(result.error, /Archive target changed/);
  assert.ok(existsSync(a) && existsSync(b));
  assert.ok(!existsSync(join(dir, "other")));
  await runner.closed;
});

test("worker progress events and mutation results are forwarded exactly once per tree", async (t) => {
  const { add, req } = fixture(t);
  add("a");
  add("b");
  const progress: BatchProgressEvent[] = [];
  const mutations: MutationResult[] = [];
  const unsubscribe = subscribeMutations((result) => mutations.push(result));
  t.after(unsubscribe);
  const runner = startBatchRunner({
    request: requestFor(req),
    host: createLocalHost(req),
    progress: (event) => progress.push(event),
  });
  t.after(() => runner.close());
  await runner.preview();
  const result = await runner.execute();
  assert.equal(result.completed, 2, result.error);
  assert.equal(
    progress.filter(
      (event) =>
        event.phase === "preview" &&
        event.action === "scan" &&
        event.unit === "directory",
    ).length,
    2,
  );
  assert.equal(
    progress.filter(
      (event) =>
        event.phase === "preview" &&
        event.action === "scan" &&
        event.unit === "file",
    ).length,
    3,
  );
  assert.deepEqual(
    progress
      .filter((event) => event.phase === "preview" && event.action === "verify")
      .map((event) => [event.completed, event.total]),
    [
      [0, 2],
      [1, 2],
      [2, 2],
    ],
  );
  assert.equal(
    progress.filter(
      (event) => event.phase === "execute" && event.action === "local-archive",
    ).length,
    4,
  );
  for (const treeIndex of [1, 2]) {
    const beforeComplete = progress
      .filter(
        (event) =>
          event.phase === "execute" &&
          event.treeIndex === treeIndex &&
          event.action !== "tree-complete",
      )
      .at(-1);
    assert.equal(beforeComplete?.action, "local-archive");
  }
  const completions = progress.filter(
    (event) => event.phase === "execute" && event.action === "tree-complete",
  );
  assert.equal(completions.length, 2);
  assert.deepEqual(
    completions.map((event) => [event.treeIndex, event.completed, event.total]),
    [
      [1, 1, 2],
      [2, 2, 2],
    ],
  );
  assert.equal(mutations.length, 2);
  assert.equal(mutations.filter((mutation) => mutation.performed).length, 2);
  const counts = new Map<string, number>();
  for (const mutation of mutations)
    counts.set(
      mutation.operationId,
      (counts.get(mutation.operationId) ?? 0) + 1,
    );
  assert.ok([...counts.values()].every((count) => count === 1));
  await runner.closed;
});

test("worker failure reports counts and exits without hanging", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  const b = add("b");
  const base = createLocalHost(req);
  const host: HostSnapshotProvider = {
    snapshot(checkpoint) {
      if (checkpoint === "verify") throw new Error("host snapshot unavailable");
      return base.snapshot(checkpoint);
    },
  };
  const runner = startBatchRunner({
    request: requestFor(req),
    host,
  });
  t.after(() => runner.close());
  const summary = await runner.preview();
  assert.equal(summary.treeCount, 2);
  const result = await runner.execute();
  assert.equal(result.completed, 0);
  assert.equal(result.skipped, 0);
  assert.equal(result.failed, 1);
  assert.equal(result.remaining, 1);
  assert.match(result.error, /host snapshot unavailable/);
  assert.ok(existsSync(a) && existsSync(b));
  await runner.closed;
});

test("preview cancellation closes the read-only worker", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  const runner = startBatchRunner({
    request: requestFor(req),
    host: createLocalHost(req),
  });
  t.after(() => runner.close());
  const preview = runner.preview();
  runner.stop();
  await assert.rejects(preview, BatchCancelledError);
  await runner.closed;
  assert.ok(existsSync(a));
});

test("execution stop lets the started tree finish and leaves later trees remaining", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  const b = add("b");
  const base = createLocalHost(req);
  let runner!: BatchRunner;
  let stopped = false;
  const host: HostSnapshotProvider = {
    snapshot(checkpoint) {
      if (checkpoint === "beforeWrite" && !stopped) {
        stopped = true;
        runner.stop();
      }
      return base.snapshot(checkpoint);
    },
  };
  runner = startBatchRunner({
    request: requestFor(req),
    host,
  });
  t.after(() => runner.close());
  const summary = await runner.preview();
  assert.equal(summary.treeCount, 2);
  const result = await runner.execute();
  assert.equal(stopped, true);
  assert.equal(result.completed, 1, result.error);
  assert.equal(result.skipped, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.remaining, 1);
  assert.equal(result.error, "");
  assert.ok(!existsSync(a) && existsSync(b));
  await runner.closed;
});

test("runner close while awaiting authorization exits without writes", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  const b = add("b");
  const runner = startBatchRunner({
    request: requestFor(req),
    host: createLocalHost(req),
  });
  t.after(() => runner.close());
  const summary = await runner.preview();
  assert.equal(summary.treeCount, 2);
  await runner.close();
  await runner.closed;
  assert.ok(existsSync(a) && existsSync(b));
});

test("execute releases batch partitions after refusal, stop, and host failure", async (t) => {
  const { add, req } = fixture(t);
  const a = add("a");
  const b = add("b");
  const c = add("c");

  const refused = await preview(req);
  assert.ok(refused.index.entries.size > 0);
  assert.ok(refused.index.relation.partitions.size > 0);
  const refusal = await execute(refused, {
    permits: {
      acquire: async () => ({ allowed: false, reason: "stopped" }),
    },
  });
  assert.equal(refusal.completed, 0);
  assert.equal(refusal.remaining, 3);
  assert.equal(refused.index.entries.size, 0);
  assert.equal(refused.index.relation.partitions.size, 0);
  assert.ok(existsSync(a) && existsSync(b) && existsSync(c));

  const stopped = await preview(req);
  let permitsSeen = 0;
  const stopResult = await execute(stopped, {
    permits: {
      acquire: async () => {
        permitsSeen++;
        return permitsSeen === 1
          ? { allowed: true }
          : { allowed: false, reason: "stopped" };
      },
    },
  });
  assert.equal(stopResult.completed, 1, stopResult.error);
  assert.equal(stopResult.remaining, 2);
  assert.equal(stopped.index.entries.size, 0);
  assert.equal(stopped.index.relation.partitions.size, 0);
  assert.ok(existsSync(b) && existsSync(c));

  const failed = await preview(req);
  const base = createLocalHost(req);
  const failure = await execute(failed, {
    host: {
      snapshot(checkpoint) {
        if (checkpoint === "verify") throw new Error("verify unavailable");
        return base.snapshot(checkpoint);
      },
    },
  });
  assert.equal(failure.failed, 1);
  assert.equal(failure.remaining, 1);
  assert.equal(failed.index.entries.size, 0);
  assert.equal(failed.index.relation.partitions.size, 0);
  assert.ok(existsSync(b) && existsSync(c));
});

function seedWorkerBrowseCache(
  location = {
    kind: "rclone" as const,
    remote: "nas",
    directory: "worker-cache",
    target: "nas:worker-cache",
  },
  layout = remoteSessionLayout(location, {
    slug: "--example--",
    filename: "cached.jsonl",
  }),
): void {
  clearProcessBrowseSummaryCache();
  const summary: RemoteSummary = {
    version: REMOTE_SUMMARY_VERSION,
    id: "cached-id",
    idPresent: true,
    idNegativeZero: false,
    name: null,
    cwd: "/example",
    parentSessionPath: null,
    parentPresent: false,
    firstEntryId: null,
    firstMessage: "cached",
    created: "2020-01-01T00:00:00.000Z",
    modified: "2020-01-01T00:00:00.000Z",
    archivedAt: "2020-01-01T00:00:00.000Z",
    messageCount: 1,
    jsonl: { path: layout.jsonlRelative, size: 100 },
    companions: [],
  };
  assert.equal(
    processBrowseSummaryCache.store(location, layout, summary, {
      size: 100,
      modTime: "2020-01-01T00:00:00.000Z",
    }),
    true,
  );
}

function withFakeWorkerRemote(dir: string): void {
  const cli = join(dir, "rclone");
  copyFileSync(join(import.meta.dirname, "fixtures/fake-rclone.mjs"), cli);
  chmodSync(cli, 0o755);
  process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
  process.env.PI_SESSIONS_ARCHIVE_DIR = "rclone://nas/worker-cache";
  process.env.FAKE_RCLONE_LOG = join(dir, "log");
  process.env.FAKE_RCLONE_ROOT = join(dir, "remote");
  mkdirSync(process.env.FAKE_RCLONE_ROOT, { recursive: true });
  for (const key of Object.keys(process.env))
    if (/^FAKE_RCLONE_(FAIL|HOOK|SLEEP|DELETE_THEN_FAIL)/.test(key))
      delete process.env[key];
}

test("real worker remote batch invalidates main-thread browse summaries", async (t) => {
  const { add, req, dir } = fixture(t);
  const live = add("a");
  withFakeWorkerRemote(dir);
  const location = {
    kind: "rclone" as const,
    remote: "nas",
    directory: "worker-cache",
    target: "nas:worker-cache",
  };
  const layout = remoteSessionLayout(location, {
    slug: cwdDirName(req.cwd),
    filename: basename(live),
  });
  seedWorkerBrowseCache(location, layout);
  assert.equal(processBrowseSummaryCache.size, 1);
  const runner = startBatchRunner({
    request: requestFor(req),
    host: createLocalHost(req),
  });
  t.after(() => runner.close());
  const previewed = await runner.preview();
  assert.equal(previewed.treeCount, 1);
  const result = await runner.execute();
  assert.equal(result.completed, 1, result.error);
  assert.equal(processBrowseSummaryCache.size, 0);
  await runner.closed;
});

test("worker exit while executing clears main-thread browse summaries", async (t) => {
  const { add, req } = fixture(t);
  add("a");
  add("b");
  seedWorkerBrowseCache();
  assert.equal(processBrowseSummaryCache.size, 1);
  const base = createLocalHost(req);
  let runner!: BatchRunner;
  let terminated = false;
  const host: HostSnapshotProvider = {
    snapshot(checkpoint) {
      if (checkpoint === "verify" && !terminated) {
        terminated = true;
        void (
          runner as unknown as { worker: { terminate(): Promise<number> } }
        ).worker.terminate();
      }
      return base.snapshot(checkpoint);
    },
  };
  runner = startBatchRunner({
    request: requestFor(req),
    host,
  });
  t.after(() => runner.close());
  const previewed = await runner.preview();
  assert.equal(previewed.treeCount, 2);
  const result = await runner.execute();
  assert.equal(terminated, true);
  assert.ok(result.failed >= 1, JSON.stringify(result));
  assert.match(result.error, /exited|terminated|Worker/i);
  assert.equal(processBrowseSummaryCache.size, 0);
  await runner.closed;
});
