import {
  beginInteractiveWrite,
  checkCompanions,
  CompanionFailure,
  type InteractiveCheck,
} from "./remote-companion-check.ts";
import { noteRead } from "../io-probe.ts";
import { lstatSync } from "node:fs";
import { sessionIdFromFile, sessionsRoot } from "../../paths.ts";
import { clearPending, readPending } from "../../state.ts";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import type { RemoteSessionRef } from "../../types.ts";
import { hasSessionHeader, type RawId } from "../lite-session-info.ts";
import { fileIdentity, regularSession } from "../file-identity.ts";
import { readSdkHeaderId } from "../safe-read.ts";
import type { MutationScope } from "../mutation-log.ts";
import {
  parseRelativeParentKey,
  resolveRelativeParent,
} from "../relative-parent.ts";
import {
  redactRcloneText,
  type RcloneClient,
  type RcloneRunOptions,
} from "../rclone/client.ts";
import type { RcloneArchiveLocation } from "./config.ts";
import {
  CompanionEvidence,
  listRemoteSessions,
  listRemoteSlugs,
  type RemoteCatalogEntry,
} from "./remote-catalog.ts";
import {
  assertRemoteCompanionOwnership,
  matchesPlannedAttributes,
  sameRemoteSummary,
  type RemoteObservedAttributes,
  RemoteSummaryError,
  remotePathFor,
  remoteSessionLayout,
  restoreSessionFromRemote,
  remoteRestoreTargetConflict,
  RemoteTransferError,
  type RemoteArchiveSourcePlan,
  type RemoteTransferReport,
  type RemoteRestoreResult,
  type RemoteSessionKey,
  type RemoteSessionLayout,
  type RemoteSummary,
} from "./remote.ts";

export class RemoteTargetChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteTargetChangedError";
  }
}

/** Add the pinned remote destination context only for failures before a file transfer starts. */
export function remoteArchivePreflightStatus(
  plan: RemoteArchiveSourcePlan,
  error: unknown,
): string | undefined {
  if (!(error instanceof RemoteTransferError) || error.phase !== "preflight")
    return undefined;
  const localJsonl = [
    ...error.report.retained,
    ...error.report.missing,
    ...error.report.unconfirmed,
  ].find((item) => item.side === "local" && item.role === "jsonl" && item.path === plan.source);
  const localStatus =
    localJsonl === undefined || error.report.unconfirmed.includes(localJsonl)
      ? "local source status unconfirmed"
      : error.report.retained.includes(localJsonl)
        ? "local source retained"
        : "local source missing";
  return `Session preflight failed before transfer; ${localStatus}: ${plan.source}; remote destination status unconfirmed for: ${plan.layout.jsonlPath}, ${plan.layout.summaryPath}; no transfer or cleanup attempted for this session.`;
}

export class RemoteDeleteError extends Error {
  readonly deletedPaths: readonly string[];
  readonly failedPath: string;
  readonly failedPathOutcome = "unconfirmed" as const;
  readonly fullyDeletedSessions: number;
  readonly notAttemptedPaths: readonly string[];

  constructor(
    message: string,
    deletedPaths: readonly string[],
    failedPath: string,
    fullyDeletedSessions: number,
    notAttemptedPaths: readonly string[],
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "RemoteDeleteError";
    this.deletedPaths = deletedPaths;
    this.failedPath = failedPath;
    this.fullyDeletedSessions = fullyDeletedSessions;
    this.notAttemptedPaths = notAttemptedPaths;
  }
}

export interface RemotePlannedDeleteSession extends RemotePlannedSession {
  deletePaths: string[];
}

export type RemoteRefusalReason =
  | "invalid-destination"
  | "protected"
  | "live-exists"
  | "current";

export interface RemoteDeletePlan {
  kind: "ok";
  sessions: number;
  paths: string[];
  deletePaths: string[];
  targets: RemotePlannedDeleteSession[];
}

export interface RemotePlannedSession {
  layout: RemoteSessionLayout;
  summary: RemoteSummary;
  jsonl: RemoteObservedAttributes;
  summaryFile?: RemoteObservedAttributes;
}

