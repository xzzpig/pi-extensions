import { statSync } from "node:fs";
import type { SessionRecord } from "../../types.ts";
import type { MutationScope } from "../mutation-log.ts";
import { sessionsRoot } from "../../paths.ts";
import { mountedRecordRoot } from "./file-interaction.ts";
import { assertDistinctSessionRoots } from "./file-catalog.ts";
import {
  fileIdentity,
  matchesIdentity,
  regularSession,
  sameFile,
} from "../file-identity.ts";
import { readSdkHeaderId } from "../safe-read.ts";
import {
  refreshSharedSidecars,
  revokeSharedSidecars,
} from "../inode-sidecars.ts";
export interface RenameHost {
  current(): string | undefined;
  setName(name: string): void;
}
export function renameMounted(
  record: SessionRecord,
  next: string,
  mutation: MutationScope,
  write: typeof import("../../rename.ts").renameSessionFile,
  host: RenameHost,
) {
  assertDistinctSessionRoots();
  const currentFile = host.current();
  const root = mountedRecordRoot(record);
  if (
    !regularSession(record.info.path, root) ||
    (record.physicalIdentity &&
      !matchesIdentity(record.info.path, record.physicalIdentity))
  )
    throw new Error("Invalid session source");
  const selectedIdentity = fileIdentity(record.info.path);
  if (
    !selectedIdentity ||
    readSdkHeaderId(record.info.path, selectedIdentity) === undefined
  )
    throw new Error("Session cannot be opened by the host");
  if (currentFile !== undefined && sameFile(record.info.path, currentFile)) {
    const identity = fileIdentity(currentFile);
    if (!identity) throw new Error("Current session identity unavailable");
    const physical = identity.realPath;
    mutation.noteWriteIntent(currentFile);
    mutation.noteWriteIntent(physical);
    const shared = revokeSharedSidecars(physical, mutation);
    assertDistinctSessionRoots();
    const latestCurrent = host.current();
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
      host.setName(next);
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
    if (!write(record.info.path, next, mutation, record.physicalIdentity)) {
      return false;
    }
  }
  return true;
}
