import type { hasSessionHeader } from "./lite-session-info.ts";
import { withLiveDiscovery } from "./storage/config.ts";
import { createArchiveBackend } from "./storage/factory.ts";
import {
  parseRelativeParentKey,
  resolveRelativeParent,
} from "./relative-parent.ts";
import { archiveCandidate } from "./archive-relations.ts";
import type { Scope } from "../types.ts";
import {
  archiveHandle,
  usableArchiveEntry,
  type ArchivedSession,
  type SessionArchiveBackend,
} from "./storage/backend.ts";
import {
  FileCatalog,
  type CatalogOptions,
  type CatalogRecord,
} from "./storage/file-catalog.ts";
export {
  assertDistinctSessionRoots,
  verifiedDirectoryEntries,
  DirectoryCapabilityError,
  SessionRootsOverlapError,
  type CatalogOptions,
  type CatalogProgress,
  type CatalogRecord,
} from "./storage/file-catalog.ts";

/** The SDK info field is a display handle here, never an installation path. */
export function projectArchive(
  entry: ArchivedSession,
  backend: SessionArchiveBackend,
): CatalogRecord {
  const { metadata: m, ref } = entry;
  const titleText = m?.firstMessage ?? entry.error ?? "";
  const modified = m?.modified ?? new Date(0);
  return {
    archiveBackend: backend,
    resolvedParentPath: null,
    archiveRef: ref,
    archived: true,
    archiveDate: m?.archivedAt ?? modified,
    actionable: usableArchiveEntry(entry),
    archiveError: entry.error,
    rawId: m?.id,
    titleText,
    info: {
      path: archiveHandle(ref),
      id: String(m?.id ?? ref.key),
      cwd: m?.cwd ?? "",
      name: m?.name ?? entry.error,
      created: m?.created ?? modified,
      modified,
      messageCount: m?.messageCount ?? 0,
      firstMessage: titleText || "(no messages)",
      allMessagesText: titleText,
      ...(m && Object.hasOwn(m, "parentSession")
        ? { parentSessionPath: m.parentSession as string }
        : {}),
    },
  };
}

/** Deduplication affects visible rows only; it never selects a storage object. */
function visible(
  live: CatalogRecord[],
  entries: ArchivedSession[],
  backend: SessionArchiveBackend,
  hidden: ReadonlySet<ArchivedSession["ref"]>,
  evidence: readonly ArchivedSession[] = [],
  headerCache = new Map<string, ReturnType<typeof hasSessionHeader>>(),
) {
  const archive = entries.map((entry) => projectArchive(entry, backend));
  const all = [...live, ...archive];
  const firstIds = new Map(
    entries.map((e) => [e.ref, e.metadata?.firstEntryId]),
  );
  const candidates = [
    ...live.map((row) => ({
      path: row.info.path,
      key: parseRelativeParentKey(row.info.path)?.key,
      id: row.rawId,
      idKnown: true,
      kind: "session" as const,
      remote: false,
      preference: -1,
    })),
    ...[...entries, ...evidence]
      .filter((e) => e.metadata)
      .flatMap(archiveCandidate),
  ];
  const origins = new Map(candidates.map((c) => [c.path, c.key]));
  const byPath = new Map(all.map((row) => [row.info.path, row]));
  const byId = new Map<unknown, CatalogRecord>();
  const modified = (row: CatalogRecord) =>
    Number.isNaN(+row.info.modified) ? -Infinity : +row.info.modified;
  const sorted = (a: CatalogRecord, b: CatalogRecord) =>
    modified(b) - modified(a) || 0;
  const lexical = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const priority = (a: CatalogRecord, b: CatalogRecord) => {
    const left = origins.get(a.info.path) ?? "",
      right = origins.get(b.info.path) ?? "";
    return (
      lexical(left.split("/")[0]!, right.split("/")[0]!) ||
      sorted(a, b) ||
      lexical(left, right)
    );
  };
  const result = [...live, ...archive.sort(priority)].filter((row) => {
    if (row.archiveRef && hidden.has(row.archiveRef)) return false;
    if (!row.rawId) return true;
    if (byId.has(row.rawId)) return false;
    byId.set(row.rawId, row);
    return true;
  });
  return result
    .map((row) => {
      const parent = row.info.parentSessionPath;
      if (!parent || row.directParent) return row;
      const match = resolveRelativeParent(parent, {
        candidates,
        excludePaths: [row.info.path],
        includeLocalRoots: "live",
        headerCache,
      });
      const resolved =
        match.status === "matched" && match.path
          ? byPath.get(match.path)
          : undefined;
      const chosen = resolved?.rawId ? byId.get(resolved.rawId) : resolved;
      if (
        resolved &&
        chosen &&
        chosen !== resolved &&
        (!origins.get(resolved.info.path) ||
          origins.get(chosen.info.path) !== origins.get(resolved.info.path))
      )
        return { ...row, resolvedParentPath: null, relation: undefined };
      if (!chosen || chosen === row)
        return match.status === "ambiguous"
          ? { ...row, resolvedParentPath: null, relation: undefined }
          : row;
      const first = row.archiveRef
        ? firstIds.get(row.archiveRef)
        : row.firstEntryId;
      const parentFirst = resolved?.archiveRef
        ? firstIds.get(resolved.archiveRef)
        : resolved?.firstEntryId;
      return {
        ...row,
        resolvedParentPath: chosen.info.path,
        relation:
          first && first === parentFirst
            ? ("fork" as const)
            : ("subagent" as const),
      };
    })
    .sort(sorted);
}

