import { executionContext } from "./backend.ts";
import {
  archiveSessionFileImpl,
  forgetAfterMutation,
} from "../archive-with-mutation.ts";
import { publishMutation } from "../mutation-events.ts";
import { beginMutation } from "../mutation-log.ts";
import { fileIdentity } from "../file-identity.ts";
import {
  executeRemoteArchivePlans,
  preflightRemoteArchiveSources,
} from "./transfer-operations.ts";
import type { RcloneArchiveBackend } from "./rclone-backend.ts";
import type { ArchivePlan, ArchiveRequest, ArchiveContext } from "./backend.ts";
import { existsSync, realpathSync, statSync } from "node:fs";
/** Pin every approved live member, not only the selected root. */
export function pinLiveGroup(sources: readonly string[]) {
  const version = (file: string) => {
    const s = statSync(file, { bigint: true });
    return [
      realpathSync(file),
      s.dev,
      s.ino,
      s.size,
      s.mtimeNs,
      s.ctimeNs,
    ].join("\0");
  };
  const members = sources.map((path) => ({ path, version: version(path) }));
  return () => {
    for (const item of members)
      if (version(item.path) !== item.version)
        throw new Error(`Session identity changed: ${item.path}`);
  };
}
import type { ArchivedSessionRef, ArchiveItemResult } from "./backend.ts";
import type { MutationScope, MutationResult } from "../mutation-log.ts";

// Correlate by the physical sources pinned before the first rename, never by
// basename or by the group-wide partial flag.
export function nativeResults(
  request: ArchiveRequest,
  physical: readonly string[],
  mutation: MutationScope,
  log: MutationResult,
  published: (path: string) => ArchivedSessionRef,
  failure?: unknown,
) {
  const last = [...mutation.moves.values()].at(-1);
  return physical.map((path, i): ArchiveItemResult => {
    const source =
      request.action === "archive" ? request.sources[i]! : request.records[i]!;
    const move = mutation.moves.get(path);
    if (!move && (i !== 0 || last)) return { source, status: "unattempted" };
    const destination = move?.destination;
    const result: ArchiveItemResult = { source, status: "completed" };
    if (move?.pendingFailure) result.pendingFailure = move.pendingFailure;
    if (destination) {
      if (request.action === "archive") {
        try {
          result.published = published(destination);
        } catch (error) {
          return {
            ...result,
            status: "partial",
            stage: "publish",
            error: String(error),
            residuals: [destination],
          };
        }
      } else {
        result.installed = destination;
        result.installedIdentity = fileIdentity(destination);
      }
    }
    if (!move?.finished || move.partial || !destination) {
      result.status =
        destination || move?.conflicts.length ? "partial" : "failed";
      result.stage = destination
        ? "cleanup"
        : request.action === "archive"
          ? "publish"
          : "install";
      result.error = String(
        (move === last ? failure : undefined) ??
          move?.error ??
          log.refusal ??
          "Incomplete session move",
      );
      result.residuals = [
        ...(move?.conflicts ?? []),
        ...(existsSync(path) ? [path] : []),
        ...(move?.companions?.filter((file) => existsSync(file)) ?? []),
      ];
    }
    return result;
  });
}
type Group = Extract<ArchiveRequest, { action: "archive" }>;
export function localGroup(
  backendId: string,
  group: Group,
  ctx: ArchiveContext,
  checkLibrary: () => void,
  published: (path: string) => ArchivedSessionRef,
): ArchivePlan {
  checkLibrary();
  ctx.signal?.throwIfAborted();
  const approved = new Set(group.sources.map((path) => realpathSync(path)));
  if (approved.size !== group.sources.length)
    throw new Error("Duplicate session group member");
  const recheck = pinLiveGroup(group.sources);
  const root = group.sources[0]!;
  const expectedIdentity = fileIdentity(root);
  if (!expectedIdentity) throw new Error("Missing source");
  return {
    backendId,
    action: "archive",
    async execute(extra) {
      const run = executionContext(ctx, extra);
      checkLibrary();
      recheck();
      const mutation = beginMutation();
      let failure: unknown;
      try {
        archiveSessionFileImpl(root, {
          mutation,
          protect: group.protect,
          expectedIdentity,
          beforeWrite(paths) {
            run.beforeWrite?.([...paths]);
            run.signal?.throwIfAborted();
            checkLibrary();
            recheck();
            const actual = new Set(paths.map((path) => realpathSync(path)));
            if (
              paths.length !== approved.size ||
              actual.size !== approved.size ||
              [...actual].some((path) => !approved.has(path))
            )
              throw new Error("Session group changed");
          },
        });
      } catch (error) {
        failure = error;
      }
      const m = mutation.endMutation();
      forgetAfterMutation(m);
      publishMutation(m);
      if (failure && !mutation.moves.size) throw failure;
      const results = nativeResults(
        group,
        [...approved],
        mutation,
        m,
        published,
        failure,
      );
      run.progress?.(
        results.filter((item) => item.status === "completed").length,
        results.length,
      );
      return results;
    },
  };
}
import { RemoteTransferError } from "./remote.ts";
export function transferFailure(
  source: string,
  error: unknown,
): ArchiveItemResult {
  const cause =
    error instanceof Error && error.cause instanceof RemoteTransferError
      ? error.cause
      : error;
  const report =
    cause instanceof RemoteTransferError ? cause.report : undefined;
  const remote =
    report?.completed.filter((item) => item.side === "remote") ?? [];
  const published = remote.find((item) => item.role === "summary");
  return {
    source,
    status: remote.length ? "partial" : "failed",
    stage: published ? "cleanup" : "publish",
    error: String(error),
    publishedTarget: published?.path,
    residuals: report
      ? [
          ...new Set(
            [
              ...report.retained,
              ...report.residual,
              ...report.unconfirmed,
              ...(published ? [] : remote),
            ].map((item) => item.path),
          ),
        ]
      : undefined,
  };
}
export async function transferGroup(
  backend: RcloneArchiveBackend,
  group: Group,
  ctx: ArchiveContext,
): Promise<ArchivePlan> {
  const {
    location,
    files: { client },
  } = backend;
  const protect = group.protect ?? [];
  const plans = await preflightRemoteArchiveSources(
    client,
    location,
    group.sources,
    protect,
    fileIdentity(group.sources[0]!),
    ctx.checkSource,
    ctx.signal,
  );
  return {
    backendId: backend.descriptor.id,
    action: "archive",
    async execute(extra) {
      const run = executionContext(ctx, extra);
      const mutation = beginMutation();
      try {
        const r = await executeRemoteArchivePlans(
          client,
          location,
          plans,
          protect,
          mutation,
          run.pendingId,
          run.beforeWrite,
          run,
        );
        return plans.map(({ source }, index): ArchiveItemResult => {
          if (index < r.moved.length)
            return {
              source,
              status: "completed",
              pendingFailure:
                index === r.moved.length - 1 ? r.pendingFailure : undefined,
            };
          if (source === r.failedPath)
            return transferFailure(source, r.failure);
          return { source, status: "unattempted" };
        });
      } finally {
        const result = mutation.endMutation();
        forgetAfterMutation(result);
        publishMutation(result);
      }
    },
  };
}
