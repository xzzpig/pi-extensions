import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import mutableFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { projectRecords } from "../src/project-records.ts";

const version = "a".repeat(64);
const review = {
  changeId: "change-a",
  revisionHash: version,
  verdict: "OKAY",
  source: {
    requestId: "request",
    ownerRunId: "review:owner",
    nodeId: "node",
    runId: "native-run",
  },
} as const;
const binding = {
  goalId: "native-goal-1",
  changeId: "change-a",
  mode: "direct",
  revisionHash: version,
} as const;
let root: string;
function project(name: string) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  return fs.realpathSync(dir);
}
function recordPath(projectDir: string, kind: string) {
  const dir = path.join(projectDir, ".pi", "opsx", kind);
  const entries = fs.readdirSync(dir);
  expect(entries).toHaveLength(1);
  return path.join(dir, entries[0]!);
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "opsx-project-records-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true });
});

test("only exact project, change, version and goal keys can be read without a session file", () => {
  const a = project("a"),
    b = project("b");
  const writer = projectRecords(a);
  expect(writer.readReview(review.changeId, version)).toBeUndefined();
  expect(writer.readBinding(binding.goalId)).toBeUndefined();
  expect(fs.readdirSync(a)).toEqual([]);
  writer.writeReview(review);
  writer.bindGoal(binding);
  const reopened = projectRecords(a);
  expect(reopened.readReview(review.changeId, version)).toEqual(review);
  expect(reopened.readBinding(binding.goalId)).toEqual(binding);
  expect(reopened.readReview("change-b", version)).toBeUndefined();
  expect(reopened.readReview(review.changeId, "b".repeat(64))).toBeUndefined();
  expect(reopened.readBinding("other-goal")).toBeUndefined();
  expect(
    projectRecords(b).readReview(review.changeId, version),
  ).toBeUndefined();
  expect(projectRecords(b).readBinding(binding.goalId)).toBeUndefined();
  expect(fs.readdirSync(a)).toEqual([".pi"]);
  expect(fs.readdirSync(path.join(a, ".pi"))).toEqual(["opsx"]);
});

test("an independent review for the same revision replaces the decision, without replacing other versions", () => {
  const a = projectRecords(project("a"));
  const other = { ...review, revisionHash: "b".repeat(64) };
  a.writeReview(review);
  a.writeReview(other);
  a.writeReview({
    ...review,
    verdict: "ITERATE",
    source: { ...review.source, runId: "new-run" },
  });
  expect(a.readReview(review.changeId, version)).toMatchObject({
    verdict: "ITERATE",
    source: { runId: "new-run" },
  });
  expect(a.readReview(other.changeId, other.revisionHash)).toEqual(other);
});

test("a target may not be rebound after restarting the reader", () => {
  const a = project("a");
  projectRecords(a).bindGoal(binding);
  projectRecords(a).bindGoal(binding);
  expect(() =>
    projectRecords(a).bindGoal({ ...binding, mode: "agent" }),
  ).toThrow(/already has an OpenSpec binding/);
  expect(() =>
    projectRecords(a).bindGoal({ ...binding, changeId: "another-change" }),
  ).toThrow(/already has an OpenSpec binding/);
  expect(projectRecords(a).readBinding(binding.goalId)).toEqual(binding);
});

test("scopes handoff lookup before reading bindings, but rejects corruption in the requested change", () => {
  const cwd = project("scope");
  const records = projectRecords(cwd);
  const other = {
    ...binding,
    goalId: "other-goal",
    changeId: "change-a-extra",
  };
  records.bindGoal(other);
  const otherPath = recordPath(cwd, "bindings");
  const original = fs.readFileSync(otherPath, "utf8");
  records.bindGoal(binding);
  const pending = records.beginReplan(binding, "session-one");
  fs.writeFileSync(otherPath, "{");
  expect(records.findPendingReplan(binding.changeId)).toEqual(pending);
  expect(records.findPendingReplan("unrelated")).toBeUndefined();
  expect(() => records.findPendingReplan(other.changeId)).toThrow(
    /Cannot read OpenSpec bindings/,
  );
  expect(() => records.readBinding(other.goalId)).toThrow(
    /Cannot read OpenSpec bindings/,
  );
  const row = JSON.parse(original);
  fs.writeFileSync(
    otherPath,
    JSON.stringify({
      ...row,
      data: { ...row.data, changeId: binding.changeId },
    }),
  );
  expect(() => records.bindingsForChange(other.changeId)).toThrow(
    /requested goal or change/,
  );
  expect(records.bindingsForChange(binding.changeId)).toEqual([pending]);
});

