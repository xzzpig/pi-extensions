import { renameMounted, type RenameHost } from "./mounted-rename.ts";
import { assertArchiveEntry, executionContext } from "./backend.ts";
import { prepareMountedResume } from "./mounted-resume.ts";
import { noteRead } from "../io-probe.ts";
import { noteGuard } from "../guard-probe.ts";
let nextBody = 0;
import { FileSystemSessionArchiveBackend } from "./file-backend-base.ts";
import { nativeResults, localGroup, pinLiveGroup } from "./batch-move.ts";
import {
  existsSync,
  constants,
  closeSync,
  fstatSync,
  read,
  realpathSync,
  statSync,
  lstatSync,
} from "node:fs";
import { join } from "node:path";
import { sessionsRoot, cwdDirName, underRoot } from "../../paths.ts";
import {
  hydrateSidecar,
  readSidecar,
  rebuildSidecar,
} from "../archive-sidecar.ts";
import {
  matchesIdentity,
  sameFile,
  managedSessionPath,
  regularSession,
  fileIdentity,
} from "../file-identity.ts";
import { isSessionName, type LiteSessionInfo } from "../lite-session-info.ts";
import { openVerified } from "../safe-read.ts";
import { verifiedDirectoryEntries } from "./file-catalog.ts";
import {
  parseRelativeParentKey,
  readOnlyManagedSessionPath,
} from "../relative-parent.ts";
import { beginMutation } from "../mutation-log.ts";
import { planFileSubtree } from "./file-plan.ts";
import {
  runArchiveWithResultImpl,
  archiveSessionFileImpl,
  restoreSessionFileImpl,
  forgetAfterMutation,
} from "../archive-with-mutation.ts";
import {
  resolvedProspective,
  localLibraryId,
  localArchiveRoot,
  type LocalArchiveLocation,
} from "./config.ts";

import { LocalFileSystem } from "./local-filesystem.ts";
import type {
  ArchiveContext,
  ArchivedSession,
  ArchivedSessionRef,
  ArchivePlan,
  ArchiveQuery,
  ArchiveRequest,
  ArchiveItemResult,
} from "./backend.ts";
import type { SessionMetadata } from "./payload.ts";

export function metadataFromInfo(
  info: LiteSessionInfo,
  origin: string,
  archivedAt: Date,
): SessionMetadata {
  return {
    origin,
    cwd: info.cwd,
    created: info.created,
    modified: info.modified,
    archivedAt,
    name: info.name,
    messageCount: info.messageCount,
    firstMessage: info.firstMessage,
    firstEntryId: info.firstEntryId,
    ...(info.idPresent ? { id: info.id } : {}),
    ...(info.parentSessionPath !== undefined
      ? { parentSession: info.parentSessionPath }
      : {}),
  };
}

function revision({
  dev,
  ino,
  mtimeMs,
  size,
  ctimeMs,
}: Omit<LiteSessionInfo["identity"], "realPath">) {
  return JSON.stringify([dev, ino, mtimeMs, size, ctimeMs]);
}

