import { createRcloneClient, type RcloneClient } from "../rclone/client.ts";
export type NativeFileBackend = LocalArchiveBackend | RcloneArchiveBackend;
import { resolveArchiveLocation, type ArchiveLocation } from "./config.ts";
import { LocalArchiveBackend } from "./filesystem-backend.ts";
import { RcloneArchiveBackend } from "./rclone-backend.ts";
import { RcloneFileSystem } from "./rclone-filesystem.ts";

/** Resolve on each operation boundary; neither construction nor preview probes a remote. */
export function createArchiveBackend(
  location: ArchiveLocation = resolveArchiveLocation(),
  client?: RcloneClient,
): NativeFileBackend {
  switch (location.kind) {
    case "local":
      return new LocalArchiveBackend(location);
    case "rclone":
      return new RcloneArchiveBackend(
        location,
        new RcloneFileSystem(client ?? createRcloneClient()),
      );
  }
}

import { resolvedProspective } from "./config.ts";
import type { SessionArchiveBackend } from "./backend.ts";
export type ArchiveFactory = (
  descriptor?: import("./backend.ts").ArchiveDescriptor,
) => SessionArchiveBackend;
export function archiveSnapshot() {
  const location = resolveArchiveLocation();
  return {
    archiveConfig: process.env.PI_SESSIONS_ARCHIVE_DIR,
    location,
    resolvedPath:
      location.kind === "local"
        ? resolvedProspective(location.root)
        : location.target,
  };
}