export class SessionCatalog extends FileCatalog {
  private readonly backend?: SessionArchiveBackend;
  private generation = 0;
  constructor(
    options: ConstructorParameters<typeof FileCatalog>[0] & {
      backend?: SessionArchiveBackend;
    } = {},
  ) {
    super(options);
    this.backend = options.backend;
  }
  invalidateArchive() {
    this.generation++;
  }
  override forgetAll() {
    this.generation++;
    super.forgetAll();
  }
  override forgetRemote() {
    this.generation++;
    super.forgetRemote();
  }
  async load(
    scope: Scope,
    cwd: string,
    options: CatalogOptions = {},
  ): Promise<CatalogRecord[]> {
    let backend = this.backend;
    const sources = options.sources ?? ["live", "archive"];
    if (!backend) {
      if (!sources.includes("archive"))
        return this.loadFiles(scope, cwd, options);
      try {
        backend = createArchiveBackend(undefined, options.remoteClient);
      } catch {
        return this.loadFiles(scope, cwd, options);
      }
    }
    if (backend.loadCatalog)
      return backend.loadCatalog(this, scope, cwd, options);
    const generation = ++this.generation;
    const current = () => generation === this.generation;
    const { onProgress, onWarning } = options;
    options = {
      ...options,
      onProgress:
        onProgress &&
        ((rows, progress) =>
          current() ? onProgress(rows, progress) : undefined),
      onWarning:
        onWarning &&
        ((message) => {
          if (current()) onWarning(message);
        }),
    };
    try {
      const attach = (rows: CatalogRecord[]) =>
        rows.map((row) => ({ ...row, archiveTarget: backend }));
      const headerCache = new Map<
        string,
        ReturnType<typeof hasSessionHeader>
      >();
      const liveView = (items: CatalogRecord[]) =>
        visible(items, [], backend, new Set(), [], headerCache);
      const live = sources.includes("live")
        ? attach(
            await withLiveDiscovery(true, () =>
              this.loadFiles(
                scope,
                cwd,
                {
                  ...options,
                  sources: ["live"],
                  onProgress: (rows, progress) =>
                    options.onProgress?.(liveView(attach(rows)), progress),
                },
                undefined,
                true,
              ),
            ),
          )
        : [];
      if (!current()) return [];
      if (!sources.includes("archive")) return liveView(live);
      // Query by the original parent reference, not the display cwd. Two cwds can
      // encode to the same slug; unseen replicas count only as relation evidence.
      const evidence: ArchivedSession[] = [];
      const queried = new Set<string>();
      const observeParents = async (hints: unknown[]) => {
        const fresh = [
          ...new Set(
            hints.filter(
              (hint): hint is string =>
                typeof hint === "string" && !!hint && !queried.has(hint),
            ),
          ),
        ];
        if (!fresh.length) return;
        const parents = await backend.findParentCandidates(fresh, {
          exact: true,
          signal: options.signal,
        });
        for (const hint of fresh) queried.add(hint);
        evidence.push(...parents);
      };
      const rows: ArchivedSession[] = [];
      const hidden = new Set<ArchivedSession["ref"]>();
      try {
        if (scope === "current" && live.length) {
          await observeParents(
            live
              .filter((row) => !row.directParent)
              .map((row) => row.info.parentSessionPath),
          );
          if (!current()) return [];
        }
        for await (const entry of backend.listSessions({
          cwd: scope === "current" ? cwd : undefined,
          signal: options.signal,
        })) {
          if (!current()) return [];
          options.signal?.throwIfAborted();
          if (
            options.archiveFilter === "archived" &&
            entry.metadata &&
            backend.hasLiveTwin?.(entry.metadata)
          )
            hidden.add(entry.ref);
          if (
            entry.metadata?.parentSession &&
            (scope === "current" || options.onProgress)
          ) {
            await observeParents([entry.metadata.parentSession]);
            if (!current()) return [];
            options.signal?.throwIfAborted();
          }
          rows.push(entry);
          await options.onProgress?.(
            visible(live, rows, backend, hidden, evidence, headerCache),
            {
              phase: "archive",
              loaded: rows.length,
              total: rows.length,
            },
          );
          if (!current()) return [];
        }
      } catch (error) {
        if (!current()) return [];
        options.signal?.throwIfAborted();
        if (!sources.includes("live")) throw error;
        options.onWarning?.(
          `Failed to load archive sessions: ${String(error)}`,
        );
      }
      if (current()) options.signal?.throwIfAborted();
      return current()
        ? visible(live, rows, backend, hidden, evidence, headerCache)
        : [];
    } catch (error) {
      if (!current()) return [];
      throw error;
    }
  }
}
