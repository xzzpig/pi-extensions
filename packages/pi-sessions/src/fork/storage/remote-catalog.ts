import { checkCompanions, comparableSize } from "./remote-companion-check.ts";
import {
  RcloneError,
  type RcloneClient,
  type RcloneLsjsonEntry,
  type RcloneLsjsonOptions,
} from "../rclone/client.ts";
import { isSessionName } from "../lite-session-info.ts";
import type { RcloneArchiveLocation } from "./config.ts";
import type { BrowseSummaryCache } from "./browse-summary-cache.ts";
import {
  parseRemoteSummary,
  remoteAttributes,
  type RemoteObservedAttributes,
  remoteSessionLayout,
  type RemoteSessionLayout,
  type RemoteSummary,
} from "./remote.ts";

export const REMOTE_SUMMARY_BATCH_SIZE = 10;

export interface RemoteCatalogEntry {
  layout: RemoteSessionLayout;
  summary?: RemoteSummary;
  error?: string;
  jsonl: RemoteObservedAttributes;
  summaryFile?: RemoteObservedAttributes;
  /** Summary was reused from the interactive browse cache, not freshly read. */
  reusedSummary?: true;
}

// Keep identity for interactive preflight without exposing a usable summary on abnormal rows.
export class CompanionEvidence {
  readonly issues = new Map<RemoteCatalogEntry, RemoteSummary>();
  readonly incompleteSizes = new Set<RemoteSummary>();
}

export interface RemoteCatalogProgress {
  loaded: number;
  total: number;
}

export interface RemoteCatalogListOptions {
  signal?: AbortSignal;
  batchSize?: number;
  evidence?: CompanionEvidence | undefined;
  /** Picker only: defer companion reads and publish the count before cat. */
  onBrowseCount?: (total: number) => unknown;
  /** Scoped parent checks stat declared companions instead of walking unrelated trees. */
  includeSession?: (filename: string) => boolean;
  /** Interactive browse only; strict and non-interactive callers omit it. */
  browseSummaryCache?: BrowseSummaryCache | undefined;
  onBatch?: (
    entries: readonly RemoteCatalogEntry[],
    progress: RemoteCatalogProgress,
  ) => Promise<unknown> | unknown;
}

