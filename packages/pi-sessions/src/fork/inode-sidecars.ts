import { existsSync, lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import { archiveRoot } from "../paths.ts";
import { resolveArchiveLocation } from "./storage/config.ts";
import {
  readSidecar,
  rebuildSidecarSync,
  removeSidecar,
  sidecarPath,
  writeSidecar,
  type ArchiveSidecar,
} from "./archive-sidecar.ts";
import { verifiedDirectoryEntries } from "./session-catalog.ts";
import type { MutationScope } from "./mutation-log.ts";

export interface RevokedSidecar {
  file: string;
  sidecar?: ArchiveSidecar;
}

/** Revoke all metadata for a shared inode before mutating any hard-linked copy. */
export function revokeSharedSidecars(
  file: string,
  mutation: MutationScope,
): RevokedSidecar[] {
  const target = statSync(file);
  if (target.nlink <= 1) return [];
  let remote = false;
  try {
    remote =
      resolveArchiveLocation({ validateOverlap: false }).kind === "rclone";
  } catch {
    /* invalid configuration is rejected by the caller's root checks */
  }
  if (remote) return [];
  const root = archiveRoot(),
    files: string[] = [];
  if (!existsSync(root)) return [];
  // A listed file alias may resolve to any in-tree JSONL, including a
  // nested path or an otherwise reserved filename. Traverse real directories
  // without following directory symlinks so every certifiable inode is seen.
  const walk = (directory: string): void => {
    for (const entry of verifiedDirectoryEntries(directory, root)) {
      const candidate = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(candidate);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const stat = lstatSync(candidate);
        if (stat.isFile() && stat.dev === target.dev && stat.ino === target.ino)
          files.push(candidate);
      }
    }
  };
  walk(root);
  const saved = files.map((path) => ({
    file: path,
    sidecar: readSidecar(path),
  }));
  try {
    for (const item of saved) removeSidecar(item.file, mutation);
  } catch (error) {
    mutation.markPartial();
    throw error;
  }
  return saved;
}

/** Restore original metadata on no-op, or recertify every link after a write. */
export function refreshSharedSidecars(
  saved: readonly RevokedSidecar[],
  changed: boolean,
  mutation: MutationScope,
): void {
  for (const item of saved) {
    try {
      if (changed) {
        const result = rebuildSidecarSync(item.file, {
          archivedAt: item.sidecar?.archivedAt,
        });
        if (result.status === "written")
          mutation.recordTouched(sidecarPath(item.file));
        else mutation.markPartial();
      } else if (item.sidecar) {
        writeSidecar(item.file, item.sidecar);
        mutation.recordTouched(sidecarPath(item.file));
      }
    } catch {
      mutation.markPartial();
    }
  }
}