export type RemoteRestorePlan =
  | {
      kind: "ok";
      sessions: number;
      paths: string[];
      layout: RemoteSessionLayout;
      summary: RemoteSummary;
      targets: RemotePlannedSession[];
    }
  | { kind: "refused"; reason: RemoteRefusalReason };

export interface RemoteDeleteOutcome {
  kind: "ok";
  sessions: number;
  paths: string[];
  deletedPaths: string[];
  targets: RemotePlannedDeleteSession[];
}

export type RemoteRestoreOutcome =
  | (RemoteRestoreProgress & {
      kind: "ok";
      sessions: number;
      paths: string[];
      targets: RemotePlannedSession[];
    })
  | { kind: "refused"; reason: RemoteRefusalReason };

export interface RemoteOperationOptions {
  interactive?: InteractiveCheck | undefined;
  signal?: AbortSignal;
  expected?: RemoteSessionRef;
  /** Local live files whose session branch must not be restored or moved. */
  protect?: readonly string[];
}

export interface RemoteRestoreProgress {
  results: RemoteRestoreResult[];
  installedJsonl: string[];
}

export class RemoteRestoreError extends Error {
  readonly partial: RemoteRestoreProgress;
  readonly failedPath: string;
  readonly remainingPaths: string[];
  readonly report: RemoteTransferReport | undefined;

  constructor(
    partial: RemoteRestoreProgress,
    failedPath: string,
    remainingPaths: string[],
    report: RemoteTransferReport | undefined,
    cause: unknown,
  ) {
    const completed = partial.installedJsonl;
    const status =
      report?.message ?? errorMessage(cause);
    super(
      `Remote restore failed at ${failedPath}; completed ${completed.length} session${completed.length === 1 ? "" : "s"}${completed.length ? `: ${completed.join(", ")}` : ""}; remaining ${remainingPaths.length} session${remainingPaths.length === 1 ? "" : "s"}${remainingPaths.length ? `: ${remainingPaths.join(", ")}` : ""}. ${status}`,
      { cause },
    );
    this.name = "RemoteRestoreError";
    this.partial = partial;
    this.failedPath = failedPath;
    this.remainingPaths = remainingPaths;
    this.report = report;
  }
}

/** Explain a read-only preflight failure without implying a transfer occurred. */
export function remotePreflightFailure(
  operation: "archive" | "restore",
  localPaths: readonly string[],
  remotePaths: readonly string[],
  cause: unknown,
): Error {
  const local = [...new Set(localPaths)].join(", ") || "(none known)";
  const remote = [...new Set(remotePaths)].join(", ") || "(none known)";
  const state = operation === "restore"
    ? "local installation not attempted; remote source status unconfirmed"
    : "local sources untouched; remote destination status unconfirmed";
  return new Error(
    `Remote ${operation} preflight failed; completed 0 sessions; ${state}; no transfers or cleanup attempted. Local paths: ${local}. Remote paths: ${remote}. Cause: ${redactRcloneText(errorMessage(cause))}`,
    { cause },
  );
}

/** Publish only observed restore changes; uncertain report entries stay uncertain. */
export function recordRemoteRestoreProgress(
  mutation: MutationScope,
  progress: RemoteRestoreProgress,
  report?: RemoteTransferReport,
): string[] {
  const localJsonl = new Set(progress.installedJsonl);
  for (const { installed, removed } of progress.results) {
    mutation.recordTouched(installed.jsonl);
    for (const path of installed.companions) mutation.recordTouched(path);
    mutation.recordTouched(removed.jsonl);
    mutation.recordTouched(removed.summary);
    for (const path of removed.companions) mutation.recordTouched(path);
  }
  if (report) {
    for (const item of report.completed) {
      mutation.recordTouched(item.path);
      if (item.side === "local" && item.role === "jsonl")
        localJsonl.add(item.path);
    }
    for (const item of [...report.residual, ...report.unconfirmed])
      mutation.recordTouched(item.path);
    if (report.residual.length > 0 || report.unconfirmed.length > 0)
      mutation.markUncertain();
  }
  const pendingFailures: string[] = [];
  for (const path of localJsonl) {
    const identity = fileIdentity(path);
    if (identity)
      mutation.recordSession({
        canonicalPath: path,
        dev: identity.dev,
        ino: identity.ino,
      });
    const error = clearRemotePending(sessionIdFromFile(path));
    if (error !== undefined) pendingFailures.push(`${path}: ${error}`);
  }
  return pendingFailures;
}

