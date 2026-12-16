import { reportShutdownFailure } from "./shutdown-failure.ts";
import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";

import { descendantFiles, movableFiles, protectedKeys } from "../archive.ts";
import {
  archiveRoot,
  isArchived,
  sessionsRoot,
} from "../paths.ts";
import {
  managedSessionPath,
  regularSession,
  sameFile,
} from "./file-identity.ts";
import { forgetScanCache } from "./lite-session-info.ts";
import { beginMutation } from "./mutation-log.ts";
import { publishMutation } from "./mutation-events.ts";
import { createRcloneClient, redactRcloneText } from "./rclone/client.ts";
import {
  resolveArchiveLocation,
  type RcloneArchiveLocation,
} from "./storage/config.ts";
import { clearRemotePending } from "./storage/remote-actions.ts";
import {
  executeRemoteArchivePlans,
  preflightRemoteArchiveSources,
} from "./remote-operations.ts";
import { ambiguousRemoteParentKeys } from "./remote-parent-safety.ts";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sanitizedError(error: unknown): string {
  return redactRcloneText(errorMessage(error));
}

function reportFailure(
  event: SessionShutdownEvent,
  ctx: ExtensionContext,
  message: string,
  level: "warning" | "error",
): void {
  reportShutdownFailure(ctx, event, message, level, { stderrOnQuit: true });
}

/** Whether the current execution-time configuration selects an rclone remote. */
export function remoteShutdownLocation(): RcloneArchiveLocation | undefined {
  const location = resolveArchiveLocation({ validateOverlap: false });
  return location.kind === "rclone" ? location : undefined;
}

/** Local session_start cleanup, safe to evaluate while a remote root is configured. */
export function isLocallyArchivedSession(file: string): boolean {
  try {
    const location = resolveArchiveLocation({ validateOverlap: false });
    if (location.kind !== "local") return false;
    return (
      isArchived(file) ||
      managedSessionPath(file, archiveRoot()) !== undefined
    );
  } catch {
    return false;
  }
}

/**
 * Archive the pending current session to a remote location at shutdown.
 *
 * The pending entry stores no target: the execution-time location and the
 * execution-time same-root subtree are used. Existing pending entries survive
 * a failed root transfer while the local source remains, so a later shutdown
 * after a configuration change targets the new location without re-authorization.
 */
export async function archivePendingSessionToRemote(
  pi: ExtensionAPI,
  event: SessionShutdownEvent,
  ctx: ExtensionContext,
  id: string,
  file: string,
  location: RcloneArchiveLocation,
): Promise<void> {
  void pi;
  try {
    lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      reportFailure(
        event,
        ctx,
        `Cannot verify pending session source ${file}; local source status unconfirmed; pending marker retained; no transfers attempted. ${sanitizedError(error)}`,
        "error",
      );
      return;
    }
    const pendingError = clearRemotePending(id);
    if (pendingError !== undefined)
      reportFailure(
        event,
        ctx,
        `Session is already absent, but pending archive marker cleanup failed for ${file}: ${pendingError}`,
        "warning",
      );
    return;
  }
  const managed = managedSessionPath(file, sessionsRoot());
  if (!managed) {
    reportFailure(event, ctx, "Invalid session destination", "warning");
    return;
  }
  const source = resolve(managed);
  if (!regularSession(source, sessionsRoot())) {
    reportFailure(event, ctx, "Invalid session destination", "warning");
    return;
  }
  const protect =
    event.targetSessionFile === undefined ? [] : [event.targetSessionFile];
  const keys = protectedKeys(protect);
  if (
    keys.has(source) ||
    protect.some((path) => sameFile(path, source))
  ) {
    reportFailure(
      event,
      ctx,
      "Archive failed: A protected file cannot be archived",
      "warning",
    );
    return;
  }

  const client = createRcloneClient();
  let ambiguous: Set<string>;
  try {
    ambiguous = await ambiguousRemoteParentKeys(client, location, source);
  } catch (error) {
    reportFailure(
      event,
      ctx,
      `Remote archive relationship preflight failed; remote status unavailable; completed 0 sessions; source retained: ${source}; pending marker retained; no transfers attempted. ${sanitizedError(error)}`,
      "error",
    );
    return;
  }

  let sessionFiles: string[];
  try {
    const dir = dirname(source);
    sessionFiles = movableFiles(
      [source, ...descendantFiles(dir, source, ambiguous)],
      dir,
      keys,
    );
  } catch {
    reportFailure(event, ctx, "Invalid session destination", "warning");
    return;
  }

  let plans;
  try {
    plans = await preflightRemoteArchiveSources(
      client,
      location,
      sessionFiles,
      protect,
    );
  } catch (error) {
    reportFailure(event, ctx, sanitizedError(error), "error");
    return;
  }

  const mutation = beginMutation();
  const { moved, failure, pendingFailure, failedPath, remaining } =
    await executeRemoteArchivePlans(
      client,
      location,
      plans,
      protect,
      mutation,
      id,
    );
  const mutationResult = mutation.endMutation();
  if (mutationResult.performed || mutationResult.mutationUncertain)
    publishMutation(mutationResult);

  if (moved.length === plans.length && failure === undefined && pendingFailure === undefined) return;
  if (mutationResult.touched.length > 0) {
    forgetScanCache(mutationResult.touched);
  }
  const detail = failure === undefined
    ? pendingFailure === undefined ? "" : `Pending archive marker not cleared for completed path ${pendingFailure}. `
    : sanitizedError(failure);
  const completed = moved.length
    ? `Completed ${moved.length} session${moved.length === 1 ? "" : "s"}: ${moved.join(", ")}. `
    : "Completed 0 sessions. ";
  const failed = failedPath ? `Failed session: ${failedPath}. ` : "";
  const unattempted = remaining.length
    ? `Not attempted (${remaining.length}): ${remaining.join(", ")}. `
    : "";
  reportFailure(
    event,
    ctx,
    `${pendingFailure !== undefined ? "Archive bookkeeping failed" : "Archive failed"}${moved.length ? " after partial changes" : ""}: ${completed}${failed}${unattempted}${detail}`,
    moved.length ? "warning" : "error",
  );
}
