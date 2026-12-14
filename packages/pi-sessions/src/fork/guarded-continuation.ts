import { archiveRoot, underRoot } from "../paths.ts";
import { appendIfContinuationDetailed } from "./continuation.ts";
import { beginMutation } from "./mutation-log.ts";
import { assertDistinctSessionRoots } from "./session-catalog.ts";
import { clearLiteCache, forgetScanCache } from "./lite-session-info.ts";
import {
  readSidecar,
  rebuildSidecarSync,
  sidecarPath,
} from "./archive-sidecar.ts";
import {
  refreshSharedSidecars,
  revokeSharedSidecars,
  type RevokedSidecar,
} from "./inode-sidecars.ts";

/** Preserve the upstream boolean API while guarding managed inode writes. */
export function guardedContinuation(
  fragment: string,
  archived: string,
): boolean {
  assertDistinctSessionRoots();
  const managedArchive = underRoot(archiveRoot(), archived) !== undefined;
  const mutation = beginMutation();
  let shared: RevokedSidecar[] = [];
  try {
    const previous = managedArchive ? readSidecar(archived) : undefined;
    const result = appendIfContinuationDetailed(
      fragment,
      archived,
      mutation,
      undefined,
      () => {
        shared = revokeSharedSidecars(archived, mutation);
      },
    );
    if (shared.length)
      refreshSharedSidecars(shared, result !== "merged-no-bytes", mutation);
    if (
      managedArchive &&
      (result === "merged" || result === "merged-partial") &&
      !readSidecar(archived)
    ) {
      if (
        rebuildSidecarSync(archived, { archivedAt: previous?.archivedAt })
          .status === "written"
      )
        mutation.recordTouched(sidecarPath(archived));
    }
    return result !== "not-continuation";
  } finally {
    const result = mutation.endMutation();
    if (result.mutationUncertain) clearLiteCache();
    else if (result.performed)
      forgetScanCache(
        result.partial
          ? [...result.touched, ...result.writeIntents]
          : result.touched,
      );
  }
}
