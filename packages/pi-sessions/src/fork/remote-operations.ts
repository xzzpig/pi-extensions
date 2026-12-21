import type { InteractiveCheck } from "./storage/remote-companion-check.ts";
import { forgetScanCache } from "./lite-session-info.ts";
import { dirname, resolve } from "node:path";
import { statSync } from "node:fs";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { descendantFiles, movableFiles, protectedKeys } from "../archive.ts";
import { sessionIdFromFile, sessionsRoot } from "../paths.ts";

import type { SessionRecord } from "../types.ts";
import { fileIdentity, regularSession, sameFile, type FileIdentity } from "./file-identity.ts";
import type { MutationScope } from "./mutation-log.ts";
import { createRcloneClient } from "./rclone/client.ts";
import {
  resolveArchiveLocation,
  type RcloneArchiveLocation,
} from "./storage/config.ts";
import {
  archiveSessionToRemote,
  localSessionLayout,
  preflightRemoteArchiveSource,
  RemoteTransferError,
  type RemoteArchiveSourcePlan,
} from "./storage/remote.ts";
import {
  clearRemotePending,
  recordRemoteRestoreProgress,
  RemoteRestoreError,
  remoteArchivePreflightStatus,
  remotePreflightFailure,
  restoreRemoteSubtree,
} from "./storage/remote-actions.ts";
import { ambiguousRemoteParentKeys } from "./remote-parent-safety.ts";

