import { invalidateRemoteBrowseAfterMutation } from "./storage/browse-summary-cache.ts";

export type RefusalReason =
  | "current"
  | "protected"
  | "live-exists"
  | "invalid-destination";

export interface SessionPath {
  canonicalPath: string;
  dev: number;
  ino: number;
}

export interface MutationResult {
  operationId: string;
  touched: string[];
  writeIntents: string[];
  performed: boolean;
  partial: boolean;
  mutationUncertain: boolean;
  refusal?: RefusalReason;
  conflicts: string[];
  successfulSessions: SessionPath[];
}

let nextOperationId = 0;

export interface NativeMove {
  companions?: readonly string[];
  destination?: string;
  partial?: boolean;
  finished?: boolean;
  error?: string;
  pendingFailure?: string;
  conflicts: string[];
}
/** Explicit per-operation scope: nested shutdown and resume must never share a drain. */
export class MutationScope {
  readonly moves = new Map<string, NativeMove>();
  private moving?: NativeMove;
  startMove(source: string): NativeMove {
    const item: NativeMove = { conflicts: [] };
    this.moves.set(source, item);
    this.moving = item;
    return item;
  }
  finishMove() {
    if (this.moving) this.moving.finished = true;
    this.moving = undefined;
  }
  private readonly operationId = `mutation-${++nextOperationId}`;
  private readonly touched = new Set<string>();
  private readonly intents = new Set<string>();
  private readonly conflicts = new Set<string>();
  private readonly sessions = new Map<string, SessionPath>();
  private partial = false;
  private uncertain = false;
  private refusal?: RefusalReason;
  private ended = false;

  private assertOpen(): void {
    if (this.ended) throw new Error("Mutation scope already ended");
  }

  noteWriteIntent(path: string): void {
    this.assertOpen();
    this.intents.add(path);
  }

  recordTouched(path: string): void {
    this.assertOpen();
    this.touched.add(path);
  }

  markPartial(): void {
    this.assertOpen();
    if (this.moving) this.moving.partial = true;
    this.partial = true;
  }

  markUncertain(): void {
    this.assertOpen();
    this.uncertain = true;
    if (this.moving) this.moving.partial = true;
    this.partial = true;
  }

  refuse(reason: RefusalReason): void {
    this.assertOpen();
    this.refusal = reason;
  }

  recordConflict(path: string): void {
    this.assertOpen();
    this.moving?.conflicts.push(path);
    this.conflicts.add(path);
    if (this.moving) this.moving.partial = true;
    this.partial = true;
  }

  recordSession(session: SessionPath): void {
    this.assertOpen();
    this.sessions.set(session.canonicalPath, session);
  }

  endMutation(): MutationResult {
    this.assertOpen();
    this.ended = true;
    const result: MutationResult = {
      operationId: this.operationId,
      touched: [...this.touched],
      writeIntents: [...this.intents],
      performed: this.touched.size > 0,
      partial: this.partial,
      mutationUncertain: this.uncertain,
      ...(this.refusal === undefined ? {} : { refusal: this.refusal }),
      conflicts: [...this.conflicts],
      successfulSessions: [...this.sessions.values()],
    };
    invalidateRemoteBrowseAfterMutation(result);
    return result;
  }
}

export function beginMutation(): MutationScope {
  return new MutationScope();
}
