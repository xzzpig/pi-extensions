import type { RemoteSessionRef } from "./file-snapshot.ts";
import type { RcloneClient } from "../rclone/client.ts";
import {
  remotePathFor,
  type RemoteExpectedIdentity,
  type RemoteSessionLayout,
  type RemoteSummary,
} from "./remote.ts";

export interface CompanionTarget extends RemoteExpectedIdentity {
  layout: RemoteSessionLayout;
  summary: RemoteSummary;
}

export class CompanionFailure extends Error {
  readonly target: CompanionTarget;
  readonly definite: boolean;
  readonly reason: string;
  constructor(target: CompanionTarget, reason: string, definite = true) {
    super(`${target.layout.filename}: ${reason}`);
    this.reason = reason;
    this.target = target;
    this.definite = definite;
  }
}

export interface InteractiveCheck {
  current?: () => boolean;
  hasKnownFailure?: (targets: readonly CompanionTarget[]) => boolean;
  inspecting?: CompanionTarget;
  confirmed?: readonly (RemoteSessionRef & CompanionTarget)[];
  failure?: CompanionFailure;
  writing?: boolean;
}

/** From here on, normal partial-write reporting takes precedence over picker lifetime. */
export function beginInteractiveWrite(
  check: InteractiveCheck | undefined,
  target: CompanionTarget,
): void {
  if (!check || check.writing) return;
  if (
    check.current?.() === false ||
    check.hasKnownFailure?.(check.confirmed ?? [target])
  ) {
    check.failure = new CompanionFailure(
      target,
      "Session snapshot changed before write",
      false,
    );
    throw check.failure;
  }
  check.writing = true;
}

export function comparableSize(size: unknown): size is number {
  return typeof size === "number" && Number.isSafeInteger(size) && size >= 0;
}

export async function checkCompanions(
  client: RcloneClient,
  target: CompanionTarget,
  signal?: AbortSignal,
): Promise<void> {
  for (const { path, size } of target.summary.companions) {
    signal?.throwIfAborted();
    let entry;
    try {
      entry = await client.stat(
        remotePathFor(target.layout, path),
        signal ? { signal } : {},
      );
    } catch (error) {
      signal?.throwIfAborted();
      throw new CompanionFailure(
        target,
        `Cannot verify ${path}: ${String(error)}`,
        false,
      );
    }
    signal?.throwIfAborted();
    if (!entry || entry.IsDir)
      throw new CompanionFailure(target, `Missing remote payload: ${path}`);
    if (!comparableSize(entry.Size))
      throw new CompanionFailure(target, `Cannot verify size: ${path}`, false);
    if (entry.Size !== size)
      throw new CompanionFailure(
        target,
        `Remote payload size mismatch: ${path}`,
      );
  }
}