test("does not consume legacy goal-only binding files", () => {
  const cwd = project("legacy");
  const records = projectRecords(cwd);
  records.bindGoal(binding);
  const old = recordPath(cwd, "bindings");
  const hash = createHash("sha256").update(binding.goalId).digest("hex");
  fs.renameSync(old, path.join(path.dirname(old), `${hash}.json`));
  expect(records.findPendingReplan(binding.changeId)).toBeUndefined();
  expect(() => records.readBinding(binding.goalId)).toThrow(
    /unsupported legacy/,
  );
});

test("rejects traversal and linked ancestors or targets before writing outside the record directory", () => {
  const a = project("a"),
    outside = project("outside");
  const records = projectRecords(a);
  expect(() =>
    records.writeReview({ ...review, changeId: "../../outside" }),
  ).toThrow();
  expect(() =>
    records.bindGoal({ ...binding, goalId: "../outside" }),
  ).toThrow();
  expect(fs.readdirSync(a)).toEqual([]);
  fs.symlinkSync(outside, path.join(a, ".pi"));
  expect(() => records.writeReview(review)).toThrow(/must not be a link/);
  expect(() => records.readBinding(binding.goalId)).toThrow(
    /must not be a link/,
  );
  expect(fs.readdirSync(outside)).toEqual([]);
  fs.unlinkSync(path.join(a, ".pi"));
  records.writeReview(review);
  const target = recordPath(a, "reviews");
  const original = path.join(outside, "original.json");
  fs.renameSync(target, original);
  fs.symlinkSync(original, target);
  expect(() => records.writeReview(review)).toThrow(/non-link/);
  expect(() => records.readReview(review.changeId, version)).toThrow(
    /non-link/,
  );
  fs.unlinkSync(target);
  fs.linkSync(original, target);
  expect(() => records.writeReview(review)).toThrow(/non-link/);
  expect(() => records.readReview(review.changeId, version)).toThrow(
    /non-link/,
  );
});

test("rejects copied records from another project and wrong or unknown identities", () => {
  const a = project("a"),
    b = project("b");
  const records = projectRecords(a);
  records.bindGoal(binding);
  fs.cpSync(path.join(a, ".pi"), path.join(b, ".pi"), { recursive: true });
  expect(() => projectRecords(b).readBinding(binding.goalId)).toThrow(
    /foreign/,
  );
  const target = recordPath(a, "bindings");
  const row = JSON.parse(fs.readFileSync(target, "utf8"));
  fs.writeFileSync(
    target,
    JSON.stringify({ ...row, data: { ...row.data, goalId: "other-goal" } }),
  );
  expect(() => records.readBinding(binding.goalId)).toThrow(/requested goal/);
  fs.writeFileSync(target, JSON.stringify({ ...row, version: 2 }));
  expect(() => records.readBinding(binding.goalId)).toThrow(/Unsupported/);
});

test("a failed publication leaves the old whole decision and no temporary record", () => {
  const a = project("a"),
    records = projectRecords(a);
  records.writeReview(review);
  const failure = vi.spyOn(mutableFs, "renameSync").mockImplementation(() => {
    throw new Error("fixture write failure");
  });
  syncBuiltinESMExports();
  expect(() => records.writeReview({ ...review, verdict: "REJECT" })).toThrow(
    /fixture write failure/,
  );
  failure.mockRestore();
  syncBuiltinESMExports();
  expect(records.readReview(review.changeId, version)).toEqual(review);
  expect(recordPath(a, "reviews")).toMatch(/\.json$/);
});

