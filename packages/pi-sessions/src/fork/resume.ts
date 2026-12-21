import { invalidateUncertainScan } from "./scan-invalidation.ts";
import { existsSync, realpathSync, statSync } from "node:fs";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { SessionRecord } from "../types.ts";
import { archiveRoot, sessionsRoot } from "../paths.ts";
import {
  errorMessage,
  inspectResumeTarget,
  publishedIdentityMatches,
  resolveResumeTarget,
} from "../commands.ts";
import { assertDistinctSessionRoots } from "./session-catalog.ts";
import {
  fileIdentity,
  matchesIdentity,
  regularSession,
  type FileIdentity,
} from "./file-identity.ts";
import { readSdkHeaderId } from "./safe-read.ts";
import {
  revokeSharedSidecars,
  refreshSharedSidecars,
} from "./inode-sidecars.ts";
import { beginMutation, type MutationResult } from "./mutation-log.ts";
import { forgetScanCache } from "./lite-session-info.ts";
import { publishMutation } from "./mutation-events.ts";
import { assertRestoreLocalDevices } from "./archive-with-mutation.ts";
import { createRcloneClient } from "./rclone/client.ts";
import {
  recordRemoteRestoreProgress,
  RemoteRestoreError,
  remotePreflightFailure,
  restoreRemoteSubtree,
} from "./storage/remote-actions.ts";

