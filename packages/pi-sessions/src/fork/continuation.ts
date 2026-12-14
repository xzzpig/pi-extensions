import { statSync, unlinkSync } from "node:fs";
import { archiveRoot, isArchived, sessionsRoot } from "../paths.ts";
import {
  appendSafeSessionFile,
  readSafeSessionFile,
  InvalidSessionUtf8Error,
} from "./safe-read.ts";
import {
  fileIdentity,
  matchesIdentity,
  regularSession,
  type FileIdentity,
} from "./file-identity.ts";
import type { MutationScope } from "./mutation-log.ts";

export interface ContinuationOps {
  append(file: string, text: string, identity: FileIdentity): void;
  unlink(file: string): void;
}
const defaultOps: ContinuationOps = {
  append: appendSafeSessionFile,
  unlink: unlinkSync,
};
let override: Partial<ContinuationOps> | undefined;
/** Narrow fault-injection seam for shutdown's direct primitive path. */
export function setContinuationOpsOverride(
  next: Partial<ContinuationOps>,
): () => void {
  const previous = override;
  override = next;
  return () => {
    override = previous;
  };
}

export type ContinuationResult =
  | "not-continuation"
  | "merged"
  | "merged-no-bytes"
  | "merged-partial";
interface Line {
  raw: string;
  id?: string;
  parentId?: string;
  type?: string;
}
function lines(text: string): Line[] | undefined {
  const result: Line[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (!value || typeof value !== "object") return undefined;
      const entry = value as {
        id?: unknown;
        parentId?: unknown;
        type?: unknown;
      };
      result.push({
        raw: line,
        id: typeof entry.id === "string" ? entry.id : undefined,
        parentId:
          typeof entry.parentId === "string" ? entry.parentId : undefined,
        type: typeof entry.type === "string" ? entry.type : undefined,
      });
    } catch {
      return undefined;
    }
  }
  return result;
}

/** An accepted continuation must never fall back to superseding the target. */
export function appendIfContinuationDetailed(
  fragment: string,
  archived: string,
  mutation?: MutationScope,
  ops: ContinuationOps = defaultOps,
  beforeAppend?: () => void,
  expectedTarget?: FileIdentity,
): ContinuationResult {
  ops = { ...ops, ...override };
  const sourceIdentity = fileIdentity(fragment);
  const targetIdentity = fileIdentity(archived);
  if (!sourceIdentity || !targetIdentity)
    throw new Error("Session identity unavailable");
  const eligible = () =>
    regularSession(
      fragment,
      isArchived(fragment) ? archiveRoot() : sessionsRoot(),
    ) &&
    regularSession(
      archived,
      isArchived(archived) ? archiveRoot() : sessionsRoot(),
    ) &&
    matchesIdentity(fragment, sourceIdentity) &&
    matchesIdentity(archived, expectedTarget ?? targetIdentity);
  if (!eligible()) {
    mutation?.refuse("invalid-destination");
    throw new Error("Unsafe continuation source or target");
  }
  let sourceText: string, targetText: string;
  try {
    sourceText = readSafeSessionFile(fragment, sourceIdentity);
    targetText = readSafeSessionFile(archived, targetIdentity);
  } catch (error) {
    if (!(error instanceof InvalidSessionUtf8Error)) throw error;
    mutation?.recordConflict(fragment);
    return "merged-no-bytes";
  }
  // The catalog skips blank and malformed lines before its first truthy entry.
  // A catalog-supported header is a complete session even if the SDK cannot
  // open its non-string ID; headerless tails require lossless validation.
  for (const line of sourceText.split("\n")) {
    if (!line.trim()) continue;
    let first: unknown;
    try {
      first = JSON.parse(line);
    } catch {
      continue;
    }
    if (!first) continue;
    if (
      typeof first === "object" &&
      (first as { type?: unknown }).type === "session"
    ) {
      const id = (first as { id?: unknown }).id;
      if (
        id === undefined ||
        id === null ||
        typeof id === "string" ||
        typeof id === "boolean" ||
        (typeof id === "number" && Number.isFinite(id))
      )
        return "not-continuation";
    }
    break;
  }
  if (sourceText.startsWith("\uFEFF")) {
    mutation?.recordConflict(fragment);
    return "merged-no-bytes";
  }
  const tail = lines(sourceText);
  if (tail && tail[0]?.type === "session") return "not-continuation";
  const base = lines(targetText);
  if (!tail || !base || base[0]?.type !== "session") {
    mutation?.recordConflict(fragment);
    return "merged-no-bytes";
  }
  if (!tail.length) return "not-continuation";
  const baseIds = new Map<string, string>();
  for (const item of base.slice(1)) {
    if (!item.id || baseIds.has(item.id)) {
      mutation?.recordConflict(fragment);
      return "merged-no-bytes";
    }
    baseIds.set(item.id, item.raw);
  }
  const tailIds = new Set<string>();
  for (const item of tail) {
    if (!item.id || tailIds.has(item.id)) {
      mutation?.recordConflict(fragment);
      return "merged-no-bytes";
    }
    tailIds.add(item.id);
  }
  // A conflicting shared entry is never a safe replacement, even when the
  // fragment has no parent link into the archived chain.
  for (const item of tail)
    if (item.id && baseIds.has(item.id) && baseIds.get(item.id) !== item.raw) {
      mutation?.recordConflict(fragment);
      return "merged-no-bytes";
    }
  const parents = tail
    .map((x) => x.parentId)
    .filter((x): x is string => x !== undefined);
  if (!parents.some((id) => baseIds.has(id))) return "not-continuation";
  if (!parents.every((id) => baseIds.has(id) || tailIds.has(id))) {
    mutation?.recordConflict(fragment);
    return "merged-no-bytes";
  }
  const newEntries = tail
    .filter((x) => x.id && !baseIds.has(x.id))
    .map((x) => x.raw);
  const appendText =
    (targetText.endsWith("\n") ? "" : "\n") +
    (newEntries.length ? `${newEntries.join("\n")}\n` : "");
  let appended = false;
  if (appendText) {
    beforeAppend?.();
    if (!eligible()) {
      mutation?.refuse("invalid-destination");
      throw new Error("Unsafe continuation source or target");
    }
    const before = statSync(archived);
    mutation?.noteWriteIntent(archived);
    try {
      ops.append(archived, appendText, targetIdentity);
      mutation?.recordTouched(archived);
      appended = true;
    } catch {
      let changed = false;
      let uncertain = false;
      try {
        const after = statSync(archived);
        changed =
          before.size !== after.size || before.mtimeMs !== after.mtimeMs;
      } catch {
        uncertain = true;
      }
      if (uncertain) {
        mutation?.markUncertain();
        return "merged-partial";
      }
      if (changed) {
        mutation?.recordTouched(archived);
        mutation?.markPartial();
        return "merged-partial";
      }
      mutation?.markPartial();
      return "merged-no-bytes";
    }
  }
  try {
    if (!eligible()) {
      mutation?.refuse("invalid-destination");
      throw new Error("Fragment or target identity changed");
    }
    ops.unlink(fragment);
    mutation?.recordTouched(fragment);
    return "merged";
  } catch {
    mutation?.markPartial();
    return appended ? "merged-partial" : "merged-no-bytes";
  }
}
