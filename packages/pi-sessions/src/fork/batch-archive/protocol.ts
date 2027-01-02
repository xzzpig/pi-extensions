import type { ArchiveLocation } from "../storage/config.ts";
import type { MutationResult } from "../mutation-log.ts";

export type BatchPhase = "preview" | "execute";

export type BatchAction =
  | "scan"
  | "verify"
  | "remote-parents"
  | "preflight"
  | "target-check"
  | "upload"
  | "local-archive"
  | "tree-complete";

export type BatchProgressUnit = "directory" | "file" | "tree";

export interface BatchProgressEvent {
  phase: BatchPhase;
  action: BatchAction;
  unit: BatchProgressUnit;
  /** Completed units for the current action. */
  completed: number;
  /** Known total units for the current action; omitted when unknown. */
  total?: number;
  /** 1-based current tree ordinal, when applicable. */
  treeIndex?: number;
  treeTotal?: number;
  path?: string;
}

export type BatchProgressListener = (event: BatchProgressEvent) => void;

export function emitBatchProgress(
  listener: BatchProgressListener | undefined,
  event: BatchProgressEvent,
): void {
  if (!listener) return;
  try {
    listener(event);
  } catch {
    /* Progress observers cannot block the batch. */
  }
}

export interface BatchTargetSnapshot {
  /** Raw PI_SESSIONS_ARCHIVE_DIR value as seen by the host. */
  archiveConfig: string | undefined;
  /** Parsed archive location. */
  location?: ArchiveLocation;
  /** Canonical resolved archive target path or rclone target. */
  resolvedPath?: string;
  libraryId?: string;
}

export interface HostSnapshot extends BatchTargetSnapshot {
  /** Latest host current session path, if any. */
  current: string | undefined;
}

export type HostSnapshotCheckpoint =
  | "preview"
  | "current"
  | "target"
  | "verify"
  | "beforeWrite";

export interface HostSnapshotProvider {
  /** Read the latest host state synchronously; throws when unavailable. */
  snapshot(checkpoint?: HostSnapshotCheckpoint): HostSnapshot;
}

export function sameBatchTarget(
  snapshot: BatchTargetSnapshot,
  target: BatchTargetSnapshot,
): boolean {
  return (
    snapshot.libraryId === target.libraryId &&
    snapshot.archiveConfig === target.archiveConfig &&
    JSON.stringify(snapshot.location) === JSON.stringify(target.location) &&
    snapshot.resolvedPath === target.resolvedPath
  );
}

export interface TreePermitRequest {
  /** 1-based tree ordinal. */
  treeIndex: number;
  treeTotal: number;
  root: string;
}

export interface TreePermitDecision {
  allowed: boolean;
  /** "stopped" for a user stop; other reasons are reported as batch errors. */
  reason?: string;
}

export interface TreePermitProvider {
  /** Ask once before starting each approved tree. */
  acquire(request: TreePermitRequest): Promise<TreePermitDecision>;
}

export const alwaysPermit: TreePermitProvider = {
  acquire: async () => ({ allowed: true }),
};

export interface BatchRequestData {
  cwd: string;
  all: boolean;
  cutoff: number;
}

export interface BatchTreeSummary {
  root: string;
  sessions: number;
}

export interface BatchPreviewSummary {
  descriptor: import("../storage/backend.ts").ArchiveDescriptor;
  trees: BatchTreeSummary[];
  skipped: string[];
  location?: ArchiveLocation;
  target: string;
  archiveConfig: string | undefined;
  treeCount: number;
  sessionCount: number;
}

export interface BatchExecuteSummary {
  completed: number;
  skipped: number;
  failed: number;
  remaining: number;
  reasons: string[];
  error: string;
}

export type TreeOutcome =
  | { kind: "completed"; treeIndex: number; root: string }
  | { kind: "skipped"; treeIndex: number; root: string; reason: string }
  | { kind: "failed"; treeIndex: number; root: string; error: string };

export interface HostSnapshotRequestMessage {
  type: "snapshot-request";
  id: number;
  checkpoint?: HostSnapshotCheckpoint;
  signal: SharedArrayBuffer;
}

export interface HostSnapshotResponseMessage {
  type: "snapshot-response";
  id: number;
  snapshot?: HostSnapshot;
  error?: string;
}

export type WorkerToMainMessage =
  | { type: "progress"; event: BatchProgressEvent }
  | { type: "preview-result"; summary: BatchPreviewSummary }
  | { type: "permit-request"; request: TreePermitRequest }
  | { type: "tree-result"; outcome: TreeOutcome }
  | { type: "mutation"; result: MutationResult }
  | { type: "execute-result"; result: BatchExecuteSummary }
  | { type: "error"; phase: BatchPhase | "startup"; message: string };

export type MainToWorkerMessage =
  | { type: "preview"; request: BatchRequestData }
  | { type: "authorize" }
  | { type: "cancel" }
  | { type: "permit"; treeIndex: number; decision: TreePermitDecision };
