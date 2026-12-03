import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import {
  captureChangeBaseline,
  changeBaselinePath,
  deleteChangeBaseline,
  readChangeBaseline,
  writeChangeBaselineIfAbsent,
} from "../extensions/goal-change-baseline.ts";
import { computeChangeDelta } from "../extensions/goal-change-delta.ts";
import { executeRollback, planRollback, writeRollbackBackup } from "../extensions/goal-change-rollback.ts";
import { prepareSuccessorBaseline } from "../extensions/goal-successor-baseline.ts";
import { gitAvailable, initRepo, makeGitFixture } from "./git-fixture.ts";

const skip = !gitAvailable;

test("successor inherits the original native execution window after source sidecar removal", { skip }, async () => {
  const fixture = makeGitFixture();
  try {
    const ctx = { cwd: fixture.dir };
    fixture.write("prior.txt", "committed\n");
    fixture.write("work.txt", "committed\n");
    fixture.git(["add", "prior.txt", "work.txt"]);
    fixture.git(["commit", "-m", "baseline fixture"]);
    fixture.write("prior.txt", "edited before the goal\n");
    fixture.write("prior-untracked.txt", "created before the goal\n");
    const captured = await captureChangeBaseline(ctx, "old", { depth: 0, reason: "fixture" });
    assert.ok(captured);
    assert.ok(captured.repos[0]?.stash);
    // A native capture may cap its status list; retain the flag instead of
    // inventing a stricter admission policy for handoff.
    const source = {...captured, repos: captured.repos.map((repo) => ({...repo, statusComplete: false}))};
    assert.equal(writeChangeBaselineIfAbsent(ctx, source), true);
    fixture.write("work.txt", "first goal's work\n");

    const baseline = await prepareSuccessorBaseline(ctx, "old");
    baseline.install("new");
    baseline.install("new");
    assert.deepEqual(readChangeBaseline(ctx, "old"), source);
    assert.equal(deleteChangeBaseline(ctx, "old"), true);
    fixture.write("followup.txt", "successor's work\n");

    const inherited = readChangeBaseline(ctx, "new");
    assert.deepEqual(inherited, { ...source, goalId: "new" });
    assert.equal(inherited?.repos[0]?.statusComplete, false);
    assert.ok(inherited);
    const delta = await computeChangeDelta(inherited);
    assert.deepEqual(delta.repos.flatMap((repo) => repo.entries.map(({ path }) => path)).sort(), ["followup.txt", "work.txt"]);
    const rollback = planRollback(delta);
    const head = fixture.git(["rev-parse", "HEAD"]);
    const index = fixture.git(["ls-files", "--stage"]);
    assert.equal((await writeRollbackBackup(ctx, rollback)).ok, true);
    const restored = await executeRollback(rollback);
    assert.deepEqual(restored.flatMap((repo) => repo.failures), []);
    assert.equal(fixture.read("work.txt"), "committed\n");
    assert.equal(fs.existsSync(`${fixture.dir}/followup.txt`), false);
    assert.equal(fixture.read("prior.txt"), "edited before the goal\n");
    assert.equal(fixture.read("prior-untracked.txt"), "created before the goal\n");
    assert.equal(fixture.git(["rev-parse", "HEAD"]), head);
    assert.equal(fixture.git(["ls-files", "--stage"]), index);
  } finally {
    fixture.remove();
  }
});

test("successor retries after the publisher exits between linking and unlinking the temporary baseline", { skip }, async () => {
  const fixture = makeGitFixture();
  try {
    const ctx = { cwd: fixture.dir };
    const source = await captureChangeBaseline(ctx, "old", { depth: 0, reason: "fixture" });
    assert.ok(source);
    assert.equal(writeChangeBaselineIfAbsent(ctx, source), true);
    const destination = changeBaselinePath(ctx, "new");
    const child = spawnSync(process.execPath, [
      "--experimental-strip-types", "--input-type=module", "-e", `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        import { prepareSuccessorBaseline } from ${JSON.stringify(new URL("../extensions/goal-successor-baseline.ts", import.meta.url).href)};
        const link = fs.linkSync;
        fs.linkSync = (from, to) => {
          link(from, to);
          if (to === process.argv[2]) process.kill(process.pid, "SIGKILL");
        };
        syncBuiltinESMExports();
        (await prepareSuccessorBaseline({ cwd: process.argv[1] }, "old")).install("new");
      `, fixture.dir, destination,
    ], { encoding: "utf8", timeout: 15_000 });
    assert.equal(child.signal, "SIGKILL", child.stderr);
    const afterCrash = fs.lstatSync(destination);
    assert.equal(afterCrash.nlink, 2);
    const originalBytes = fs.readFileSync(destination);
    const prefix = `${path.basename(destination)}.`;
    const names = () => fs.readdirSync(path.dirname(destination)).filter((name) => name.startsWith(prefix));
    assert.equal(names().length, 1);

    const retry = await prepareSuccessorBaseline(ctx, "old");
    retry.install("new");
    assert.equal(fs.lstatSync(destination).ino, afterCrash.ino);
    assert.deepEqual(fs.readFileSync(destination), originalBytes);
    assert.equal(fs.lstatSync(destination).nlink, 1);
    assert.deepEqual(names(), []);
    assert.deepEqual(readChangeBaseline(ctx, "new"), { ...source, goalId: "new" });

    // A different hard link is not our interrupted temporary publication.
    const unrelated = path.join(path.dirname(destination), "not-a-publication-temp");
    fs.linkSync(destination, unrelated);
    assert.throws(() => retry.install("new"), /publication could not be confirmed/);
    assert.deepEqual(fs.readFileSync(unrelated), originalBytes);
  } finally {
    fixture.remove();
  }
});