export interface RemoteSlugListOptions {
  signal?: AbortSignal;
  /** Interactive browse only; invalidate cached summaries for vanished slugs. */
  browseSummaryCache?: BrowseSummaryCache | undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runOptions(signal: AbortSignal | undefined): {
  signal?: AbortSignal;
} {
  return signal === undefined ? {} : { signal };
}

function isNotFound(error: unknown): boolean {
  return error instanceof RcloneError && error.kind === "not-found";
}

export function remoteArchiveTarget(
  location: RcloneArchiveLocation,
): string {
  return location.target.replace(/\/+$/, "");
}

function normalizeListingPath(entry: RcloneLsjsonEntry): string | undefined {
  const raw = entry.Path ?? entry.Name;
  if (typeof raw !== "string" || raw === "") return undefined;
  const path = raw.replace(/\\/g, "/");
  return path.startsWith("./") ? path.slice(2) : path;
}

function abnormalEntry(
  layout: RemoteSessionLayout,
  reason: string,
  jsonlEntry: RcloneLsjsonEntry,
  summaryEntry?: RcloneLsjsonEntry,
): RemoteCatalogEntry {
  return {
    layout,
    error: reason,
    jsonl: remoteAttributes(jsonlEntry),
    ...(summaryEntry === undefined
      ? {}
      : { summaryFile: remoteAttributes(summaryEntry) }),
  };
}

/** List top-level directory names under the configured rclone archive target. */
export async function listRemoteSlugs(
  client: RcloneClient,
  location: RcloneArchiveLocation,
  options: RemoteSlugListOptions = {},
): Promise<string[]> {
  const target = remoteArchiveTarget(location);
  options.browseSummaryCache?.pruneExpired();
  const lsjsonOptions: RcloneLsjsonOptions = {
    dirsOnly: true,
    noMimeType: true,
    ...runOptions(options.signal),
  };
  let entries: RcloneLsjsonEntry[];
  try {
    entries = await client.lsjson(target, lsjsonOptions);
  } catch (error) {
    options.signal?.throwIfAborted();
    if (isNotFound(error)) {
      options.browseSummaryCache?.invalidateMissingDirectories(
        location,
        new Set(),
      );
      return [];
    }
    throw error;
  }
  options.signal?.throwIfAborted();
  const slugs = new Set<string>();
  for (const entry of entries) {
    if (entry.IsDir !== true) continue;
    const name = entry.Name ?? entry.Path;
    if (
      typeof name !== "string" ||
      name === "" ||
      name.includes("/") ||
      !isSafeRemoteSlug(name)
    )
      continue;
    slugs.add(name);
  }
  const result = [...slugs].sort();
  options.browseSummaryCache?.invalidateMissingDirectories(
    location,
    new Set(result),
  );
  return result;
}

function isSafeRemoteSlug(value: string): boolean {
  return (
    value !== "." &&
    value !== ".." &&
    !value.includes("\\") &&
    !/\p{Cc}/u.test(value)
  );
}

function listedCompanionFailure(
  layout: RemoteSessionLayout,
  jsonlEntry: RcloneLsjsonEntry,
  summary: RemoteSummary,
  summaryEntry: RcloneLsjsonEntry,
  files: ReadonlyMap<string, RcloneLsjsonEntry>,
  evidence: CompanionEvidence | undefined,
): RemoteCatalogEntry | undefined {
  for (const companion of summary.companions) {
    const listed = files.get(companion.path);
    const size = listed && remoteAttributes(listed).size;
    if (listed && (size === undefined || (evidence && !comparableSize(size)))) {
      evidence?.incompleteSizes.add(summary);
      continue;
    }
    if (size === companion.size) continue;
    const reason = !listed
      ? `Missing remote payload: ${companion.path}`
      : `Remote payload size mismatch for ${companion.path}: expected ${companion.size}, found ${size}`;
    const abnormal = abnormalEntry(layout, reason, jsonlEntry, summaryEntry);
    evidence?.issues.set(abnormal, summary);
    return abnormal;
  }
  return undefined;
}

async function inspectRemoteSession(
  client: RcloneClient,
  layout: RemoteSessionLayout,
  jsonlEntry: RcloneLsjsonEntry,
  summaryEntry: RcloneLsjsonEntry | undefined,
  files: ReadonlyMap<string, RcloneLsjsonEntry> | undefined,
  evidence: CompanionEvidence | undefined,
  signal: AbortSignal | undefined,
  cache: BrowseSummaryCache | undefined,
): Promise<RemoteCatalogEntry> {
  if (!summaryEntry) {
    cache?.invalidateEntry(layout.location, layout);
    return abnormalEntry(
      layout,
      `Missing remote summary metadata: ${layout.summaryRelative}`,
      jsonlEntry,
    );
  }
  const bodyAttributes = remoteAttributes(jsonlEntry);
  const summaryFile = remoteAttributes(summaryEntry);
  const cached = cache?.lookup(layout.location, layout, summaryFile);
  if (cached) {
    const bodyConflict =
      bodyAttributes.size !== undefined &&
      cached.jsonl.size !== bodyAttributes.size;
    if (!bodyConflict) {
      const companionFailure =
        files &&
        listedCompanionFailure(
          layout,
          jsonlEntry,
          cached,
          summaryEntry,
          files,
          evidence,
        );
      if (companionFailure) {
        cache?.invalidateEntry(layout.location, layout);
        return companionFailure;
      }
      return {
        layout,
        summary: cached,
        jsonl: bodyAttributes,
        summaryFile,
        reusedSummary: true,
      };
    }
    // Current listing contradicts the cached summary; drop it and use the
    // existing fresh read/error path rather than reusing stale metadata.
    cache?.invalidateEntry(layout.location, layout);
  }
  const token = cache?.token(layout.location, layout);
  const invalidateRead = (): void => {
    if (token) cache?.invalidateToken(token);
    else cache?.invalidateEntry(layout.location, layout);
  };
  try {
    let text: string;
    try {
      text = await client.cat(layout.summaryPath, runOptions(signal));
    } catch (error) {
      signal?.throwIfAborted();
      if (isNotFound(error)) {
        invalidateRead();
        return abnormalEntry(
          layout,
          `Missing remote summary metadata: ${layout.summaryRelative}`,
          jsonlEntry,
          summaryEntry,
        );
      }
      throw error;
    }
    signal?.throwIfAborted();
    let summary: RemoteSummary;
    try {
      summary = parseRemoteSummary(text, layout);
    } catch (error) {
      invalidateRead();
      return abnormalEntry(
        layout,
        `Invalid remote summary for ${layout.filename}: ${errorMessage(error)}`,
        jsonlEntry,
        summaryEntry,
      );
    }
    if (
      bodyAttributes.size !== undefined &&
      summary.jsonl.size !== bodyAttributes.size
    ) {
      invalidateRead();
      return abnormalEntry(
        layout,
        `Remote body size ${bodyAttributes.size} does not match summary size ${summary.jsonl.size}: ${layout.jsonlPath}`,
        jsonlEntry,
        summaryEntry,
      );
    }
    if (files) {
      const companionFailure = listedCompanionFailure(
        layout,
        jsonlEntry,
        summary,
        summaryEntry,
        files,
        evidence,
      );
      if (companionFailure) {
        invalidateRead();
        return companionFailure;
      }
    }
    cache?.store(
      layout.location,
      layout,
      summary,
      summaryFile,
      token,
    );
    return {
      layout,
      summary,
      jsonl: bodyAttributes,
      summaryFile,
    };
  } finally {
    if (token) cache?.release(token);
  }
}

// Parent checks use fresh metadata and stat only declared companions.
async function inspectParent(
  client: RcloneClient,
  layout: RemoteSessionLayout,
  body: RcloneLsjsonEntry,
  metadata: RcloneLsjsonEntry | undefined,
  signal?: AbortSignal,
): Promise<RemoteCatalogEntry> {
  const entry = await inspectRemoteSession(
    client,
    layout,
    body,
    metadata,
    undefined,
    undefined,
    signal,
    undefined,
  );
  if (entry.summary)
    await checkCompanions(client, { layout, summary: entry.summary }, signal);
  return entry;
}

/** Batch parent checks must never list the project or probe another tree. */
export async function probeRemoteParents(
  client: RcloneClient,
  location: RcloneArchiveLocation,
  slug: string,
  filenames: Iterable<string>,
  signal?: AbortSignal,
): Promise<RemoteCatalogEntry[]> {
  const entries: RemoteCatalogEntry[] = [];
  for (const filename of filenames) {
    const layout = remoteSessionLayout(location, { slug, filename });
    const body = await client.stat(layout.jsonlPath, runOptions(signal));
    if (!body || body.IsDir) continue;
    const metadata = await client.stat(layout.summaryPath, runOptions(signal));
    const entry = await inspectParent(
      client,
      layout,
      body,
      metadata?.IsDir ? undefined : metadata,
      signal,
    );
    entries.push(entry);
    if (entry.error) break;
  }
  return entries;
}

/** List one cwd-slug directory and batch-fetch its session summaries. */
export async function listRemoteSessions(
  client: RcloneClient,
  location: RcloneArchiveLocation,
  slug: string,
  options: RemoteCatalogListOptions = {},
): Promise<RemoteCatalogEntry[]> {
  if (!isSafeRemoteSlug(slug) || slug.includes("/"))
    throw new Error(`Invalid remote session directory: ${slug}`);
  options.browseSummaryCache?.pruneExpired();
  const directory = `${remoteArchiveTarget(location)}/${slug}`;
  const scoped = options.includeSession !== undefined;
  const shallow = scoped || options.onBrowseCount !== undefined;
  const lsjsonOptions: RcloneLsjsonOptions = {
    ...(shallow ? {} : { recursive: true }),
    filesOnly: true,
    noMimeType: true,
    ...runOptions(options.signal),
  };
  let entries: RcloneLsjsonEntry[];
  try {
    entries = await client.lsjson(directory, lsjsonOptions);
  } catch (error) {
    options.signal?.throwIfAborted();
    if (isNotFound(error)) {
      options.browseSummaryCache?.invalidateMissingInListing(
        location,
        slug,
        new Set(),
      );
      await options.onBatch?.([], { loaded: 0, total: 0 });
      return [];
    }
    throw error;
  }
  options.signal?.throwIfAborted();
  const files = new Map<string, RcloneLsjsonEntry>();
  for (const entry of entries) {
    if (entry.IsDir === true) continue;
    const path = normalizeListingPath(entry);
    if (
      path === undefined ||
      path === "" ||
      path.startsWith("/") ||
      path
        .split("/")
        .some((part) => part === "" || part === "." || part === "..") ||
      /\p{Cc}/u.test(path)
    )
      continue;
    if (!files.has(path)) files.set(path, entry);
  }
  const topLevel = [...files.entries()]
    .filter(([path]) => !path.includes("/"))
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const candidates: Array<{
    layout: RemoteSessionLayout;
    jsonlEntry: RcloneLsjsonEntry;
    summaryEntry?: RcloneLsjsonEntry;
  }> = [];
  for (const [name, jsonlEntry] of topLevel) {
    if (!isSessionName(name) || options.includeSession?.(name) === false)
      continue;
    let layout: RemoteSessionLayout;
    try {
      layout = remoteSessionLayout(location, { slug, filename: name });
    } catch {
      continue;
    }
    const summaryEntry = files.get(layout.summaryRelative);
    candidates.push({
      layout,
      jsonlEntry,
      ...(summaryEntry === undefined ? {} : { summaryEntry }),
    });
  }
  if (options.browseSummaryCache) {
    const presentSummaryPaths = new Set<string>();
    for (const candidate of candidates)
      if (candidate.summaryEntry !== undefined)
        presentSummaryPaths.add(candidate.layout.summaryPath);
    options.browseSummaryCache.invalidateMissingInListing(
      location,
      slug,
      presentSummaryPaths,
    );
  }
  const total = candidates.length;
  if (total === 0) {
    await options.onBatch?.([], { loaded: 0, total: 0 });
    return [];
  }
  await options.onBrowseCount?.(total);
  const batchSize = Math.max(
    1,
    Math.floor(options.batchSize ?? REMOTE_SUMMARY_BATCH_SIZE),
  );
  const results: RemoteCatalogEntry[] = [];
  let loaded = 0;
  for (let offset = 0; offset < total; offset += batchSize) {
    options.signal?.throwIfAborted();
    const batch = candidates.slice(offset, offset + batchSize);
    const batchResults = await Promise.all(
      batch.map(({ layout, jsonlEntry, summaryEntry }) =>
        scoped
          ? inspectParent(client, layout, jsonlEntry, summaryEntry, options.signal)
          : inspectRemoteSession(
              client,
              layout,
              jsonlEntry,
              summaryEntry,
              shallow ? undefined : files,
              options.evidence,
              options.signal,
              options.browseSummaryCache,
            ),
      ),
    );
    options.signal?.throwIfAborted();
    results.push(...batchResults);
    loaded += batch.length;
    await options.onBatch?.(batchResults, { loaded, total });
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return results;
}
