import { createHash } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readChangeBaseline } from "./goal-change-baseline.ts";
import { computeChangeDelta } from "./goal-change-delta.ts";
import { runGit } from "./goal-change-manifest.ts";
import {
  executeRollback,
  MAX_ROLLBACK_BACKUP_BYTES,
  planRollback,
  writeRollbackBackup,
  type RollbackPlan,
} from "./goal-change-rollback.ts";
import type { GoalFileContext } from "./storage/goal-files.ts";

export type WorkflowRollbackResult =
  | { ok: true; backup: string | null; changed: readonly string[] }
  | {
      ok: false;
      stage: "before-write" | "execution";
      reason: string;
      backup: string | null;
      changed: readonly string[];
    };

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function inside(root: string, file: string) {
  const rel = path.relative(root, file);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

export async function rollbackBoundGoal(
  ctx: GoalFileContext,
  goalId: string,
  assertCurrent: () => void,
  assertNoNativeWork: () => Promise<void>,
): Promise<WorkflowRollbackResult> {
  let backup: string | null = null;
  const changed: string[] = [];
  let started = false;
  try {
    assertCurrent();
    await assertNoNativeWork();
    assertCurrent();
    const before = await captureWindow(ctx, goalId);
    assertCurrent();
    if (before.plan.restoreCount + before.plan.deleteCount === 0)
      return { ok: true, backup, changed };
    const written = await writeRollbackBackup(ctx, before.plan);
    backup = written.dir;
    if (!written.ok || !backup)
      throw new Error(written.reason ?? "Rollback backup was not confirmed.");
    await assertNoNativeWork();
    const after = await captureWindow(ctx, goalId);
    if (!isDeepStrictEqual(before, after))
      throw new Error("The execution window changed while writing the backup.");
    await assertNoNativeWork();
    const last = await captureWindow(ctx, goalId);
    if (!isDeepStrictEqual(before, last))
      throw new Error("The execution window changed before rollback.");
    assertCurrent();
    // The caller's guard also checks the native observation generation synchronously.
    started = true;
    await runActions(before.plan, changed, assertCurrent);
    return { ok: true, backup, changed };
  } catch (error) {
    return {
      ok: false,
      stage: started ? "execution" : "before-write",
      reason: errorMessage(error),
      backup,
      changed,
    };
  }
}

async function runActions(
  plan: RollbackPlan,
  changed: string[],
  assertCurrent: () => void,
) {
  for (const repo of plan.repos) {
    for (const action of repo.actions) {
      assertCurrent();
      // Keep the native writer. Single-action results identify the actual files
      // touched even when the later part of the plan cannot finish.
      const [result] = await executeRollback({
        ...plan,
        repos: [{ ...repo, actions: [action] }],
      });
      if (!result || result.failures.length)
        throw new Error(
          result?.failures
            .map(({ path, reason }) => `${path}: ${reason}`)
            .join("\n") || "Native rollback did not report a result.",
        );
      if (result.restored || result.deleted)
        changed.push(path.join(repo.root, action.path));
    }
  }
}

async function captureWindow(ctx: GoalFileContext, goalId: string) {
  const project = fs.realpathSync(ctx.cwd);
  const metadata = path.join(project, ".pi", "opsx");
  const baseline = readChangeBaseline(ctx, goalId);
  if (
    !baseline ||
    baseline.goalId !== goalId ||
    !baseline.repos.length ||
    baseline.repos.length > 8
  )
    throw new Error(
      "No bounded native execution-window baseline for this goal.",
    );
  const delta = await computeChangeDelta(baseline);
  if (
    delta.truncated ||
    delta.repos.some(
      (repo) =>
        repo.error ||
        repo.omittedEntries ||
        repo.headMoved ||
        !repo.base ||
        !inside(project, repo.root),
    )
  )
    throw new Error(
      "The native execution window is incomplete, moved, or outside this project.",
    );
  for (const repo of delta.repos)
    repo.entries = repo.entries.filter(
      ({ path: file, origPath }) =>
        !inside(metadata, path.join(repo.root, file)) &&
        (!origPath || !inside(metadata, path.join(repo.root, origPath))),
    );
  const plan = planRollback(delta);
  if (plan.unrecoverableCount)
    throw new Error("Some changes in the native window cannot be restored.");
  let bytes = 0;
  const fingerprints: unknown[] = [];
  for (const repo of plan.repos) {
    if (fs.realpathSync(repo.root) !== repo.root)
      throw new Error("The rollback worktree path changed.");
    const stat = fs.statSync(repo.root);
    const head = await runGit(["rev-parse", "HEAD"], repo.root);
    const index = await runGit(["ls-files", "--stage", "-z"], repo.root);
    if (!head.ok || !index.ok)
      throw new Error("The rollback HEAD or index could not be verified.");
    fingerprints.push([
      stat.dev,
      stat.ino,
      head.stdout,
      createHash("sha256").update(index.stdout).digest("hex"),
    ]);
    for (const action of repo.actions) {
      const file = path.resolve(repo.root, action.path);
      if (file === repo.root || !inside(repo.root, file))
        throw new Error("A rollback path escapes its worktree.");
      let ancestor = path.dirname(file);
      while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
      if (fs.realpathSync(ancestor) !== ancestor)
        throw new Error("A rollback path has a linked ancestor.");
      const target = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!target) {
        fingerprints.push(null);
        continue;
      }
      if (!target.isFile() || target.nlink !== 1)
        throw new Error("A rollback target is not a private regular file.");
      bytes += target.size;
      if (bytes > MAX_ROLLBACK_BACKUP_BYTES)
        throw new Error("The rollback read budget was exceeded.");
      const fd = fs.openSync(
        file,
        fs.constants.O_RDONLY |
          fs.constants.O_NOFOLLOW |
          fs.constants.O_NONBLOCK,
      );
      try {
        const opened = fs.fstatSync(fd);
        if (!isDeepStrictEqual(fileIdentity(target), fileIdentity(opened)))
          throw new Error("A rollback target changed while opening it.");
        const data = Buffer.alloc(opened.size + 1);
        const length = fs.readSync(fd, data, 0, data.length, 0);
        if (
          length !== opened.size ||
          !isDeepStrictEqual(
            fileIdentity(opened),
            fileIdentity(fs.fstatSync(fd)),
          )
        )
          throw new Error("A rollback target changed while reading it.");
        fingerprints.push([
          opened.mode,
          createHash("sha256").update(data.subarray(0, length)).digest("hex"),
        ]);
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  return { capturedAt: baseline.capturedAt, plan, fingerprints };
}

function fileIdentity(stat: fs.Stats) {
  return [stat.dev, stat.ino, stat.size, stat.mode, stat.mtimeMs, stat.ctimeMs];
}
