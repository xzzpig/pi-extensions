import type { RcloneClient } from "../../src/fork/rclone/client.ts";
import type { RcloneArchiveLocation } from "../../src/fork/storage/config.ts";
import { createArchiveBackend } from "../../src/fork/storage/factory.ts";
import {
  ambiguousArchiveParentKeys,
  type AmbiguousRemoteParentOptions,
} from "../../src/fork/remote-parent-safety.ts";
/** Relative parent keys ambiguous when live and remote identities are considered together. */
export async function ambiguousRemoteParentKeys(
  client: RcloneClient,
  location: RcloneArchiveLocation,
  file: string,
  options: AmbiguousRemoteParentOptions = {},
): Promise<Set<string>> {
  return ambiguousArchiveParentKeys(
    createArchiveBackend(location, client),
    file,
    options,
  );
}