export class LocalArchiveBackend extends FileSystemSessionArchiveBackend {
  private checkedPath(ref: ArchivedSessionRef) {
    const path = this.file(ref);
    if (!regularSession(path, this.root()))
      throw new Error("Invalid session source");
    if (ref.revision !== revision(statSync(path)))
      throw new Error("Archive identity changed");
    return path;
  }
  private boundRecord(record: import("../../types.ts").SessionRecord) {
    // Legacy direct command callers supply an unbound local file, not a catalog row.
    if (!record.archiveRef) {
      if (
        record.archiveBackend ||
        !regularSession(record.info.path, this.root())
      )
        throw new Error("Missing archive reference");
      return record;
    }
    const path = this.checkedPath(record.archiveRef);
    return { ...record, info: { ...record.info, path } };
  }
  canActSync(ref: ArchivedSessionRef) {
    try {
      this.checkedPath(ref);
      return true;
    } catch {
      return false;
    }
  }
  planSync(
    ref: ArchivedSessionRef,
    kind: import("../subtree-plan.ts").OperationKind,
    current?: string,
  ): import("../subtree-plan.ts").SubtreePlan {
    try {
      const path = this.checkedPath(ref);
      return planFileSubtree(
        this.descriptor,
        path,
        kind,
        current ? [current] : [],
        current,
        fileIdentity(path),
      );
    } catch {
      return { kind: "refused", reason: "invalid-destination" };
    }
  }
  prepareNativeResume(
    record: import("../../types.ts").SessionRecord,
    current: () => string | undefined,
    mutation: import("../mutation-log.ts").MutationScope,
  ) {
    return prepareMountedResume(this.boundRecord(record), current, mutation);
  }
  renameSync(
    record: import("../../types.ts").SessionRecord,
    name: string,
    mutation: import("../mutation-log.ts").MutationScope,
    write: typeof import("../../rename.ts").renameSessionFile,
    host: RenameHost,
  ) {
    return renameMounted(this.boundRecord(record), name, mutation, write, host);
  }
  deleteSync(
    record: import("../../types.ts").SessionRecord,
    options: import("../../delete.ts").DeleteOptions,
    write: typeof import("../../delete.ts").deleteSessionFile,
  ) {
    record = this.boundRecord(record);
    return write(record.info.path, {
      ...options,
      deleteScope: this.descriptor.capabilities.deleteScope,
      expectedIdentity: record.physicalIdentity,
    });
  }
  async toggleMounted(
    {
      record,
      current: currentFile,
      mutation,
    }: import("./backend.ts").MountedAction,
    defer: () => boolean,
  ) {
    this.root();
    let moved: string[] = [];
    let deferred = false;
    const tree = record.archived ? this.root() : sessionsRoot();
    if (record.archived) record = this.boundRecord(record);
    if (
      !regularSession(record.info.path, tree) ||
      (record.physicalIdentity &&
        !matchesIdentity(record.info.path, record.physicalIdentity))
    )
      mutation.refuse("invalid-destination");
    else {
      const protect = currentFile === undefined ? [] : [currentFile];
      if (
        !record.archived &&
        currentFile !== undefined &&
        sameFile(record.info.path, currentFile)
      ) {
        deferred = defer();
      } else if (
        record.archived &&
        currentFile !== undefined &&
        sameFile(record.info.path, currentFile)
      ) {
        mutation.refuse("current");
      } else if (record.archived) {
        moved = restoreSessionFileImpl(record.info.path, {
          protect,
          mutation,
          expectedIdentity: record.physicalIdentity,
        });
      } else {
        moved = archiveSessionFileImpl(record.info.path, {
          name: record.info.name,
          protect,
          mutation,
          expectedIdentity: record.physicalIdentity,
        });
      }
    }
    return { moved, deferred };
  }
  checkMounted(record: import("../../types.ts").SessionRecord) {
    const ref = record.archiveRef;
    if (!ref) return;
    this.checkedPath(ref);
  }
  containsSession(file: string) {
    return (
      underRoot(this.root(), file) !== undefined ||
      managedSessionPath(file, this.root()) !== undefined
    );
  }
  archivePendingSync(
    file: string,
    id: string,
    name: string | undefined,
    protect: string[],
  ) {
    if (this.containsSession(file) || !existsSync(file)) return;
    const managed = managedSessionPath(file, sessionsRoot());
    if (!managed) throw new Error("Invalid session destination");
    return runArchiveWithResultImpl(managed, { name, pendingKey: id, protect });
  }
  readonly location: LocalArchiveLocation;
  constructor(location: LocalArchiveLocation, fs = new LocalFileSystem()) {
    super(
      {
        id: localLibraryId(location.root),
        displayName: location.root,
        capabilities: {
          rename: true,
          batchPreview: "verified",
          nativeMove: true,
          deleteScope: "local-pair",
        },
      },
      fs,
    );
    this.location = location;
  }
  loadCatalog(
    catalog: import("./file-catalog.ts").FileCatalog,
    scope: import("../../types.ts").Scope,
    cwd: string,
    options: import("./file-catalog.ts").CatalogOptions,
  ) {
    return catalog.loadFiles(scope, cwd, options, this);
  }
  catalogRef(info: import("./file-catalog.ts").CatalogInfo) {
    if (!info.identity) throw new Error("Expected local session");

    const key = underRoot(this.location.root, info.path);
    if (!key) throw new Error("Invalid archive session");
    return this.reference(key, revision(info.identity));
  }
  private root() {
    if (localLibraryId(localArchiveRoot()) !== this.descriptor.id)
      throw new Error("Archive library changed");
    return this.location.root;
  }
  private file(ref: ArchivedSessionRef) {
    return join(this.root(), this.key(ref).key);
  }

