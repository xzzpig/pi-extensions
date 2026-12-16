import { invalidateUncertainScan } from "./scan-invalidation.ts";
import { statSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { sessionsRoot, underRoot } from "../paths.ts";
import { assertDistinctSessionRoots } from "./session-catalog.ts";
import { resolveArchiveLocation } from "./storage/config.ts";
import {
  fileIdentity,
  matchesIdentity,
  regularSession,
  type FileIdentity,
} from "./file-identity.ts";
import {
  readSidecar,
  removeSidecar,
  rebuildSidecarSync,
  sidecarPath,
} from "./archive-sidecar.ts";
import {
  refreshSharedSidecars,
  revokeSharedSidecars,
} from "./inode-sidecars.ts";
import { forgetScanCache } from "./lite-session-info.ts";
import { readSdkHeaderId } from "./safe-read.ts";
import { beginMutation, type MutationScope } from "./mutation-log.ts";
import { noteGuard } from "./guard-probe.ts";

export function renameSessionFileImpl(
  file: string,
  name: string,
  scope?: MutationScope,
  expected?: Pick<FileIdentity, "realPath" | "dev" | "ino">,
): boolean {
  const next = name.trim();
  if (next === "") return false;
  const mutation = scope ?? beginMutation();
  try {
    assertDistinctSessionRoots();
    const location = resolveArchiveLocation({ validateOverlap: false });
    const archived =
      location.kind === "local" && underRoot(location.root, file) !== undefined;
    const root = archived ? location.root : sessionsRoot();
    if (!regularSession(file, root)) {
      mutation.refuse("invalid-destination");
      return false;
    }
    const identity = fileIdentity(file);
    if (!matchesIdentity(file, expected ?? identity) || !identity) {
      mutation.refuse("invalid-destination");
      return false;
    }
    if (readSdkHeaderId(file, identity) === undefined) {
      mutation.refuse("invalid-destination");
      return false;
    }
    const before = statSync(identity.realPath);
    mutation.noteWriteIntent(file);
    mutation.noteWriteIntent(identity.realPath);
    const priorSidecar = archived ? readSidecar(file) : undefined;
    const shared = revokeSharedSidecars(identity.realPath, mutation);
    if (
      archived &&
      !shared.some((item) => item.file === identity.realPath)
    )
      removeSidecar(file, mutation);
    let manager: ReturnType<typeof SessionManager.open>;
    let sdkStarted = false;
    try {
      noteGuard({ kind: "rename-before-sdk-open", path: file });
      assertDistinctSessionRoots();
      if (
        !matchesIdentity(file, expected ?? identity) ||
        !regularSession(file, root)
      ) {
        mutation.refuse("invalid-destination");
        return false;
      }
      sdkStarted = true;
      manager = SessionManager.open(identity.realPath);
    } catch (error) {
      try {
        const after = statSync(identity.realPath);
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
          mutation.recordTouched(file);
          mutation.recordTouched(identity.realPath);
        }
      } catch {
        mutation.markUncertain();
      }
      if (sdkStarted) mutation.markUncertain();
      mutation.markPartial();
      throw error;
    }
    const after = statSync(identity.realPath);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      mutation.recordTouched(file);
      mutation.recordTouched(identity.realPath);
    }
    try {
      noteGuard({ kind: "rename-before-sdk-append", path: file });
      assertDistinctSessionRoots();
      if (
        !matchesIdentity(file, expected ?? identity) ||
        !matchesIdentity(identity.realPath, identity) ||
        !regularSession(file, root)
      ) {
        mutation.refuse("invalid-destination");
        return false;
      }
      manager.appendSessionInfo(next);
      mutation.recordTouched(file);
      mutation.recordTouched(identity.realPath);
    } catch (error) {
      try {
        const current = statSync(identity.realPath);
        if (current.size !== after.size || current.mtimeMs !== after.mtimeMs) {
          mutation.recordTouched(file);
          mutation.recordTouched(identity.realPath);
        }
      } catch {
        /* SDK write outcome is uncertain */
      }
      mutation.markUncertain();
      throw error;
    }
    refreshSharedSidecars(shared, true, mutation);
    if (
      archived &&
      !shared.some((item) => item.file === identity.realPath)
    ) {
      if (
        rebuildSidecarSync(file, {
          archivedAt: priorSidecar?.archivedAt,
        }).status === "written"
      )
        mutation.recordTouched(sidecarPath(file));
    }
  } finally {
    if (!scope) {
      const result = mutation.endMutation();
      if (result.mutationUncertain) invalidateUncertainScan(result);
      else if (result.performed)
        forgetScanCache(
          result.partial
            ? [...result.touched, ...result.writeIntents]
            : result.touched,
        );
    }
  }
  return true;
}
