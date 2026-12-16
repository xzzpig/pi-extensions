import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { restoreSessionFile } from "../archive.ts";
import { archiveRoot, sessionsRoot } from "../paths.ts";
import {
  errorMessage,
  publishedIdentityMatches,
  type SessionCtx,
} from "../commands.ts";
import type { SessionRecord } from "../types.ts";
import {
  beginMutation,
  type MutationResult,
  type MutationScope,
} from "./mutation-log.ts";
import { assertDistinctSessionRoots } from "./session-catalog.ts";
import {
  fileIdentity,
  matchesIdentity,
  regularSession,
  sameFile,
  safeJoinTarget,
  type FileIdentity,
} from "./file-identity.ts";
import { clearLiteCache, forgetScanCache } from "./lite-session-info.ts";
import { readSdkHeaderId } from "./safe-read.ts";
import { physicalTwinCandidates } from "./physical-twins.ts";
import {
  refreshSharedSidecars,
  revokeSharedSidecars,
} from "./inode-sidecars.ts";
import { renameSessionFile } from "../rename.ts";

export function inspectResumeTarget(record: SessionRecord): {
  target: string;
  needsRestore: boolean;
} {
  assertDistinctSessionRoots();
  const sourceRoot = record.archived ? archiveRoot() : sessionsRoot();
  if (
    !regularSession(record.info.path, sourceRoot) ||
    !publishedIdentityMatches(record)
  )
    throw new Error("Invalid session source");
  if (
    readSdkHeaderId(record.info.path, fileIdentity(record.info.path)) ===
    undefined
  )
    throw new Error("Session cannot be opened by the host");
  if (!record.archived)
    return { target: realpathSync(record.info.path), needsRestore: false };
  const physical = realpathSync(record.info.path);
  const liveDir = join(sessionsRoot(), basename(dirname(physical)));
  const target = safeJoinTarget(liveDir, basename(physical), sessionsRoot());
  if (target.kind === "unsafe") throw new Error("Invalid session destination");
  const live = target.path;
  if (existsSync(live)) {
    if (
      !physicalTwinCandidates(record.info.path).some(
        (path) => resolve(path) === resolve(live),
      )
    )
      throw new Error("A different live session occupies the destination");
    return { target: live, needsRestore: false };
  }
  return { target: live, needsRestore: true };
}

export function resolveResumeTarget(
  record: SessionRecord,
  protect?: string,
  mutation?: MutationScope,
  onRootRestored?: (identity: FileIdentity) => void,
): { target: string; restored: string[] } {
  const checked = inspectResumeTarget(record);
  if (!checked.needsRestore) return { target: checked.target, restored: [] };
  const restored = restoreSessionFile(record.info.path, {
    protect: protect === undefined ? [] : [protect],
    expectedIdentity: record.physicalIdentity,
    mutation,
    onRootRestored,
  });
  if (!restored.length && mutation)
    throw new Error(
      existsSync(checked.target)
        ? "A live session occupies the destination; restore was refused"
        : "Session restore was refused",
    );
  return { target: checked.target, restored };
}

export function renameSession(
  pi: ExtensionAPI,
  ctx: SessionCtx,
  record: SessionRecord,
  name: string,
  onMutation?: (result: MutationResult) => void,
): boolean {
  const next = name.trim();
  if (next === "") return false;
  if (record.remote) {
    ctx.ui.notify("Restore this remote session before renaming", "warning");
    return false;
  }
  const mutation = beginMutation();
  let refusedWithoutNotice = false;
  try {
    assertDistinctSessionRoots();
    const root = record.archived ? archiveRoot() : sessionsRoot();
    if (
      !regularSession(record.info.path, root) ||
      !publishedIdentityMatches(record)
    )
      throw new Error("Invalid session source");
    const selectedIdentity = fileIdentity(record.info.path);
    if (
      !selectedIdentity ||
      readSdkHeaderId(record.info.path, selectedIdentity) === undefined
    )
      throw new Error("Session cannot be opened by the host");
    const currentFile = ctx.sessionManager.getSessionFile();
    if (currentFile !== undefined && sameFile(record.info.path, currentFile)) {
      const identity = fileIdentity(currentFile);
      if (!identity) throw new Error("Current session identity unavailable");
      const physical = identity.realPath;
      mutation.noteWriteIntent(currentFile);
      mutation.noteWriteIntent(physical);
      const shared = revokeSharedSidecars(physical, mutation);
      assertDistinctSessionRoots();
      const latestCurrent = ctx.sessionManager.getSessionFile();
      if (
        !latestCurrent ||
        !matchesIdentity(latestCurrent, identity) ||
        !matchesIdentity(record.info.path, selectedIdentity) ||
        !sameFile(latestCurrent, record.info.path) ||
        !regularSession(record.info.path, root) ||
        !regularSession(latestCurrent, sessionsRoot())
      )
        throw new Error("Current session identity changed");
      const before = statSync(physical);
      try {
        pi.setSessionName(next);
        mutation.recordTouched(currentFile);
        mutation.recordTouched(physical);
      } catch (error) {
        try {
          const after = statSync(physical);
          if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
            mutation.recordTouched(currentFile);
            mutation.recordTouched(physical);
          }
        } catch {
          /* SDK write outcome is uncertain */
        }
        mutation.markUncertain();
        throw error;
      }
      refreshSharedSidecars(shared, true, mutation);
    } else {
      if (
        !renameSessionFile(
          record.info.path,
          next,
          mutation,
          record.physicalIdentity,
        )
      ) {
        refusedWithoutNotice = true;
        return false;
      }
    }
    return true;
  } catch (error) {
    ctx.ui.notify(`Failed to rename session: ${errorMessage(error)}`, "error");
    return false;
  } finally {
    const result = mutation.endMutation();
    if (refusedWithoutNotice && result.refusal)
      ctx.ui.notify(
        `Failed to rename session: ${result.refusal === "invalid-destination" ? "Invalid session destination" : result.refusal}`,
        "warning",
      );
    if (result.mutationUncertain) {
      const affected = [...result.touched, ...result.writeIntents];
      if (affected.length) forgetScanCache(affected);
      else clearLiteCache();
    } else if (result.performed)
      forgetScanCache(
        result.partial
          ? [...result.touched, ...result.writeIntents]
          : result.touched,
      );
    onMutation?.(result);
  }
}
