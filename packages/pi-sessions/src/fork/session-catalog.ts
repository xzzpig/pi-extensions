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
  archiveRoot,
  cwdDirName,
  sessionIdFromFile,
  sessionsRoot,
  twinPaths,
  underRoot,
} from "../paths.ts";
import type {
  ArchiveFilter,
  Scope,
  SessionRecord,
  SessionRelation,
} from "../types.ts";
import {
  forgetScanCache,
  hasSessionHeader,
  isSessionName,
  readFirstEntryId,
  readLiteSessionInfo,
  type LiteSessionInfo,
  type RawId,
} from "./lite-session-info.ts";
import { noteRead } from "./io-probe.ts";
import { noteGuard } from "./guard-probe.ts";
import { authoritativeParentPath } from "./parent-candidates.ts";
import {
  hydrateSidecar,
  readSidecar,
  rebuildSidecar,
} from "./archive-sidecar.ts";
import { hostCapabilities } from "./host-capabilities.ts";

type CatalogInfo = LiteSessionInfo & { archiveDate?: Date };

export interface CatalogRecord extends SessionRecord {
  rawId: RawId;
  titleText: string;
  physicalIdentity: LiteSessionInfo["identity"];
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

export function assertDistinctSessionRoots(): void {
  const live = resolvedProspective(sessionsRoot());
  const archived = resolvedProspective(archiveRoot());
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

function compareInfo(a: LiteSessionInfo, b: LiteSessionInfo): number {
  const av = Number.isNaN(a.modified.getTime())
    ? -Infinity
    : a.modified.getTime();
  const bv = Number.isNaN(b.modified.getTime())
    ? -Infinity
    : b.modified.getTime();
  if (av !== bv) return av > bv ? -1 : 1;
  return (
    lexical(a.identity.realPath, b.identity.realPath) || lexical(a.path, b.path)
  );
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
    physicalIdentity: raw.identity,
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

export class SessionCatalog {
  private readonly entries = new Map<string, CatalogInfo[]>();
  private readonly membership = new Map<Tree, string[]>();
  private readonly pendingWrites = new Set<string>();
  private warnedCapability = false;
  private warnedIdentity = false;

  forgetAll(): void {
    this.entries.clear();
    this.membership.clear();
    this.pendingWrites.clear();
  }

  isPending(file: string): boolean {
    return this.pendingWrites.has(resolve(file));
  }

  forgetMembership(tree: Tree): void {
    this.membership.delete(tree);
  }

  forget(paths: readonly string[]): void {
    const targetDirs = new Set(paths.map((path) => resolve(dirname(path))));
    for (const path of paths) {
      try {
        targetDirs.add(realpathSync(dirname(path)));
      } catch {
        /* Removed parent paths retain their lexical fallback. */
      }
    }
    const inodes = new Set<string>();
    for (const path of paths) {
      try {
        const stat = statSync(path);
        if (stat.isFile()) inodes.add(`${stat.dev}:${stat.ino}`);
      } catch {
        /* Removed paths can still be matched against cached identities. */
      }
    }
    for (const infos of this.entries.values())
      for (const info of infos)
        if (
          paths.some(
            (path) =>
              resolve(path) === info.path ||
              resolve(path) === info.identity.realPath,
          )
        )
          inodes.add(`${info.identity.dev}:${info.identity.ino}`);
    for (const [key, infos] of this.entries) {
      for (const info of infos) {
        if (
          paths.some(
            (path) =>
              resolve(path) === info.path ||
              resolve(path) === info.identity.realPath,
          )
        )
          forgetScanCache(info.path);
      }
      const [, slug] = key.split("\0");
      const root = key.startsWith("live\0") ? sessionsRoot() : archiveRoot();
      let physical: string | undefined;
      try {
        physical = realpathSync(join(root, slug!));
      } catch {
        /* removed directory */
      }
      if (
        targetDirs.has(resolve(join(root, slug!))) ||
        (physical && targetDirs.has(physical)) ||
        infos.some(
          (info) =>
            inodes.has(`${info.identity.dev}:${info.identity.ino}`) ||
            paths.some(
              (path) =>
                resolve(path) === info.path ||
                resolve(path) === info.identity.realPath,
            ),
        )
      ) {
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

  async load(
    scope: Scope,
    cwd: string,
    options: CatalogOptions = {},
  ): Promise<CatalogRecord[]> {
    assertDistinctSessionRoots();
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
          assertDistinctSessionRoots();
          return read();
        };
        return options.readBlock
          ? options.readBlock(guardedRead)
          : guardedRead();
      },
    };
    const sources = options.sources ?? ["live", "archive"];
    const loaded: { tree: Tree; slug: string; info: CatalogInfo }[] = [];
    const completedKeys = new Set<string>();
    const completedTrees = new Set<Tree>();
    const twinHeaders = new Map<string, ReturnType<typeof hasSessionHeader>>();
    const infos = (): CatalogRecord[] =>
      this.merge(
        loaded,
        options.archiveFilter,
        scope,
        cwd,
        sources,
        completedKeys,
        completedTrees,
        twinHeaders,
      );
    for (const tree of sources) {
      options.signal?.throwIfAborted();
      assertDistinctSessionRoots();
      const root = tree === "live" ? sessionsRoot() : archiveRoot();
      const slugs =
        scope === "current" ? [cwdDirName(cwd)] : this.slugs(tree, root);
      for (const slug of slugs) {
        options.signal?.throwIfAborted();
        assertDistinctSessionRoots();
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
            assertDistinctSessionRoots();
            const batch: CatalogInfo[] = [];
            for (const info of items.slice(offset, offset + 32)) {
              options.signal?.throwIfAborted();
              const pending = tree === "archive" && this.isPending(info.path);
              const current = pending
                ? await this.archiveInfo(info.path, guardedOptions, requestId)
                : info;
              if (pending) {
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
            await options.onProgress?.(infos(), {
              loaded: Math.min(offset + 32, total),
              total,
              phase: tree,
            });
            await new Promise<void>((done) => setImmediate(done));
          }
          options.signal?.throwIfAborted();
          assertDistinctSessionRoots();
          completedKeys.add(key);
          if (total === 0)
            await options.onProgress?.(infos(), {
              loaded: 0,
              total: 0,
              phase: tree,
            });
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
            for (let start = 0; start < batch.length; start += 10) {
              options.signal?.throwIfAborted();
              assertDistinctSessionRoots();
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
              assertDistinctSessionRoots();
              for (const info of results)
                if (info) {
                  items.push(info);
                  loaded.push({ tree, slug, info });
                }
            }
            await options.onProgress?.(infos(), {
              loaded: Math.min(offset + batch.length, files.length),
              total: files.length,
              phase: tree,
            });
            await new Promise<void>((done) => setImmediate(done));
          }
          options.signal?.throwIfAborted();
          assertDistinctSessionRoots();
          if (directoryIdentity(directory, root) === directoryId) {
            this.entries.set(key, items);
          }
          completedKeys.add(key);
        }
      }
      completedTrees.add(tree);
    }
    options.signal?.throwIfAborted();
    assertDistinctSessionRoots();
    return infos();
  }

  private async archiveInfo(
    file: string,
    options: CatalogOptions,
    requestId: string,
  ): Promise<CatalogInfo | undefined> {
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
  ): CatalogRecord[] {
    const ordered = [...rows].sort((a, b) => {
      if (a.tree !== b.tree) return a.tree === "live" ? -1 : 1;
      return lexical(a.slug, b.slug) || compareInfo(a.info, b.info);
    });
    const facts = new Map(
      ordered.map((row) => [resolve(row.info.path), row.info]),
    );
    const seen = new Set<RawId>();
    const parentIds = new Map<string, string | undefined>();
    const parentRawIds = new Map<string, RawId>();
    const result: CatalogRecord[] = [];
    for (const row of ordered) {
      const raw = row.info;
      if (raw.id && seen.has(raw.id)) continue;
      if (row.tree === "archive" && filter === "archived") {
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
      if (raw.id) seen.add(raw.id);
      let relation: SessionRelation | undefined;
      let resolvedParentPath: string | null = null;
      if (raw.parentSessionPath) {
        const parent = authoritativeParentPath(raw.parentSessionPath);
        resolvedParentPath = parent ?? null;
        if (parent) {
          const managedRoot =
            underRoot(sessionsRoot(), parent) !== undefined
              ? sessionsRoot()
              : underRoot(archiveRoot(), parent) !== undefined
                ? archiveRoot()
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
            permitted && !loadedParent && managedRoot === archiveRoot()
              ? readSidecar(parent)
              : undefined;
          if (loadedParent) parentRawIds.set(resolve(parent), loadedParent.id);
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
              : managedRoot === archiveRoot()
                ? "archive"
                : undefined;
          const part = managedRoot ? underRoot(managedRoot, parent) : undefined;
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
          relation = "subagent";
        }
      }
      result.push({
        ...toRecord(raw, row.tree === "archive", relation),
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
      try {
        physicalParent = realpathSync(record.resolvedParentPath);
      } catch {
        /* unavailable parent */
      }
      if (
        visible &&
        (physicalParent === visible.physicalIdentity?.realPath ||
          twinPaths(record.resolvedParentPath).some(
            (candidate) =>
              resolve(candidate) === resolve(visible.info.path) ||
              resolve(candidate) === visible.physicalIdentity?.realPath,
          ))
      )
        record.resolvedParentPath = visible.info.path;
    }
    return result.sort(
      (a, b) => b.info.modified.getTime() - a.info.modified.getTime(),
    );
  }
}
