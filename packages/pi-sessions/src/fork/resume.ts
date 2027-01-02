import { executeSelection, requireComplete } from "./archive-entry.ts";
import { invalidateUncertainScan } from "./scan-invalidation.ts";
import { realpathSync, statSync } from "node:fs";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { SessionRecord } from "../types.ts";
import { prepareMountedResume } from "./storage/mounted-resume.ts";
import { sessionsRoot } from "../paths.ts";
import { errorMessage } from "../commands.ts";
import {
  managedSessionPath,
  matchesIdentity,
  regularSession,
  type FileIdentity,
} from "./file-identity.ts";
import { readSdkHeaderId } from "./safe-read.ts";
import { beginMutation, type MutationResult } from "./mutation-log.ts";
import { forgetScanCache } from "./lite-session-info.ts";
import { publishMutation } from "./mutation-events.ts";
import { selectionBackend } from "./remote-operations.ts";

async function resumeInstalled(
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
    const current = ctx.sessionManager.getSessionFile();
    const backend = selectionBackend(record);
    let installed: string,
      identity: FileIdentity,
      sdkHeaderId: unknown,
      expectedId: string;
    if (backend.restoreMounted) {
      ({ installed, identity, sdkHeaderId, expectedId } =
        await backend.restoreMounted(
          {
            record,
            current,
            mutation,
            interactive: interactive ? {} : undefined,
          },
          pendingCleanupFailures,
        ));
    } else {
      if (typeof record.rawId !== "string")
        throw new Error("Session cannot be opened by the host");
      expectedId = record.rawId;
      const restored = await executeSelection(
        backend,
        record,
        "restore",
        current,
        mutation,
      );
      pendingCleanupFailures = restored.flatMap((item) =>
        item.pendingFailure ? [item.pendingFailure] : [],
      );
      const [result] = requireComplete(restored);
      const file = result?.installed;
      const actual = result?.installedIdentity;
      if (!file || !actual || !regularSession(file, sessionsRoot()))
        throw new Error("Session restore was refused");
      installed = file;
      identity = actual;
      if (!matchesIdentity(file, actual))
        throw new Error("Session target identity changed");
      sdkHeaderId = readSdkHeaderId(file, actual, record.info.cwd);
    }
    if (
      !Object.is(sdkHeaderId, expectedId) ||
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
      readSdkHeaderId(installed, identity, cwd) !== expectedId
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
      notice =
        pendingCleanupFailures.length > 0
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
  if (
    (record.archiveBackend && !record.archiveBackend.prepareNativeResume) ||
    record.observation
  ) {
    await resumeInstalled(ctx, record, onMutation, interactive);
    return;
  }

  const mutation = beginMutation();
  let notifyContext: ExtensionCommandContext = ctx;
  let finish: ((changed: boolean) => void) | undefined;
  let sdkStarted = false;
  let notice:
    | { message: string; level: "info" | "warning" | "error" }
    | undefined;
  try {
    const current = () => ctx.sessionManager.getSessionFile();
    const prepared = record.archived
      ? selectionBackend(record).prepareNativeResume?.(
          record,
          current,
          mutation,
        )
      : prepareMountedResume(record, current, mutation);
    if (!prepared) {
      notice = { message: "Session file is missing", level: "warning" };
      return;
    }
    const { canonical, identity, restored } = prepared;
    finish = prepared.finish;
    const managed = managedSessionPath(canonical, sessionsRoot());
    if (
      !matchesIdentity(canonical, identity) ||
      !managed ||
      !regularSession(managed, sessionsRoot()) ||
      (record.archived
        ? readSdkHeaderId(managed, identity, record.info.cwd) !==
            record.info.id ||
          (record.rawId !== undefined && record.rawId !== record.info.id)
        : readSdkHeaderId(managed, identity) === undefined)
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
      if (restored)
        notice = {
          message: "Restored to the active sessions list",
          level: "info",
        };
    }
    finish(true);
  } catch (error) {
    if (!sdkStarted) finish?.(false);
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
