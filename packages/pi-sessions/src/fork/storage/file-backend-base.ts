import type { ArchiveFileSystem } from "./archive-filesystem.ts";
import type {
  ArchiveDescriptor,
  SessionArchiveBackend,
  ArchiveContext,
  ArchivePlan,
  ArchiveQuery,
  ArchiveRequest,
  ArchivedSession,
  ArchivedSessionRef,
} from "./backend.ts";
import { parseRelativeParentKey } from "../relative-parent.ts";
/** Shared logical layout. A file key is relative to this library, never a live destination. */
export abstract class FileSystemSessionArchiveBackend
  implements SessionArchiveBackend
{
  readonly descriptor: ArchiveDescriptor;
  protected readonly fs: ArchiveFileSystem;
  constructor(descriptor: ArchiveDescriptor, fs: ArchiveFileSystem) {
    this.descriptor = descriptor;
    this.fs = fs;
  }
  protected key(ref: ArchivedSessionRef) {
    const parsed = parseRelativeParentKey(ref.key);
    if (
      ref.backendId !== this.descriptor.id ||
      !parsed ||
      parsed.key !== ref.key
    )
      throw new Error("Invalid archive reference");
    return parsed;
  }
  protected reference(key: string, revision: string): ArchivedSessionRef {
    return Object.freeze({ backendId: this.descriptor.id, key, revision });
  }
  abstract listSessions(query?: ArchiveQuery): AsyncIterable<ArchivedSession>;
  abstract getSession(
    ref: ArchivedSessionRef,
    context?: ArchiveContext,
  ): Promise<ArchivedSession>;
  abstract readSession(
    ref: ArchivedSessionRef,
    context?: ArchiveContext,
  ): AsyncIterable<Uint8Array>;
  abstract findParentCandidates(
    origins: readonly string[],
    context?: ArchiveContext,
  ): Promise<ArchivedSession[]>;
  abstract prepare(
    request: ArchiveRequest,
    context?: ArchiveContext,
  ): Promise<ArchivePlan>;
}
