import { withLiveDiscovery } from "../storage/config.ts";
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
import { planSubtree } from "../subtree-plan.ts";
import {
  archiveSnapshot,
  createArchiveBackend,
  type ArchiveFactory,
} from "../storage/factory.ts";
import type {
  ArchiveDescriptor,
  SessionArchiveBackend,
  ArchivePlan,
} from "../storage/backend.ts";
import { ambiguousArchiveParentKeys } from "../remote-parent-safety.ts";
import {
  emitBatchProgress,
  type BatchAction,
  type BatchPhase,
  type BatchProgressEvent,
  type BatchProgressListener,
  type HostSnapshotCheckpoint,
  type HostSnapshotProvider,
} from "./protocol.ts";
import {
  createRelationIndex,
  findRelationTree,
  refreshRelationPartition,
  relationTrees,
  releaseRelationIndex,
  type RelationIndex,
} from "./relation-index.ts";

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
  relation: RelationIndex;
}
export function createBatchIndex(): BatchIndex {
  return { entries: new Map(), relation: createRelationIndex() };
}
export function releaseBatchIndex(index: BatchIndex | undefined): void {
  if (!index) return;
  index.entries.clear();
  releaseRelationIndex(index.relation);
}
export function createLocalHost(
  req: Request,
  factory?: ArchiveFactory,
): HostSnapshotProvider {
  if (factory)
    return {
      snapshot: () => ({
        current: req.current(),
        archiveConfig: undefined,
        libraryId: factory().descriptor.id,
      }),
    };
  return {
    snapshot(_checkpoint?: HostSnapshotCheckpoint) {
      return { ...archiveSnapshot(), current: req.current() };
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
  liveOnly?: boolean;
  current?: string;
  onProgress?: BatchProgressListener;
  phase?: BatchPhase;
}
function scanPartition(
  dir: string,
  req: Request,
  index: BatchIndex,
  options: ScanOptions,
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
      activity,
      reason,
    };
  });
  return withLiveDiscovery(options.liveOnly ?? false, () =>
    refreshRelationPartition(index.relation, dir, members),
  );
}
export function scan(
  dir: string,
  req: Request,
  index: BatchIndex = createBatchIndex(),
  options: ScanOptions = {},
) {
  return relationTrees(scanPartition(dir, req, index, options));
}
export function scanRoot(
  dir: string,
  req: Request,
  index: BatchIndex,
  root: string,
  options: ScanOptions = {},
) {
  return findRelationTree(scanPartition(dir, req, index, options), root);
}
export type Tree = ReturnType<typeof scan>[number];
export interface PrepareOptions {
  previewOnly?: boolean;
  host?: HostSnapshotProvider;
  progress?: BatchProgressListener;
  progressContext?: {
    phase: BatchPhase;
    treeIndex: number;
    treeTotal: number;
    completed: number;
  };
}
function localCheck(
  tree: Tree,
  current: string | undefined,
  descriptor: ArchiveDescriptor,
) {
  const id = fileIdentity(tree.root);
  if (!unchanged([...tree.snapshot.keys()], tree.snapshot))
    return { reason: "changed or ambiguous" };
  const protect = current ? [current] : [];
  const plan = planSubtree(
    tree.root,
    "archive",
    protect,
    current,
    id,
    undefined,
    descriptor,
  );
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
export class Changed extends Error {}
export async function prepare(
  tree: Tree,
  req: Request,
  backend: SessionArchiveBackend,
  beforeWrite: (paths: string[]) => void,
  options: PrepareOptions = {},
) {
  const id = fileIdentity(tree.root);
  const transfer = !backend.descriptor.capabilities.nativeMove;
  let ambiguous: Set<string> | undefined;
  if (transfer) {
    emitBatchProgress(
      options.progress,
      prepareProgress(options, "remote-parents", tree.root),
    );
    ambiguous = await ambiguousArchiveParentKeys(backend, tree.root, {
      members: tree.members,
    });
  }
  // A remote listing can yield while an approved source is replaced.
  if (!unchanged([...tree.snapshot.keys()], tree.snapshot))
    return { reason: "changed or ambiguous" };
  const current = (options.host ?? createLocalHost(req)).snapshot(
    "current",
  ).current;
  const protect = current ? [current] : [];
  const plan = planSubtree(
    tree.root,
    "archive",
    protect,
    current,
    id,
    ambiguous,
    backend.descriptor,
  );
  if (plan.kind !== "ok")
    return { reason: plan.kind === "refused" ? plan.reason : plan.kind };
  if (!unchanged(plan.paths, tree.snapshot))
    return { reason: "changed or ambiguous" };
  if (transfer)
    emitBatchProgress(
      options.progress,
      prepareProgress(options, "preflight", tree.root),
    );
  const drift = new Changed("Source changed during preflight");
  let prepared: ArchivePlan;
  try {
    prepared = await backend.prepare(
      {
        action: "archive",
        sources: [tree.root, ...plan.paths.slice(1)],
        protect,
      },
      {
        beforeWrite,
        checkSource(path) {
          if (
            !statSync(path, { throwIfNoEntry: false }) ||
            tree.snapshot.get(realpathSync(path)) !== fingerprint(path)
          )
            throw drift;
        },
      },
    );
  } catch (error) {
    if (error === drift || (error instanceof Error && error.cause === drift))
      return { reason: "changed or ambiguous" };
    if (options.previewOnly)
      return { reason: error instanceof Error ? error.message : String(error) };
    throw error;
  }
  if (!unchanged(plan.paths, tree.snapshot))
    return { reason: "changed or ambiguous" };
  return { paths: plan.paths, prepared, protect };
}
export interface PreviewOptions {
  factory?: ArchiveFactory;
  host?: HostSnapshotProvider;
  progress?: BatchProgressListener;
}
export async function preview(req: Request, options: PreviewOptions = {}) {
  const original = req;
  req = { ...req, current: () => original.current() };
  const index = createBatchIndex();
  const host = options.host ?? createLocalHost(req, options.factory);
  try {
    const snapshot = host.snapshot("preview");
    const location = snapshot.location;

    const backend = options.factory
      ? options.factory()
      : createArchiveBackend(location);
    const descriptor = structuredClone(backend.descriptor);
    const target = snapshot.resolvedPath ?? descriptor.displayName;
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
        liveOnly: !descriptor.capabilities.nativeMove,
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
        // Verified logical stores check the entire tree now. Never retain or execute
        // the preview plan: execution must obtain fresh evidence after confirmation.
        const local =
          descriptor.capabilities.batchPreview === "verified" &&
          !descriptor.capabilities.nativeMove
            ? await prepare(
                tree,
                req,
                backend,
                () => {
                  throw new Error("Preview cannot write");
                },
                { host, previewOnly: true },
              )
            : localCheck(tree, host.snapshot("current").current, descriptor);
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
      descriptor,
      libraryId: snapshot.libraryId,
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

export function previewSummary(
  batch: Awaited<ReturnType<typeof preview>>,
): import("./protocol.ts").BatchPreviewSummary {
  return {
    trees: batch.trees.map((tree) => ({
      root: tree.root,
      sessions: tree.snapshot.size,
    })),
    skipped: batch.skipped,
    descriptor: batch.descriptor,
    location: batch.location,
    target: batch.target,
    archiveConfig: batch.archiveConfig,
    treeCount: batch.trees.length,
    sessionCount: batch.trees.reduce(
      (count, tree) => count + tree.snapshot.size,
      0,
    ),
  };
}
