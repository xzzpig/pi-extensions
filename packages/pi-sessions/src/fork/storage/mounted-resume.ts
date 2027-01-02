import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { restoreSessionFile } from "../../archive.ts";
import { mountedRecordRoot } from "./file-interaction.ts";
import { sessionsRoot } from "../../paths.ts";
import type { SessionRecord } from "../../types.ts";
import type { MutationScope } from "../mutation-log.ts";
import { assertDistinctSessionRoots } from "./file-catalog.ts";
import {
  fileIdentity,
  matchesIdentity,
  regularSession,
  safeJoinTarget,
  type FileIdentity,
} from "../file-identity.ts";
import { readSdkHeaderId } from "../safe-read.ts";
import { physicalTwinCandidates } from "../physical-twins.ts";

export function inspectResumeTarget(record: SessionRecord): {
  target: string;
  needsRestore: boolean;
} {
  assertDistinctSessionRoots();
  const sourceRoot = mountedRecordRoot(record);
  if (
    !regularSession(record.info.path, sourceRoot) ||
    (record.physicalIdentity !== undefined &&
      !matchesIdentity(record.info.path, record.physicalIdentity))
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

import {
  revokeSharedSidecars,
  refreshSharedSidecars,
} from "../inode-sidecars.ts";
import { assertRestoreLocalDevices } from "../archive-with-mutation.ts";
/** Return only a checked active target. Retain the native inode/sidecar guards across SDK switch. */
export function prepareMountedResume(
  record: SessionRecord,
  current: () => string | undefined,
  mutation: MutationScope,
) {
  if (!existsSync(record.info.path)) return undefined;
  let savedForCleanup: ReturnType<typeof revokeSharedSidecars> = [];
  function finish(changed: boolean) {
    if (savedForCleanup.length)
      refreshSharedSidecars(
        savedForCleanup.filter((item) => existsSync(item.file)),
        changed,
        mutation,
      );
  }
  try {
    assertDistinctSessionRoots();
    const root = mountedRecordRoot(record);
    if (
      !regularSession(record.info.path, root) ||
      (record.physicalIdentity !== undefined &&
        !matchesIdentity(record.info.path, record.physicalIdentity))
    )
      throw new Error("Invalid session source");
    const identity = fileIdentity(record.info.path);
    if (!identity || readSdkHeaderId(record.info.path, identity) === undefined)
      throw new Error("Session cannot be opened by the host");
    // A non-twin occupant must be rejected before any metadata is revoked.
    const initial = inspectResumeTarget(record);
    if (initial.needsRestore) {
      const currentFile = current();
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
      current(),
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
    return {
      canonical,
      identity: targetIdentity,
      restored: restored.length > 0,
      finish,
    };
  } catch (error) {
    finish(false);
    throw error;
  }
}
