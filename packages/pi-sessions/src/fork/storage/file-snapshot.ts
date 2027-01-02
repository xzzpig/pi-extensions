import type { RcloneArchiveLocation } from "./config.ts";
import type { RemoteSessionLayout, RemoteSummary } from "./remote.ts";

/** Remote archive facts attached to catalog rows backed by an rclone location. */
export interface RemoteSessionRef {
  location: RcloneArchiveLocation;
  layout: RemoteSessionLayout;
  summary?: RemoteSummary;
  error?: string;
  jsonl?: { size?: number; modTime?: string; version?: string };
  summaryFile?: { size?: number; modTime?: string; version?: string };
}

import { checkCompanions } from "./remote-companion-check.ts";
import { verifyReusedRemoteSummary } from "./browse-summary-cache.ts";
import { createRcloneClient, type RcloneClient } from "../rclone/client.ts";
/** Mutation logs contain live paths and adapter-specific change identifiers. */
export function localMutationPath(path: string): boolean {
  return !/^[A-Za-z0-9_.-]+:/.test(path);
}
export interface FullTextStoreOptions {
  remoteClient?: RcloneClient;
}
export function fingerprintForRemote(remote: RemoteSessionRef): string {
  const summary = remote.summary!;
  return [
    remote.layout.location.target,
    remote.layout.jsonlPath,
    summary.version,
    summary.jsonl.size,
    summary.archivedAt,
    summary.modified ?? "",
    summary.messageCount,
    summary.firstEntryId ?? "",
    summary.firstMessage ?? "",
    remote.jsonl?.size ?? "",
    remote.jsonl?.modTime ?? "",
    remote.jsonl?.version ?? "",
    remote.summaryFile?.size ?? "",
    remote.summaryFile?.modTime ?? "",
    remote.summaryFile?.version ?? "",
  ].join("\0");
}
import { RcloneFileSystem } from "./rclone-filesystem.ts";
export function snapshotKey(remote: RemoteSessionRef) {
  return `${remote.layout.jsonlPath}\0${fingerprintForRemote(remote)}`;
}
/** Reuse the exact mounted snapshot: never perform a second catalog walk for Full. */
export class SnapshotReader {
  private client?: RcloneClient;
  constructor(options: FullTextStoreOptions) {
    this.client = options.remoteClient;
  }
  private connection() {
    return (this.client ??= createRcloneClient());
  }
  verify(token: ArchiveObservation, signal?: AbortSignal) {
    const remote = fileSnapshot(token);
    return verifyReusedRemoteSummary(this.connection(), remote, signal, {
      invalidateCacheOnError: false,
    });
  }
  check(token: ArchiveObservation, signal?: AbortSignal) {
    const remote = fileSnapshot(token);
    return checkCompanions(
      this.connection(),
      { layout: remote.layout, summary: remote.summary! },
      signal,
    );
  }
  async read(
    token: ArchiveObservation,
    consume: (chunk: Buffer) => void,
    signal?: AbortSignal,
  ) {
    const remote = fileSnapshot(token);
    const { jsonlPath: realPath } = remote.layout;
    const { size } = remote.summary!.jsonl;
    let offset = 0;
    await new RcloneFileSystem(this.connection()).stream(
      realPath,
      (chunk) => {
        offset += chunk.length;
        if (offset > size)
          throw new Error(
            `Remote session body exceeded summary size: ${realPath}`,
          );
        consume(chunk);
      },
      signal ? { signal } : {},
    );
    if (offset !== size)
      throw new Error(
        `Remote session body ended before summary size: ${realPath}`,
      );
    return (paths: readonly string[], directories: boolean) =>
      paths.some(
        (path) =>
          path === realPath || (directories && realPath.startsWith(`${path}/`)),
      );
  }
}

import type { ArchiveObservation } from "./backend.ts";
const observations = new WeakMap<ArchiveObservation, RemoteSessionRef>();
const tokens = new WeakMap<RemoteSessionRef, ArchiveObservation>();
export function observationFor(snapshot: RemoteSessionRef) {
  let token = tokens.get(snapshot);
  if (!token) {
    token = Object.freeze({ error: snapshot.error });
    observations.set(token, snapshot);
    tokens.set(snapshot, token);
  }
  return token;
}
export function fileSnapshot(token: ArchiveObservation): RemoteSessionRef;
export function fileSnapshot(
  token?: ArchiveObservation,
): RemoteSessionRef | undefined;
export function fileSnapshot(token?: ArchiveObservation) {
  return token && observations.get(token);
}
export function usableObservation(
  token?: ArchiveObservation,
): token is ArchiveObservation {
  return !!fileSnapshot(token)?.summary;
}
export function observationFingerprint(token: ArchiveObservation) {
  return fingerprintForRemote(fileSnapshot(token));
}
export function observationKey(token: ArchiveObservation) {
  return snapshotKey(fileSnapshot(token));
}
