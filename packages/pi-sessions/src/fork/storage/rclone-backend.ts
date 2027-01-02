import { executionContext } from "./backend.ts";
import { SnapshotReader, fileSnapshot } from "./file-snapshot.ts";
import { archiveCacheKey } from "./backend.ts";
import { checkCompanions } from "./remote-companion-check.ts";
import { FileSystemSessionArchiveBackend } from "./file-backend-base.ts";
import { transferGroup, transferFailure } from "./batch-move.ts";
import { PassThrough } from "node:stream";
import { cwdDirName } from "../../paths.ts";
import { parseRelativeParentKey } from "../relative-parent.ts";
import {
  toggleTransfer,
  preflightRemoteArchiveSources,
} from "./transfer-operations.ts";
import type {
  MountedAction,
  ArchiveContext,
  ArchiveItemResult,
  ArchivePlan,
  ArchiveQuery,
  ArchiveRequest,
  ArchivedSession,
  ArchivedSessionRef,
} from "./backend.ts";
import { withLiveDiscovery, type RcloneArchiveLocation } from "./config.ts";

import { RcloneFileSystem } from "./rclone-filesystem.ts";
import {
  listRemoteSlugs,
  listRemoteSessions,
  probeRemoteParents,
  type RemoteCatalogEntry,
} from "./remote-catalog.ts";
import { recheckRemoteGroup, archiveSessionToRemote } from "./remote.ts";
import {
  recordRemoteRestoreProgress,
  RemoteRestoreError,
  RemoteDeleteError,
  remotePreflightFailure,
  deleteRemoteSubtree,
  planRemoteDelete,
  planRemoteRestore,
  restoreRemoteSubtree,
} from "./remote-actions.ts";

export class RcloneArchiveBackend extends FileSystemSessionArchiveBackend {
  readonly snapshotReader: SnapshotReader;
  readonly location: RcloneArchiveLocation;
  readonly files: RcloneFileSystem;
  constructor(location: RcloneArchiveLocation, files: RcloneFileSystem) {
    super(
      {
        id: `rclone:${location.target}`,
        displayName: `rclone://${location.remote}/${location.directory}`,
        capabilities: {
          rename: false,
          batchPreview: "deferred",
          deleteScope: "selected-side",
        },
      },
      files,
    );
    this.location = location;
    this.files = files;
    this.snapshotReader = new SnapshotReader({ remoteClient: files.client });
  }