test("a concurrent binding published at the final link cannot be overwritten", () => {
  const a = project("a"),
    records = projectRecords(a);
  const link = fs.linkSync;
  const collision = vi
    .spyOn(mutableFs, "linkSync")
    .mockImplementationOnce((source, target) => {
      fs.writeFileSync(
        target,
        JSON.stringify({
          version: 1,
          projectRoot: a,
          kind: "bindings",
          data: { ...binding, mode: "agent" },
        }) + "\n",
        { flag: "wx" },
      );
      link(source, target);
    });
  syncBuiltinESMExports();
  expect(() => records.bindGoal(binding)).toThrow(/EEXIST/);
  expect(collision).toHaveBeenCalledTimes(1);
  expect(records.readBinding(binding.goalId)).toEqual({
    ...binding,
    mode: "agent",
  });
  expect(recordPath(a, "bindings")).toMatch(/\.json$/);
});

test("a durable replan preserves the original binding and rejects stale replacement", () => {
  const cwd = project("replan");
  const records = projectRecords(cwd);
  records.bindGoal(binding);
  const paused = records.beginReplan(binding, "session-one");
  expect(paused).toMatchObject({
    ...binding,
    replan: { sessionId: "session-one", id: expect.any(String) },
  });
  expect(projectRecords(cwd).readBinding(binding.goalId)).toEqual(paused);
  expect(() => records.beginReplan(binding, "session-two")).toThrow(
    "already changed",
  );
  expect(() => records.bindGoal(binding)).toThrow(
    "already has an OpenSpec binding",
  );
});