test("successor inherits sibling repositories already covered by the native ancestor window", { skip }, async () => {
  const fixture = makeGitFixture();
  try {
    const primary = fixture.mkdir("a");
    const sibling = fixture.mkdir("b");
    initRepo(fixture, primary);
    initRepo(fixture, sibling);
    const ctx = { cwd: primary };
    const source = await captureChangeBaseline(ctx, "old", { depth: 2, reason: "fixture" });
    assert.ok(source);
    assert.deepEqual(source.repos.map(({ root, kind }) => [root, kind]), [
      [primary, "primary"], [fixture.dir, "ancestor"], [sibling, "nested"],
    ]);
    assert.equal(writeChangeBaselineIfAbsent(ctx, source), true);
    fixture.write("b/.gitkeep", "first execution segment\n");
    (await prepareSuccessorBaseline(ctx, "old")).install("new");
    assert.equal(deleteChangeBaseline(ctx, "old"), true);
    fixture.write("a/.gitkeep", "second execution segment\n");
    const inherited = readChangeBaseline(ctx, "new");
    assert.deepEqual(inherited, { ...source, goalId: "new" });
    assert.ok(inherited);
    const delta = await computeChangeDelta(inherited);
    for (const root of [primary, sibling]) {
      assert.ok(delta.repos.find((repo) => repo.root === root)?.entries.some(({ path }) => path === ".gitkeep"));
    }
  } finally {
    fixture.remove();
  }
});

test("successor inherits the native window with more than 64 repositories", { skip }, async () => {
  const fixture = makeGitFixture();
  try {
    for (let index = 0; index < 64; index++) {
      const root = fixture.mkdir(`repo-${index}`);
      fixture.git(["init", "-q"], root);
    }
    const ctx = { cwd: fixture.dir };
    const captured = await captureChangeBaseline(ctx, "old", { depth: 1, reason: "fixture" });
    assert.ok(captured);
    assert.equal(captured.repos.length, 65);
    assert.equal(writeChangeBaselineIfAbsent(ctx, captured), true);
    assert.deepEqual(readChangeBaseline(ctx, "old"), captured);
    (await prepareSuccessorBaseline(ctx, "old")).install("new");
    assert.deepEqual(readChangeBaseline(ctx, "new"), { ...captured, goalId: "new" });
  } finally {
    fixture.remove();
  }
});

test("successor retains the native record when a nested repository has been removed", { skip }, async () => {
  const fixture = makeGitFixture();
  try {
    const ctx = { cwd: fixture.dir };
    const nested = fixture.mkdir("nested");
    initRepo(fixture, nested);
    const source = await captureChangeBaseline(ctx, "old", { depth: 1, reason: "fixture" });
    assert.ok(source);
    assert.ok(source.repos.some(({ root }) => root === nested));
    assert.equal(writeChangeBaselineIfAbsent(ctx, source), true);
    (await prepareSuccessorBaseline(ctx, "old")).install("prepared");

    fs.rmSync(nested, { recursive: true });
    fixture.write(".gitkeep", "implementation change\n");
    assert.deepEqual(readChangeBaseline(ctx, "old"), source);
    const delta = await computeChangeDelta(source);
    assert.ok(delta.repos.find(({ root }) => root === fixture.dir)?.entries.some(({ path }) => path === ".gitkeep"));
    assert.ok(delta.repos.find(({ root }) => root === nested)?.error);
    // Both a first installation and recovery from the prepared sidecar read
    // the same old repository paths without requiring them to still exist.
    (await prepareSuccessorBaseline(ctx, "old")).install("new");
    assert.equal(deleteChangeBaseline(ctx, "old"), true);
    (await prepareSuccessorBaseline(ctx, "prepared")).assertSource();
    for (const goalId of ["prepared", "new"])
      assert.deepEqual(readChangeBaseline(ctx, goalId), { ...source, goalId });
  } finally {
    fixture.remove();
  }
});

test("successor cannot replace a different baseline or inherit a foreign repository", { skip }, async () => {
  const fixture = makeGitFixture();
  const foreign = makeGitFixture();
  try {
    const ctx = { cwd: fixture.dir };
    const wrong = { cwd: foreign.dir };
    await assert.rejects(prepareSuccessorBaseline(ctx, "old"), /baseline is unavailable/);
    const original = await captureChangeBaseline(ctx, "old", { depth: 0, reason: "fixture" });
    assert.ok(original);
    assert.equal(writeChangeBaselineIfAbsent(ctx, original), true);
    assert.equal(writeChangeBaselineIfAbsent(wrong, original), true);
    await assert.rejects(prepareSuccessorBaseline(wrong, "old"), /another project/);
    const baseline = await prepareSuccessorBaseline(ctx, "old");
    const conflict = { ...original, goalId: "new", reason: "different window" };
    assert.equal(writeChangeBaselineIfAbsent(ctx, conflict), true);
    assert.throws(() => baseline.install("new"), /different execution baseline/);
    assert.deepEqual(readChangeBaseline(ctx, "new"), conflict);
  } finally {
    fixture.remove();
    foreign.remove();
  }
});