  private async inspect(
    file: string,
    { signal }: ArchiveContext,
    readOnly = true,
  ): Promise<ArchivedSession> {
    signal?.throwIfAborted();
    const root = this.root();
    const key = underRoot(root, file);
    if (!key || !readOnlyManagedSessionPath(file, root))
      throw new Error("Invalid archive session");
    const physical = realpathSync(file);
    const stat = await this.fs.stat(physical, { signal });
    this.root();
    if (realpathSync(file) !== physical)
      throw new Error("Archive identity changed");
    if (!stat?.version) throw new Error("Missing archive session");
    const sidecar = readSidecar(file);
    const result = sidecar
      ? { info: hydrateSidecar(file, sidecar), archivedAt: sidecar.archivedAt }
      : await rebuildSidecar(file, { signal, readOnly });
    const ref = result.info
      ? this.catalogRef(result.info)
      : this.reference(key, stat.version);
    if (
      (await this.fs.stat(physical, { signal }))?.version !== stat.version ||
      realpathSync(file) !== physical
    )
      throw new Error("Archive identity changed");
    this.root();
    if (!result.info)
      return { ref, integrity: "invalid", error: "Invalid session metadata" };
    return {
      ref,
      integrity: "valid",
      metadata: metadataFromInfo(
        result.info,
        key,
        result.archivedAt ? new Date(result.archivedAt) : result.info.modified,
      ),
    };
  }