test("a successor stays held across reopen and a failed ready write", () => {
  const cwd = project("successor-fault");
  const records = projectRecords(cwd);
  records.bindGoal(binding);
  const paused = records.beginReplan(binding, "session-one");
  const version = "b".repeat(64);
  const { original, next } = records.bindSuccessor(
    paused,
    "native-goal-2",
    version,
  );
  const reopened = projectRecords(cwd);
  expect(reopened.findPendingReplan(binding.changeId)).toEqual(original);
  expect(reopened.bindSuccessor(original, next.goalId, version)).toEqual({
    original,
    next,
  });
  expect(() =>
    reopened.bindSuccessor(original, "native-goal-3", version),
  ).toThrow();
  expect(reopened.readBinding(next.goalId)).toEqual(next);
  expect(next.successor?.ready).toBe(false);
  expect(() =>
    reopened.confirmSuccessor({
      ...next,
      successor: { ...next.successor!, handoffId: "foreign-handoff" },
    }),
  ).toThrow("handoff binding changed");
  const fail = vi.spyOn(mutableFs, "renameSync").mockImplementation(() => {
    throw new Error("injected ready publication failure");
  });
  syncBuiltinESMExports();
  try {
    expect(() => reopened.confirmSuccessor(next)).toThrow(
      "injected ready publication failure",
    );
  } finally {
    fail.mockRestore();
    syncBuiltinESMExports();
  }
  expect(reopened.findPendingReplan(binding.changeId)).toEqual(original);
  expect(reopened.readBinding(next.goalId)).toEqual(next);
  // Kill the publisher after rename, before directory fsync. No catch or
  // finally in that process can repair the visible bytes on our behalf.
  function killPublisher(at: "ready-sync" | "source-sync" | "source-rename") {
    const child = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { projectRecords } from ${JSON.stringify(new URL("../src/project-records.ts", import.meta.url).href)};
      const sync = fs.fsyncSync;
      const rename = fs.renameSync;
      const at = process.argv[3];
      let directories = 0;
      let replacements = 0;
      fs.renameSync = (from, to) => {
        rename(from, to);
        if (++replacements === 2 && at === "source-rename") process.kill(process.pid, "SIGKILL");
      };
      fs.fsyncSync = (fd) => {
        if (fs.fstatSync(fd).isDirectory() && ++directories === (at === "ready-sync" ? 1 : 2) && at !== "source-rename")
          process.kill(process.pid, "SIGKILL");
        return sync(fd);
      };
      syncBuiltinESMExports();
      projectRecords(process.argv[1]).confirmSuccessor(JSON.parse(process.argv[2]));
    `,
        cwd,
        JSON.stringify(next),
        at,
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(child.signal, child.stderr).toBe("SIGKILL");
  }
  killPublisher("ready-sync");
  const dir = path.join(cwd, ".pi", "opsx", "bindings");
  const raw = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map(
      (name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")).data,
    )
    .find((record) => record.goalId === next.goalId);
  expect(raw.successor.ready).toBe(true);
  const retried = projectRecords(cwd);
  expect(retried.findPendingReplan(binding.changeId)).toEqual(original);
  expect(retried.readBinding(next.goalId)).toEqual(next);
  expect(retried.bindSuccessor(original, next.goalId, version)).toEqual({
    original,
    next,
  });
  killPublisher("source-sync");
  expect(retried.findPendingReplan(binding.changeId)).toEqual(original);
  expect(retried.readBinding(next.goalId)).toEqual(next);
  // An old boolean acknowledgement does not prove this commit boundary.
  const sourcePath = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => path.join(dir, name))
    .find(
      (file) =>
        JSON.parse(fs.readFileSync(file, "utf8")).data.goalId ===
        binding.goalId,
    )!;
  const source = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
  source.data.replan.confirmed = true;
  fs.writeFileSync(sourcePath, JSON.stringify(source));
  expect(retried.findPendingReplan(binding.changeId)).toEqual(original);
  expect(retried.readBinding(next.goalId)).toEqual(next);
  killPublisher("source-rename");
  expect(retried.readBinding(next.goalId)?.successor?.ready).toBe(true);
  expect(retried.findPendingReplan(binding.changeId)).toBeUndefined();
  expect(reopened.readBinding(binding.goalId)).toEqual({
    ...original,
    replan: { ...original.replan, confirmed: "published" },
  });
});

test("final source publication cannot report a later sync or pin-close error as a failed handoff", () => {
  const cwd = project("final-publication");
  const records = projectRecords(cwd);
  records.bindGoal(binding);
  const paused = records.beginReplan(binding, "session-one");
  const { next } = records.bindSuccessor(
    paused,
    "native-goal-2",
    "b".repeat(64),
  );
  const { renameSync, fsyncSync, closeSync } = mutableFs;
  let published = false;
  let lateSyncs = 0;
  let lateCloseErrors = 0;
  const rename = vi
    .spyOn(mutableFs, "renameSync")
    .mockImplementation((from, to) => {
      const candidate = JSON.parse(fs.readFileSync(from, "utf8"));
      renameSync(from, to);
      if (candidate.data.replan?.confirmed) published = true;
    });
  const sync = vi.spyOn(mutableFs, "fsyncSync").mockImplementation((fd) => {
    if (published) {
      lateSyncs++;
      throw new Error("Unexpected sync after commit");
    }
    fsyncSync(fd);
  });
  const close = vi.spyOn(mutableFs, "closeSync").mockImplementation((fd) => {
    closeSync(fd);
    if (published) {
      lateCloseErrors++;
      throw new Error("Injected pin-close failure after commit");
    }
  });
  syncBuiltinESMExports();
  try {
    expect(records.confirmSuccessor(next).successor?.ready).toBe(true);
  } finally {
    for (const fault of [rename, sync, close]) fault.mockRestore();
    syncBuiltinESMExports();
  }
  expect(published).toBe(true);
  expect(lateSyncs).toBe(0);
  expect(lateCloseErrors).toBeGreaterThan(0);
  expect(projectRecords(cwd).readBinding(next.goalId)?.successor?.ready).toBe(
    true,
  );
});
