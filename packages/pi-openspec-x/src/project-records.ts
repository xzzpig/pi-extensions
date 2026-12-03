import { opendirSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  openProjectWritePaths,
  resolveProjectRoot,
  validateChangeId,
  type ChangeWritePaths,
} from "./change-paths.ts";

const MAX_RECORD_BYTES = 16 * 1024;
const REVISION = /^[0-9a-f]{64}$/;

export interface NativeReviewSource {
  readonly requestId: string;
  readonly ownerRunId: string;
  readonly nodeId: string;
  readonly runId: string;
}

export interface ProjectReviewDecision {
  readonly changeId: string;
  readonly revisionHash: string;
  readonly verdict: "OKAY" | "REJECT" | "ITERATE";
  readonly source: NativeReviewSource;
  readonly scope?: "delegation";
  readonly replanId?: string;
}

export interface ProjectGapAdvisory {
  readonly changeId: string;
  readonly summary: string;
  readonly findings: readonly string[];
  readonly source: NativeReviewSource;
}

export interface ProjectGoalBinding {
  readonly goalId: string;
  readonly changeId: string;
  readonly mode: "agent" | "direct";
  readonly revisionHash: string;
  readonly successor?: {
    readonly sourceId: string;
    readonly handoffId: string;
    readonly ready: boolean;
  };
  readonly replan?: {
    readonly id: string;
    readonly sessionId: string;
    readonly successorId?: string;
    readonly confirmed?: "published";
  };
}

function requireObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
  throw new Error("Invalid OpenSpec project record.");
}

function identifier(value: unknown): string {
  if (typeof value === "string" && /^[a-zA-Z0-9_:@.-]{1,256}$/.test(value))
    return value;
  throw new Error("Invalid OpenSpec record identity.");
}

function revision(value: unknown): string {
  if (typeof value === "string" && REVISION.test(value)) return value;
  throw new Error("Invalid OpenSpec review version.");
}

function decodeReview(value: unknown): ProjectReviewDecision {
  const { changeId, revisionHash, verdict, source, scope, replanId } =
    requireObject(value);
  if (scope !== undefined && scope !== "delegation")
    throw new Error("Invalid OpenSpec review scope.");
  if (verdict !== "OKAY" && verdict !== "REJECT" && verdict !== "ITERATE")
    throw new Error("Invalid OpenSpec review verdict.");
  return {
    changeId: validateChangeId(identifier(changeId)),
    revisionHash: revision(revisionHash),
    verdict,
    source: decodeSource(source),
    ...(scope === "delegation" ? { scope } : {}),
    ...(replanId === undefined ? {} : { replanId: identifier(replanId) }),
  };
}

function decodeSource(value: unknown): NativeReviewSource {
  const { requestId, ownerRunId, nodeId, runId } = requireObject(value);
  return {
    requestId: identifier(requestId),
    ownerRunId: identifier(ownerRunId),
    nodeId: identifier(nodeId),
    runId: identifier(runId),
  };
}

function advisoryText(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 4000)
    throw new Error("Invalid OpenSpec gap advisory text.");
  return value;
}

function decodeAdvisory(value: unknown): ProjectGapAdvisory {
  const { changeId, summary, findings, source } = requireObject(value);
  if (!Array.isArray(findings) || findings.length > 32)
    throw new Error("Invalid OpenSpec gap advisory findings.");
  return {
    changeId: validateChangeId(identifier(changeId)),
    summary: advisoryText(summary),
    findings: findings.map(advisoryText),
    source: decodeSource(source),
  };
}

function decodeBinding(value: unknown): ProjectGoalBinding {
  const { goalId, changeId, mode, revisionHash, replan, successor } =
    requireObject(value);
  if (mode !== "agent" && mode !== "direct")
    throw new Error("Invalid OpenSpec implementation mode.");
  return {
    goalId: identifier(goalId),
    changeId: validateChangeId(identifier(changeId)),
    mode,
    revisionHash: revision(revisionHash),
    ...(replan === undefined ? {} : { replan: decodeReplan(replan) }),
    ...(successor === undefined
      ? {}
      : { successor: decodeSuccessor(successor) }),
  };
}

function decodeSuccessor(value: unknown) {
  const { sourceId, handoffId, ready } = requireObject(value);
  if (typeof ready !== "boolean")
    throw new Error("Invalid prepared successor state.");
  return {
    sourceId: identifier(sourceId),
    handoffId: identifier(handoffId),
    ready,
  };
}