/** Clear only an existing deferred-archive marker; report bookkeeping separately. */
export function clearRemotePending(id: string): string | undefined {
  if (readPending()[id] === undefined) return undefined;
  try {
    clearPending(id);
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runOptions(signal: AbortSignal | undefined): RcloneRunOptions {
  return signal === undefined ? {} : { signal };
}

function matchesExpected(
  entry: RemoteCatalogEntry,
  expected: RemoteSessionRef | undefined,
): boolean {
  if (!expected) return true;
  if (expected.summary && !entry.summary) return false;
  if (expected.summary && !sameRemoteSummary(entry.summary!, expected.summary))
    return false;
  if (expected.jsonl && !matchesPlannedAttributes(expected.jsonl, entry.jsonl))
    return false;
  if (
    expected.summaryFile &&
    !matchesPlannedAttributes(expected.summaryFile, entry.summaryFile ?? {})
  )
    return false;
  return true;
}

function summaryId(summary: RemoteSummary): RawId {
  if (!summary.idPresent) return undefined;
  return summary.idNegativeZero ? -0 : summary.id;
}

async function assertTargetCompanionOwnership(
  client: RcloneClient,
  target: { layout: RemoteSessionLayout; summary: RemoteSummary },
  signal: AbortSignal | undefined,
  check?: InteractiveCheck,
): Promise<void> {
  try {
    await assertRemoteCompanionOwnership(
      client,
      target.layout,
      target.summary,
      runOptions(signal),
      check,
    );
  } catch (error) {
    if (error instanceof RemoteSummaryError)
      throw new RemoteTargetChangedError(
        `Remote subagent companion manifest is unverified for ${target.layout.jsonlPath}: ${errorMessage(error)}`,
      );
    throw error;
  }
}

async function listAllEntries(
  client: RcloneClient,
  location: RcloneArchiveLocation,
  signal: AbortSignal | undefined,
  evidence?: CompanionEvidence,
): Promise<RemoteCatalogEntry[]> {
  const slugs = await listRemoteSlugs(client, location, runOptions(signal));
  const entries: RemoteCatalogEntry[] = [];
  for (const slug of slugs) {
    const listed = await listRemoteSessions(
      client,
      location,
      slug,
      { ...runOptions(signal), evidence },
    );
    entries.push(...listed);
  }
  return entries;
}

function sessionDeletePaths(entry: RemoteCatalogEntry): string[] {
  const summary = entry.summary;
  if (!summary) return [];
  const companions = summary.companions
    .map((companion) => remotePathFor(entry.layout, companion.path))
    .sort();
  return [
    ...companions,
    entry.layout.jsonlPath,
    entry.layout.summaryPath,
  ];
}

type ActionableRemoteEntry = RemoteCatalogEntry & {
  summary: RemoteSummary;
};

function actionableEntries(
  entries: readonly RemoteCatalogEntry[],
): ActionableRemoteEntry[] {
  return entries.filter(
    (entry): entry is ActionableRemoteEntry =>
      entry.summary !== undefined && entry.error === undefined,
  );
}

/** Walk the exact relative parent chain shared by remote delete and restore. */
function collectRemoteSubtree(
  candidates: readonly ActionableRemoteEntry[],
  selected: ActionableRemoteEntry,
  prune?: (entry: ActionableRemoteEntry) => boolean,
): ActionableRemoteEntry[] {
  const descriptors = candidates.map((entry, index) => ({
    path: entry.layout.jsonlPath,
    remote: true,
    key: `${entry.layout.slug}/${entry.layout.filename}`,
    id: summaryId(entry.summary),
    idKnown: true,
    kind: "session" as const,
    preference: index,
  }));
  const headerCache = new Map<string, ReturnType<typeof hasSessionHeader>>();
  const children = new Map<string, ActionableRemoteEntry[]>();
  for (const child of candidates) {
    const reference = child.summary.parentSessionPath;
    if (child === selected || !reference) continue;
    noteRead({ kind: "parentResolution", path: child.layout.jsonlPath });
    const resolution = resolveRelativeParent(reference, {
      candidates: descriptors,
      excludePaths: [child.layout.jsonlPath],
      headerCache,
    });
    if (resolution.status !== "matched") continue;
    for (const path of resolution.candidates ?? []) {
      const list = children.get(path);
      if (list) list.push(child);
      else children.set(path, [child]);
    }
  }
  const included = new Set([selected.layout.jsonlPath]);
  const result = [selected];
  // Append to the traversal queue in catalog order to preserve breadth-first plans.
  for (const parent of result) {
    for (const child of children.get(parent.layout.jsonlPath) ?? []) {
      if (included.has(child.layout.jsonlPath)) continue;
      included.add(child.layout.jsonlPath);
      if (!prune?.(child)) result.push(child);
    }
  }
  return result;
}

function checkListedIssues(
  entries: RemoteCatalogEntry[],
  layout: RemoteSessionLayout,
  options: RemoteOperationOptions,
  evidence?: CompanionEvidence,
): void {
  const check = options.interactive;
  if (!check || !evidence?.issues.size) return;
  // Reconstruct only the read-side tree: abnormal entries never become write targets.
  const candidates: ActionableRemoteEntry[] = [];
  for (const entry of entries) {
    const summary = entry.summary ?? evidence.issues.get(entry);
    if (summary) candidates.push({ ...entry, summary });
  }
  const root = candidates.find((e) => e.layout.jsonlPath === layout.jsonlPath);
  if (!root || !matchesExpected(root, options.expected)) return;
  const confirmed = new Map(
    check.confirmed?.map((item) => [item.layout.jsonlPath, item]),
  );
  const tree = confirmed.size
    ? collectRemoteSubtree(candidates, root, (entry) =>
        protectedRemoteSession(entry.layout, options.protect ?? []),
      )
    : [root];
  for (const item of tree) {
    if (!item.error) continue;
    const old = confirmed.get(item.layout.jsonlPath);
    if (item !== root && (!old || !matchesExpected(item, old))) continue;
    check.failure = new CompanionFailure(item, item.error);
    throw check.failure;
  }
}

async function checkTargets(
  client: RcloneClient,
  targets: RemotePlannedSession[],
  options: RemoteOperationOptions,
  evidence?: CompanionEvidence,
) {
  for (const target of targets) {
    if (options.interactive && evidence?.incompleteSizes.has(target.summary)) {
      try {
        await checkCompanions(client, target, options.signal);
      } catch (error) {
        if (error instanceof CompanionFailure)
          options.interactive.failure = error;
        throw error;
      }
    }
    if (options.interactive) options.interactive.inspecting = target;
    await assertTargetCompanionOwnership(
      client,
      target,
      options.signal,
      options.interactive,
    );
  }
  if (options.interactive) {
    options.interactive.confirmed = targets.map((target) => ({
      ...target,
      location: target.layout.location,
    }));
  }
}

export async function planRemoteDelete(
  client: RcloneClient,
  location: RcloneArchiveLocation,
  key: RemoteSessionKey,
  options: RemoteOperationOptions = {},
): Promise<RemoteDeletePlan> {
  const layout = remoteSessionLayout(location, key);
  const evidence = options.interactive ? new CompanionEvidence() : undefined;
  const entries = await listAllEntries(client, location, options.signal, evidence);
  checkListedIssues(entries, layout, options, evidence);
  const selected = entries.find(
    (entry) => entry.layout.jsonlPath === layout.jsonlPath,
  );
  if (!selected)
    throw new RemoteTargetChangedError(
      `Remote session target is missing: ${layout.jsonlPath}`,
    );
  if (!selected.summary || selected.error)
    throw new RemoteTargetChangedError(
      `Remote session metadata is unavailable: ${selected.error ?? layout.summaryRelative}`,
    );
  if (!matchesExpected(selected, options.expected))
    throw new RemoteTargetChangedError(
      `Remote session target changed: ${layout.jsonlPath}`,
    );

  const actionable = actionableEntries(entries);
  const selectedEntry = actionable.find(
    (entry) => entry.layout.jsonlPath === layout.jsonlPath,
  )!;
  const targets: RemotePlannedDeleteSession[] = collectRemoteSubtree(
    actionable,
    selectedEntry,
  ).map((parent) => ({
    ...plannedSession(parent),
    deletePaths: sessionDeletePaths(parent),
  }));

  await checkTargets(client, targets, options, evidence);

  const deletePaths: string[] = [];
  const seen = new Set<string>();
  for (const target of targets)
    for (const path of target.deletePaths)
      if (!seen.has(path)) {
        seen.add(path);
        deletePaths.push(path);
      }
  return {
    kind: "ok",
    sessions: targets.length,
    paths: targets.map((target) => target.layout.jsonlPath),
    deletePaths,
    targets,
  };
}

export async function deleteRemoteSubtree(
  client: RcloneClient,
  location: RcloneArchiveLocation,
  key: RemoteSessionKey,
  options: RemoteOperationOptions = {},
): Promise<RemoteDeleteOutcome> {
  const plan = await planRemoteDelete(client, location, key, options);
  const deletedPaths: string[] = [];
  const run = runOptions(options.signal);
  beginInteractiveWrite(options.interactive, plan.targets[0]!);
  for (const [index, path] of plan.deletePaths.entries()) {
    try {
      await client.deletefile(path, run);
    } catch (error) {
      const deleted = new Set(deletedPaths);
      const fullyDeletedSessions = plan.targets.filter((target) =>
        target.deletePaths.every((targetPath) => deleted.has(targetPath)),
      ).length;
      const notAttemptedPaths = plan.deletePaths.slice(index + 1);
      throw new RemoteDeleteError(
        `Failed to delete remote session file ${path}: ${errorMessage(error)}. ` +
          `Fully deleted ${fullyDeletedSessions} of ${plan.sessions} sessions and ${deletedPaths.length} of ${plan.deletePaths.length} files; ` +
          `the failed path outcome is unconfirmed; later paths were not attempted: ${notAttemptedPaths.join(", ") || "none"}.`,
        deletedPaths,
        path,
        fullyDeletedSessions,
        notAttemptedPaths,
        { cause: error },
      );
    }
    deletedPaths.push(path);
  }
  return {
    kind: "ok",
    sessions: plan.sessions,
    paths: plan.paths,
    deletedPaths,
    targets: plan.targets,
  };
}

function safeLocalPath(path: string): boolean {
  const root = resolve(sessionsRoot());
  const target = resolve(path);
  const part = relative(root, target);
  if (part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
    return false;
  const relativePath = part.split(sep).filter(Boolean);
  let current = root;
  for (const [index, part] of relativePath.entries()) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) return false;
      if (index < relativePath.length - 1 && !stat.isDirectory()) return false;
      if (index === relativePath.length - 1 && !stat.isFile()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      return false;
    }
  }
  return true;
}

function existingSafeLiveChild(
  layout: RemoteSessionLayout,
  summary: RemoteSummary,
): boolean {
  if (
    !summary.idPresent ||
    !regularSession(layout.localJsonlPath, sessionsRoot()) ||
    readSdkHeaderId(layout.localJsonlPath) === undefined
  )
    return false;
  return summary.companions.every((companion) =>
    safeLocalPath(join(layout.localDir, ...companion.path.split("/"))),
  );
}

function protectedRemoteSession(
  layout: RemoteSessionLayout,
  protect: readonly string[] | undefined,
): boolean {
  if (!protect?.length) return false;
  const key = `${layout.slug}/${layout.filename}`;
  return protect.some(
    (path) =>
      path === layout.jsonlPath ||
      parseRelativeParentKey(path)?.key === key,
  );
}

function plannedSession(entry: ActionableRemoteEntry): RemotePlannedSession {
  return {
    layout: entry.layout,
    summary: entry.summary,
    jsonl: entry.jsonl,
    ...(entry.summaryFile === undefined
      ? {}
      : { summaryFile: entry.summaryFile }),
  };
}

export async function planRemoteRestore(
  client: RcloneClient,
  location: RcloneArchiveLocation,
  key: RemoteSessionKey,
  options: RemoteOperationOptions = {},
): Promise<RemoteRestorePlan> {
  const layout = remoteSessionLayout(location, key);
  const protect = options.protect ?? [];
  if (protectedRemoteSession(layout, protect))
    return { kind: "refused", reason: "protected" };
  const evidence = options.interactive ? new CompanionEvidence() : undefined;
  const entries = await listRemoteSessions(
    client,
    location,
    key.slug,
    { ...runOptions(options.signal), evidence },
  );
  checkListedIssues(entries, layout, options, evidence);
  const actionable = actionableEntries(entries);
  const selected = actionable.find(
    (entry) => entry.layout.jsonlPath === layout.jsonlPath,
  );
  if (!selected)
    throw new RemoteTargetChangedError(
      `Remote session target is missing: ${layout.jsonlPath}`,
    );
  if (!matchesExpected(selected, options.expected))
    throw new RemoteTargetChangedError(
      `Remote session target changed: ${layout.jsonlPath}`,
    );
  const summary = selected.summary;
  const rootConflict = remoteRestoreTargetConflict(layout, summary);
  if (rootConflict)
    return {
      kind: "refused",
      reason:
        rootConflict.kind === "unsafe" ? "invalid-destination" : "live-exists",
    };

  const subtree = collectRemoteSubtree(actionable, selected, (entry) =>
    protectedRemoteSession(entry.layout, protect),
  );
  const targets: RemotePlannedSession[] = [];
  for (const [index, entry] of subtree.entries()) {
    if (index === 0) {
      targets.push(plannedSession(entry));
      continue;
    }
    const conflict = remoteRestoreTargetConflict(entry.layout, entry.summary);
    if (conflict) {
      if (
        conflict.kind === "exists" &&
        conflict.path === entry.layout.localJsonlPath &&
        existingSafeLiveChild(entry.layout, entry.summary)
      )
        continue;
      return {
        kind: "refused",
        reason: conflict.kind === "unsafe" ? "invalid-destination" : "live-exists",
      };
    }
    targets.push(plannedSession(entry));
  }
  await checkTargets(client, targets, options, evidence);
  return {
    kind: "ok",
    sessions: targets.length,
    paths: targets.map((target) => target.layout.jsonlPath),
    layout,
    summary,
    targets,
  };
}

export async function restoreRemoteSubtree(
  client: RcloneClient,
  location: RcloneArchiveLocation,
  key: RemoteSessionKey,
  options: RemoteOperationOptions = {},
): Promise<RemoteRestoreOutcome> {
  const plan = await planRemoteRestore(client, location, key, options);
  if (plan.kind !== "ok") return plan;
  const results: RemoteRestoreResult[] = [];
  const progress = (): RemoteRestoreProgress => ({
    results,
    installedJsonl: results.map((result) => result.installed.jsonl),
  });
  for (const [index, target] of plan.targets.entries()) {
    try {
      if (options.interactive) options.interactive.inspecting = target;
      const result = await restoreSessionFromRemote(
        client,
        location,
        { slug: target.layout.slug, filename: target.layout.filename },
        {
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          expected: { location, ...target },
          interactive: options.interactive,
        },
      );
      results.push(result);
    } catch (error) {
      throw new RemoteRestoreError(
        progress(),
        target.layout.jsonlPath,
        plan.targets.slice(index + 1).map((item) => item.layout.jsonlPath),
        error instanceof RemoteTransferError ? error.report : undefined,
        error,
      );
    }
  }
  return {
    kind: "ok",
    sessions: plan.sessions,
    paths: plan.paths,
    targets: plan.targets,
    ...progress(),
  };
}
