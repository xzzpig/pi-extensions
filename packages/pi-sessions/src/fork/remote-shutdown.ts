import { withLiveDiscovery } from "./storage/config.ts";
import { reportShutdownFailure } from "./shutdown-failure.ts";
import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";

import { descendantFiles, movableFiles, protectedKeys } from "../archive.ts";
import { sessionsRoot } from "../paths.ts";
import { clearPending } from "../state.ts";
import {
  managedSessionPath,
  regularSession,
  sameFile,
} from "./file-identity.ts";
import { forgetScanCache } from "./lite-session-info.ts";
import { publishMutation } from "./mutation-events.ts";
import { redactRcloneText } from "./rclone/client.ts";
import { CrossDeviceArchiveError } from "./storage/config.ts";
import { createArchiveBackend } from "./storage/factory.ts";
import type { SessionArchiveBackend } from "./storage/backend.ts";
import { clearRemotePending } from "./storage/remote-actions.ts";
import { ambiguousArchiveParentKeys } from "./remote-parent-safety.ts";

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

export function isLocallyArchivedSession(file: string): boolean {
  try {
    const backend: SessionArchiveBackend = createArchiveBackend();
    return backend.containsSession?.(file) ?? false;
  } catch {
    return false;
  }
}

/** Resolve the library at shutdown, never at the time the marker was created. */
export function archivePendingSession(
  pi: ExtensionAPI,
  event: SessionShutdownEvent,
  ctx: ExtensionContext,
  id: string,
  file: string,
  factory: () => SessionArchiveBackend = createArchiveBackend,
) {
  const backend = factory();
  if (!backend.archivePendingSync)
    return withLiveDiscovery(true, () =>
      transferPending(backend, event, ctx, id, file),
    );
  let result;
  try {
    result = backend.archivePendingSync(
      file,
      id,
      pi.getSessionName(),
      event.targetSessionFile ? [event.targetSessionFile] : [],
    );
  } catch (error) {
    reportFailure(event, ctx, errorMessage(error), "warning");
    return;
  }
  if (!result) {
    clearPending(id);
    return;
  }
  publishMutation(result.mutationResult);
  const crossDeviceFailure = result.error instanceof CrossDeviceArchiveError;
  if (result.mutationResult.conflicts.length) {
    reportShutdownFailure(
      ctx,
      event,
      "Archive continuation conflict; session files were retained for manual repair",
      "warning",
    );
  } else if (
    result.error &&
    result.mutationResult.performed &&
    result.mutationResult.partial
  ) {
    reportShutdownFailure(
      ctx,
      event,
      `Archive failed after partial changes: ${errorMessage(result.error)}`,
      "warning",
      { stderrOnQuit: crossDeviceFailure },
    );
  } else if (result.error) {
    reportShutdownFailure(
      ctx,
      event,
      `Archive failed: ${errorMessage(result.error)}`,
      "error",
      { stderrOnQuit: crossDeviceFailure },
    );
  } else if (result.mutationResult.refusal) {
    const reason =
      result.mutationResult.refusal === "invalid-destination"
        ? "Invalid session destination"
        : result.mutationResult.refusal === "protected"
          ? "A protected file cannot be archived"
          : result.mutationResult.refusal;
    reportShutdownFailure(ctx, event, `Archive failed: ${reason}`, "warning");
  }
}
async function transferPending(
  backend: SessionArchiveBackend,
  event: SessionShutdownEvent,
  ctx: ExtensionContext,
  id: string,
  file: string,
) {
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
  if (keys.has(source) || protect.some((path) => sameFile(path, source))) {
    reportFailure(
      event,
      ctx,
      "Archive failed: A protected file cannot be archived",
      "warning",
    );
    return;
  }

  let ambiguous: Set<string>;
  try {
    ambiguous = await ambiguousArchiveParentKeys(backend, source);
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

  let results;
  try {
    const plan = await backend.prepare(
      { action: "archive", sources: sessionFiles, protect },
      { pendingId: id },
    );
    results = await plan.execute();
  } catch (error) {
    reportFailure(event, ctx, sanitizedError(error), "error");
    return;
  }
  const moved = results
    .filter((r) => r.status === "completed")
    .map((r) => String(r.source));
  const pendingFailure = results.find((r) => r.pendingFailure)?.pendingFailure;
  const issue = results.find(
    (r) => r.status === "failed" || r.status === "partial",
  );
  const failedPath = issue?.source;
  const failure = issue?.error;
  const remaining = results
    .filter((r) => r.status === "unattempted")
    .map((r) => r.source);
  forgetScanCache(moved);
  if (moved.length === sessionFiles.length && !pendingFailure) return;
  const detail =
    failure === undefined
      ? pendingFailure === undefined
        ? ""
        : `Pending archive marker not cleared for completed path ${pendingFailure}. `
      : sanitizedError(failure);
  const completed = moved.length
    ? `Completed ${moved.length} session${moved.length === 1 ? "" : "s"}: ${moved.join(", ")}. `
    : "Completed 0 sessions. ";
  const partial = issue?.status === "partial";
  const published = issue?.published
    ? `${issue.published.backendId} / ${issue.published.key}`
    : issue?.publishedTarget;
  const failed = partial
    ? `Partial session: ${failedPath}; stage: ${issue.stage ?? "unknown"}; ${published ? `published target: ${published}; ` : ""}residuals: ${issue.residuals?.join(", ") || "unconfirmed"}; pending marker retained. `
    : failedPath
      ? `Failed session: ${failedPath}. `
      : "";
  const unattempted = remaining.length
    ? `Not attempted (${remaining.length}): ${remaining.join(", ")}. `
    : "";
  reportFailure(
    event,
    ctx,
    `${pendingFailure !== undefined ? "Archive bookkeeping failed" : "Archive failed"}${moved.length || partial ? " after partial changes" : ""}: ${completed}${failed}${unattempted}${detail}`,
    moved.length || partial ? "warning" : "error",
  );
}
