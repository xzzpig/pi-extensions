import {fileSnapshot} from "./file-snapshot.ts";
import type {ArchiveObservation} from "./backend.ts";
import { comparableSize } from "./remote-companion-check.ts";
import { RcloneError, type RcloneClient } from "../rclone/client.ts";
import type {RemoteSessionRef as RemoteRef} from "./file-snapshot.ts";
import type { MutationResult } from "../mutation-log.ts";
import type { RcloneArchiveLocation } from "./config.ts";
import {
  readObservedRemoteSummary,
  remotePathFor,
  RemoteSummaryError,
  sameRemoteSummary,
  type RemoteObservedAttributes,
  type RemoteSessionLayout,
  type RemoteSummary,
} from "./remote.ts";

export const BROWSE_SUMMARY_TTL_MS = 300_000;



interface BrowseSummaryEntry {
  target: string;
  directory: string;
  summaryPath: string;
  jsonlPath: string;
  companionPaths: string[];
  summary: RemoteSummary;
  size: number;
  modTime: string;
  fetchedAt: number;
}

export interface BrowseSummaryCacheOptions {
  now?: () => number;
  ttlMs?: number;
}

export interface BrowseSummaryToken {
  readonly key: string;
}

interface InFlightToken extends BrowseSummaryToken {
  readonly target: string;
  readonly directory: string;
  readonly summaryPath: string;
  readonly jsonlPath: string;
}

export class RemoteSummaryUseError extends Error {
  readonly definite: boolean;
  readonly layout: RemoteSessionLayout;
  readonly summary: RemoteSummary;

