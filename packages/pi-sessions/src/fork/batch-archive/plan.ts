import { existsSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { cwdDirName, sessionsRoot } from "../../paths.ts";
import { fileIdentity, regularSession, sameFile } from "../file-identity.ts";
import { verifiedDirectoryEntries } from "../session-catalog.ts";
import {
  forgetScanCache,
  isSessionName,
  readLiteSessionInfoSync,
} from "../lite-session-info.ts";
import {
  parentCandidatePaths,
  matchesParentCandidate,
} from "../parent-candidates.ts";
import { planSubtree } from "../subtree-plan.ts";
import {
  resolveArchiveLocation,
  resolvedProspective,
} from "../storage/config.ts";
import { createRcloneClient } from "../rclone/client.ts";
import { ambiguousRemoteParentKeys } from "../remote-parent-safety.ts";
import { preflightRemoteArchiveSources } from "../remote-operations.ts";

export type Request = {
  cwd: string;
  current: () => string | undefined;
  all: boolean;
  cutoff: number;
};
export function fingerprint(path: string) {
  const s = statSync(path, { bigint: true });
  return [realpathSync(path), s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(
    ":",
  );
}
export function unchanged(paths: string[], snapshot: Map<string, string>) {
  return (
    paths.length === snapshot.size &&
    paths.every((p) => statSync(p, { throwIfNoEntry: false })) &&
    new Set(paths.map((p) => realpathSync(p))).size === snapshot.size &&
    paths.every((p) => snapshot.get(realpathSync(p)) === fingerprint(p))
  );
}
export function directories(req: Request) {
  const root = sessionsRoot();
  if (!existsSync(root)) return [];
  const dirs = new Map<string, string>();
  for (const e of verifiedDirectoryEntries(root, root)) {
    if (!req.all && e.name !== cwdDirName(req.cwd)) continue;
    const dir = join(root, e.name);
    if (
      !e.isDirectory() &&
      !(e.isSymbolicLink() && existsSync(dir) && statSync(dir).isDirectory())
    )
      continue;
    const physical = realpathSync(dir);
    const rel = relative(realpathSync(root), physical);
    if (rel && !rel.startsWith("..") && !rel.includes("/"))
      dirs.set(physical, physical === dir ? dir : (dirs.get(physical) ?? dir));
  }
  return [...dirs.values()].sort();
}
export function scan(dir: string, req: Request) {
  const root = sessionsRoot();
  const current = req.current();
  const paths = verifiedDirectoryEntries(dir, root)
    .filter((e) => isSessionName(e.name))
    .map((e) => join(dir, e.name))
    .filter((p) => regularSession(p, root))
    .sort();
  forgetScanCache(paths);
  const members = paths.map((path) => {
    const stamp = fingerprint(path);
    // Keep the verified header edge even if later entries invalidate activity.
    let parent: string | undefined;
    const info = readLiteSessionInfoSync(path, root, {
      strictIO: true,
      onParent: (value) => {
        parent = value;
      },
    });
    const reason =
      current && sameFile(path, current)
        ? "current session"
        : !info ||
            info.activitySource === "mtime" ||
            !Number.isFinite(info.modified.getTime())
          ? "unknown activity"
          : info.modified.getTime() >= req.cutoff
            ? "recent activity"
            : stamp !== fingerprint(path)
              ? "changed during scan"
              : undefined;
    return {
      path,
      stamp,
      parent,
      keys: new Set(parentCandidatePaths(path)),
      activity: info?.modified.getTime(),
      reason,
    };
  });
  const edges = new Map(paths.map((p) => [p, new Set<string>()]));
  const children = new Set<string>();
  const uncertain = new Set<string>();
  for (const child of members) {
    if (!child.parent) continue;
    for (const parent of members) {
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
    const snapshot = new Map(group.map((m) => [realpathSync(m.path), m.stamp]));
    const reason =
      roots.length !== 1 || group.some((m) => uncertain.has(m.path))
        ? "ambiguous parent"
        : group.find((m) => m.reason)?.reason;
    groups.push({
      root: roots[0] ?? path,
      reason,
      snapshot,
      key: JSON.stringify(
        group.map(({ path, parent, activity, stamp }) => [
          path,
          parent,
          activity,
          stamp,
        ]),
      ),
    });
  }
  return groups.sort((a, b) =>
    a.root < b.root ? -1 : a.root > b.root ? 1 : 0,
  );
}
export type Tree = ReturnType<typeof scan>[number];
export async function prepare(
  tree: Tree,
  req: Request,
  location: ReturnType<typeof resolveArchiveLocation>,
) {
  const id = fileIdentity(tree.root);
  const client = location.kind === "rclone" ? createRcloneClient() : undefined;
  const ambiguous =
    client && location.kind === "rclone"
      ? await ambiguousRemoteParentKeys(client, location, tree.root)
      : undefined;
  // A remote listing can yield while an approved source is replaced.
  if (!unchanged([...tree.snapshot.keys()], tree.snapshot))
    return { reason: "changed or ambiguous" };
  const current = req.current();
  const protect = current ? [current] : [];
  const plan = planSubtree(
    tree.root,
    "archive",
    protect,
    current,
    id,
    ambiguous,
  );
  if (plan.kind !== "ok")
    return { reason: plan.kind === "refused" ? plan.reason : plan.kind };
  if (!unchanged(plan.paths, tree.snapshot))
    return { reason: "changed or ambiguous" };
  let remote;
  if (client && location.kind === "rclone") {
    // A previous target probe may have yielded while a later source changed.
    // Do not reinterpret a transport error as a source change.
    const drift = new Error("Source changed during preflight");
    try {
      const plans = await preflightRemoteArchiveSources(
        client,
        location,
        plan.paths,
        protect,
        id,
        (path) => {
          if (
            !statSync(path, { throwIfNoEntry: false }) ||
            tree.snapshot.get(realpathSync(path)) !== fingerprint(path)
          )
            throw drift;
        },
      );
      remote = { client, location, plans };
    } catch (error) {
      if (error instanceof Error && error.cause === drift)
        return { reason: "changed or ambiguous" };
      throw error;
    }
    if (!unchanged(plan.paths, tree.snapshot))
      return { reason: "changed or ambiguous" };
  }
  return { paths: plan.paths, remote, protect, id };
}
export async function preview(req: Request) {
  const location = resolveArchiveLocation();
  const target =
    location.kind === "local"
      ? resolvedProspective(location.root)
      : location.target;
  const trees: Tree[] = [];
  const skipped: string[] = [];
  for (const dir of directories(req))
    for (const tree of scan(dir, req)) {
      if (tree.reason) {
        skipped.push(tree.reason);
        continue;
      }
      const prepared = await prepare(tree, req, location);
      if (!prepared.paths) skipped.push(prepared.reason);
      else trees.push(tree);
    }
  return { req, location, trees, skipped, target };
}