  async verifyOpen(
    token: import("./backend.ts").ArchiveObservation,
    signal: AbortSignal,
  ) {
    const { verifyForOpen } = await import("./file-interaction.ts");
    return verifyForOpen(token, signal, this);
  }
  async planObserved(
    token: import("./backend.ts").ArchiveObservation,
    kind: import("../subtree-plan.ts").OperationKind,
    interactive: import("./remote-companion-check.ts").InteractiveCheck,
    signal: AbortSignal,
    current?: string,
  ) {
    const { planFileRecord } = await import("./file-interaction.ts");
    return planFileRecord(token, kind, interactive, signal, current, this);
  }
  toggleMounted(action: MountedAction, defer: () => boolean) {
    return withLiveDiscovery(!action.record.archived, () =>
      toggleTransfer(this, action, defer),
    );
  }
  async deleteMounted({ record, interactive }: MountedAction) {
    const remote = fileSnapshot(record.observation);
    if (!remote?.summary || record.actionable === false)
      throw new Error("Invalid session destination");
    return deleteRemoteSubtree(
      this.files.client,
      remote.location,
      { slug: remote.layout.slug, filename: remote.layout.filename },
      { expected: remote, interactive },
    );
  }
  async restoreMounted(
    { record, current: currentFile, mutation, interactive }: MountedAction,
    pendingCleanupFailures: string[],
  ) {
    const remote = fileSnapshot(record.observation);
    if (!remote || record.actionable === false || !remote.summary)
      throw new Error(remote?.error ?? "Remote session is unavailable");
    if (!remote.summary.idPresent || typeof remote.summary.id !== "string")
      throw new Error("Session cannot be opened by the host");

    const client = this.files.client;
    const key = {
      slug: remote.layout.slug,
      filename: remote.layout.filename,
    };

    let outcome;
    try {
      outcome = await restoreRemoteSubtree(client, remote.location, key, {
        expected: remote,
        interactive,
        ...(currentFile === undefined ? {} : { protect: [currentFile] }),
      });
    } catch (error) {
      if (error instanceof RemoteRestoreError) {
        pendingCleanupFailures.push(
          ...recordRemoteRestoreProgress(mutation, error.partial, error.report),
        );
        throw error;
      }
      throw remotePreflightFailure(
        "restore",
        [remote.layout.localJsonlPath],
        [remote.layout.jsonlPath, remote.layout.summaryPath],
        error,
      );
    }
    if (outcome.kind === "refused") {
      throw new Error(
        outcome.reason === "protected"
          ? "A protected file cannot be moved"
          : outcome.reason === "live-exists"
            ? "A live session occupies the destination; restore was refused"
            : outcome.reason === "current"
              ? "Cannot restore the currently active session"
              : "Invalid session destination",
      );
    }
    const installed = outcome.installedJsonl[0];
    const installedResult = outcome.results[0];
    if (!installed || !installedResult)
      throw new Error("Session restore was refused");
    pendingCleanupFailures.push(
      ...recordRemoteRestoreProgress(mutation, outcome),
    );
    if (pendingCleanupFailures.length > 0) mutation.markPartial();
    const identity = installedResult.installed.identity;
    const sdkHeaderId = installedResult.installed.sdkHeaderId;
    return { installed, identity, sdkHeaderId, expectedId: remote.summary.id };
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
    if (!("remote" in info)) throw new Error("Expected remote session");
    return this.describe({ ...info.remote, jsonl: info.remote.jsonl ?? {} })
      .ref;
  }
  describe(entry: RemoteCatalogEntry): ArchivedSession {
    const { layout, summary: s, error, jsonl, summaryFile } = entry;
    const origin = `${layout.slug}/${layout.filename}`;
    const ref = this.reference(origin, JSON.stringify([s, jsonl, summaryFile]));
    if (!s || error)
      return {
        ref,
        integrity: "invalid",
        error: error ?? "Invalid archive metadata",
      };
    return {
      ref,
      integrity: "unchecked",
      metadata: {
        origin,
        cwd: s.cwd,
        created: new Date(s.created ?? NaN),
        modified: new Date(s.modified ?? NaN),
        archivedAt: new Date(s.archivedAt),
        name: s.name ?? undefined,
        messageCount: s.messageCount,
        firstMessage: s.firstMessage ?? undefined,
        firstEntryId: s.firstEntryId ?? undefined,
        ...(s.idPresent ? { id: s.idNegativeZero ? -0 : s.id } : {}),
        ...(s.parentPresent ? { parentSession: s.parentSessionPath } : {}),
      },
    };
  }

  async *listSessions(query: ArchiveQuery = {}) {
    const { client } = this.files;
    const slugs =
      query.cwd === undefined
        ? await listRemoteSlugs(client, this.location, query)
        : [cwdDirName(query.cwd)];
    for (const slug of slugs) {
      const rows = new PassThrough({ objectMode: true });
      const controller = new AbortController();
      const signal = query.signal
        ? AbortSignal.any([controller.signal, query.signal])
        : controller.signal;
      const load = listRemoteSessions(client, this.location, slug, {
        signal,
        onBrowseCount: () => {},
        onBatch: (batch) => {
          for (const entry of batch) rows.write(this.describe(entry));
        },
      }).then(
        () => rows.end(),
        (e) => rows.destroy(e),
      );
      try {
        for await (const row of rows) yield row as ArchivedSession;
      } finally {
        controller.abort();
        await load;
      }
    }
  }