export interface RemoteArchiveResult {
  moved: string[];
  deferred: boolean;
  pendingFailures?: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Pin every live session before any remote preflight or transfer begins. */
export async function preflightRemoteArchiveSources(
  client: ReturnType<typeof createRcloneClient>,
  location: RcloneArchiveLocation,
  files: readonly string[],
  protect: readonly string[] = [],
  expectedRoot?: Pick<FileIdentity, "realPath" | "dev" | "ino">,
  beforeSource?: (path: string) => void,
): Promise<RemoteArchiveSourcePlan[]> {
  try {
    const pinned = files.map((file, index) => {
      const identity = fileIdentity(file);
      if (!identity || !regularSession(file, sessionsRoot()))
        throw new Error(`Session identity changed: ${file}`);
      if (
        index === 0 &&
        expectedRoot &&
        (identity.realPath !== expectedRoot.realPath ||
          identity.dev !== expectedRoot.dev ||
          identity.ino !== expectedRoot.ino)
      )
        throw new Error(`Session identity changed: ${file}`);
      const stat = statSync(file);
      return {
        file,
        expectedIdentity: {
          realPath: identity.realPath,
          dev: identity.dev,
          ino: identity.ino,
        },
        expectedAttributes: { size: stat.size, mtimeMs: stat.mtimeMs },
      };
    });
    const plans: RemoteArchiveSourcePlan[] = [];
    for (const item of pinned) {
      beforeSource?.(item.file);
      plans.push(
        await preflightRemoteArchiveSource(client, location, item.file, {
          expectedIdentity: item.expectedIdentity,
          expectedAttributes: item.expectedAttributes,
          protect,
        }),
      );
    }
    return plans;
  } catch (error) {
    const remotePaths = files.flatMap((file) => {
      try {
        const layout = localSessionLayout(location, file);
        return [layout.jsonlPath, layout.summaryPath];
      } catch {
        // A vanished directory must not replace the original preflight error.
        return [];
      }
    });
    throw remotePreflightFailure("archive", files, remotePaths, error);
  }
}

function matchesPublishedIdentity(record: SessionRecord): boolean {
  const expected = record.physicalIdentity;
  if (!expected) return true;
  const actual = fileIdentity(record.info.path);
  return (
    actual !== undefined &&
    actual.realPath === expected.realPath &&
    actual.dev === expected.dev &&
    actual.ino === expected.ino
  );
}

/**
 * Remote-mode archive/restore for toggleArchive. Returns undefined for local
 * configurations so the upstream local move remains the single local path.
 */
export async function toggleRemoteArchive(
  ctx: Pick<ExtensionCommandContext, "sessionManager">,
  record: SessionRecord,
  mutation: MutationScope,
  deferCurrent: () => boolean,
  interactive?: InteractiveCheck,
): Promise<RemoteArchiveResult | undefined> {
  let archiveLocation: RcloneArchiveLocation | undefined;
  if (!record.remote) {
    const location = resolveArchiveLocation({ validateOverlap: false });
    if (location.kind !== "rclone") return undefined;
    archiveLocation = location;
  }

  const currentFile = ctx.sessionManager.getSessionFile();
  const protect = currentFile === undefined ? [] : [currentFile];

  if (record.remote) {
    const remote = record.remote;
    if (record.actionable === false || !remote.summary)
      throw new Error(
        remote.error ?? "Invalid remote session destination",
      );
    const client = createRcloneClient();
    let outcome;
    let pendingFailures: string[] = [];
    try {
      outcome = await restoreRemoteSubtree(
        client,
        remote.location,
        {
          slug: remote.layout.slug,
          filename: remote.layout.filename,
        },
        {
          expected: remote,
          interactive,
          ...(protect.length === 0 ? {} : { protect }),
        },
      );
    } catch (error) {
      if (error instanceof RemoteRestoreError) {
        // Uninspected sources in a read-only preflight report are not writes.
        if (
          interactive?.failure &&
          !interactive.writing &&
          !error.partial.results.length
        )
          throw error;
        pendingFailures = recordRemoteRestoreProgress(
          mutation,
          error.partial,
          error.report,
        );
        mutation.markPartial();
        if (pendingFailures.length > 0)
          throw new Error(`${errorMessage(error)}; pending archive marker was not cleared for completed restore paths: ${pendingFailures.join(", ")}`, { cause: error });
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
      mutation.refuse(outcome.reason);
      return { moved: [], deferred: false };
    }
    pendingFailures = recordRemoteRestoreProgress(mutation, outcome);
    if (pendingFailures.length > 0) mutation.markPartial();
    return {
      moved: outcome.installedJsonl,
      deferred: false,
      ...(pendingFailures.length === 0 ? {} : { pendingFailures }),
    };
  }

  if (
    archiveLocation === undefined ||
    record.archived ||
    !regularSession(record.info.path, sessionsRoot()) ||
    !matchesPublishedIdentity(record)
  ) {
    mutation.refuse("invalid-destination");
    return { moved: [], deferred: false };
  }
  if (
    currentFile !== undefined &&
    sameFile(record.info.path, currentFile)
  )
    return { moved: [], deferred: deferCurrent() };

  const source = resolve(record.info.path);
  const keys = protectedKeys(protect);
  if (
    keys.has(source) ||
    protect.some((path) => sameFile(path, source))
  ) {
    mutation.refuse("protected");
    return { moved: [], deferred: false };
  }
  const dir = dirname(source);
  const client = createRcloneClient();
  let ambiguous: Set<string>;
  try {
    ambiguous = await ambiguousRemoteParentKeys(
      client,
      archiveLocation,
      source,
    );
  } catch (error) {
    const layout = localSessionLayout(archiveLocation, source);
    throw remotePreflightFailure(
      "archive",
      [source],
      [layout.jsonlPath, layout.summaryPath],
      error,
    );
  }
  const sessionFiles = movableFiles(
    [source, ...descendantFiles(dir, source, ambiguous)],
    dir,
    keys,
  );
  const plans = await preflightRemoteArchiveSources(
    client,
    archiveLocation,
    sessionFiles,
    protect,
    record.physicalIdentity,
  );
  const { moved, failure, pendingFailure, failedPath, remaining } =
    await executeRemoteArchivePlans(
      client,
      archiveLocation,
      plans,
      protect,
      mutation,
    );
  if (failedPath !== undefined) {
    throw new Error(
      `Remote archive failed after ${moved.length} completed session${moved.length === 1 ? "" : "s"}${moved.length ? `: ${moved.join(", ")}` : ""}; failed or remaining paths: ${[failedPath, ...remaining].join(", ")}. ${errorMessage(failure)}`,
      { cause: failure },
    );
  }
  if (pendingFailure !== undefined) {
    const completed = moved.length
      ? `Completed ${moved.length} session${moved.length === 1 ? "" : "s"}: ${moved.join(", ")}. `
      : "Completed 0 sessions. ";
    const unattempted = remaining.length
      ? `Not attempted (${remaining.length}): ${remaining.join(", ")}. `
      : "";
    throw new Error(
      `Remote archive pending-marker cleanup failed. ${completed}Pending marker not cleared for completed path ${pendingFailure}. ${unattempted}`,
    );
  }
  return { moved, deferred: false };
}

/** Stop on the first transfer or bookkeeping failure, keeping completed moves distinct. */
export async function executeRemoteArchivePlans(
  client: ReturnType<typeof createRcloneClient>,
  location: RcloneArchiveLocation,
  plans: readonly RemoteArchiveSourcePlan[],
  protect: readonly string[],
  mutation: MutationScope,
  shutdownRootId?: string,
) {
  const moved: string[] = [];
  let failure: unknown;
  let pendingFailure: string | undefined;
  let failedPath: string | undefined;
  let remaining: string[] = [];
  for (const [index, plan] of plans.entries()) {
    try {
      const result = await archiveSessionToRemote(
        client,
        location,
        plan.source,
        {
          protect,
          prepared: plan,
        },
      );
      moved.push(result.source);
      mutation.recordTouched(result.source);
      mutation.recordTouched(result.layout.jsonlPath);
      mutation.recordTouched(result.layout.summaryPath);
      for (const path of result.uploaded.companions)
        mutation.recordTouched(path);
      if (shutdownRootId !== undefined) forgetScanCache([result.source]);
      const pendingError = clearRemotePending(
        index === 0 && shutdownRootId !== undefined
          ? shutdownRootId
          : sessionIdFromFile(plan.source),
      );
      if (pendingError !== undefined) {
        pendingFailure = `${plan.source}: ${pendingError}`;
        remaining = plans.slice(index + 1).map((item) => item.source);
        mutation.markPartial();
        break;
      }
    } catch (error) {
      const preflightStatus = remoteArchivePreflightStatus(plan, error);
      failure = preflightStatus
        ? new Error(`${preflightStatus} ${errorMessage(error)}`, {
            cause: error,
          })
        : error;
      failedPath = plan.source;
      remaining = plans.slice(index + 1).map((item) => item.source);
      mutation.markPartial();
      if (error instanceof RemoteTransferError) {
        for (const item of [
          ...error.report.completed,
          ...error.report.residual,
          ...error.report.unconfirmed,
        ])
          mutation.recordTouched(item.path);
        if (
          error.report.residual.length > 0 ||
          error.report.unconfirmed.length > 0
        )
          mutation.markUncertain();
      }
      break;
    }
  }
  return { moved, failure, pendingFailure, failedPath, remaining };
}