function decodeReplan(
  value: unknown,
): NonNullable<ProjectGoalBinding["replan"]> {
  const { id, sessionId, successorId, confirmed } = requireObject(value);
  if (
    confirmed !== undefined &&
    ((confirmed !== "published" && confirmed !== true) ||
      successorId === undefined)
  )
    throw new Error("Invalid successor confirmation.");
  return {
    id: identifier(id),
    sessionId: identifier(sessionId),
    ...(successorId === undefined
      ? {}
      : { successorId: identifier(successorId) }),
    // Old draft confirmations preceded a fallible directory sync. Do not trust them.
    ...(confirmed === "published" ? { confirmed } : {}),
  };
}

function goalKey(goalId: string): string {
  return `${createHash("sha256").update(identifier(goalId)).digest("hex")}.json`;
}

function bindingKey(changeId: string, goalId: string): string {
  return `${validateChangeId(changeId)}--${goalKey(goalId)}`;
}

function reviewKey(changeId: string, revisionHash: string): string {
  return `${validateChangeId(changeId)}-${revision(revisionHash)}.json`;
}

/** Project-local records, not session entries and not a Goal-X storage adapter.
 * A caller must verify the native review result before committing a decision.
 */
export function projectRecords(project: string) {
  const root = resolveProjectRoot(project);
  type Kind = "reviews" | "bindings" | "advisories";
  const budget = (kind: Kind) =>
    kind === "advisories" ? 512 * 1024 : MAX_RECORD_BYTES;

  function open(kind: Kind, key: string, create: boolean) {
    return openProjectWritePaths(root, [".pi", "opsx", kind], [key], create);
  }

  function readData(writer: ChangeWritePaths, kind: Kind, key: string) {
    const text = writer.readText(key, budget(kind));
    if (text === undefined) return;
    const row = requireObject(JSON.parse(text));
    if (row.version !== 1 || row.kind !== kind || row.projectRoot !== root)
      throw new Error("Unsupported or foreign OpenSpec project record.");
    return requireObject(row.data);
  }

  function read<T>(kind: Kind, key: string, decode: (data: unknown) => T) {
    let writer: ChangeWritePaths;
    try {
      writer = open(kind, key, false);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      const data = readData(writer, kind, key);
      return data === undefined ? undefined : decode(data);
    } finally {
      writer.close();
    }
  }

  function write(
    kind: Kind,
    key: string,
    data: ProjectReviewDecision | ProjectGoalBinding | ProjectGapAdvisory,
  ) {
    const writer = open(kind, key, true);
    try {
      if (kind === "bindings") {
        const existing = readData(writer, kind, key);
        if (existing !== undefined) {
          if (isDeepStrictEqual(decodeBinding(existing), data)) return;
          throw new Error(
            "This Goal-X target already has an OpenSpec binding.",
          );
        }
      }
      const text = `${JSON.stringify({ version: 1, projectRoot: root, kind, data })}\n`;
      writer.replaceAtomic(key, text, budget(kind), kind === "bindings");
    } finally {
      writer.close();
    }
  }

  function replaceBinding(
    input: ProjectGoalBinding,
    replacement: ProjectGoalBinding,
    finalPublication = false,
  ) {
    const expected = decodeBinding(input);
    const next = decodeBinding(replacement);
    if (
      next.goalId !== expected.goalId ||
      next.changeId !== expected.changeId ||
      next.mode !== expected.mode
    )
      throw new Error(
        "Replanning cannot change the implementation identity or mode.",
      );
    const key = bindingKey(expected.changeId, expected.goalId);
    const writer = open("bindings", key, false);
    let published = false;
    try {
      const current = decodeBinding(readData(writer, "bindings", key));
      if (!isDeepStrictEqual(current, expected))
        throw new Error("The implementation binding has already changed.");
      const text = `${JSON.stringify({ version: 1, projectRoot: root, kind: "bindings", data: next })}\n`;
      if (finalPublication) {
        writer.publishFinalReplacement(key, text, MAX_RECORD_BYTES);
        published = true;
      } else {
        writer.replaceAtomic(key, text, MAX_RECORD_BYTES);
      }
      return next;
    } finally {
      try {
        writer.close();
      } catch (error) {
        // The final rename committed. Closing read-only directory pins cannot undo it.
        if (!published) throw error;
      }
    }
  }

  function checkBindings<T>(readBinding: () => T): T {
    try {
      return readBinding();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Cannot read OpenSpec bindings at ${join(root, ".pi", "opsx", "bindings")}: ${reason}. Fix the project storage and retry.`,
        { cause: error },
      );
    }
  }

  function hasBindings() {
    // Pin the standard record directory before inspecting its contents.
    let directory: ChangeWritePaths;
    try {
      directory = open("bindings", ".read-probe", false);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    try {
      const entries = opendirSync(directory.directory);
      try {
        directory.assertCurrent();
        return entries.readSync() !== null;
      } finally {
        entries.closeSync();
      }
    } finally {
      directory.close();
    }
  }

  function readBindingFile(key: string) {
    const record = read("bindings", key, decodeBinding);
    if (record && bindingKey(record.changeId, record.goalId) !== key)
      throw new Error(
        "OpenSpec binding does not match the requested goal or change.",
      );
    return record;
  }

  function rawBinding(goalId: string, changeId?: string) {
    if (changeId !== undefined)
      return readBindingFile(bindingKey(changeId, goalId));
    const suffix = goalKey(goalId);
    const keys = matchingBindingKeys(
      (key) => key === suffix || key.endsWith(`--${suffix}`),
    );
    if (keys.includes(suffix))
      throw new Error(
        "The requested goal uses an unsupported legacy OpenSpec binding filename.",
      );
    if (keys.length > 1)
      throw new Error("Several OpenSpec bindings match the requested goal.");
    const key = keys[0];
    if (key === undefined) return;
    const record = readBindingFile(key);
    if (record?.goalId !== goalId)
      throw new Error("OpenSpec binding does not match the requested goal.");
    return record;
  }

  function matchesSource(
    source: ProjectGoalBinding | undefined,
    next: ProjectGoalBinding,
  ) {
    return (
      !!source?.replan &&
      !!next.successor &&
      source.goalId === next.successor.sourceId &&
      source.replan.id === next.successor.handoffId &&
      source.replan.successorId === next.goalId &&
      source.changeId === next.changeId &&
      source.mode === next.mode
    );
  }

  function effectiveBinding(record: ProjectGoalBinding) {
    if (!record.successor?.ready) return record;
    const source = rawBinding(record.successor.sourceId, record.changeId);
    if (matchesSource(source, record) && source?.replan?.confirmed)
      return record;
    return { ...record, successor: { ...record.successor, ready: false } };
  }

  function matchingBindingKeys(matches: (key: string) => boolean): string[] {
    let directory: ChangeWritePaths;
    try {
      directory = open("bindings", ".read-probe", false);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    try {
      const entries = opendirSync(directory.directory);
      const keys: string[] = [];
      try {
        for (let file = entries.readSync(); file; file = entries.readSync()) {
          if (!matches(file.name)) continue;
          if (keys.length >= 4096)
            throw new Error("Too many OpenSpec bindings to verify lookup.");
          keys.push(file.name);
        }
      } finally {
        entries.closeSync();
      }
      directory.assertCurrent();
      return keys;
    } finally {
      directory.close();
    }
  }

  function bindingsForChange(changeId: string): ProjectGoalBinding[] {
    const prefix = `${validateChangeId(changeId)}--`;
    // Route by filename before opening a record: malformed content cannot tell
    // us which change owns it. The payload must still agree with both keys.
    return matchingBindingKeys(
      (key) =>
        key.startsWith(prefix) &&
        /^[a-f0-9]{64}\.json$/.test(key.slice(prefix.length)),
    ).map((key) => {
      const record = readBindingFile(key);
      if (!record)
        throw new Error("OpenSpec binding identity changed during lookup.");
      return effectiveBinding(record);
    });
  }

  return {
    hasBindings: () => checkBindings(hasBindings),
    readAdvisory(changeId: string) {
      const value = read(
        "advisories",
        `${validateChangeId(changeId)}.json`,
        decodeAdvisory,
      );
      if (value && value.changeId !== changeId)
        throw new Error(
          "OpenSpec advisory does not match the requested change.",
        );
      return value;
    },
    writeAdvisory(input: ProjectGapAdvisory) {
      const value = decodeAdvisory(input);
      write("advisories", `${value.changeId}.json`, value);
    },
    readReview(changeId: string, revisionHash: string) {
      const record = read(
        "reviews",
        reviewKey(changeId, revisionHash),
        decodeReview,
      );
      if (
        record &&
        (record.changeId !== changeId || record.revisionHash !== revisionHash)
      )
        throw new Error(
          "OpenSpec review does not match its requested version.",
        );
      return record;
    },
    writeReview(input: ProjectReviewDecision) {
      const record = decodeReview(input);
      write("reviews", reviewKey(record.changeId, record.revisionHash), record);
    },
    readBinding(goalId: string) {
      return checkBindings(() => {
        const record = rawBinding(goalId);
        return record && effectiveBinding(record);
      });
    },
    beginReplan(input: ProjectGoalBinding, sessionId: string) {
      if (input.replan)
        throw new Error("The implementation binding has already changed.");
      return replaceBinding(input, {
        ...input,
        replan: { id: randomUUID(), sessionId },
      });
    },
    bindingsForChange(changeId: string) {
      return checkBindings(() => bindingsForChange(changeId));
    },
    findPendingReplan(changeId: string) {
      return checkBindings(() => {
        const rows = bindingsForChange(changeId);
        const byGoal = new Map(
          rows.map((binding) => [binding.goalId, binding]),
        );
        const unresolved = rows.filter((binding) => {
          if (!binding.replan) return false;
          const next =
            binding.replan.successorId &&
            byGoal.get(binding.replan.successorId);
          return !(
            next &&
            next.successor?.ready &&
            next.successor.sourceId === binding.goalId &&
            next.successor.handoffId === binding.replan.id
          );
        });
        if (unresolved.length > 1)
          throw new Error(
            "Several goals have unfinished replanning for this change.",
          );
        return unresolved[0];
      });
    },
    bindSuccessor(
      source: ProjectGoalBinding,
      goalId: string,
      revisionHash: string,
    ) {
      if (
        !source.replan ||
        goalId === source.goalId ||
        revisionHash === source.revisionHash ||
        !isDeepStrictEqual(this.readBinding(source.goalId), source) ||
        (source.replan.successorId && source.replan.successorId !== goalId)
      )
        throw new Error(
          "The paused OpenSpec source cannot authorize this successor.",
        );
      const next: ProjectGoalBinding = {
        goalId,
        changeId: source.changeId,
        mode: source.mode,
        revisionHash,
        successor: {
          sourceId: source.goalId,
          handoffId: source.replan.id,
          ready: false,
        },
      };
      const existing = this.readBinding(goalId);
      if (existing && !isDeepStrictEqual(next, existing))
        throw new Error("This Goal-X target already has an OpenSpec binding.");
      if (!existing) this.bindGoal(next);
      const original = source.replan.successorId
        ? source
        : replaceBinding(source, {
            ...source,
            replan: { ...source.replan, successorId: goalId },
          });
      return { original, next };
    },
    confirmSuccessor(input: ProjectGoalBinding) {
      if (!input.successor || input.successor.ready)
        throw new Error("No held OpenSpec successor was confirmed.");
      const owner = rawBinding(input.successor.sourceId, input.changeId);
      if (
        !owner?.replan ||
        owner.replan.confirmed ||
        !matchesSource(owner, input)
      )
        throw new Error("The original OpenSpec handoff binding changed.");
      const ready = {
        ...input,
        successor: { ...input.successor, ready: true },
      };
      const current = rawBinding(input.goalId, input.changeId);
      if (
        !current ||
        (!isDeepStrictEqual(current, input) &&
          !isDeepStrictEqual(current, ready))
      )
        throw new Error("The prepared OpenSpec successor binding changed.");
      // A visible rename is not evidence that it was synchronized. Acknowledge
      // on the existing source binding only after the successor write returns.
      replaceBinding(current, ready);
      replaceBinding(
        owner,
        { ...owner, replan: { ...owner.replan, confirmed: "published" } },
        true,
      );
      return ready;
    },
    bindGoal(input: ProjectGoalBinding) {
      const record = decodeBinding(input);
      const existing = rawBinding(record.goalId);
      if (existing && !isDeepStrictEqual(existing, record))
        throw new Error("This Goal-X target already has an OpenSpec binding.");
      write("bindings", bindingKey(record.changeId, record.goalId), record);
    },
  };
}
