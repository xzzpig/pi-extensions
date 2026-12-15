import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { resolveChangePaths, UnsafeChangePathError } from "./change-paths.ts";
import { normalizeTaskCheckboxesForRevision } from "./task-markdown.ts";

export const MAX_PLAN_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_PLAN_TOTAL_BYTES = 32 * 1024 * 1024;
export const MAX_PLAN_ENTRIES = 32768;
export const PLAN_RUNTIME_START = "<!-- pi-openspec-x:runtime:start -->";
export const POST_DELIVERY_SELF_CHECK =
  "<!-- opsx:post-delivery-self-check -->";
export const PLAN_RUNTIME_END = "<!-- pi-openspec-x:runtime:end -->";
export const DELEGATION_HEADING = "委托编排";
export class IncompletePlanError extends Error {}

export interface PlanRevision {
  readonly version: 1;
  readonly projectRoot: string;
  readonly changeId: string;
  readonly revisionHash: string;
  readonly tasksMarkdown?: string;
  readonly postDeliverySelfCheck?: true;
  readonly files: readonly {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  }[];
}
function normalizeTasks(text: string): string {
  const lines = text.split("\n");
  let inside = false;
  let seen = false;
  for (const line of lines) {
    if (line === PLAN_RUNTIME_START) {
      if (inside || seen)
        throw new UnsafeChangePathError(
          "Duplicate or nested plan runtime block.",
        );
      inside = true;
      seen = true;
      continue;
    }
    if (line === PLAN_RUNTIME_END) {
      if (!inside)
        throw new UnsafeChangePathError("Unpaired plan runtime block.");
      inside = false;
      continue;
    }
  }
  if (inside) throw new UnsafeChangePathError("Unclosed plan runtime block.");
  // This version no longer generates inline status. Legacy delimiters do not
  // prove who wrote their contents or make tasks inside them non-normative.
  return normalizeTaskCheckboxesForRevision(text);
}
function identical(a: fs.Stats, b: fs.Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}
/** Canonical artifact snapshot only; neither grants approval nor writes files. */
export function readPlanRevision(
  project: string,
  changeId: string,
  options?: { captureTasks?: boolean },
): PlanRevision {
  const paths = resolveChangePaths(project, changeId);
  const snapshots = new Map<string, fs.Stats>();
  const counted = new Set<string>();
  const countEntry = (target: string) => {
    counted.add(target);
    if (counted.size > MAX_PLAN_ENTRIES)
      throw new UnsafeChangePathError("Plan entry budget exceeded.");
  };
  const record = (target: string) => {
    countEntry(target);
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()))
      throw new UnsafeChangePathError(
        "Plan artifacts must not contain links or special files.",
      );
    snapshots.set(target, stat);
    return stat;
  };
  if (!record(paths.directory).isDirectory())
    throw new UnsafeChangePathError("Missing change directory.");
  const selected = ["requirements.md", "proposal.md", "design.md", "tasks.md"];
  const walk = (relative: string) => {
    const absolute = path.join(paths.directory, relative);
    if (!record(absolute).isDirectory())
      throw new UnsafeChangePathError("Plan specs root must be a directory.");
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      const nested = `${relative}/${entry.name}`;
      if (entry.isSymbolicLink())
        throw new UnsafeChangePathError("Plan artifact link rejected.");
      if (entry.isDirectory()) walk(nested);
      else if (entry.isFile()) {
        if (entry.name.endsWith(".md")) selected.push(nested);
        countEntry(path.join(paths.directory, nested));
      } else throw new UnsafeChangePathError("Plan special file rejected.");
    }
  };
  const baseCount = selected.length;
  walk("specs");
  if (selected.length === baseCount)
    throw new IncompletePlanError(
      "Plan requires at least one specification artifact.",
    );
  selected.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const digest = createHash("sha256");
  let total = 0;
  const inputs = selected.map((relative) => {
    const target = paths.file(relative);
    const before = record(target);
    if (!before.isFile() || before.size > MAX_PLAN_FILE_BYTES)
      throw new UnsafeChangePathError("Plan artifact file budget exceeded.");
    if (relative === "requirements.md" && before.size === 0)
      throw new IncompletePlanError(
        "requirements.md 为空，请先补录并确认需求全文。",
      );
    total += before.size;
    if (total > MAX_PLAN_TOTAL_BYTES)
      throw new UnsafeChangePathError("Plan total text budget exceeded.");
    return { relative, target, before };
  });
  let tasksMarkdown: string | undefined;
  let postDeliverySelfCheck = false;
  const files = inputs.map(({ relative, target, before }) => {
    const raw = paths.readText(relative, MAX_PLAN_FILE_BYTES);
    const after = fs.lstatSync(target);
    if (!identical(before, after))
      throw new UnsafeChangePathError("Plan changed during artifact reading.");
    const lf = raw.replace(/\r\n?/g, "\n");
    const canonical = relative === "tasks.md" ? normalizeTasks(lf) : lf;
    if (relative === "proposal.md")
      postDeliverySelfCheck = lf.split("\n").includes(POST_DELIVERY_SELF_CHECK);
    if (relative === "tasks.md" && options?.captureTasks)
      tasksMarkdown = canonical;
    // Length framing binds names and bytes; embedded NUL/newlines cannot alias files.
    const bytes = Buffer.from(canonical, "utf8");
    digest.update(JSON.stringify([relative, bytes.length]) + "\n");
    digest.update(bytes);
    return Object.freeze({
      path: relative,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: before.size,
    });
  });
  paths.assertCurrent();
  for (const [target, stat] of snapshots)
    if (!identical(stat, fs.lstatSync(target)))
      throw new UnsafeChangePathError(
        "Plan changed during snapshot collection.",
      );
  return Object.freeze({
    version: 1,
    projectRoot: paths.projectRoot,
    changeId: paths.changeId,
    revisionHash: digest.digest("hex"),
    files: Object.freeze(files),
    ...(postDeliverySelfCheck ? { postDeliverySelfCheck: true as const } : {}),
    ...(tasksMarkdown === undefined ? {} : { tasksMarkdown }),
  });
}
