import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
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
  type ArchiveLocation,
  type RcloneArchiveLocation,
} from "../storage/config.ts";
import { createRcloneClient } from "../rclone/client.ts";
import { ambiguousRemoteParentKeys } from "../remote-parent-safety.ts";
import { preflightRemoteArchiveSources } from "../remote-operations.ts";
import {
  emitBatchProgress,
  type BatchAction,
  type BatchPhase,
  type BatchProgressEvent,
  type BatchProgressListener,
  type HostSnapshotCheckpoint,
  type HostSnapshotProvider,
} from "./protocol.ts";

export type Request = {
  cwd: string;
  current: () => string | undefined;
  all: boolean;
  cutoff: number;
};
export interface IndexedActivity {
  fingerprint: string;
  parent?: string;
  activity?: number;
  activitySource?: "message" | "header" | "mtime";
}
export interface BatchIndex {
  entries: Map<string, IndexedActivity>;
}
export function createBatchIndex(): BatchIndex {
  return { entries: new Map() };
}
export function releaseBatchIndex(index: BatchIndex | undefined): void {
  index?.entries.clear();
}
export function createLocalHost(req: Request): HostSnapshotProvider {
  return {
    snapshot(_checkpoint?: HostSnapshotCheckpoint) {
      const archiveConfig = process.env.PI_SESSIONS_ARCHIVE_DIR;
      const location = resolveArchiveLocation();
      const resolvedPath =
        location.kind === "local"
          ? resolvedProspective(location.root)
          : location.target;
      return {
        current: req.current(),
        archiveConfig,
        location,
        resolvedPath,
      };
    },
  };
}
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
export interface ScanOptions {
  current?: string;
  onProgress?: BatchProgressListener;
  phase?: BatchPhase;
}
export function scan(
  dir: string,
  req: Request,
  index: BatchIndex = createBatchIndex(),
  options: ScanOptions = {},
) {
  const root = sessionsRoot();
  const current = "current" in options ? options.current : req.current();
  const paths = verifiedDirectoryEntries(dir, root)
    .filter((e) => isSessionName(e.name))
    .map((e) => join(dir, e.name))
    .filter((p) => regularSession(p, root))
    .sort();
  const dirKey = resolve(dir);
  const pathKeys = new Set(paths.map((path) => resolve(path)));
  for (const key of [...index.entries.keys()]) {
    if (dirname(key) === dirKey && !pathKeys.has(key))
      index.entries.delete(key);
  }
  const phase = options.phase ?? "preview";
  emitBatchProgress(options.onProgress, {
    phase,
    action: "scan",
    unit: "file",
    completed: 0,
    total: paths.length,
  });
  let processed = 0;
  const members = paths.map((path) => {
    const key = resolve(path);
    const stamp = fingerprint(path);
    const cached = index.entries.get(key);
    let entry: IndexedActivity;
    let stable = true;
    if (cached && cached.fingerprint === stamp) {
      entry = cached;
    } else {
      // Only paths that need a full read invalidate the shared scan cache.
      forgetScanCache([path]);
      // Keep the verified header edge even if later entries invalidate activity.
      let parent: string | undefined;
      const info = readLiteSessionInfoSync(path, root, {
        strictIO: true,
        onParent: (value) => {
          parent = value;
        },
      });
      stable = fingerprint(path) === stamp;
      entry = {
        fingerprint: stamp,
        parent,
        activity: info?.modified.getTime(),
        activitySource: info?.activitySource,
      };
      if (stable) index.entries.set(key, entry);
      else index.entries.delete(key);
    }
    const activity = entry.activity;
    const reason =
      current && sameFile(path, current)
        ? "current session"
        : entry.activitySource === undefined ||
            entry.activitySource === "mtime" ||
            !Number.isFinite(activity)
          ? "unknown activity"
          : activity! >= req.cutoff
            ? "recent activity"
            : !stable
              ? "changed during scan"
              : undefined;
    processed++;
    emitBatchProgress(options.onProgress, {
      phase,
      action: "scan",
      unit: "file",
      completed: processed,
      total: paths.length,
      path,
    });
    return {
      path,
      stamp,
      parent: entry.parent,
      keys: new Set(parentCandidatePaths(path)),
      activity,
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
      members: group.map((member) => member.path),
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
export interface PrepareOptions {
  host?: HostSnapshotProvider;
  progress?: BatchProgressListener;
  progressContext?: {
    phase: BatchPhase;
    treeIndex: number;
    treeTotal: number;
    completed: number;
  };
}
function localCheck(tree: Tree, current: string | undefined) {
  const id = fileIdentity(tree.root);
  if (!unchanged([...tree.snapshot.keys()], tree.snapshot))
    return { reason: "changed or ambiguous" };
  const protect = current ? [current] : [];
  const plan = planSubtree(tree.root, "archive", protect, current, id);
  if (plan.kind !== "ok")
    return { reason: plan.kind === "refused" ? plan.reason : plan.kind };
  if (!unchanged(plan.paths, tree.snapshot))
    return { reason: "changed or ambiguous" };
  return { paths: plan.paths, protect, id };
}
function prepareProgress(
  options: PrepareOptions,
  action: BatchAction,
  root: string,
): BatchProgressEvent {
  const context = options.progressContext;
  return {
    phase: context?.phase ?? "execute",
    action,
    unit: "tree",
    completed: context?.completed ?? 0,
    ...(context === undefined ? {} : { total: context.treeTotal }),
    ...(context === undefined
      ? {}
      : { treeIndex: context.treeIndex, treeTotal: context.treeTotal }),
    path: root,
  };
}
export async function prepare(
  tree: Tree,
  req: Request,
  location: ArchiveLocation,
  options: PrepareOptions = {},
) {
  const id = fileIdentity(tree.root);
  const client = location.kind === "rclone" ? createRcloneClient() : undefined;
  let ambiguous: Set<string> | undefined;
  if (client && location.kind === "rclone") {
    emitBatchProgress(
      options.progress,
      prepareProgress(options, "remote-parents", tree.root),
    );
    ambiguous = await ambiguousRemoteParentKeys(client, location, tree.root, {
      members: tree.members,
    });
  }
  // A remote listing can yield while an approved source is replaced.
  if (!unchanged([...tree.snapshot.keys()], tree.snapshot))
    return { reason: "changed or ambiguous" };
  const current = (options.host ?? createLocalHost(req)).snapshot("current").current;
  const protect = current ? [current] : [];
  const plan = planSubtree(tree.root, "archive", protect, current, id, ambiguous);
  if (plan.kind !== "ok")
    return { reason: plan.kind === "refused" ? plan.reason : plan.kind };
  if (!unchanged(plan.paths, tree.snapshot))
    return { reason: "changed or ambiguous" };
  let remote:
    | {
        client: ReturnType<typeof createRcloneClient>;
        location: RcloneArchiveLocation;
        plans: Awaited<ReturnType<typeof preflightRemoteArchiveSources>>;
      }
    | undefined;
  if (client && location.kind === "rclone") {
    emitBatchProgress(
      options.progress,
      prepareProgress(options, "preflight", tree.root),
    );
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
export interface PreviewOptions {
  host?: HostSnapshotProvider;
  progress?: BatchProgressListener;
}
export async function preview(req: Request, options: PreviewOptions = {}) {
  const index = createBatchIndex();
  const host = options.host ?? createLocalHost(req);
  try {
    const snapshot = host.snapshot("preview");
    const location = snapshot.location;
    const target = snapshot.resolvedPath;
    const trees: Tree[] = [];
    const skipped: string[] = [];
    const dirs = directories(req);
    for (const [dirIndex, dir] of dirs.entries()) {
      emitBatchProgress(options.progress, {
        phase: "preview",
        action: "scan",
        unit: "directory",
        completed: dirIndex,
        total: dirs.length,
        path: dir,
      });
      const scanned = scan(dir, req, index, {
        current: host.snapshot("current").current,
        onProgress: options.progress,
        phase: "preview",
      });
      // Know the directory's check total before emitting any verify progress;
      // trees skipped by scan (activity/scope/parent) are never checked.
      const eligible = scanned.filter((tree) => !tree.reason);
      let checked = 0;
      for (const tree of scanned) {
        if (tree.reason) {
          skipped.push(tree.reason);
          continue;
        }
        emitBatchProgress(options.progress, {
          phase: "preview",
          action: "verify",
          unit: "tree",
          completed: checked,
          total: eligible.length,
          treeIndex: checked + 1,
          treeTotal: eligible.length,
          path: dir,
        });
        const local = localCheck(tree, host.snapshot("current").current);
        checked++;
        if (!local.paths) skipped.push(local.reason);
        else trees.push(tree);
      }
      if (eligible.length > 0)
        emitBatchProgress(options.progress, {
          phase: "preview",
          action: "verify",
          unit: "tree",
          completed: eligible.length,
          total: eligible.length,
          treeIndex: eligible.length,
          treeTotal: eligible.length,
          path: dir,
        });
      emitBatchProgress(options.progress, {
        phase: "preview",
        action: "scan",
        unit: "directory",
        completed: dirIndex + 1,
        total: dirs.length,
        path: dir,
      });
    }
    return {
      req,
      location,
      trees,
      skipped,
      target,
      archiveConfig: snapshot.archiveConfig,
      index,
    };
  } catch (error) {
    releaseBatchIndex(index);
    throw error;
  }
}