  private async observe(ref: ArchivedSessionRef, context: ArchiveContext) {
    const { slug, filename } = this.key(ref);
    const [entry] = await probeRemoteParents(
      this.files.client,
      this.location,
      slug,
      [filename],
      context.signal,
    );
    if (
      !entry ||
      entry.error ||
      !entry.summary ||
      this.describe(entry).ref.revision !== ref.revision
    )
      throw new Error(entry?.error ?? "Archive identity changed");
    return entry;
  }
  async getSession(ref: ArchivedSessionRef, context: ArchiveContext = {}) {
    const entry = await this.observe(ref, context);
    await checkCompanions(
      this.files.client,
      { layout: entry.layout, summary: entry.summary! },
      context.signal,
    );
    return { ...this.describe(entry), integrity: "valid" as const };
  }
  async *readSession(ref: ArchivedSessionRef, context: ArchiveContext = {}) {
    const { layout, summary } = await this.observe(ref, context);
    await checkCompanions(
      this.files.client,
      { layout, summary: summary! },
      context.signal,
    );
    const size = summary!.jsonl.size;
    let offset = 0;
    const controller = new AbortController();
    const signal = context.signal
      ? AbortSignal.any([controller.signal, context.signal])
      : controller.signal;
    const stream = new PassThrough();
    const transfer = this.files
      .stream(
        layout.jsonlPath,
        (chunk) => {
          offset += chunk.length;
          if (offset > size)
            throw new Error("Remote session body exceeded summary size");
          stream.write(chunk);
        },
        { signal },
      )
      .then(
        () => stream.end(),
        (error) => stream.destroy(error),
      );
    try {
      yield* stream;
      if (offset !== size)
        throw new Error("Remote session body ended before summary size");
    } finally {
      controller.abort();
      await transfer;
    }
  }
  async findParentCandidates(
    origins: readonly string[],
    context: ArchiveContext & { exact?: boolean } = {},
  ) {
    const groups = new Map<string, Set<string>>();
    for (const origin of origins) {
      const key = parseRelativeParentKey(origin);
      if (!key) continue;
      const names = groups.get(key.slug) ?? new Set<string>();
      names.add(key.filename);
      groups.set(key.slug, names);
    }
    const result: ArchivedSession[] = [];
    for (const [slug, names] of groups) {
      const entries = context.exact
        ? await probeRemoteParents(
            this.files.client,
            this.location,
            slug,
            names,
            context.signal,
          )
        : await listRemoteSessions(this.files.client, this.location, slug, {
            signal: context.signal,
            includeSession: (name) => names.has(name),
          });
      for (const entry of entries) result.push(this.describe(entry));
    }
    return result;
  }
  async prepare(
    request: ArchiveRequest,
    context: ArchiveContext = {},
  ): Promise<ArchivePlan> {
    if (
      request.action === "archive" &&
      (context.beforeWrite || context.pendingId !== undefined)
    )
      return transferGroup(this, request, context);
    const { client } = this.files;
    const { location } = this;
    const { action, protect } = request;
    const backendId = this.descriptor.id;
    context.signal?.throwIfAborted();
    if (request.action === "archive") {
      const plans = await preflightRemoteArchiveSources(
        client,
        location,
        request.sources,
        protect,
        undefined,
        undefined,
        context.signal,
      );
      if (new Set(plans.map((p) => p.layout.jsonlPath)).size !== plans.length)
        throw new Error("Conflicting archive targets");
      return {
        backendId,
        action,
        execute: async (extra) => {
          const ctx = executionContext(context, extra);
          await recheckRemoteGroup(
            client,
            location,
            plans,
            protect,
            ctx.signal,
          );
          const results: ArchiveItemResult[] = plans.map((plan) => ({
            source: plan.source,
            status: "unattempted",
          }));
          for (const [index, prepared] of plans.entries()) {
            const result = results[index]!;
            try {
              ctx.signal?.throwIfAborted();
              await archiveSessionToRemote(client, location, prepared.source, {
                prepared,
                protect,
                signal: ctx.signal,
              });
              result.status = "completed";
            } catch (error) {
              results[index] = transferFailure(prepared.source, error);
              break;
            }
            ctx.progress?.(index + 1, plans.length);
          }
          return results;
        },
      };
    }
    const ref = request.records[0];
    if (!ref) throw new Error("Empty archive selection");
    const key = this.key(ref);
    const expected = { location, ...(await this.observe(ref, context)) };
    const members = new Set(request.records.map(archiveCacheKey));
    if (members.size !== request.records.length)
      throw new Error("Duplicate archive group member");
    const options = {
      expected,
      protect,
      signal: context.signal,
      verifyGroup: (
        targets: readonly import("./remote-actions.ts").RemotePlannedSession[],
      ) => {
        if (
          targets.length !== members.size ||
          targets.some(
            (t) => !members.has(archiveCacheKey(this.describe(t).ref)),
          )
        )
          throw new Error("Archive group changed");
      },
    };
    const plan =
      action === "delete"
        ? await planRemoteDelete(client, location, key, options)
        : await planRemoteRestore(client, location, key, options);
    if (plan.kind !== "ok") throw new Error(plan.reason);
    return {
      backendId,
      action,
      execute: async (extra) => {
        const ctx = executionContext(context, extra);
        const run = { ...options, signal: ctx.signal };
        let results: ArchiveItemResult[];
        try {
          const outcome =
            action === "delete"
              ? await deleteRemoteSubtree(client, location, key, run)
              : await restoreRemoteSubtree(client, location, key, run);
          if (outcome.kind !== "ok") throw new Error(outcome.reason);
          results = outcome.targets.map((target, i) => ({
            source: this.describe(target).ref,
            status: "completed",
            ...("results" in outcome
              ? {
                  installed: outcome.results[i]!.installed.jsonl,
                  installedIdentity: outcome.results[i]!.installed.identity,
                }
              : {}),
          }));
        } catch (error) {
          if (error instanceof RemoteDeleteError && "deletePaths" in plan) {
            const deleted = new Set(error.deletedPaths);
            results = plan.targets.map((target) => {
              const source = this.describe(target).ref;
              const residuals = target.deletePaths.filter(
                (path) => !deleted.has(path),
              );
              if (!residuals.length) return { source, status: "completed" };
              const partial = residuals.length !== target.deletePaths.length;
              if (!partial && !residuals.includes(error.failedPath))
                return { source, status: "unattempted" };
              return {
                source,
                status: partial ? "partial" : "failed",
                stage: "delete",
                error: error.message,
                residuals,
              };
            });
          } else if (error instanceof RemoteRestoreError) {
            const completed = new Map(
              error.partial.results.map((item) => [
                item.layout.jsonlPath,
                item.installed,
              ]),
            );
            const report = error.report;
            if (!completed.size && report?.phase === "preflight") throw error;
            results = plan.targets.map((target) => {
              const source = this.describe(target).ref;
              const path = target.layout.jsonlPath;
              const done = completed.get(path);
              if (done)
                return {
                  source,
                  status: "completed",
                  installed: done.jsonl,
                  installedIdentity: done.identity,
                };
              if (path !== error.failedPath)
                return { source, status: "unattempted" };
              const local =
                report?.completed.filter((item) => item.side === "local") ?? [];
              const installed = local.find(
                (item) => item.role === "jsonl",
              )?.path;
              const residuals = report
                ? [
                    ...report.residual,
                    ...report.retained,
                    ...report.unconfirmed,
                  ].map((item) => item.path)
                : [path];
              return {
                source,
                status: local.length ? "partial" : "failed",
                installed,
                stage: installed ? "cleanup" : "install",
                error: error.message,
                residuals,
              };
            });
          } else throw error;
        }
        ctx.progress?.(
          results.filter((item) => item.status === "completed").length,
          results.length,
        );
        return results;
      },
    };
  }
}
