import { hasSessionHeader, type RawId } from "./lite-session-info.ts";
import { noteRead } from "./io-probe.ts";
import {
  parseRelativeParentKey,
  resolveRelativeParent,
} from "./relative-parent.ts";
import {
  archiveHandle,
  archiveCacheKey,
  assertArchiveEntry,
  usableArchiveEntry,
  type ArchivedSession,
  type ArchivedSessionRef,
  type ArchiveReader,
} from "./storage/backend.ts";

/** Relation evidence is an original live coordinate, independent of the archive record key. */
interface Relation {
  identity: string;
  origin: string;
  sourceAlias?: string;
  parentSession?: string | null;
  id: RawId;
}

function descriptor(row: Relation, preference: number) {
  return {
    path: row.identity,
    remote: true,
    key: parseRelativeParentKey(row.origin)?.key,
    id: row.id,
    idKnown: true,
    kind: "session" as const,
    preference,
  };
}

function descriptorsFor(row: Relation, index: number) {
  const primary = descriptor(row, index);
  if (!row.sourceAlias) return [primary];
  const alias = parseRelativeParentKey(row.sourceAlias);
  if (
    !alias ||
    alias.key !== row.sourceAlias ||
    alias.filename !== parseRelativeParentKey(row.origin)?.filename
  )
    return [primary];
  return [{ ...primary, key: alias.key }, primary];
}

function relation(entry: ArchivedSession): Relation {
  if (!entry.metadata)
    throw new Error(entry.error ?? "Missing archive metadata");
  return {
    identity: archiveHandle(entry.ref),
    origin: entry.metadata.origin,
    sourceAlias: entry.metadata.sourceAlias,
    parentSession: entry.metadata.parentSession,
    id: entry.metadata.id,
  };
}

export async function resolveArchiveParent(
  backend: ArchiveReader,
  parentSession?: string | null,
) {
  if (!parentSession) return { status: "none" as const };
  const entries = await backend.findParentCandidates([parentSession]);
  for (const entry of entries) assertArchiveEntry(entry);
  return resolveRelativeParent(parentSession, {
    candidates: entries.map(relation).flatMap(descriptorsFor),
    includeLocalRoots: false,
  });
}

/** Use all candidates before visible-row deduplication. Prune a protected branch, not just its root. */
export function collectArchiveSubtree<T>(
  candidates: readonly T[],
  selected: T,
  describe: (entry: T) => Relation,
  prune?: (entry: T) => boolean,
): T[] {
  const relations = candidates.map(describe);
  const descriptors = relations.flatMap(descriptorsFor);
  const headerCache = new Map<string, ReturnType<typeof hasSessionHeader>>();
  const children = new Map<string, T[]>();
  for (const [i, child] of candidates.entries()) {
    const { identity, parentSession } = relations[i]!;
    if (child === selected || !parentSession) continue;
    noteRead({ kind: "parentResolution", path: identity });
    const resolution = resolveRelativeParent(parentSession, {
      candidates: descriptors,
      includeLocalRoots: "live",
      excludePaths: [identity],
      headerCache,
    });
    if (resolution.status !== "matched") continue;
    for (const path of resolution.candidates ?? []) {
      const list = children.get(path) ?? [];
      list.push(child);
      children.set(path, list);
    }
  }
  const result = [selected];
  const included = new Set([selected]);
  for (const parent of result) {
    for (const child of children.get(describe(parent).identity) ?? []) {
      if (included.has(child)) continue;
      included.add(child);
      if (!prune?.(child)) result.push(child);
    }
  }
  return result;
}

export async function selectedArchiveTree(
  backend: ArchiveReader,
  selected: ArchivedSessionRef,
  prune?: (entry: ArchivedSession) => boolean,
) {
  assertArchiveEntry(await backend.getSession(selected), selected);
  const candidates: ArchivedSession[] = [];
  for await (const row of backend.listSessions({ readOnly: true }))
    if (row.metadata) candidates.push(row);
  const root = candidates.find(
    (row) => archiveCacheKey(row.ref) === archiveCacheKey(selected),
  );
  if (!root) throw new Error("Archive identity changed");
  // Pass the original header references to the selected library, not archive keys.
  const hints = [
    ...new Set(
      candidates.flatMap((row) =>
        row.metadata?.parentSession ? [row.metadata.parentSession] : [],
      ),
    ),
  ];
  if (hints.length) {
    const known = new Set(candidates.map((row) => archiveCacheKey(row.ref)));
    for (const parent of await backend.findParentCandidates(hints, {
      exact: true,
    })) {
      if (!usableArchiveEntry(parent))
        throw new Error(parent.error ?? "Unverified parent candidate");
      if (!known.has(archiveCacheKey(parent.ref)))
        throw new Error("Archive group changed");
    }
  }
  const members = collectArchiveSubtree(candidates, root, relation, prune);
  const blocked = members.find((row) => !usableArchiveEntry(row));
  if (blocked) throw new Error(blocked.error ?? "Invalid archive group member");
  return members;
}

export function archiveCandidate(entry: ArchivedSession, index: number) {
  return descriptorsFor(relation(entry), index);
}
