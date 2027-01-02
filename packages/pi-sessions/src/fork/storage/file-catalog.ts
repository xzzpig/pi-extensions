import {observationFor,fileSnapshot,type RemoteSessionRef} from './file-snapshot.ts';
import type {ArchiveObservation} from './backend.ts';
import { createArchiveBackend } from "./factory.ts";
import type { NativeFileBackend } from "./factory.ts";
import type { CompanionFailure, CompanionTarget } from "./remote-companion-check.ts";
import { matchesPlannedAttributes, sameRemoteSummary } from "./remote.ts";
import {
  type Dirent,
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { SessionInfo } from "@earendil-works/pi-coding-agent";
import {
  cwdDirName,
  sessionIdFromFile,
  sessionsRoot,
  twinPaths,
  underRoot,
} from "../../paths.ts";
import type {
  ArchiveFilter,

  Scope,
  SessionRecord,
  SessionRelation,
} from "../../types.ts";
import {
  forgetScanCache,
  hasSessionHeader,
  isSessionName,
  readFirstEntryId,
  readLiteSessionInfo,
  type LiteSessionInfo,
  type RawId,
} from "../lite-session-info.ts";
import { noteRead } from "../io-probe.ts";
import { InteractiveLocalProgress } from "../local-progress.ts";
import { noteGuard } from "../guard-probe.ts";
import { resolveParentReference } from "../parent-candidates.ts";
import {
  parseRelativeParentKey,
  resolveRelativeParent,
  type ParentCandidateDescriptor,
} from "../relative-parent.ts";
import {
  hydrateSidecar,
  readSidecar,
  rebuildSidecar,
} from "../archive-sidecar.ts";
import { hostCapabilities } from "../host-capabilities.ts";
import type { RcloneClient } from "../rclone/client.ts";
import {
  ArchiveConfigError,
  localLibraryId,
  resolveArchiveLocation,
  type ArchiveLocation,
  type RcloneArchiveLocation,
} from "./config.ts";
import {
  listRemoteSessions,
  listRemoteSlugs,
  type RemoteCatalogEntry,
} from "./remote-catalog.ts";
import {
  markRemoteSummaryReused,
  processBrowseSummaryCache,
  type BrowseSummaryCache,
} from "./browse-summary-cache.ts";

type LocalCatalogInfo = LiteSessionInfo & { archiveDate?: Date };
interface RemoteCatalogInfo
  extends Omit<LiteSessionInfo, "identity"> {
  identity?: undefined;
  archiveDate: Date;
  remote: RemoteSessionRef;
  actionable: boolean;
}
export type CatalogInfo = LocalCatalogInfo | RemoteCatalogInfo;

function isRemoteCatalogInfo(info: CatalogInfo): info is RemoteCatalogInfo {
  return "remote" in info && info.remote !== undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRemoteIdentifier(path: string): boolean {
  return /^[^/]+:/.test(path);
}

function isForeignRelativeParent(value: unknown, localArchiveRoot?: string): boolean {
  return (
    parseRelativeParentKey(value) !== undefined &&
    typeof value === "string" &&
    underRoot(sessionsRoot(), value) === undefined &&
    (localArchiveRoot === undefined || underRoot(localArchiveRoot, value) === undefined)
  );
}

function hasForeignManagedSessionPath(value: string): boolean {
  if (parseRelativeParentKey(value) === undefined) return false;
  const parts = value.replace(/\\/g, "/").split("/").filter(Boolean);
  const tree = parts[parts.length - 3];
  return tree === "sessions" || tree === "sessions-archive";
}

export interface CatalogRecord extends SessionRecord {
  directParent?: boolean;
  firstEntryId?: LiteSessionInfo["firstEntryId"];
  rawId: RawId;
  titleText: string;
  physicalIdentity?: LiteSessionInfo["identity"];
}
export interface CatalogProgress {
  loaded: number;
  total: number;
  phase: "live" | "archive";
}
export interface CatalogOptions {
  sources?: readonly ("live" | "archive")[];
  archiveFilter?: ArchiveFilter;
  signal?: AbortSignal;
  readBlock?: (read: () => Promise<number>) => Promise<number>;
  remoteClient?: RcloneClient;
  remoteBatchSize?: number;
  onProgress?: (records: CatalogRecord[], progress: CatalogProgress) => unknown;
  onWarning?: (message: string) => void;
}
type Tree = "live" | "archive";
let rangeSequence = 0;

function within(root: string, path: string): boolean {
  const part = relative(root, path);
  return (
    part === "" ||
    (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`))
  );
}

/** Resolve missing roots against an existing ancestor without following dangling links. */
function resolvedProspective(path: string): string {
  const suffix: string[] = [];
  let current = resolve(path);
  while (true) {
    try {
      return join(realpathSync(current), ...suffix.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        lstatSync(current);
        throw new Error(`Cannot resolve session root component: ${current}`);
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT")
          throw statError;
      }
      const parent = dirname(current);
      if (parent === current) throw error;
      suffix.push(basename(current));
      current = parent;
    }
  }
}

export class SessionRootsOverlapError extends Error {}

export function assertDistinctSessionRoots(liveOnly = false): void {
  let location: ArchiveLocation;
  try {
    location = resolveArchiveLocation({ validateOverlap: false });
  } catch (error) {
    if (liveOnly && error instanceof ArchiveConfigError) return;
    throw error;
  }
  if (location.kind !== "local") return;
  const live = resolvedProspective(sessionsRoot());
  const archived = resolvedProspective(location.root);
  if (within(live, archived) || within(archived, live)) {
    throw new SessionRootsOverlapError(
      "Session roots overlap; session discovery is disabled",
    );
  }
}

export class DirectoryCapabilityError extends Error {}

/** Only enumerate a verified directory descriptor, not a re-resolved alias. */
export function verifiedDirectoryEntries(
  dir: string,
  root: string,
): Dirent<string>[] {
  let fd: number | undefined;
  if (
    !hostCapabilities().directory ||
    typeof constants.O_NOFOLLOW !== "number" ||
    typeof constants.O_NONBLOCK !== "number" ||
    typeof constants.O_DIRECTORY !== "number"
  )
    throw new DirectoryCapabilityError("Safe directory open is unavailable");
  try {
    const rootPath = realpathSync(root);
    const physical = realpathSync(dir);
    if (!within(rootPath, physical))
      throw new Error("Directory escapes its session tree");
    const before = statSync(physical);
    if (!before.isDirectory()) throw new Error("Not a directory");
    noteGuard({ kind: "directory-before-open", path: dir });
    fd = openSync(
      physical,
      constants.O_RDONLY |
        constants.O_NONBLOCK |
        constants.O_NOFOLLOW |
        constants.O_DIRECTORY,
    );
    const opened = fstatSync(fd);
    noteGuard({ kind: "directory-before-check", path: dir, fd });
    let descriptorPath: string;
    try {
      descriptorPath = realpathSync(`/proc/self/fd/${fd}`);
    } catch {
      throw new DirectoryCapabilityError(
        "Cannot verify directory descriptor ownership",
      );
    }
    if (
      !opened.isDirectory() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      realpathSync(dir) !== physical ||
      !within(rootPath, descriptorPath)
    )
      throw new Error("Directory identity or ownership changed");
    noteRead({ path: dir, kind: "readdir" });
    return readdirSync(`/proc/self/fd/${fd}`, { withFileTypes: true });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function safeEntries(dir: string, root: string): Dirent<string>[] {
  try {
    return verifiedDirectoryEntries(dir, root);
  } catch (error) {
    if (error instanceof DirectoryCapabilityError) throw error;
    return [];
  }
}

function lexical(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareInfo(a: CatalogInfo, b: CatalogInfo): number {
  const av = Number.isNaN(a.modified.getTime())
    ? -Infinity
    : a.modified.getTime();
  const bv = Number.isNaN(b.modified.getTime())
    ? -Infinity
    : b.modified.getTime();
  if (av !== bv) return av > bv ? -1 : 1;
  const aPath = a.identity?.realPath ?? a.path;
  const bPath = b.identity?.realPath ?? b.path;
  return lexical(aPath, bPath) || lexical(a.path, b.path);
}

function toRecord(
  raw: CatalogInfo,
  archived: boolean,
  relation: SessionRelation | undefined,
): CatalogRecord {
  const titleText = raw.firstMessage ?? "";
  const info: SessionInfo = {
    path: raw.path,
    id: String(raw.id ?? sessionIdFromFile(raw.path)),
    cwd: raw.cwd,
    name: raw.name,
    parentSessionPath:
      raw.parentSessionPath as SessionInfo["parentSessionPath"],
    created: raw.created,
    modified: raw.modified,
    messageCount: raw.messageCount,
    firstMessage: raw.firstMessage ?? "(no messages)",
    allMessagesText: titleText,
  };
  return {
    info,
    archived,
    archiveDate: raw.archiveDate ?? info.modified,
    relation,
    rawId: raw.id,
    titleText,
    ...(raw.identity === undefined ? {} : { physicalIdentity: raw.identity }),
    ...(isRemoteCatalogInfo(raw)
      ? { observation:observationFor(raw.remote),archiveError:raw.remote.error, actionable: raw.actionable }
      : {}),
  };
}

function directoryIdentity(dir: string, root: string): string | undefined {
  try {
    const physical = realpathSync(dir);
    if (!within(realpathSync(root), physical)) return undefined;
    const stat = statSync(physical);
    return stat.isDirectory()
      ? `${physical}\0${stat.dev}\0${stat.ino}`
      : undefined;
  } catch {
    return undefined;
  }
}

function listingDate(value: string | undefined): Date {
  if (value === undefined) return new Date(NaN);
  const time = Date.parse(value);
  return new Date(Number.isFinite(time) ? time : NaN);
}

function remoteCatalogInfo(
  entry: RemoteCatalogEntry,
  browseSummaryCache?: BrowseSummaryCache,
): RemoteCatalogInfo {
  const { layout } = entry;
  const remote: RemoteSessionRef = {
    location: layout.location,
    layout,
    ...(entry.summary === undefined ? {} : { summary: entry.summary }),
    ...(entry.error === undefined ? {} : { error: entry.error }),
    jsonl: entry.jsonl,
    ...(entry.summaryFile === undefined
      ? {}
      : { summaryFile: entry.summaryFile }),
  };
  if (entry.reusedSummary && browseSummaryCache !== undefined)
    markRemoteSummaryReused(remote, browseSummaryCache);
  if (entry.summary === undefined) {
    const filename = layout.filename;
    const reason = entry.error ?? "Invalid remote session metadata";
    const modified = listingDate(entry.jsonl.modTime);
    const archiveDate = Number.isFinite(modified.getTime())
      ? modified
      : new Date(0);
    return {
      path: layout.jsonlPath,
      id: undefined,
      idPresent: false,
      cwd: "",
      name: `${filename} — ${reason}`,
      created: modified,
      modified,
      messageCount: 0,
      firstMessage: reason,
      firstEntryId: undefined,
      uncertifiableTail: false,
      stats: { retainedMessageTextChars: reason.length },
      archiveDate,
      remote,
      actionable: false,
    };
  }
  const summary = entry.summary;
  const id: RawId = !summary.idPresent
    ? undefined
    : summary.idNegativeZero
      ? -0
      : summary.id;
  const created =
    summary.created === null ? new Date(NaN) : new Date(summary.created);
  const modified =
    summary.modified === null ? new Date(NaN) : new Date(summary.modified);
  return {
    path: layout.jsonlPath,
    id,
    idPresent: summary.idPresent,
    cwd: summary.cwd,
    name: summary.name ?? undefined,
    parentSessionPath: summary.parentPresent
      ? summary.parentSessionPath
      : undefined,
    created,
    modified,
    messageCount: summary.messageCount,
    firstMessage: summary.firstMessage ?? undefined,
    firstEntryId: summary.firstEntryId ?? undefined,
    uncertifiableTail: false,
    stats: {
      retainedMessageTextChars: summary.firstMessage?.length ?? 0,
    },
    archiveDate: new Date(summary.archivedAt),
    remote,
    actionable: true,
  };
}

export class FileCatalog {
  private readonly interactive: boolean;
  private readonly browseSummaryCache: BrowseSummaryCache | undefined;

  constructor({
    interactive = false,
    browseSummaryCache,
  }: {
    interactive?: boolean;
    browseSummaryCache?: BrowseSummaryCache;
  } = {}) {
    this.interactive = interactive;
    this.browseSummaryCache = interactive
      ? (browseSummaryCache ?? processBrowseSummaryCache)
      : undefined;
  }

  private readonly invalid = new WeakMap<RemoteSessionRef, RemoteCatalogInfo>();
  private readonly checked = new WeakSet<RemoteSessionRef>();

  /** Live batches may temporarily omit an unchanged remote snapshot. */
  retains(token:ArchiveObservation): boolean {
    const remote=fileSnapshot(token);if(!remote)return false;
    const items = this.entries.get(`archive\0${remote.layout.slug}`);
    return !this.invalid.has(remote) && !!items?.some(
      (item) => isRemoteCatalogInfo(item) && item.remote === remote,
    );
  }

  needsCheck(token:ArchiveObservation): boolean {
    const remote=fileSnapshot(token);if(!remote)return false;
    return !!remote.summary?.companions.length && !this.checked.has(remote);
  }

  acceptCheck(token:ArchiveObservation): boolean {
    const remote=fileSnapshot(token);if(!remote)return false;
    if (this.invalid.has(remote)) return false;
    this.checked.add(remote);
    return true;
  }

  private matchesSnapshot(remote: RemoteSessionRef, target: CompanionTarget): boolean {
    const { layout, summary, jsonl, summaryFile } = target;
    return remote.layout.jsonlPath === layout.jsonlPath &&
      !!remote.summary && sameRemoteSummary(remote.summary, summary) &&
      (!jsonl || !remote.jsonl || matchesPlannedAttributes(remote.jsonl, jsonl)) &&
      (!summaryFile || !remote.summaryFile || matchesPlannedAttributes(remote.summaryFile, summaryFile));
  }

  hasKnownFailure(targets: readonly CompanionTarget[]): boolean {
    const byPath = new Map(targets.map(target => [target.layout.jsonlPath, target]));
    const slugs = new Set(targets.map(target => target.layout.slug));
    for (const slug of slugs) {
      for (const item of this.entries.get(`archive\0${slug}`) ?? []) {
        if (!isRemoteCatalogInfo(item) || !this.invalid.has(item.remote)) continue;
        const target = byPath.get(item.path);
        if (target && this.matchesSnapshot(item.remote, target)) return true;
      }
    }
    return false;
  }

  rejectCheck(error: CompanionFailure, rows: SessionRecord[]): Set<ArchiveObservation> {
    const affected = new Set<RemoteSessionRef>();
    if (!error.definite) return new Set();
    const { layout } = error.target;
    this.browseSummaryCache?.invalidateEntry(layout.location, layout);
    const mark = (remote?: RemoteSessionRef) => {
      if (!remote || !this.matchesSnapshot(remote, error.target)) return;
      affected.add(remote);
      this.invalid.set(
        remote,
        remoteCatalogInfo({
          layout,
          jsonl: remote.jsonl ?? {},
          error: error.reason,
        }),
      );
    };
    for (const row of rows) mark(fileSnapshot(row.observation));
    for (const item of this.entries.get(`archive\0${layout.slug}`) ?? [])
      if (isRemoteCatalogInfo(item)) mark(item.remote);
    return new Set([...affected].map(observationFor));
  }

  projectCheck(row: SessionRecord): SessionRecord {
    const invalid = row.observation && this.invalid.get(fileSnapshot(row.observation));
    return invalid ? toRecord(invalid, true, undefined) : row;
  }

  private readonly entries = new Map<string, CatalogInfo[]>();
  private readonly membership = new Map<Tree, string[]>();
  private readonly pendingWrites = new Set<string>();
  private readonly remoteArchiveKeys = new Set<string>();
  private library?: string;
  private selectLibrary(id?: string): void {
    if (this.library === id) return;
    if (this.library !== undefined) this.forgetAll();
    this.library = id;
  }
  private libraryEpoch = 0;
  private warnedCapability = false;
  private warnedIdentity = false;

  forgetAll(): void {
    this.libraryEpoch++;
    this.entries.clear();
    this.membership.clear();
    this.pendingWrites.clear();
    this.remoteArchiveKeys.clear();
  }

  /** Drop remote snapshots and their slug index after a mutation or stale plan. */
  forgetRemote(): void {
    this.libraryEpoch++;
    for (const key of this.remoteArchiveKeys) this.entries.delete(key);
    this.remoteArchiveKeys.clear();
    this.membership.delete("archive");
  }

  isPending(file: string): boolean {
    return this.pendingWrites.has(resolve(file));
  }

  forgetMembership(tree: Tree): void {
    this.membership.delete(tree);
  }

  /** Invalidate a warm root index only when a mutation adds an unseen slug. */
  forgetMembershipIfMissing(tree: Tree, slug: string): void {
    const cached = this.membership.get(tree);
    if (cached !== undefined && !cached.includes(slug))
      this.membership.delete(tree);
  }

  forget(paths: readonly string[]): void {
    const localPaths = paths.filter((path) => !/^[^/]+:/.test(path));
    const remotePaths = paths.filter((path) => /^[^/]+:/.test(path));
    for (const path of remotePaths) {
      const key = [...this.remoteArchiveKeys].find((candidate) => {
        const slug = candidate.slice("archive\0".length);
        return path.split("/").includes(slug);
      });
      if (key) {
        this.entries.delete(key);
        this.remoteArchiveKeys.delete(key);
      }
    }
    let localArchivePath: string | undefined;
    try {
      const location = resolveArchiveLocation({ validateOverlap: false });
      if (location.kind === "local") localArchivePath = location.root;
    } catch {
      /* invalid archive config has no local archive slugs */
    }
    const localSlugKeys = new Set<string>();
    for (const path of localPaths) {
      const livePart = underRoot(sessionsRoot(), path);
      if (livePart !== undefined)
        localSlugKeys.add(`live\0${livePart.split("/")[0]}`);
      if (localArchivePath !== undefined) {
        const archivePart = underRoot(localArchivePath, path);
        if (archivePart !== undefined)
          localSlugKeys.add(`archive\0${archivePart.split("/")[0]}`);
      }
    }
    const targetDirs = new Set(localPaths.map((path) => resolve(dirname(path))));
    for (const path of localPaths) {
      try {
        targetDirs.add(realpathSync(dirname(path)));
      } catch {
        /* Removed parent paths retain their lexical fallback. */
      }
    }
    const inodes = new Set<string>();
    for (const path of localPaths) {
      try {
        const stat = statSync(path);
        if (stat.isFile()) inodes.add(`${stat.dev}:${stat.ino}`);
      } catch {
        /* Removed paths can still be matched against cached identities. */
      }
    }
    const lexicalPaths = new Set(localPaths);
    const resolvedPaths = new Set(localPaths.map((path) => resolve(path)));
    const matchesPath = (info: CatalogInfo): boolean =>
      lexicalPaths.has(info.path) ||
      resolvedPaths.has(resolve(info.path)) ||
      (info.identity !== undefined &&
        (lexicalPaths.has(info.identity.realPath) ||
          resolvedPaths.has(resolve(info.identity.realPath))));
    for (const infos of this.entries.values())
      for (const info of infos)
        if (matchesPath(info) && info.identity)
          inodes.add(`${info.identity.dev}:${info.identity.ino}`);
    for (const [key, infos] of this.entries) {
      for (const info of infos)
        if (matchesPath(info)) forgetScanCache(info.path);
      const hasRemote = infos.some(isRemoteCatalogInfo);
      let matched = localSlugKeys.has(key) || infos.some((info) => matchesPath(info));
      if (!matched && hasRemote) {
        const directories = paths.map((path) => path.replace(/\/+$/, ""));
        matched = infos.some((info) =>
          directories.some(
            (dir) => info.path === dir || info.path.startsWith(`${dir}/`),
          ),
        );
      }
      if (!matched && !hasRemote) {
        const [, slug] = key.split("\0");
        let root: string | undefined;
        if (key.startsWith("live\0")) root = sessionsRoot();
        else root = localArchivePath;
        let physical: string | undefined;
        if (root !== undefined && !this.remoteArchiveKeys.has(key)) {
          try {
            physical = realpathSync(join(root, slug!));
          } catch {
            /* removed directory */
          }
        }
        matched =
          (root !== undefined &&
            targetDirs.has(resolve(join(root, slug!)))) ||
          (physical !== undefined && targetDirs.has(physical)) ||
          infos.some(
            (info) =>
              (info.identity !== undefined &&
                inodes.has(`${info.identity.dev}:${info.identity.ino}`)) ||
              matchesPath(info),
          );
      }
      if (matched) {
        this.entries.delete(key);
        for (const info of infos) this.pendingWrites.delete(resolve(info.path));
      }
    }
  }

  private slugs(tree: Tree, root: string): string[] {
    const cached = this.membership.get(tree);
    if (cached) return cached;
    const dirs = safeEntries(root, root)
      .filter((entry) => {
        if (entry.isDirectory()) return true;
        if (tree !== "live" || !entry.isSymbolicLink()) return false;
        try {
          return (
            statSync(join(root, entry.name)).isDirectory() &&
            within(realpathSync(root), realpathSync(join(root, entry.name)))
          );
        } catch {
          return false;
        }
      })
      .map((entry) => entry.name)
      .sort();
    this.membership.set(tree, dirs);
    return dirs;
  }

  private async remoteSlugs(
    location: RcloneArchiveLocation,
    client: RcloneClient,
    options: CatalogOptions,
    epoch: number,
  ): Promise<string[]> {
    if (epoch !== this.libraryEpoch) return [];
    const cached = this.membership.get("archive");
    if (cached) return cached;
    const slugs = await listRemoteSlugs(client, location, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      browseSummaryCache: this.browseSummaryCache,
    });
    options.signal?.throwIfAborted();
    if (epoch !== this.libraryEpoch) return [];
    this.membership.set("archive", slugs);
    return slugs;
  }

  private async loadRemoteArchive(args: {
    location: RcloneArchiveLocation;
    client: RcloneClient;
    scope: Scope;
    cwd: string;
    options: CatalogOptions;
    loaded: { tree: Tree; slug: string; info: CatalogInfo }[];
    completedKeys: Set<string>;
    infos: () => CatalogRecord[];
  }): Promise<void> {
    const epoch = this.libraryEpoch;
    const {
      location,
      client,
      scope,
      cwd,
      options,
      loaded,
      completedKeys,
      infos,
    } = args;
    const announce = async (total: number) => {
      await options.onProgress?.(infos(), {
        loaded: 0,
        total,
        phase: "archive",
      });
      options.signal?.throwIfAborted();
    };
    if (this.interactive && scope === "all" && !this.membership.has("archive"))
      await announce(0);
    if (epoch !== this.libraryEpoch) return;
    const slugs =
      scope === "current"
        ? [cwdDirName(cwd)]
        : await this.remoteSlugs(location, client, options, epoch);
    for (const slug of slugs) {
      if (epoch !== this.libraryEpoch) return;
      options.signal?.throwIfAborted();
      const key = `archive\0${slug}`;
      const cached = this.entries.get(key);
      if (cached) {
        const total = cached.length;
        for (let offset = 0; offset < total; offset += 32) {
          options.signal?.throwIfAborted();
          const batch = cached.slice(offset, offset + 32);
          loaded.push(
            ...batch.map((info) => ({
              tree: "archive" as const,
              slug,
              info,
            })),
          );
          await options.onProgress?.(infos(), {
            loaded: Math.min(offset + 32, total),
            total,
            phase: "archive",
          });
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        completedKeys.add(key);
        if (total === 0)
          await options.onProgress?.(infos(), {
            loaded: 0,
            total: 0,
            phase: "archive",
          });
        continue;
      }
      const items: CatalogInfo[] = [];
      if (this.interactive) await announce(0);
      if (epoch !== this.libraryEpoch) return;
      const listOptions = {
        ...(this.interactive ? { onBrowseCount: announce } : {}),
        ...(this.browseSummaryCache === undefined
          ? {}
          : { browseSummaryCache: this.browseSummaryCache }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.remoteBatchSize === undefined
          ? {}
          : { batchSize: options.remoteBatchSize }),
        onBatch: async (
          batchEntries: readonly RemoteCatalogEntry[],
          progress: { loaded: number; total: number },
        ) => {
          if (epoch !== this.libraryEpoch) return;
          const batchInfos = batchEntries.map((entry) =>
            remoteCatalogInfo(entry, this.browseSummaryCache),
          );
          items.push(...batchInfos);
          loaded.push(
            ...batchInfos.map((info) => ({
              tree: "archive" as const,
              slug,
              info,
            })),
          );
          await options.onProgress?.(infos(), {
            loaded: progress.loaded,
            total: progress.total,
            phase: "archive",
          });
        },
      };
      await listRemoteSessions(client, location, slug, listOptions);
      options.signal?.throwIfAborted();
      if (epoch !== this.libraryEpoch) return;
      this.entries.set(key, items);
      this.remoteArchiveKeys.add(key);
      completedKeys.add(key);
    }
  }

  async loadFiles(
    scope: Scope,
    cwd: string,
    options: CatalogOptions = {},
    mounted?:NativeFileBackend,
    detachedLive = false,
  ): Promise<CatalogRecord[]> {
    const sources = options.sources ?? ["live", "archive"];
    const liveOnly = !sources.includes("archive");
    let archiveLocation: ArchiveLocation | undefined;
    let archiveConfigFailure: unknown;
    try {
      if (!detachedLive) {
        assertDistinctSessionRoots(liveOnly);
        archiveLocation = mounted?.location.kind === "rclone" ? mounted.location : resolveArchiveLocation({ validateOverlap: false });
      }
    } catch (error) {
      this.selectLibrary(undefined);
      if (mounted) throw error;
      if (
        error instanceof ArchiveConfigError &&
        (liveOnly ||
          (!/overlap/i.test(error.message) && sources.includes("live")))
      ) {
        archiveConfigFailure = error;
      } else {
        throw error;
      }
    }
    const backend = mounted ?? (archiveLocation ? createArchiveBackend(archiveLocation, options.remoteClient) : undefined);
    const remoteLocation = backend?.location.kind === "rclone" ? backend.location : undefined;
    const localArchiveRoot = archiveLocation?.kind === "local" ? archiveLocation.root : undefined;
    if (!detachedLive && archiveLocation) {
      // Even live-only loads supersede an outstanding listing of another library.
      const id = archiveLocation.kind === "local"
        ? localLibraryId(archiveLocation.root) : `rclone:${archiveLocation.target}`;
      this.selectLibrary(id);
      if (mounted?.location.kind === "local" && mounted.descriptor.id !== id)
        throw new Error("Archive library changed");
    }
    const epoch = this.libraryEpoch;
    const isCurrentLibrary = () => {
      if (epoch !== this.libraryEpoch) return false;
      if (backend?.location.kind === "local") {
        const location = resolveArchiveLocation({ validateOverlap: false });
        if (location.kind !== "local" || localLibraryId(location.root) !== backend.descriptor.id)
          throw new Error("Archive library changed");
      }
      return true;
    };
    const { onProgress, onWarning } = options;
    options = { ...options,
      onProgress: onProgress && ((rows, progress) => isCurrentLibrary() ? onProgress(rows, progress) : undefined),
      onWarning: onWarning && ((message) => { if (isCurrentLibrary()) onWarning(message); }),
    };
    const localArchiveAvailable = localArchiveRoot !== undefined;
    const allowInvalidArchive = liveOnly || archiveConfigFailure !== undefined;
    const assertCatalogRoots = (): void => {
      if (!isCurrentLibrary()) throw new Error("Superseded catalog request");
      if (!detachedLive) assertDistinctSessionRoots(allowInvalidArchive);
    };
    const requestId = `range-${++rangeSequence}`;
    const capabilities = hostCapabilities();
    if (!capabilities.directory)
      throw new DirectoryCapabilityError(
        "Safe directory enumeration is unavailable",
      );
    if (
      (!capabilities.jsonl || !capabilities.metadata) &&
      !this.warnedCapability
    ) {
      this.warnedCapability = true;
      options.onWarning?.(
        "Some session data cannot be read safely on this host",
      );
    }
    const guardedOptions: CatalogOptions = {
      ...options,
      readBlock: (read) => {
        const guardedRead = () => {
          assertCatalogRoots();
          return read();
        };
        return options.readBlock
          ? options.readBlock(guardedRead)
          : guardedRead();
      },
    };
    const loaded: { tree: Tree; slug: string; info: CatalogInfo }[] = [];
    const completedKeys = new Set<string>();
    const completedTrees = new Set<Tree>();
    const twinHeaders = new Map<string, ReturnType<typeof hasSessionHeader>>();
    const parentIds = new Map<string, string | undefined>();
    const infos = (rows = loaded): CatalogRecord[] =>
      !isCurrentLibrary() ? [] : this.merge(
        rows,
        options.archiveFilter,
        scope,
        cwd,
        sources,
        completedKeys,
        completedTrees,
        twinHeaders,
        parentIds,
        localArchiveAvailable,
        localArchiveRoot,
        detachedLive || archiveLocation?.kind === "rclone",
        backend,detachedLive,
      );
    const localProgress =
      this.interactive && options.onProgress !== undefined
        ? new InteractiveLocalProgress({
            onProgress: options.onProgress,
            snapshot: () => infos(),
            signal: options.signal,
          })
        : undefined;
    const publishLocal = async (
      phase: Tree,
      progress: CatalogProgress,
      nonEmpty: boolean,
    ): Promise<void> => {
      if (localProgress) {
        await localProgress.recordBatch(phase, progress, nonEmpty);
        return;
      }
      await options.onProgress?.(infos(), progress);
    };
    try {
    let firstPhase = true;
    for (const tree of sources) {
      if (!firstPhase) await localProgress?.flush();
      if (!isCurrentLibrary()) return [];
      firstPhase = false;
      options.signal?.throwIfAborted();
      assertCatalogRoots();
      if (tree === "archive") {
        if (remoteLocation && backend && "files" in backend) {
          const client = backend.files.client;
          try {
            if (!isCurrentLibrary()) return [];
            await this.loadRemoteArchive({
              location: remoteLocation,
              client,
              scope,
              cwd,
              options,
              loaded,
              completedKeys,
              infos,
            });
          } catch (error) {
            options.signal?.throwIfAborted();
            if (!sources.includes("live")) throw error;
            options.onWarning?.(
              `Failed to load remote archive: ${errorMessage(error)}`,
            );
            continue;
          }
          completedTrees.add(tree);
          continue;
        }
        if (archiveConfigFailure !== undefined) continue;
      }
      const root = tree === "live" ? sessionsRoot() : localArchiveRoot;
      if (!root) throw new Error("Archive library changed");
      const slugs =
        scope === "current" ? [cwdDirName(cwd)] : this.slugs(tree, root);
      for (const slug of slugs) {
        options.signal?.throwIfAborted();
        assertCatalogRoots();
        const key = `${tree}\0${slug}`;
        const directory = join(root, slug);
        let items = this.entries.get(key);
        // A loaded slug is a snapshot for this catalog. Only pending sidecar
        // writes are retried until an operation explicitly invalidates it.
        const directoryId = items
          ? undefined
          : directoryIdentity(directory, root);
        if (items) {
          const total = items.length;
          for (let offset = 0; offset < total; offset += 32) {
            options.signal?.throwIfAborted();
            assertCatalogRoots();
            const batch: CatalogInfo[] = [];
            for (const info of items.slice(offset, offset + 32)) {
              options.signal?.throwIfAborted();
              const pending =
                tree === "archive" &&
                !isRemoteCatalogInfo(info) &&
                this.isPending(info.path);
              const current = pending
                ? await this.archiveInfo(info.path, guardedOptions, requestId)
                : info;
              if (pending && isCurrentLibrary()) {
                // Commit the retry before publishing: a later frame can abort
                // this request after archiveInfo clears the pending marker.
                const snapshot = this.entries.get(key);
                const index = snapshot?.indexOf(info) ?? -1;
                if (snapshot && index >= 0) {
                  const next = snapshot.slice();
                  if (current) next[index] = current;
                  else next.splice(index, 1);
                  this.entries.set(key, next);
                }
              }
              if (current) batch.push(current);
            }
            loaded.push(...batch.map((info) => ({ tree, slug, info })));
            await publishLocal(
              tree,
              {
                loaded: Math.min(offset + 32, total),
                total,
                phase: tree,
              },
              batch.length > 0,
            );
            await new Promise<void>((done) => setImmediate(done));
          }
          options.signal?.throwIfAborted();
          assertCatalogRoots();
          completedKeys.add(key);
          if (total === 0)
            await publishLocal(
              tree,
              { loaded: 0, total: 0, phase: tree },
              false,
            );
        } else {
          items = [];
          let archiveAlias = false;
          if (tree === "archive") {
            try {
              archiveAlias = lstatSync(directory).isSymbolicLink();
            } catch {
              /* missing directory */
            }
          }
          const files = (archiveAlias ? [] : safeEntries(directory, root))
            .filter((entry) => isSessionName(entry.name))
            .map((entry) => join(directory, entry.name))
            .sort();
          for (let offset = 0; offset < files.length; offset += 32) {
            const batch = files.slice(offset, offset + 32);
            const batchInfos: CatalogInfo[] = [];
            for (let start = 0; start < batch.length; start += 10) {
              options.signal?.throwIfAborted();
              assertCatalogRoots();
              const results = await Promise.all(
                batch.slice(start, start + 10).map((file) =>
                  tree === "archive"
                    ? this.archiveInfo(file, guardedOptions, requestId)
                    : readLiteSessionInfo(file, {
                        signal: options.signal,
                        root,
                        requestId,
                        readBlock: guardedOptions.readBlock,
                      }),
                ),
              );
              options.signal?.throwIfAborted();
              assertCatalogRoots();
              for (const info of results)
                if (info) batchInfos.push(info);
            }
            items.push(...batchInfos);
            loaded.push(
              ...batchInfos.map((info) => ({ tree, slug, info })),
            );
            await publishLocal(
              tree,
              {
                loaded: Math.min(offset + batch.length, files.length),
                total: files.length,
                phase: tree,
              },
              batchInfos.length > 0,
            );
            await new Promise<void>((done) => setImmediate(done));
          }
          options.signal?.throwIfAborted();
          assertCatalogRoots();
          if (directoryIdentity(directory, root) === directoryId) {
            if (isCurrentLibrary()) this.entries.set(key, items);
          }
          completedKeys.add(key);
        }
      }
      completedTrees.add(tree);
    }
    options.signal?.throwIfAborted();
    assertCatalogRoots();
    if (archiveConfigFailure !== undefined)
      options.onWarning?.(
        `Failed to load archive sessions: ${errorMessage(archiveConfigFailure)}`,
      );
    await localProgress?.drain();
    return infos();
    } catch (error) {
      if (epoch !== this.libraryEpoch) return [];
      throw error;
    } finally {
      localProgress?.dispose();
    }
  }

  private async archiveInfo(
    file: string,
    options: CatalogOptions,
    requestId: string,
  ): Promise<LocalCatalogInfo | undefined> {
    const identityChanged = (): undefined => {
      this.pendingWrites.delete(resolve(file));
      if (!this.warnedIdentity) {
        this.warnedIdentity = true;
        options.onWarning?.("Session changed during loading; retry the list");
      }
      return undefined;
    };
    let expected: string;
    try {
      expected = realpathSync(file);
    } catch {
      return undefined;
    }
    const cached = readSidecar(file);
    if (cached) {
      try {
        const info = hydrateSidecar(file, cached);
        if (info.identity.realPath !== expected) return identityChanged();
        options.signal?.throwIfAborted();
        this.pendingWrites.delete(resolve(file));
        return { ...info, archiveDate: new Date(cached.archivedAt) };
      } catch {
        options.signal?.throwIfAborted();
        return identityChanged();
      }
    }
    try {
      if (realpathSync(file) !== expected) return identityChanged();
    } catch {
      return identityChanged();
    }
    const rebuilt = await rebuildSidecar(file, {
      signal: options.signal,
      requestId,
      readBlock: options.readBlock,
    });
    if (rebuilt.reason === "identity-changed") return identityChanged();
    if (rebuilt.reason === "capability-unavailable" && !this.warnedCapability) {
      this.warnedCapability = true;
      options.onWarning?.(
        "Safe sidecar installation is unavailable on this host",
      );
    }
    if (!rebuilt.info) {
      this.pendingWrites.delete(resolve(file));
      return undefined;
    }
    if (rebuilt.info.identity.realPath !== expected) return identityChanged();
    options.signal?.throwIfAborted();
    if (rebuilt.status === "pending") this.pendingWrites.add(resolve(file));
    else this.pendingWrites.delete(resolve(file));
    if (rebuilt.sidecar) {
      try {
        const info = hydrateSidecar(file, rebuilt.sidecar);
        if (info.identity.realPath !== expected) return identityChanged();
        return { ...info, archiveDate: new Date(rebuilt.sidecar.archivedAt) };
      } catch {
        return identityChanged();
      }
    }
    return {
      ...rebuilt.info,
      name: rebuilt.info.name,
      archiveDate: rebuilt.archivedAt
        ? new Date(rebuilt.archivedAt)
        : rebuilt.info.modified,
    };
  }

  private merge(
    rows: { tree: Tree; slug: string; info: CatalogInfo }[],
    filter: ArchiveFilter | undefined,
    scope: Scope,
    cwd: string,
    sources: readonly Tree[],
    completedKeys: ReadonlySet<string>,
    completedTrees: ReadonlySet<Tree>,
    twinHeaders: Map<string, ReturnType<typeof hasSessionHeader>>,
    parentIds: Map<string, string | undefined>,
    localArchiveAvailable: boolean,
    localArchiveRoot: string | undefined,
    allowExternalNativeParents: boolean,
    backend?: NativeFileBackend,
    retainCandidates=false,
  ): CatalogRecord[] {
    const ordered = rows
      .map((row) => {
        const invalid =
          isRemoteCatalogInfo(row.info) && this.invalid.get(row.info.remote);
        return invalid ? { ...row, info: invalid } : row;
      })
      .sort((a, b) => {
        if (a.tree !== b.tree) return a.tree === "live" ? -1 : 1;
        return lexical(a.slug, b.slug) || compareInfo(a.info, b.info);
      });
    noteRead({
      kind: "catalogMerge",
      path: ordered[0]?.info.path ?? "",
      rows: rows.length,
      sorted: ordered.length,
    });
    const facts = new Map<string, CatalogInfo>();
    for (const row of ordered) {
      const key = isRemoteCatalogInfo(row.info)
        ? row.info.path
        : resolve(row.info.path);
      facts.set(key, row.info);
    }
    const parentCandidates: ParentCandidateDescriptor[] = [];
    ordered.forEach((row, index) => {
      const info = row.info;
      if (isRemoteCatalogInfo(info) && !info.actionable) return;
      parentCandidates.push({
        path: info.path,
        remote: isRemoteCatalogInfo(info),
        key: isRemoteCatalogInfo(info)
          ? `${info.remote.layout.slug}/${info.remote.layout.filename}`
          : `${row.slug}/${basename(info.path)}`,
        id: info.id,
        idKnown: true,
        kind: "session",
        preference: index,
      });
    });
    const seen = new Set<RawId>();
    const parentRawIds = new Map<string, RawId>();
    const result: CatalogRecord[] = [];
    for (const row of ordered) {
      const raw = row.info;
      const remote = isRemoteCatalogInfo(raw);
      if (!retainCandidates && raw.id && seen.has(raw.id)) continue;
      if (row.tree === "archive" && filter === "archived") {
        if (remote) {
          const twin = join(
            sessionsRoot(),
            raw.remote.layout.slug,
            raw.remote.layout.filename,
          );
          try {
            const live = realpathSync(sessionsRoot());
            const target = realpathSync(twin);
            if (within(live, target)) {
              let header = twinHeaders.get(twin);
              if (!header) {
                header = hasSessionHeader(twin, sessionsRoot());
                twinHeaders.set(twin, header);
              }
              if (
                header.kind === "session" &&
                header.id &&
                raw.id &&
                header.id === raw.id
              )
                continue;
            }
          } catch {
            /* A missing or inaccessible twin is not a reason to hide a row. */
          }
        } else if (localArchiveAvailable) {
          const twin = twinPaths(raw.path)[1];
          if (twin) {
            try {
              const live = realpathSync(sessionsRoot());
              const target = realpathSync(twin);
              if (target !== raw.identity.realPath && within(live, target)) {
                let header = twinHeaders.get(twin);
                if (!header) {
                  header = hasSessionHeader(twin, sessionsRoot());
                  twinHeaders.set(twin, header);
                }
                if (
                  header.kind === "session" &&
                  header.id &&
                  raw.id &&
                  header.id === raw.id
                )
                  continue;
              }
            } catch {
              /* A missing or inaccessible twin is not a reason to hide a row. */
            }
          }
        }
      }
      if (raw.id) seen.add(raw.id);
      let relation: SessionRelation | undefined;
      let resolvedParentPath: string | null = null;
      let directParent = false;
      if (remote) {
        if (raw.parentSessionPath) {
          const resolution = resolveRelativeParent(raw.parentSessionPath, {
            candidates: parentCandidates,
            includeLocalRoots: true,
            excludePaths: [raw.path],
            headerCache: twinHeaders,
          });
          const parent =
            resolution.status === "matched" ? resolution.path : undefined;
          if (parent) {
            resolvedParentPath = parent;
            const loadedParent =
              facts.get(parent) ?? facts.get(resolve(parent));
            if (loadedParent) {
              parentRawIds.set(resolve(parent), loadedParent.id);
              relation =
                raw.firstEntryId === loadedParent.firstEntryId
                  ? "fork"
                  : "subagent";
            } else {
              let managedRoot: string | undefined;
              if (underRoot(sessionsRoot(), parent) !== undefined)
                managedRoot = sessionsRoot();
              else if (
                localArchiveRoot !== undefined &&
                underRoot(localArchiveRoot, parent) !== undefined
              )
                managedRoot = localArchiveRoot;
              let permitted = false;
              if (managedRoot) {
                try {
                  permitted = statSync(parent).isFile();
                  if (permitted)
                    permitted = within(
                      realpathSync(managedRoot),
                      realpathSync(parent),
                    );
                } catch {
                  permitted = false;
                }
              }
              if (permitted && managedRoot) {
                const parentSidecar =
                  localArchiveRoot !== undefined &&
                  managedRoot === localArchiveRoot
                    ? readSidecar(parent)
                    : undefined;
                if (parentSidecar)
                  parentRawIds.set(
                    resolve(parent),
                    parentSidecar.idPresent
                      ? parentSidecar.idNegativeZero
                        ? -0
                        : parentSidecar.id
                      : undefined,
                  );
                if (!parentSidecar && !parentIds.has(parent))
                  parentIds.set(
                    parent,
                    readFirstEntryId(parent, managedRoot, (id) =>
                      parentRawIds.set(resolve(parent), id),
                    ),
                  );
                const parentId = parentSidecar
                  ? (parentSidecar.firstEntryId ?? undefined)
                  : parentIds.get(parent);
                const parentKnown = Boolean(
                  parentSidecar || hostCapabilities().jsonl,
                );
                relation =
                  parentKnown && raw.firstEntryId === parentId
                    ? "fork"
                    : "subagent";
              } else {
                relation = "subagent";
              }
            }
          }
        }
      } else if (raw.parentSessionPath) {
        if (localArchiveAvailable) {
          const resolved = resolveParentReference(raw.parentSessionPath, {
            candidates: parentCandidates,
            includeLocalRoots: true,
            excludePaths: [raw.path],
            headerCache: twinHeaders,
          });
          const parent = resolved.path;
          if (resolved.status === "ambiguous") {
            resolvedParentPath = null;
            relation = "subagent";
          } else {
            resolvedParentPath = parent ?? null;
            if (parent) {
              const managedRoot =
                underRoot(sessionsRoot(), parent) !== undefined
                  ? sessionsRoot()
                  : localArchiveRoot !== undefined &&
                      underRoot(localArchiveRoot, parent) !== undefined
                    ? localArchiveRoot
                    : undefined;
              let permitted = false;
              try {
                permitted = statSync(parent).isFile();
              } catch {
                /* inaccessible parent */
              }
              if (managedRoot && permitted) {
                try {
                  permitted = within(
                    realpathSync(managedRoot),
                    realpathSync(parent),
                  );
                } catch {
                  permitted = false;
                }
              }
              const loadedParent = facts.get(resolve(parent));
              const parentSidecar =
                permitted &&
                !loadedParent &&
                localArchiveRoot !== undefined &&
                managedRoot === localArchiveRoot
                  ? readSidecar(parent)
                  : undefined;
              if (loadedParent)
                parentRawIds.set(resolve(parent), loadedParent.id);
              else if (parentSidecar)
                parentRawIds.set(
                  resolve(parent),
                  parentSidecar.idPresent
                    ? parentSidecar.idNegativeZero
                      ? -0
                      : parentSidecar.id
                    : undefined,
                );
              const tree =
                managedRoot === sessionsRoot()
                  ? "live"
                : localArchiveRoot !== undefined &&
                    managedRoot === localArchiveRoot
                  ? "archive"
                    : undefined;
              const part = managedRoot
                ? underRoot(managedRoot, parent)
                : undefined;
              const slug = part?.split(/[\\/]/)[0];
              const parentRequested =
                tree !== undefined &&
                sources.includes(tree) &&
                slug !== undefined &&
                (scope === "all" || slug === cwdDirName(cwd));
              if (
                permitted &&
                !loadedParent &&
                !parentSidecar &&
                (!parentRequested ||
                  completedKeys.has(`${tree}\0${slug}`) ||
                  completedTrees.has(tree!)) &&
                !parentIds.has(parent)
              )
                parentIds.set(
                  parent,
                  readFirstEntryId(parent, managedRoot, (id) =>
                    parentRawIds.set(resolve(parent), id),
                  ),
                );
              const parentId = permitted
                ? loadedParent
                  ? loadedParent.firstEntryId
                  : parentSidecar
                    ? (parentSidecar.firstEntryId ?? undefined)
                    : parentIds.get(parent)
                : undefined;
              const parentKnown = Boolean(
                loadedParent || parentSidecar || hostCapabilities().jsonl,
              );
              relation =
                permitted && parentKnown && raw.firstEntryId === parentId
                  ? "fork"
                  : "subagent";
            } else {
              relation =
                resolved.status === "none" &&
                isForeignRelativeParent(raw.parentSessionPath, localArchiveRoot)
                  ? undefined
                  : "subagent";
            }
          }
        } else {
          const resolved = resolveParentReference(raw.parentSessionPath, {
            candidates: parentCandidates,
            includeLocalRoots: true,
            excludePaths: [raw.path],
            headerCache: twinHeaders,
          });
          directParent = resolved.status === "direct";
          const parent =
            resolved.status === "matched" || resolved.status === "direct"
              ? resolved.path
              : undefined;
          if (resolved.status === "ambiguous" || !parent) {
            resolvedParentPath = null;
            relation =
              resolved.status === "none" &&
              isForeignRelativeParent(raw.parentSessionPath, localArchiveRoot)
                ? undefined
                : "subagent";
          } else {
            resolvedParentPath = parent;
            const loadedParent =
              facts.get(parent) ?? facts.get(resolve(parent));
            const remoteParent =
              loadedParent !== undefined && isRemoteCatalogInfo(loadedParent);
            const liveParent = underRoot(sessionsRoot(), parent) !== undefined;
            const externalNativeParent =
              allowExternalNativeParents &&
              row.tree === "live" &&
              resolved.status === "direct" &&
              !liveParent &&
              !hasForeignManagedSessionPath(raw.parentSessionPath);
            let permitted = remoteParent;
            if (!remoteParent) {
              try {
                permitted =
                  statSync(parent).isFile() &&
                  (liveParent || externalNativeParent);
              } catch {
                permitted = false;
              }
              if (permitted && liveParent) {
                try {
                  permitted = within(
                    realpathSync(sessionsRoot()),
                    realpathSync(parent),
                  );
                } catch {
                  permitted = false;
                }
              } else if (permitted && externalNativeParent) {
                try {
                  const physicalParent = realpathSync(parent);
                  permitted =
                    !hasForeignManagedSessionPath(physicalParent) ||
                    underRoot(sessionsRoot(), physicalParent) !== undefined;
                } catch {
                  permitted = false;
                }
              }
            }
            if (permitted) {
              if (loadedParent)
                parentRawIds.set(resolve(parent), loadedParent.id);
              if (!loadedParent && !parentIds.has(parent))
                parentIds.set(
                  parent,
                  readFirstEntryId(
                    parent,
                    liveParent ? sessionsRoot() : undefined,
                    (id) => parentRawIds.set(resolve(parent), id),
                  ),
                );
              const parentId = loadedParent
                ? loadedParent.firstEntryId
                : parentIds.get(parent);
              const parentKnown = Boolean(
                loadedParent || hostCapabilities().jsonl,
              );
              relation =
                parentKnown && raw.firstEntryId === parentId
                  ? "fork"
                  : "subagent";
            } else {
              relation = "subagent";
            }
          }
        }
      }
      result.push({
        ...toRecord(raw, row.tree === "archive", relation),
        ...(retainCandidates && directParent ? { directParent: true } : {}),
        firstEntryId: raw.firstEntryId,
        ...(row.tree === "live" && backend ? {archiveTarget:backend} : {}),
        ...(row.tree === "archive" && backend ? { archiveRef: backend.catalogRef(raw),archiveBackend:backend } : {}),
        resolvedParentPath,
      });
    }
    // A requested parent can be deduplicated in favor of its visible twin.
    // Reuse the loaded raw identity instead of re-reading headers during render.
    const visibleById = new Map(
      result.filter((row) => row.rawId).map((row) => [row.rawId, row]),
    );
    for (const record of result) {
      if (!record.resolvedParentPath) continue;
      const parentId = parentRawIds.get(resolve(record.resolvedParentPath));
      if (!parentId) continue;
      const visible = visibleById.get(parentId);
      let physicalParent: string | undefined;
      if (!isRemoteIdentifier(record.resolvedParentPath)) {
        try {
          physicalParent = realpathSync(record.resolvedParentPath);
        } catch {
          /* unavailable parent */
        }
      }
      const twinMatch =
        localArchiveAvailable &&
        record.observation === undefined &&
        !isRemoteIdentifier(record.resolvedParentPath)
          ? twinPaths(record.resolvedParentPath).some(
              (candidate) =>
                resolve(candidate) === resolve(visible?.info.path ?? "") ||
                resolve(candidate) === visible?.physicalIdentity?.realPath,
            )
          : false;
      const remoteTwinMatch =
        visible !== undefined &&
        (record.observation !== undefined || visible.observation !== undefined) &&
        parseRelativeParentKey(record.resolvedParentPath)?.key ===
          parseRelativeParentKey(visible.info.path)?.key;
      if (
        visible &&
        ((physicalParent !== undefined &&
          visible.physicalIdentity !== undefined &&
          physicalParent === visible.physicalIdentity.realPath) ||
          twinMatch ||
          remoteTwinMatch ||
          resolve(record.resolvedParentPath) === resolve(visible.info.path))
      )
        record.resolvedParentPath = visible.info.path;
    }
    if(retainCandidates)return result;
    return result.sort(
      (a, b) => b.info.modified.getTime() - a.info.modified.getTime(),
    );
  }
}
