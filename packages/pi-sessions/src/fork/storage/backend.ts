import type { SessionMetadata, SessionPayload } from "./payload.ts";

export interface ArchivedSessionRef {
  readonly backendId: string;
  readonly key: string;
  readonly revision: string;
}

export function archiveCacheKey({
  backendId,
  key,
  revision,
}: ArchivedSessionRef): string {
  return JSON.stringify([backendId, key, revision]);
}

/** A single opaque component even when the SDK normalizes display paths. */
export function archiveHandle(ref: ArchivedSessionRef): string {
  return `archive:${Buffer.from(archiveCacheKey(ref)).toString("base64url")}`;
}

export interface ArchivedSession {
  readonly ref: ArchivedSessionRef;
  readonly metadata?: SessionMetadata;
  readonly integrity: "unchecked" | "valid" | "invalid";
  readonly error?: string;
}

export function usableArchiveEntry(
  entry: ArchivedSession,
): entry is ArchivedSession & { metadata: SessionMetadata } {
  return (
    entry.metadata !== undefined &&
    entry.error === undefined &&
    entry.integrity !== "invalid"
  );
}
export function assertArchiveEntry(
  entry: ArchivedSession,
  expected?: ArchivedSessionRef,
) {
  if (!usableArchiveEntry(entry))
    throw new Error(entry.error ?? "Invalid archive record");
  if (expected && archiveCacheKey(entry.ref) !== archiveCacheKey(expected))
    throw new Error("Archive identity changed");
}

/** Safe to send across a worker boundary. No clients or prepared operations. */
export interface ArchiveDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: {
    readonly rename: boolean;
    readonly batchPreview: "verified" | "deferred";
    readonly nativeMove?: boolean;
    readonly deleteScope: "selected-side" | "local-pair";
  };
}

export interface ArchiveContext {
  signal?: AbortSignal;
  pendingId?: string;
  requestId?: string;
  readBlock?(read: () => Promise<number>): Promise<number>;
  checkSource?(source: string): void;
  beforeWrite?(sources: string[]): void;
  progress?(completed: number, total: number): void;
}

/** Execution may add observers and cancellation, but cannot replace bound guards. */
export function executionContext(
  bound: ArchiveContext,
  extra: ArchiveContext = {},
): ArchiveContext {
  const signal =
    bound.signal && extra.signal
      ? AbortSignal.any([bound.signal, extra.signal])
      : (bound.signal ?? extra.signal);
  signal?.throwIfAborted();
  return {
    ...extra,
    ...bound,
    signal,
    progress: extra.progress ?? bound.progress,
  };
}

export interface ArchiveQuery extends ArchiveContext {
  /** Planning must not repair or publish stored metadata. */
  readOnly?: boolean;
  cwd?: string;
}

export interface ArchiveObservation {
  readonly error?: string;
}
export interface ArchiveReader {
  readonly descriptor: ArchiveDescriptor;
  listSessions(query?: ArchiveQuery): AsyncIterable<ArchivedSession>;
  getSession(
    ref: ArchivedSessionRef,
    context?: ArchiveContext,
  ): Promise<ArchivedSession>;
  findParentCandidates(
    origins: readonly string[],
    context?: ArchiveContext & { exact?: boolean },
  ): Promise<ArchivedSession[]>;
  readSession(
    ref: ArchivedSessionRef,
    context?: ArchiveContext,
  ): AsyncIterable<Uint8Array>;
  rename?(
    ref: ArchivedSessionRef,
    name: string,
    context?: ArchiveContext,
  ): Promise<ArchivedSession>;
}

/** Only the handoff knows where live bytes are read or installed. */
export interface PayloadStore extends ArchiveReader {
  checkTarget(
    metadata: SessionMetadata,
    context?: ArchiveContext,
  ): Promise<void>;
  publish(
    payload: SessionPayload,
    context?: ArchiveContext,
  ): Promise<ArchivedSession>;
  payload(
    ref: ArchivedSessionRef,
    context?: ArchiveContext,
  ): Promise<SessionPayload>;
  remove(ref: ArchivedSessionRef, context?: ArchiveContext): Promise<void>;
}

export type ArchiveRequest =
  | {
      action: "archive";
      sources: readonly string[];
      protect?: readonly string[];
    }
  | {
      action: "restore" | "delete";
      protect?: readonly string[];
      records: readonly ArchivedSessionRef[];
    };