  async *listSessions(query: ArchiveQuery = {}) {
    const root = this.root();
    if (!(await this.fs.stat(resolvedProspective(root), query))?.directory)
      return;
    this.root();
    const slugs =
      query.cwd !== undefined
        ? [cwdDirName(query.cwd)]
        : verifiedDirectoryEntries(root, root)
            .filter((e) => e.isDirectory() || e.isSymbolicLink())
            .map((e) => e.name);
    for (const slug of slugs) {
      const dir = join(root, slug);
      if (!regularDirectory(dir, root)) continue;
      for (const entry of verifiedDirectoryEntries(dir, root)) {
        query.signal?.throwIfAborted();
        const file = join(dir, entry.name);
        if (
          !isSessionName(entry.name) ||
          !readOnlyManagedSessionPath(file, root)
        )
          continue;
        yield await this.inspect(file, query, query.readOnly ?? false);
      }
    }
  }
  async getSession(ref: ArchivedSessionRef, context: ArchiveContext = {}) {
    const entry = await this.inspect(this.file(ref), context);
    if (entry.ref.revision !== ref.revision)
      throw new Error("Archive identity changed");
    return entry;
  }
  private verifyDescriptor(ref: ArchivedSessionRef, fd: number) {
    const file = this.file(ref);
    const stat = fstatSync(fd),
      path = realpathSync(`/proc/self/fd/${fd}`);
    if (
      !stat.isFile() ||
      !underRoot(realpathSync(this.root()), path) ||
      !matchesIdentity(file, {
        realPath: path,
        dev: stat.dev,
        ino: stat.ino,
      }) ||
      revision(stat) !== ref.revision
    )
      throw new Error("Archive identity changed");
  }
  bodyDependency(ref: ArchivedSessionRef) {
    const path = this.file(ref),
      physical = realpathSync(path);
    const stat = statSync(path);
    const { dev, ino } = stat;
    if (revision(stat) !== ref.revision)
      throw new Error("Archive identity changed");
    return (
      paths: ReadonlySet<string>,
      inodes: ReadonlySet<string>,
      directories: boolean,
    ) => {
      if (paths.has(path) || paths.has(physical) || inodes.has(`${dev}:${ino}`))
        return true;
      if (directories)
        for (const dir of paths)
          if (underRoot(dir, path) || underRoot(dir, physical)) return true;
      return false;
    };
  }
  verifyCachedRevision(ref: ArchivedSessionRef) {
    let fd: number | undefined;
    try {
      fd = openVerified(this.file(ref), constants.O_RDONLY);
      this.verifyDescriptor(ref, fd);
      return true;
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  async *readSession(ref: ArchivedSessionRef, context: ArchiveContext = {}) {
    context.signal?.throwIfAborted();
    const file = this.file(ref);
    const scanId = `archive-body-${++nextBody}`,
      requestId = context.requestId ?? scanId;
    noteRead({ kind: "scan", path: file, scanId, requestId });
    noteRead({ kind: "fullTextVerifyTask", path: file, source: "scan" });
    noteGuard({
      kind: "full-text-before-open",
      path: file,
      physical: realpathSync(file),
    });
    const fd = openVerified(file, constants.O_RDONLY);
    try {
      for (;;) {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        const next = () => {
          context.signal?.throwIfAborted();
          this.verifyDescriptor(ref, fd);
          noteRead({ kind: "readStart", path: file, scanId, requestId });
          return new Promise<number>((done, fail) =>
            read(fd, buffer, 0, buffer.length, null, (err, n) =>
              err ? fail(err) : done(n),
            ),
          );
        };
        const n = context.readBlock
          ? await context.readBlock(next)
          : await next();
        context.signal?.throwIfAborted();
        this.verifyDescriptor(ref, fd);
        noteRead({
          kind: "readBlock",
          path: file,
          scanId,
          requestId,
          bytesRead: n,
        });
        if (!n) return;
        yield buffer.subarray(0, n);
      }
    } finally {
      closeSync(fd);
    }
  }
  async findParentCandidates(
    origins: readonly string[],
    context: ArchiveContext = {},
  ) {
    const result: ArchivedSession[] = [];
    for (const origin of new Set(origins)) {
      const key = parseRelativeParentKey(origin);
      if (!key) continue;
      const file = join(this.root(), key.key);
      if (readOnlyManagedSessionPath(file, this.root()))
        result.push(await this.inspect(file, context));
    }
    return result;
  }
  async rename(
    ref: ArchivedSessionRef,
    name: string,
    context: ArchiveContext = {},
  ) {
    const { renameSessionFileImpl } = await import("../rename-session.ts");
    assertArchiveEntry(await this.getSession(ref, context), ref);
    const file = this.file(ref);
    if (!renameSessionFileImpl(file, name, undefined, fileIdentity(file)))
      throw new Error("Rename refused");
    return this.inspect(file, context, false);
  }

  /** Use the native tree mover once, never a series of independent file copies. */
  async prepare(
    request: ArchiveRequest,
    context: ArchiveContext = {},
  ): Promise<ArchivePlan> {
    const published = (path: string) => {
      const key = underRoot(this.root(), path);
      if (!key || !regularSession(path, this.root()))
        throw new Error("Invalid published session");
      return this.reference(key, revision(statSync(path)));
    };
    if (request.action === "archive" && context.beforeWrite)
      return localGroup(
        this.descriptor.id,
        request,
        context,
        () => this.root(),
        published,
      );
    const { action } = request;
    const sources =
      request.action === "archive"
        ? [...request.sources]
        : request.records.map((ref) => this.file(ref));
    const selected = sources[0];
    if (!selected) throw new Error("Empty session group");
    const protect = request.protect ?? [];
    const expected = fileIdentity(selected);
    if (!expected) throw new Error("Missing source");
    const physical = sources.map((file) => realpathSync(file));
    const approved = new Set(physical);
    const recheck = action === "archive" ? pinLiveGroup(sources) : undefined;
    const check = async (ctx: ArchiveContext) => {
      this.root();
      recheck?.();
      if (request.action !== "archive")
        for (const ref of request.records)
          assertArchiveEntry(await this.getSession(ref, ctx), ref);
      ctx.signal?.throwIfAborted();
      const plan = planFileSubtree(
        this.descriptor,
        selected,
        action,
        protect,
        undefined,
        expected,
      );
      if (plan.kind !== "ok")
        throw new Error(plan.kind === "refused" ? plan.reason : "deferred");
      const members = plan.paths.filter(
        (file) =>
          action !== "delete" ||
          underRoot(realpathSync(this.root()), file) !== undefined,
      );
      if (
        members.length !== approved.size ||
        members.some((file) => !approved.has(file))
      )
        throw new Error("Session group changed");
    };
    await check(context);
    return {
      backendId: this.descriptor.id,
      action,
      execute: async (extra) => {
        const ctx = executionContext(context, extra);
        const remove =
          action === "delete"
            ? (await import("../delete-with-mutation.ts")).deleteSessionFileImpl
            : undefined;
        await check(ctx);
        // A later member's async inspection can race an in-place rewrite of an earlier one.
        if (request.action !== "archive")
          for (const ref of request.records) this.checkedPath(ref);
        recheck?.();
        const mutation = beginMutation();
        const options = { mutation, expectedIdentity: expected, protect };
        const groups = new Map<string, readonly string[]>();
        const deleted = new Set<string>();
        const failed = new Set<string>();
        let failure: unknown;
        try {
          if (remove) {
            const result = remove(selected, {
              ...options,
              onDeleteGroup: (source, paths) => groups.set(source, paths),
            });
            for (const path of result.deleted) deleted.add(path);
            for (const path of result.failed) failed.add(path);
            if (result.failed.length) mutation.markPartial();
          } else
            (action === "archive"
              ? archiveSessionFileImpl
              : restoreSessionFileImpl)(selected, options);
        } catch (error) {
          failure = error;
        }
        const log = mutation.endMutation();
        forgetAfterMutation(log);
        const results: ArchiveItemResult[] =
          request.action !== "delete"
            ? nativeResults(
                request,
                physical,
                mutation,
                log,
                published,
                failure,
              )
            : request.records.map((source, i) => {
                const path = physical[i]!;
                const targets = groups.get(path) ?? [path];
                const residuals = targets.filter(
                  (file) => failed.has(file) || !deleted.has(file),
                );
                if (!residuals.length) return { source, status: "completed" };
                return {
                  source,
                  status:
                    targets.some((file) => deleted.has(file)) ||
                    log.mutationUncertain
                      ? "partial"
                      : "failed",
                  stage: "delete",
                  error: String(
                    failure ?? log.refusal ?? "Incomplete session deletion",
                  ),
                  residuals,
                };
              });
        ctx.progress?.(
          results.filter((r) => r.status === "completed").length,
          results.length,
        );
        return results;
      },
    };
  }
}

function regularDirectory(dir: string, root: string) {
  try {
    return (
      lstatSync(dir).isDirectory() &&
      underRoot(realpathSync(root), realpathSync(dir)) !== undefined
    );
  } catch {
    return false;
  }
}
