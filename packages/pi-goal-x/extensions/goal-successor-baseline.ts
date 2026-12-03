import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  changeBaselinePath,
  type ChangeBaseline,
  readChangeBaseline,
} from "./goal-change-baseline.ts";
import { runGit } from "./goal-change-manifest.ts";
import { safeIdPart } from "./goal-record.ts";
import type { GoalFileContext } from "./storage/goal-files.ts";

function baselineFile(ctx: GoalFileContext, goalId: string): string {
  if (!goalId || safeIdPart(goalId) !== goalId)
    throw new Error("Invalid native goal identity for baseline handoff.");
  return changeBaselinePath(ctx, goalId);
}

function readBaseline(file: string, stat = fs.lstatSync(file), links = 1): ChangeBaseline {
  if (!stat.isFile() || stat.nlink !== links)
    throw new Error("The native execution baseline is not a regular file with the expected link count.");
  return JSON.parse(fs.readFileSync(file, "utf8")) as ChangeBaseline;
}

function sameFile(left: fs.Stats, right: fs.Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/** A process may die after linkSync, before removing its temporary name. */
function confirmPublishedBaseline(destination: string, expected: ChangeBaseline): void {
  const stat = fs.lstatSync(destination);
  const interrupted = stat.nlink === 2;
  if (!isDeepStrictEqual(readBaseline(destination, stat, interrupted ? 2 : 1), expected))
    throw new Error("The successor already has a different execution baseline.");
  if (!interrupted) return;

  const directory = path.dirname(destination);
  const prefix = `${path.basename(destination)}.`;
  const temporary = fs.readdirSync(directory).find((name) =>
    name.startsWith(prefix) &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/.test(name.slice(prefix.length)) &&
    sameFile(stat, fs.lstatSync(path.join(directory, name))),
  );
  if (!temporary || !sameFile(stat, fs.lstatSync(destination)))
    throw new Error("The interrupted successor baseline publication could not be confirmed.");
  fs.unlinkSync(path.join(directory, temporary));
  if (!isDeepStrictEqual(readBaseline(destination), expected))
    throw new Error("The successor baseline changed during publication recovery.");
}

function publishBaseline(destination: string, expected: ChangeBaseline): void {
  const temporary = `${destination}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(expected) + "\n");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(temporary, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    fs.unlinkSync(temporary);
  }
  confirmPublishedBaseline(destination, expected);
  const directory = fs.openSync(path.dirname(destination), "r");
  try {
    fs.fsyncSync(directory);
  } finally {
    fs.closeSync(directory);
  }
}

function contains(root: string, nested: string): boolean {
  const rel = path.relative(root, nested);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

/** Called by native handoff after confirming the source is the paused project goal. */
export async function prepareSuccessorBaseline(ctx: GoalFileContext, sourceId: string) {
  const source = baselineFile(ctx, sourceId);
  // Native decoding defines usable historical records. Publication checks file
  // identity rather than imposing a second size or repository-count budget.
  const baseline = readChangeBaseline(ctx, sourceId);
  if (!baseline || baseline.goalId !== sourceId || !baseline.repos.length)
    throw new Error("The original native execution baseline is unavailable.");
  assertSource();

  const primary = await runGit(["rev-parse", "--show-toplevel"], ctx.cwd);
  const closest = primary.ok ? fs.realpathSync(primary.stdout.trim()) : undefined;
  const roots = baseline.repos.filter(({ kind }) => kind === "primary");
  if (!closest || roots.length !== 1 || roots[0]?.root !== closest)
    throw new Error("The original execution baseline belongs to another project repository.");
  // The native capture scans below both the primary and its recorded ancestors.
  // Only those ancestors that actually enclose the primary can extend the scope.
  const enclosing = baseline.repos
    .filter(({ kind, root }) => kind === "ancestor" && contains(root, closest))
    .map(({ root }) => root);
  const seen = new Set<string>();
  for (const repo of baseline.repos) {
    const inScope = repo.kind === "ancestor"
      ? contains(repo.root, closest)
      : contains(closest, repo.root) || enclosing.some((root) => contains(root, repo.root));
    // A recorded repository need not still exist. Native diff and rollback
    // handle its current availability; handoff only checks the recorded scope.
    if (path.resolve(repo.root) !== repo.root || seen.has(repo.root) || !inScope)
      throw new Error("The original execution baseline has an incompatible repository scope.");
    seen.add(repo.root);
  }
  assertSource();

  function assertSource() {
    if (!isDeepStrictEqual(readBaseline(source), baseline))
      throw new Error("The original execution baseline changed during handoff.");
  }

  return {
    assertSource,
    install(successorId: string) {
      if (successorId === sourceId) throw new Error("The successor needs a new goal identity.");
      assertSource();
      const expected = { ...baseline, goalId: successorId };
      publishBaseline(baselineFile(ctx, successorId), expected);
    },
  };
}
