import { comparableSize } from "./remote-companion-check.ts";
import {
  RcloneError,
  type RcloneClient,
  type RcloneLsjsonEntry,
  type RcloneLsjsonOptions,
} from "../rclone/client.ts";
import { isSessionName } from "../lite-session-info.ts";
import type { RcloneArchiveLocation } from "./config.ts";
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
  /** Restrict summary reads, never the payload listing used to validate each manifest. */
  includeSession?: (filename: string) => boolean;
  onBatch?: (
    entries: readonly RemoteCatalogEntry[],
    progress: RemoteCatalogProgress,
  ) => Promise<unknown> | unknown;
}

export interface RemoteSlugListOptions {
  signal?: AbortSignal;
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
    if (isNotFound(error)) return [];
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
  return [...slugs].sort();
}

function isSafeRemoteSlug(value: string): boolean {
  return (
    value !== "." &&
    value !== ".." &&
    !value.includes("\\") &&
    !/\p{Cc}/u.test(value)
  );
}

async function inspectRemoteSession(
  client: RcloneClient,
  layout: RemoteSessionLayout,
  jsonlEntry: RcloneLsjsonEntry,
  summaryEntry: RcloneLsjsonEntry | undefined,
  files: ReadonlyMap<string, RcloneLsjsonEntry> | undefined,
  evidence: CompanionEvidence | undefined,
  signal: AbortSignal | undefined,
): Promise<RemoteCatalogEntry> {
  if (!summaryEntry)
    return abnormalEntry(
      layout,
      `Missing remote summary metadata: ${layout.summaryRelative}`,
      jsonlEntry,
    );
  let text: string;
  try {
    text = await client.cat(layout.summaryPath, runOptions(signal));
  } catch (error) {
    signal?.throwIfAborted();
    if (isNotFound(error))
      return abnormalEntry(
        layout,
        `Missing remote summary metadata: ${layout.summaryRelative}`,
        jsonlEntry,
        summaryEntry,
      );
    throw error;
  }
  signal?.throwIfAborted();
  let summary: RemoteSummary;
  try {
    summary = parseRemoteSummary(text, layout);
  } catch (error) {
    return abnormalEntry(
      layout,
      `Invalid remote summary for ${layout.filename}: ${errorMessage(error)}`,
      jsonlEntry,
      summaryEntry,
    );
  }
  const bodyAttributes = remoteAttributes(jsonlEntry);
  if (
    bodyAttributes.size !== undefined &&
    summary.jsonl.size !== bodyAttributes.size
  )
    return abnormalEntry(
      layout,
      `Remote body size ${bodyAttributes.size} does not match summary size ${summary.jsonl.size}: ${layout.jsonlPath}`,
      jsonlEntry,
      summaryEntry,
    );
  if (files) {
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
  }
  return {
    layout,
    summary,
    jsonl: bodyAttributes,
    summaryFile: remoteAttributes(summaryEntry),
  };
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
  const directory = `${remoteArchiveTarget(location)}/${slug}`;
  const lsjsonOptions: RcloneLsjsonOptions = {
    ...(options.onBrowseCount ? {} : { recursive: true }),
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
      batch.map((candidate) =>
        inspectRemoteSession(
          client,
          candidate.layout,
          candidate.jsonlEntry,
          candidate.summaryEntry,
          options.onBrowseCount ? undefined : files,
          options.evidence,
          options.signal,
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