export interface ArchiveItemResult {
  source: string | ArchivedSessionRef;
  installed?: string;
  installedIdentity?: import("../file-identity.ts").FileIdentity;
  published?: ArchivedSessionRef;
  /** Confirmed publication without a fresh, actionable observation. */
  publishedTarget?: string;
  status: "completed" | "failed" | "partial" | "unattempted";
  error?: string;
  stage?: "publish" | "install" | "cleanup" | "delete";
  pendingFailure?: string;
  residuals?: readonly string[];
}

/** Process-local, bound to the backend and the identities observed at preflight. */
export interface ArchivePlan {
  readonly backendId: string;
  readonly action: ArchiveRequest["action"];
  execute(context?: ArchiveContext): Promise<ArchiveItemResult[]>;
}

import type { SessionRecord } from "../../types.ts";
import type { MutationScope } from "../mutation-log.ts";
import type { InteractiveCheck } from "./remote-companion-check.ts";
/** Mounted catalogs retain their checked snapshot and native mutation reporting. */
export interface MountedAction {
  record: SessionRecord;
  current?: string;
  mutation: MutationScope;
  interactive?: InteractiveCheck;
}
interface MountedMove {
  moved: string[];
  deferred: boolean;
  pendingFailures?: string[];
}
export interface SessionArchiveBackend extends ArchiveReader {
  /** Capture invalidation dependencies without exposing the archive layout to the text cache. */
  bodyDependency?(
    ref: ArchivedSessionRef,
  ): (
    paths: ReadonlySet<string>,
    inodes: ReadonlySet<string>,
    directories: boolean,
  ) => boolean;
  verifyCachedRevision?(ref: ArchivedSessionRef): boolean;
  hasLiveTwin?(metadata: SessionMetadata): boolean;
  /** Optional native guards keep synchronous local commands and descriptor-bound Full reads. */
  prepareNativeResume?(
    record: SessionRecord,
    current: () => string | undefined,
    mutation: MutationScope,
  ):
    | {
        canonical: string;
        identity: import("../file-identity.ts").FileIdentity;
        restored: boolean;
        finish(changed: boolean): void;
      }
    | undefined;
  canActSync?(ref: ArchivedSessionRef): boolean;
  planSync?(
    ref: ArchivedSessionRef,
    kind: import("../subtree-plan.ts").OperationKind,
    current?: string,
  ): import("../subtree-plan.ts").SubtreePlan;
  renameSync?(
    record: SessionRecord,
    name: string,
    mutation: MutationScope,
    write: typeof import("../../rename.ts").renameSessionFile,
    host: import("./mounted-rename.ts").RenameHost,
  ): boolean;
  deleteSync?(
    record: SessionRecord,
    options: import("../../delete.ts").DeleteOptions,
    write: typeof import("../../delete.ts").deleteSessionFile,
  ): import("../../delete.ts").DeleteResult;
  verifyOpen?(token: ArchiveObservation, signal: AbortSignal): Promise<void>;
  planObserved?(
    token: ArchiveObservation,
    kind: import("../subtree-plan.ts").OperationKind,
    interactive: InteractiveCheck,
    signal: AbortSignal,
    current?: string,
  ): Promise<import("../subtree-plan.ts").SubtreePlan>;
  readonly snapshotReader?: Pick<
    import("./file-snapshot.ts").SnapshotReader,
    "read" | "verify" | "check"
  >;
  loadCatalog?(
    catalog: import("./file-catalog.ts").FileCatalog,
    scope: import("../../types.ts").Scope,
    cwd: string,
    options: import("./file-catalog.ts").CatalogOptions,
  ): Promise<import("./file-catalog.ts").CatalogRecord[]>;
  toggleMounted?(
    action: MountedAction,
    defer: () => boolean,
  ): Promise<MountedMove>;
  deleteMounted?(
    action: MountedAction,
  ): Promise<{ deletedPaths: string[]; sessions: number }>;
  restoreMounted?(
    action: MountedAction,
    pendingFailures: string[],
  ): Promise<{
    installed: string;
    identity: import("../file-identity.ts").FileIdentity;
    sdkHeaderId: unknown;
    expectedId: string;
  }>;
  containsSession?(file: string): boolean;
  archivePendingSync?(
    file: string,
    id: string,
    name: string | undefined,
    protect: string[],
  ):
    | {
        error?: unknown;
        mutationResult: import("../mutation-log.ts").MutationResult;
      }
    | undefined;
  prepare(
    request: ArchiveRequest,
    context?: ArchiveContext,
  ): Promise<ArchivePlan>;
}