async function resumeRemote(
  ctx: ExtensionCommandContext,
  record: SessionRecord,
  onMutation?: (result: MutationResult) => void,
  interactive = false,
): Promise<void> {
  const mutation = beginMutation();
  let notifyContext: ExtensionCommandContext = ctx;
  let notice:
    | { message: string; level: "info" | "warning" | "error" }
    | undefined;
  let pendingCleanupFailures: string[] = [];
  try {
    const remote = record.remote;
    if (!remote || record.actionable === false || !remote.summary)
      throw new Error(remote?.error ?? "Remote session is unavailable");
    if (!remote.summary.idPresent || typeof remote.summary.id !== "string")
      throw new Error("Session cannot be opened by the host");
    assertDistinctSessionRoots();
    const client = createRcloneClient();
    const key = {
      slug: remote.layout.slug,
      filename: remote.layout.filename,
    };
    const currentFile = ctx.sessionManager.getSessionFile();
    let outcome;
    try {
      outcome = await restoreRemoteSubtree(client, remote.location, key, {
        expected: remote,
        interactive: interactive ? {} : undefined,
        ...(currentFile === undefined ? {} : { protect: [currentFile] }),
      });
    } catch (error) {
      if (error instanceof RemoteRestoreError) {
        pendingCleanupFailures = recordRemoteRestoreProgress(mutation, error.partial, error.report);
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
    pendingCleanupFailures = recordRemoteRestoreProgress(mutation, outcome);
    if (pendingCleanupFailures.length > 0) mutation.markPartial();
    const identity = installedResult.installed.identity;
    const sdkHeaderId = installedResult.installed.sdkHeaderId;
    if (
      !remote.summary.idPresent ||
      !Object.is(sdkHeaderId, remote.summary.id) ||
      !Object.is(sdkHeaderId, record.info.id) ||
      identity.path !== installed
    )
      throw new Error("Session cannot be opened by the host");
    const cwd = record.info.cwd;
    let cwdExists = false;
    try {
      cwdExists = Boolean(cwd) && statSync(cwd).isDirectory();
    } catch {
      cwdExists = false;
    }
    if (!cwdExists) {
      notice = {
        message: `Session restored to ${installed}, but its working directory does not exist: ${cwd}${pendingCleanupFailures.length > 0 ? `; pending archive marker cleanup failed for: ${pendingCleanupFailures.join(", ")}` : ""}`,
        level: "error",
      };
      return;
    }
    const canonical = realpathSync(installed);
    if (
      !regularSession(installed, sessionsRoot()) ||
      !matchesIdentity(canonical, identity) ||
      readSdkHeaderId(installed, identity) !== remote.summary.id
    )
      throw new Error("Session target identity changed");
    mutation.noteWriteIntent(canonical);
    const beforeSwitch = statSync(canonical);
    const recordSdkChange = () => {
      try {
        const after = statSync(canonical);
        if (
          after.size !== beforeSwitch.size ||
          after.mtimeMs !== beforeSwitch.mtimeMs
        )
          mutation.recordTouched(canonical);
      } catch {
        mutation.markUncertain();
      }
    };
    let result: { cancelled: boolean };
    try {
      result = await ctx.switchSession(canonical, {
        withSession: async (next) => {
          notifyContext = next;
        },
      });
    } catch (error) {
      recordSdkChange();
      mutation.markUncertain();
      throw error;
    }
    if (result.cancelled) {
      recordSdkChange();
      mutation.markUncertain();
    } else {
      recordSdkChange();
      notice = pendingCleanupFailures.length > 0
        ? {
            message: `Restored to the active sessions list, but pending archive marker cleanup failed for: ${pendingCleanupFailures.join(", ")}`,
            level: "warning",
          }
        : {
            message: "Restored to the active sessions list",
            level: "info",
          };
    }
  } catch (error) {
    mutation.markPartial();
    notice = {
      message: `Failed to resume session: ${errorMessage(error)}${pendingCleanupFailures.length > 0 ? `; pending archive marker cleanup failed for: ${pendingCleanupFailures.join(", ")}` : ""}`,
      level: "error",
    };
  } finally {
    const result = mutation.endMutation();
    if (result.mutationUncertain) invalidateUncertainScan(result);
    else if (result.performed)
      forgetScanCache(
        result.partial
          ? [...result.touched, ...result.writeIntents]
          : result.touched,
      );
    publishMutation(result);
    onMutation?.(result);
    if (notice) {
      try {
        notifyContext.ui.notify(notice.message, notice.level);
      } catch {
        /* replacement context no longer valid */
      }
    }
  }
}

export async function resume(
  ctx: ExtensionCommandContext,
  record: SessionRecord,
  onMutation?: (result: MutationResult) => void,
  interactive = false,
): Promise<void> {
  if (record.remote) {
    await resumeRemote(ctx, record, onMutation, interactive);
    return;
  }
  if (!existsSync(record.info.path)) {
    ctx.ui.notify("Session file is missing", "warning");
    return;
  }
  const mutation = beginMutation();
  let notifyContext: ExtensionCommandContext = ctx;
  let savedForCleanup: ReturnType<typeof revokeSharedSidecars> = [];
  let sdkStarted = false;
  let notice:
    | { message: string; level: "info" | "warning" | "error" }
    | undefined;
  try {
    assertDistinctSessionRoots();
    const root = record.archived ? archiveRoot() : sessionsRoot();
    if (
      !regularSession(record.info.path, root) ||
      !publishedIdentityMatches(record)
    )
      throw new Error("Invalid session source");
    const identity = fileIdentity(record.info.path);
    if (!identity || readSdkHeaderId(record.info.path, identity) === undefined)
      throw new Error("Session cannot be opened by the host");
    // A non-twin occupant must be rejected before any metadata is revoked.
    const initial = inspectResumeTarget(record);
    if (initial.needsRestore) {
      const currentFile = ctx.sessionManager.getSessionFile();
      assertRestoreLocalDevices(
        record.info.path,
        currentFile === undefined ? [] : [currentFile],
      );
    }
    const expectedTarget = initial.needsRestore
      ? identity
      : fileIdentity(initial.target);
    if (!expectedTarget) throw new Error("Session target identity unavailable");
    const saved = revokeSharedSidecars(identity.realPath, mutation);
    savedForCleanup = saved;
    let restoredIdentity: FileIdentity | undefined;
    const { target, restored } = resolveResumeTarget(
      record,
      ctx.sessionManager.getSessionFile(),
      mutation,
      (value) => {
        restoredIdentity = value;
      },
    );
    const approvedTarget = restored.length ? restoredIdentity : expectedTarget;
    if (!approvedTarget)
      throw new Error("Restored session identity unavailable");
    if (!existsSync(target)) throw new Error("Session file is missing");
    const targetIdentity = fileIdentity(target);
    if (
      !targetIdentity ||
      !regularSession(target, sessionsRoot()) ||
      targetIdentity.dev !== approvedTarget.dev ||
      targetIdentity.ino !== approvedTarget.ino ||
      targetIdentity.realPath !== approvedTarget.realPath
    )
      throw new Error("Session target identity changed");
    const canonical = realpathSync(target);
    const later = revokeSharedSidecars(canonical, mutation);
    const allSaved = [
      ...saved,
      ...later.filter(
        (item) => !saved.some((previous) => previous.file === item.file),
      ),
    ];
    savedForCleanup = allSaved;
    if (
      !matchesIdentity(target, targetIdentity) ||
      !matchesIdentity(canonical, targetIdentity) ||
      !regularSession(target, sessionsRoot())
    )
      throw new Error("Session target identity changed");
    mutation.noteWriteIntent(canonical);
    const beforeSwitch = statSync(canonical);
    const recordSdkChange = () => {
      try {
        const after = statSync(canonical);
        if (
          after.size !== beforeSwitch.size ||
          after.mtimeMs !== beforeSwitch.mtimeMs
        )
          mutation.recordTouched(canonical);
      } catch {
        mutation.markUncertain();
      }
    };
    let result: { cancelled: boolean };
    try {
      sdkStarted = true;
      result = await ctx.switchSession(canonical, {
        withSession: async (next) => {
          notifyContext = next;
        },
      });
    } catch (error) {
      recordSdkChange();
      mutation.markUncertain();
      throw error;
    }
    if (result.cancelled) {
      recordSdkChange();
      mutation.markUncertain();
    } else {
      recordSdkChange();
      if (restored.length)
        notice = {
          message: "Restored to the active sessions list",
          level: "info",
        };
    }
    refreshSharedSidecars(
      allSaved.filter((item) => existsSync(item.file)),
      true,
      mutation,
    );
  } catch (error) {
    if (!sdkStarted && savedForCleanup.length)
      refreshSharedSidecars(
        savedForCleanup.filter((item) => existsSync(item.file)),
        false,
        mutation,
      );
    mutation.markPartial();
    notice = {
      message: `Failed to resume session: ${errorMessage(error)}`,
      level: "error",
    };
  } finally {
    const result = mutation.endMutation();
    if (result.mutationUncertain) invalidateUncertainScan(result);
    else if (result.performed)
      forgetScanCache(
        result.partial
          ? [...result.touched, ...result.writeIntents]
          : result.touched,
      );
    publishMutation(result);
    onMutation?.(result);
    if (notice) {
      try {
        notifyContext.ui.notify(notice.message, notice.level);
      } catch {
        /* replacement context no longer valid */
      }
    }
  }
}