  constructor(
    layout: RemoteSessionLayout,
    summary: RemoteSummary,
    message: string,
    definite: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "RemoteSummaryUseError";
    this.layout = layout;
    this.summary = summary;
    this.definite = definite;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function canonicalTarget(location: RcloneArchiveLocation): string {
  return location.target.replace(/\/+$/, "");
}

function cacheKey(location: RcloneArchiveLocation, layout: RemoteSessionLayout): string {
  return `${canonicalTarget(location)}\0${layout.summaryPath}`;
}

function validBrowseAttributes(
  attributes: RemoteObservedAttributes | undefined,
): { size: number; modTime: string } | undefined {
  if (!attributes || !comparableSize(attributes.size)) return undefined;
  const { modTime } = attributes;
  if (
    typeof modTime !== "string" ||
    modTime === "" ||
    !Number.isFinite(Date.parse(modTime))
  )
    return undefined;
  return { size: attributes.size, modTime };
}

function isRemotePath(path: string): boolean {
  return /^[^/]+:/.test(path);
}

function normalizeRemotePath(path: string): string {
  return path.replace(/\/+$/, "");
}

function definiteSummaryReadError(error: unknown): boolean {
  if (error instanceof RemoteSummaryError) return true;
  if (error instanceof RcloneError) return error.kind === "not-found";
  const message = errorMessage(error);
  return (
    message.startsWith("Remote summary is missing:") ||
    message.startsWith("Remote summary is not a file:") ||
    message.startsWith("Remote summary attributes are unavailable:") ||
    message.includes("Remote summary changed while being read:") ||
    message.includes("Remote summary size changed while being read:")
  );
}

/**
 * Process-local cache of successfully browsed remote summaries.
 *
 * Only summaries that passed top-level checks are stored, keyed by canonical
 * target and full summary path. Entries expire without sliding renewal and are
 * never authorization for actual use.
 */
export class BrowseSummaryCache {
  private readonly entries = new Map<string, BrowseSummaryEntry>();
  private readonly inFlight = new Map<string, InFlightToken>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(options: BrowseSummaryCacheOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    const requested = options.ttlMs ?? BROWSE_SUMMARY_TTL_MS;
    this.ttlMs =
      Number.isFinite(requested) && requested > 0
        ? Math.min(requested, BROWSE_SUMMARY_TTL_MS)
        : requested === 0
          ? 0
          : BROWSE_SUMMARY_TTL_MS;
  }

  get size(): number {
    this.pruneAt(this.now());
    return this.entries.size;
  }

  private invalidateKey(key: string): void {
    this.entries.delete(key);
    this.inFlight.delete(key);
  }

  private pruneAt(now: number): void {
    for (const [key, entry] of [...this.entries]) {
      const age = now - entry.fetchedAt;
      if (!Number.isFinite(age) || age < 0 || age >= this.ttlMs)
        this.invalidateKey(key);
    }
  }

  /** Remove all expired entries in one batch pass (not per lookup). */
  pruneExpired(): void {
    this.pruneAt(this.now());
  }

  /** Register the latest in-flight read for this key before an async cat. */
  token(
    location: RcloneArchiveLocation,
    layout: RemoteSessionLayout,
  ): BrowseSummaryToken {
    const key = cacheKey(location, layout);
    const token: InFlightToken = {
      key,
      target: canonicalTarget(location),
      directory: layout.directory,
      summaryPath: layout.summaryPath,
      jsonlPath: layout.jsonlPath,
    };
    this.inFlight.set(key, token);
    return token;
  }

  /** Release a read's in-flight identity when it finishes or throws. */
  release(token: BrowseSummaryToken): void {
    if (this.inFlight.get(token.key) === token)
      this.inFlight.delete(token.key);
  }

  /** Invalidate the key only if this token is still the latest in-flight read. */
  invalidateToken(token: BrowseSummaryToken): void {
    if (this.inFlight.get(token.key) === token)
      this.invalidateKey(token.key);
  }

  lookup(
    location: RcloneArchiveLocation,
    layout: RemoteSessionLayout,
    summaryFile: RemoteObservedAttributes | undefined,
  ): RemoteSummary | undefined {
    const now = this.now();
    const key = cacheKey(location, layout);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const attributes = validBrowseAttributes(summaryFile);
    if (
      !attributes ||
      entry.size !== attributes.size ||
      entry.modTime !== attributes.modTime
    ) {
      this.invalidateKey(key);
      return undefined;
    }
    const age = now - entry.fetchedAt;
    if (!Number.isFinite(age) || age < 0 || age >= this.ttlMs) {
      this.invalidateKey(key);
      return undefined;
    }
    return entry.summary;
  }

  store(
    location: RcloneArchiveLocation,
    layout: RemoteSessionLayout,
    summary: RemoteSummary,
    summaryFile: RemoteObservedAttributes | undefined,
    expected?: BrowseSummaryToken,
  ): boolean {
    const key = cacheKey(location, layout);
    if (expected !== undefined && this.inFlight.get(key) !== expected)
      return false;
    const attributes = validBrowseAttributes(summaryFile);
    if (!attributes) {
      this.invalidateKey(key);
      return false;
    }
    const now = this.now();
    if (!Number.isFinite(now)) return false;
    const target = canonicalTarget(location);
    const companionPaths: string[] = [];
    for (const companion of summary.companions) {
      try {
        companionPaths.push(remotePathFor(layout, companion.path));
      } catch {
        return false;
      }
    }
    this.entries.set(key, {
      target,
      directory: layout.directory,
      summaryPath: layout.summaryPath,
      jsonlPath: layout.jsonlPath,
      companionPaths,
      summary,
      size: attributes.size,
      modTime: attributes.modTime,
      fetchedAt: now,
    });
    return true;
  }

  invalidateEntry(
    location: RcloneArchiveLocation,
    layout: RemoteSessionLayout,
  ): void {
    this.invalidateKey(cacheKey(location, layout));
  }

  invalidateMissingInListing(
    location: RcloneArchiveLocation,
    slug: string,
    presentSummaryPaths: ReadonlySet<string>,
  ): void {
    const target = canonicalTarget(location);
    const directory = `${target}/${slug}`;
    const affected = new Set<string>();
    for (const [key, entry] of this.entries) {
      if (
        entry.target === target &&
        entry.directory === directory &&
        !presentSummaryPaths.has(entry.summaryPath)
      )
        affected.add(key);
    }
    for (const [key, token] of this.inFlight) {
      if (
        token.target === target &&
        token.directory === directory &&
        !presentSummaryPaths.has(token.summaryPath)
      )
        affected.add(key);
    }
    for (const key of affected) this.invalidateKey(key);
  }

  invalidateMissingDirectories(
    location: RcloneArchiveLocation,
    presentSlugs: ReadonlySet<string>,
  ): void {
    const target = canonicalTarget(location);
    const affected = new Set<string>();
    const matches = (entry: { target: string; directory: string }): boolean => {
      if (entry.target !== target) return false;
      if (!entry.directory.startsWith(`${target}/`)) return false;
      const slug = entry.directory.slice(target.length + 1);
      return !slug.includes("/") && !presentSlugs.has(slug);
    };
    for (const [key, entry] of this.entries)
      if (matches(entry)) affected.add(key);
    for (const [key, token] of this.inFlight)
      if (matches(token)) affected.add(key);
    for (const key of affected) this.invalidateKey(key);
  }

  invalidateRemotePaths(paths: readonly string[]): void {
    const normalized = [
      ...new Set(paths.filter(isRemotePath).map(normalizeRemotePath)),
    ];
    if (normalized.length === 0) return;
    const affected = new Set<string>();
    const matches = (
      entry: {
        directory: string;
        summaryPath: string;
        jsonlPath: string;
      },
      companionPaths: readonly string[] = [],
    ): boolean => {
      const entryPaths = [
        entry.summaryPath,
        entry.jsonlPath,
        ...companionPaths,
      ];
      return normalized.some((path) => {
        if (
          entry.directory === path ||
          entry.directory.startsWith(`${path}/`)
        )
          return true;
        return entryPaths.some(
          (entryPath) =>
            entryPath === path || entryPath.startsWith(`${path}/`),
        );
      });
    };
    for (const [key, entry] of this.entries)
      if (matches(entry, entry.companionPaths)) affected.add(key);
    for (const [key, token] of this.inFlight)
      if (matches(token)) affected.add(key);
    for (const key of affected) this.invalidateKey(key);
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }
}

export const processBrowseSummaryCache = new BrowseSummaryCache();
export const interactiveBrowseSummaryCache = processBrowseSummaryCache;

const reusedSummaryCaches = new WeakMap<RemoteRef, BrowseSummaryCache>();

export function markRemoteSummaryReused(
  remote: RemoteRef,
  cache: BrowseSummaryCache = processBrowseSummaryCache,
): void {
  reusedSummaryCaches.set(remote, cache);
}

export function isRemoteSummaryReused(remote: ArchiveObservation): boolean {
  return reusedSummaryCaches.has(fileSnapshot(remote)??remote as RemoteRef);
}

function invalidateCacheForRemote(remote: RemoteRef): void {
  const cache = reusedSummaryCaches.get(remote) ?? processBrowseSummaryCache;
  cache.invalidateEntry(remote.layout.location, remote.layout);
}

export function invalidateRemoteBrowseSummary(remote: ArchiveObservation): void {
  invalidateCacheForRemote(fileSnapshot(remote)??remote as RemoteRef);
}

export function invalidateRemoteBrowseForLayout(
  layout: RemoteSessionLayout,
): void {
  processBrowseSummaryCache.invalidateEntry(layout.location, layout);
}

/** Invalidate browse summaries after any mutation result, conservatively. */
export function invalidateRemoteBrowseAfterMutation(
  result: Pick<
    MutationResult,
    "touched" | "writeIntents" | "partial" | "mutationUncertain"
  >,
): void {
  if (result.partial || result.mutationUncertain) {
    processBrowseSummaryCache.clear();
    return;
  }
  const remotePaths = [...result.touched, ...result.writeIntents].filter(
    isRemotePath,
  );
  if (remotePaths.length > 0)
    processBrowseSummaryCache.invalidateRemotePaths(remotePaths);
}

export function clearProcessBrowseSummaryCache(): void {
  processBrowseSummaryCache.clear();
}

export async function verifyReusedRemoteSummary(
  client: RcloneClient,
  remote: RemoteRef,
  signal?: AbortSignal,
  options: { invalidateCacheOnError?: boolean } = {},
): Promise<RemoteSummary> {
  const invalidateOnError = options.invalidateCacheOnError ?? true;
  const summary = remote.summary;
  if (!summary)
    throw new RemoteSummaryUseError(
      remote.layout,
      {
        version: 1,
        id: null,
        idPresent: false,
        idNegativeZero: false,
        cwd: "",
        firstEntryId: null,
        firstMessage: null,
        created: null,
        modified: null,
        archivedAt: "",
        messageCount: 0,
        jsonl: { path: "", size: 0 },
        companions: [],
      },
      `Remote summary is unavailable: ${remote.layout.summaryPath}`,
      true,
    );
  if (!isRemoteSummaryReused(remote)) return summary;
  signal?.throwIfAborted();
  let fresh: RemoteSummary;
  try {
    const observed = await readObservedRemoteSummary(
      client,
      remote.layout,
      signal ? { signal } : {},
    );
    fresh = observed.summary;
  } catch (error) {
    signal?.throwIfAborted();
    if (invalidateOnError) invalidateCacheForRemote(remote);
    throw new RemoteSummaryUseError(
      remote.layout,
      summary,
      `Remote summary could not be verified for ${remote.layout.jsonlPath}: ${errorMessage(error)}`,
      definiteSummaryReadError(error),
      { cause: error },
    );
  }
  signal?.throwIfAborted();
  if (!sameRemoteSummary(fresh, summary)) {
    if (invalidateOnError) invalidateCacheForRemote(remote);
    throw new RemoteSummaryUseError(
      remote.layout,
      summary,
      `Remote summary changed since browsing: ${remote.layout.summaryPath}`,
      true,
    );
  }
  return fresh;
}
