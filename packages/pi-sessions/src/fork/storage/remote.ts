import {
  beginInteractiveWrite,
  comparableSize,
  CompanionFailure,
  type InteractiveCheck,
} from "./remote-companion-check.ts";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  rmdirSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

import { sessionsRoot, sessionIdFromFile, underRoot } from "../../paths.ts";
import {
  hasProtectedCompanion,
  parseMetadataParent,
  safeCompanions,
} from "../companions.ts";
import {
  matchesIdentity,
  regularSession,
  sameFile,
  type FileIdentity,
  twinInTree,
} from "../file-identity.ts";
import { hostCapabilities } from "../host-capabilities.ts";
import { readSdkHeaderId } from "../safe-read.ts";
import {
  isSessionName,
  readLiteSessionInfoSync,
  type LiteSessionInfo,
} from "../lite-session-info.ts";
import {
  RcloneError,
  type RcloneClient,
  type RcloneLsjsonEntry,
  type RcloneRunOptions,
} from "../rclone/client.ts";
import type { RcloneArchiveLocation } from "./config.ts";

export const REMOTE_SUMMARY_VERSION = 1;

export interface RemotePayloadEntry {
  /** Path relative to the session directory (`<cwd-slug>/`). */
  path: string;
  size: number;
}

export interface RemoteSummary {
  version: 1;
  id: string | number | boolean | null;
  idPresent: boolean;
  idNegativeZero: boolean;
  name?: string | null;
  cwd: string;
  parentSessionPath?: string | null;
  parentPresent?: boolean;
  firstEntryId: string | null;
  firstMessage: string | null;
  created: string | null;
  modified: string | null;
  archivedAt: string;
  messageCount: number;
  jsonl: { path: string; size: number };
  companions: RemotePayloadEntry[];
}

export class RemoteSummaryError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RemoteSummaryError";
  }
}

export interface RemoteSessionKey {
  slug: string;
  filename: string;
}

export interface RemoteSessionLayout extends RemoteSessionKey {
  location: RcloneArchiveLocation;
  stem: string;
  /** Remote session directory, e.g. `nas:pi-sessions/--project--`. */
  directory: string;
  jsonlRelative: string;
  summaryRelative: string;
  /** Full remote paths for the body and summary. */
  jsonlPath: string;
  summaryPath: string;
  /** Local live session directory and file paths. */
  localDir: string;
  localJsonlPath: string;
}

export type RemoteTransferSide = "local" | "remote";
export type RemoteTransferRole =
  | "jsonl"
  | "summary"
  | "companion"
  | "directory"
  | "staging"
  | "target";
export type RemoteTransferPhase =
  | "preflight"
  | "conflict"
  | "upload"
  | "summary"
  | "download"
  | "verify"
  | "install"
  | "recheck"
  | "cleanup"
  | "complete";

export interface RemoteTransferItem {
  side: RemoteTransferSide;
  path: string;
  role: RemoteTransferRole;
  detail?: string;
}

export interface RemoteTransferReport {
  operation: "archive" | "restore";
  phase: RemoteTransferPhase;
  completed: RemoteTransferItem[];
  retained: RemoteTransferItem[];
  residual: RemoteTransferItem[];
  missing: RemoteTransferItem[];
  unconfirmed: RemoteTransferItem[];
  message: string;
}

export class RemoteTransferError extends Error {
  readonly phase: RemoteTransferPhase;
  readonly report: RemoteTransferReport;

  constructor(report: RemoteTransferReport, options?: { cause?: unknown }) {
    super(report.message, options);
    this.name = "RemoteTransferError";
    this.phase = report.phase;
    this.report = report;
  }
}

export interface RemoteTransferOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface RemoteArchiveOptions extends RemoteTransferOptions {
  prepared?: RemoteArchiveSourcePlan;
  now?: Date | string;
  archivedAt?: Date | string;
  expectedIdentity?: Pick<FileIdentity, "realPath" | "dev" | "ino">;
  expectedAttributes?: { size: number; mtimeMs: number };
  protect?: readonly string[];
}

export interface RemoteArchiveSourcePlan {
  source: string;
  layout: RemoteSessionLayout;
  snapshot: LocalPayloadSnapshot;
  summary: RemoteSummary;
}

export interface RemoteObservedAttributes {
  size?: number;
  modTime?: string;
  version?: string;
}

/** Reusable observed/planned remote identity for transfer preflight checks. */
export interface RemoteExpectedIdentity {
  location?: RcloneArchiveLocation;
  layout?: RemoteSessionLayout;
  summary?: RemoteSummary;
  jsonl?: RemoteObservedAttributes;
  summaryFile?: RemoteObservedAttributes;
}

export interface ObservedRemoteSummary {
  summary: RemoteSummary;
  summaryFile: RemoteObservedAttributes;
}

export interface RemoteRestoreOptions extends RemoteTransferOptions {
  interactive?: InteractiveCheck | undefined;
  expected?: RemoteExpectedIdentity;
}

export interface RemoteArchiveResult {
  operation: "archive";
  source: string;
  layout: RemoteSessionLayout;
  summary: RemoteSummary;
  uploaded: { jsonl: string; summary: string; companions: string[] };
  report: RemoteTransferReport;
}

export interface RemoteRestoreResult {
  operation: "restore";
  layout: RemoteSessionLayout;
  summary: RemoteSummary;
  installed: {
    jsonl: string;
    companions: string[];
    identity: Pick<FileIdentity, "path" | "realPath" | "dev" | "ino">;
    sdkHeaderId: string | number | boolean | null;
  };
  removed: { jsonl: string; summary: string; companions: string[] };
  report: RemoteTransferReport;
}

type ReportCategory =
  | "completed"
  | "retained"
  | "residual"
  | "missing"
  | "unconfirmed";

class TransferFailure extends Error {
  readonly phase: RemoteTransferPhase;
  readonly causeValue?: unknown;

  constructor(phase: RemoteTransferPhase, detail: string, cause?: unknown) {
    super(detail);
    this.name = "TransferFailure";
    this.phase = phase;
    this.causeValue = cause;
  }
}

function fail(
  phase: RemoteTransferPhase,
  detail: string,
  cause?: unknown,
): never {
  throw new TransferFailure(phase, detail, cause);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function localItem(
  path: string,
  role: RemoteTransferRole,
  detail?: string,
): RemoteTransferItem {
  return {
    side: "local",
    path,
    role,
    ...(detail === undefined ? {} : { detail }),
  };
}

function remoteItem(
  path: string,
  role: RemoteTransferRole,
  detail?: string,
): RemoteTransferItem {
  return {
    side: "remote",
    path,
    role,
    ...(detail === undefined ? {} : { detail }),
  };
}

function formatItem(item: RemoteTransferItem): string {
  const detail = item.detail === undefined ? "" : ` [${item.detail}]`;
  return `${item.side}:${item.path} (${item.role})${detail}`;
}

class ReportBuilder {
  private readonly operation: "archive" | "restore";
  private readonly maps: Record<
    ReportCategory,
    Map<string, RemoteTransferItem>
  > = {
    completed: new Map(),
    retained: new Map(),
    residual: new Map(),
    missing: new Map(),
    unconfirmed: new Map(),
  };

  constructor(operation: "archive" | "restore") {
    this.operation = operation;
  }

  mark(category: ReportCategory, item: RemoteTransferItem): void {
    const key = `${item.side}\0${item.role}\0${item.path}`;
    this.maps[category].set(key, item);
  }

  reclassify(category: ReportCategory, item: RemoteTransferItem): void {
    const key = `${item.side}\0${item.role}\0${item.path}`;
    for (const name of [
      "completed",
      "retained",
      "residual",
      "missing",
      "unconfirmed",
    ] as const)
      this.maps[name].delete(key);
    this.maps[category].set(key, item);
  }

  complete(item: RemoteTransferItem): void {
    this.reclassify("completed", item);
  }

  isCompleted(item: RemoteTransferItem): boolean {
    return this.maps.completed.has(
      `${item.side}\0${item.role}\0${item.path}`,
    );
  }

  private list(category: ReportCategory): RemoteTransferItem[] {
    return [...this.maps[category].values()];
  }

  private categories(): string {
    const parts: string[] = [];
    for (const [category, label] of [
      ["completed", "completed"],
      ["retained", "retained"],
      ["residual", "residual"],
      ["missing", "confirmed missing / not installed"],
      ["unconfirmed", "unconfirmed"],
    ] as const) {
      const items = this.list(category);
      if (items.length > 0)
        parts.push(`${label}: ${items.map(formatItem).join(", ")}`);
    }
    return parts.length > 0 ? parts.join("; ") : "no files changed";
  }

  snapshot(
    phase: RemoteTransferPhase,
    message: string,
  ): RemoteTransferReport {
    return {
      operation: this.operation,
      phase,
      completed: this.list("completed"),
      retained: this.list("retained"),
      residual: this.list("residual"),
      missing: this.list("missing"),
      unconfirmed: this.list("unconfirmed"),
      message,
    };
  }

  failure(phase: RemoteTransferPhase, detail: string): RemoteTransferReport {
    return this.snapshot(
      phase,
      `Remote ${this.operation} failed during ${phase}: ${detail}. ${this.categories()}. Inspect both sides and resolve manually; no automatic retry or rollback was performed.`,
    );
  }

  success(phase: RemoteTransferPhase, detail: string): RemoteTransferReport {
    return this.snapshot(
      phase,
      `Remote ${this.operation} completed: ${detail}. ${this.categories()}.`,
    );
  }

  error(
    phase: RemoteTransferPhase,
    detail: string,
    cause?: unknown,
  ): RemoteTransferError {
    return new RemoteTransferError(
      this.failure(phase, detail),
      cause === undefined ? undefined : { cause },
    );
  }
}

type RemoteObservationState = "present" | "missing" | "unconfirmed";

function markRemoteObservation(
  report: ReportBuilder,
  path: string,
  role: RemoteTransferRole,
  state: RemoteObservationState,
  detail: string,
): void {
  const category: ReportCategory =
    state === "present"
      ? "retained"
      : state === "missing"
        ? "missing"
        : "unconfirmed";
  report.reclassify(category, remoteItem(path, role, detail));
}

function runOptionsFrom(options: RemoteTransferOptions): RcloneRunOptions {
  return {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    ...(options.env === undefined ? {} : { env: options.env }),
  };
}

function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return (
    part === "" ||
    (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`))
  );
}

export function isSafeRemoteRelativePath(value: string): boolean {
  if (
    value === "" ||
    value.startsWith("/") ||
    value.includes("\\") ||
    /\p{Cc}/u.test(value)
  )
    return false;
  return value
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== "..");
}

function safeComponent(value: string): boolean {
  return (
    value !== "" &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !/\p{Cc}/u.test(value)
  );
}

function validateSessionKey(key: RemoteSessionKey): void {
  if (!safeComponent(key.slug))
    throw new Error(`Invalid remote session directory name: ${key.slug}`);
  if (
    key.filename !== basename(key.filename) ||
    !isSessionName(key.filename)
  )
    throw new Error(`Invalid remote session filename: ${key.filename}`);
  const stem = basename(key.filename, ".jsonl");
  if (!safeComponent(stem))
    throw new Error(`Invalid remote session filename: ${key.filename}`);
}

function remoteTarget(location: RcloneArchiveLocation): string {
  if (
    location.kind !== "rclone" ||
    typeof location.target !== "string" ||
    location.target === ""
  )
    throw new Error("Remote storage requires an rclone archive location");
  return location.target.replace(/\/+$/, "");
}

export function remoteSessionLayout(
  location: RcloneArchiveLocation,
  key: RemoteSessionKey,
): RemoteSessionLayout {
  validateSessionKey(key);
  const target = remoteTarget(location);
  const stem = basename(key.filename, ".jsonl");
  const directory = `${target}/${key.slug}`;
  const summaryRelative = `${stem}.meta.json`;
  const jsonlPath = `${directory}/${key.filename}`;
  const summaryPath = `${directory}/${summaryRelative}`;
  const localDir = join(sessionsRoot(), key.slug);
  return {
    location,
    slug: key.slug,
    filename: key.filename,
    stem,
    directory,
    jsonlRelative: key.filename,
    summaryRelative,
    jsonlPath,
    summaryPath,
    localDir,
    localJsonlPath: join(localDir, key.filename),
  };
}

export function localSessionLayout(
  location: RcloneArchiveLocation,
  file: string,
): RemoteSessionLayout {
  const absolute = resolve(file);
  const physicalDir = realpathSync(dirname(absolute));
  return remoteSessionLayout(location, {
    slug: basename(physicalDir),
    filename: basename(absolute),
  });
}

export function remotePathFor(
  layout: RemoteSessionLayout,
  relativePath: string,
): string {
  if (!isSafeRemoteRelativePath(relativePath))
    throw new Error(`Unsafe remote relative path: ${relativePath}`);
  return `${layout.directory}/${relativePath}`;
}

export function isAllowedCompanionRelativePath(
  relativePath: string,
  filename: string,
): boolean {
  if (!isSafeRemoteRelativePath(relativePath)) return false;
  const stem = basename(filename, ".jsonl");
  const id = sessionIdFromFile(filename);
  const parts = relativePath.split("/");
  if (
    safeComponent(stem) &&
    stem !== "subagent-artifacts" &&
    stem !== ".pi-agent-browser-artifacts" &&
    parts.length >= 2 &&
    parts[0] === stem
  )
    return true;
  if (
    safeComponent(id) &&
    parts.length >= 2 &&
    parts[0] === ".pi-agent-browser-artifacts" &&
    parts[1] === id
  )
    return true;
  if (
    safeComponent(id) &&
    parts.length === 2 &&
    parts[0] === "subagent-artifacts" &&
    /^(?:.*)_(?:input\.md|output\.md|meta\.json|transcript\.jsonl)$/.test(
      parts[1]!,
    )
  )
    return true;
  return false;
}

function companionRootsFor(
  filename: string,
  relativePaths: readonly string[],
): string[] {
  const stem = basename(filename, ".jsonl");
  const roots = new Set<string>();
  for (const relativePath of relativePaths) {
    const parts = relativePath.split("/");
    if (parts[0] === stem) roots.add(parts[0]!);
    else if (parts[0] === ".pi-agent-browser-artifacts")
      roots.add(parts.slice(0, 2).join("/"));
    else roots.add(relativePath);
  }
  return [...roots].sort();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nullableDate(value: unknown): boolean {
  return (
    value === null ||
    (typeof value === "string" && Number.isFinite(Date.parse(value)))
  );
}

function optionalString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function isSize(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function invalidSummary(detail: string): never {
  throw new RemoteSummaryError(`Remote summary is invalid: ${detail}`);
}

export function assertValidRemoteSummary(
  value: unknown,
): asserts value is RemoteSummary {
  if (!isRecord(value)) invalidSummary("expected a JSON object");
  if (value.version !== REMOTE_SUMMARY_VERSION)
    invalidSummary(`unsupported version ${String(value.version)}`);
  if (!isRecord(value.jsonl)) invalidSummary("missing jsonl metadata");
  if (!Array.isArray(value.companions))
    invalidSummary("companions must be an array");
  const id = value.id;
  if (
    id !== null &&
    typeof id !== "string" &&
    typeof id !== "boolean" &&
    !(typeof id === "number" && Number.isFinite(id))
  )
    invalidSummary("unsupported session id value");
  if (
    typeof value.idPresent !== "boolean" ||
    typeof value.idNegativeZero !== "boolean"
  )
    invalidSummary("invalid id presence flags");
  if (!value.idPresent && id !== null)
    invalidSummary("id must be null when idPresent is false");
  if (
    value.idNegativeZero &&
    (!value.idPresent || typeof id !== "number" || id !== 0)
  )
    invalidSummary("invalid negative-zero id flags");
  if (
    typeof value.cwd !== "string" ||
    !optionalString(value.name) ||
    typeof value.parentPresent !== "boolean" ||
    !optionalString(value.parentSessionPath)
  )
    invalidSummary("invalid session metadata fields");
  if (value.parentPresent && value.parentSessionPath === undefined)
    invalidSummary("missing parentSessionPath when parentPresent is true");
  if (!value.parentPresent && value.parentSessionPath !== null)
    invalidSummary("parentSessionPath must be null when parentPresent is false");
  if (!(value.firstEntryId === null || typeof value.firstEntryId === "string"))
    invalidSummary("invalid firstEntryId");
  if (
    !(
      value.firstMessage === null ||
      (typeof value.firstMessage === "string" &&
        value.firstMessage.length <= 4096)
    )
  )
    invalidSummary("invalid firstMessage preview");
  if (
    !nullableDate(value.created) ||
    !nullableDate(value.modified) ||
    typeof value.archivedAt !== "string" ||
    !Number.isFinite(Date.parse(value.archivedAt)) ||
    !/^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value.archivedAt,
    )
  )
    invalidSummary("invalid timestamps");
  if (
    !Number.isInteger(value.messageCount) ||
    (value.messageCount as number) < 0
  )
    invalidSummary("invalid messageCount");
  if (
    typeof value.jsonl.path !== "string" ||
    !isSafeRemoteRelativePath(value.jsonl.path)
  )
    invalidSummary(`unsafe jsonl path: ${String(value.jsonl.path)}`);
  if (!isSize(value.jsonl.size))
    invalidSummary(`invalid jsonl size for ${value.jsonl.path}`);
  for (let index = 0; index < value.companions.length; index++) {
    const entry: unknown = value.companions[index];
    if (!isRecord(entry))
      invalidSummary(`companion entry ${index} is not an object`);
    if (
      typeof entry.path !== "string" ||
      !isSafeRemoteRelativePath(entry.path)
    )
      invalidSummary(
        `unsafe companion payload path: ${String(entry.path)}`,
      );
    if (!isSize(entry.size))
      invalidSummary(
        `invalid companion payload size for ${entry.path}`,
      );
  }
}

const SUBAGENT_ARTIFACT_NAME =
  /^(.*)_(?:input\.md|output\.md|meta\.json|transcript\.jsonl)$/;

function subagentRunName(relativePath: string): string | undefined {
  const parts = relativePath.split("/");
  if (parts.length !== 2 || parts[0] !== "subagent-artifacts")
    return undefined;
  const match = SUBAGENT_ARTIFACT_NAME.exec(parts[1]!);
  return match?.[1];
}

function assertSubagentManifestComplete(summary: RemoteSummary): void {
  const manifest = new Set(summary.companions.map((entry) => entry.path));
  const runs = new Set(
    summary.companions
      .map((entry) => subagentRunName(entry.path))
      .filter((run): run is string => run !== undefined),
  );
  for (const run of [...runs].sort()) {
    const metadataRelative = `subagent-artifacts/${run}_meta.json`;
    if (!manifest.has(metadataRelative))
      throw new RemoteSummaryError(
        `Remote summary lists unverified subagent run ${JSON.stringify(run)} without ${metadataRelative}`,
      );
  }
}

export function validateRemoteSummaryForLayout(
  summary: RemoteSummary,
  layout: RemoteSessionLayout,
): void {
  if (summary.jsonl.path !== layout.jsonlRelative)
    throw new RemoteSummaryError(
      `Remote summary body path ${summary.jsonl.path} does not match ${layout.jsonlRelative}`,
    );
  const seen = new Set<string>();
  for (const entry of summary.companions) {
    if (!isSafeRemoteRelativePath(entry.path))
      throw new RemoteSummaryError(
        `Remote summary contains an unsafe payload path: ${entry.path}`,
      );
    if (
      entry.path === layout.jsonlRelative ||
      entry.path === layout.summaryRelative
    )
      throw new RemoteSummaryError(
        `Remote summary payload collides with a reserved path: ${entry.path}`,
      );
    if (!isAllowedCompanionRelativePath(entry.path, layout.filename))
      throw new RemoteSummaryError(
        `Remote summary payload path is outside the allowed companion layout: ${entry.path}`,
      );
    if (seen.has(entry.path))
      throw new RemoteSummaryError(
        `Remote summary contains a duplicate payload path: ${entry.path}`,
      );
    seen.add(entry.path);
  }
  const sorted = summary.companions.map((entry) => entry.path).sort();
  for (let index = 1; index < sorted.length; index++) {
    const previous = sorted[index - 1]!;
    const current = sorted[index]!;
    if (current.startsWith(`${previous}/`))
      throw new RemoteSummaryError(
        `Remote summary payload paths conflict: ${previous} and ${current}`,
      );
  }
  assertSubagentManifestComplete(summary);
}

export function parseRemoteSummary(
  text: string,
  layout?: RemoteSessionLayout,
): RemoteSummary {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    throw new RemoteSummaryError("Remote summary is not valid JSON", {
      cause: error,
    });
  }
  assertValidRemoteSummary(value);
  if (layout !== undefined) validateRemoteSummaryForLayout(value, layout);
  return value;
}

export function serializeRemoteSummary(summary: RemoteSummary): string {
  return `${JSON.stringify(summary)}\n`;
}

function sameObservedAttributes(
  left: RemoteObservedAttributes,
  right: RemoteObservedAttributes,
): boolean {
  return (
    left.size === right.size &&
    left.modTime === right.modTime &&
    left.version === right.version
  );
}

async function observeRemoteFile(
  client: RcloneClient,
  remotePath: string,
  options: RcloneRunOptions,
  label: string,
): Promise<RemoteObservedAttributes> {
  const entry = await client.stat(remotePath, options);
  if (!entry) throw new Error(`${label} is missing: ${remotePath}`);
  if (entry.IsDir === true)
    throw new Error(`${label} is not a file: ${remotePath}`);
  const attributes = remoteAttributes(entry);
  if (!hasRemoteAttributes(attributes))
    throw new Error(`${label} attributes are unavailable: ${remotePath}`);
  return attributes;
}

/** Read a summary only when its observable attributes remain stable around cat. */
export async function readObservedRemoteSummary(
  client: RcloneClient,
  layout: RemoteSessionLayout,
  options: RcloneRunOptions = {},
): Promise<ObservedRemoteSummary> {
  const before = await observeRemoteFile(
    client,
    layout.summaryPath,
    options,
    "Remote summary",
  );
  const text = await client.cat(layout.summaryPath, options);
  const after = await observeRemoteFile(
    client,
    layout.summaryPath,
    options,
    "Remote summary",
  );
  if (!sameObservedAttributes(before, after))
    throw new Error(
      `Remote summary changed while being read: ${layout.summaryPath}`,
    );
  if (
    after.size !== undefined &&
    Buffer.byteLength(text, "utf8") !== after.size
  )
    throw new Error(
      `Remote summary size changed while being read: ${layout.summaryPath}`,
    );
  return { summary: parseRemoteSummary(text, layout), summaryFile: after };
}

export function sameRemoteSummary(
  left: RemoteSummary,
  right: RemoteSummary,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function matchesPlannedAttributes(
  expected: RemoteObservedAttributes,
  actual: RemoteObservedAttributes,
): boolean {
  if (expected.size !== undefined && expected.size !== actual.size) return false;
  if (expected.modTime !== undefined && expected.modTime !== actual.modTime)
    return false;
  if (expected.version !== undefined && expected.version !== actual.version)
    return false;
  return true;
}

function assertExpectedRemoteIdentity(args: {
  expected: RemoteExpectedIdentity | undefined;
  location: RcloneArchiveLocation;
  layout: RemoteSessionLayout;
  summary: RemoteSummary;
  summaryFile: RemoteObservedAttributes;
}): void {
  const { expected, location, layout, summary, summaryFile } = args;
  if (!expected) return;
  if (
    expected.location &&
    (expected.location.kind !== location.kind ||
      expected.location.remote !== location.remote ||
      expected.location.directory !== location.directory ||
      expected.location.target !== location.target)
  )
    throw new Error(
      `Planned remote location does not match ${layout.jsonlPath}`,
    );
  if (
    expected.layout &&
    (expected.layout.slug !== layout.slug ||
      expected.layout.filename !== layout.filename ||
      expected.layout.jsonlPath !== layout.jsonlPath ||
      expected.layout.summaryPath !== layout.summaryPath ||
      expected.layout.localJsonlPath !== layout.localJsonlPath)
  )
    throw new Error(
      `Planned remote layout does not match ${layout.jsonlPath}`,
    );
  if (expected.summary && !sameRemoteSummary(expected.summary, summary))
    throw new Error(
      `Remote session summary changed since planning: ${layout.summaryPath}`,
    );
  if (
    expected.summaryFile &&
    !matchesPlannedAttributes(expected.summaryFile, summaryFile)
  )
    throw new Error(
      `Remote summary attributes changed since planning: ${layout.summaryPath}`,
    );
}

async function assertSubagentManifestOwnership(
  layout: RemoteSessionLayout,
  summary: RemoteSummary,
  readMetadata: (relativePath: string) => Promise<string>,
  check?: InteractiveCheck,
): Promise<void> {
  assertSubagentManifestComplete(summary);
  const runs = new Set<string>();
  for (const entry of summary.companions) {
    const run = subagentRunName(entry.path);
    if (run !== undefined) runs.add(run);
  }
  if (runs.size === 0) return;
  const id = sessionIdFromFile(layout.filename);
  if (!safeComponent(id))
    throw new RemoteSummaryError(
      `Remote session filename ${layout.filename} has an unsafe ID for subagent artifacts`,
    );
  for (const run of [...runs].sort()) {
    const metadataRelative = `subagent-artifacts/${run}_meta.json`;
    let text: string;
    try {
      text = await readMetadata(metadataRelative);
    } catch (error) {
      if (check) {
        const missing = error instanceof RcloneError && error.kind === "not-found";
        check.failure = new CompanionFailure(
          check.inspecting ?? { layout, summary },
          missing
            ? `Missing remote payload: ${metadataRelative}`
            : `Cannot verify ${metadataRelative}: ${errorMessage(error)}`,
          missing,
        );
        throw check.failure;
      }
      if (error instanceof RcloneError && error.kind === "not-found")
        throw new RemoteSummaryError(
          `Remote subagent metadata is missing: ${metadataRelative}`,
          { cause: error },
        );
      throw error;
    }
    const parent = parseMetadataParent(text);
    if (parent !== id)
      throw new RemoteSummaryError(
        `Remote subagent run ${JSON.stringify(run)} is unverified: ${metadataRelative} parentSessionId ${parent === undefined ? "is missing or invalid" : JSON.stringify(parent)} does not match session ID ${JSON.stringify(id)}`,
      );
  }
}

/**
 * Verify that every subagent companion run is owned by this remote session
 * using the same metadata parent rule as local companion discovery.
 */
export async function assertRemoteCompanionOwnership(
  client: RcloneClient,
  layout: RemoteSessionLayout,
  summary: RemoteSummary,
  options: RcloneRunOptions = {},
  check?: InteractiveCheck,
): Promise<void> {
  await assertSubagentManifestOwnership(
    layout,
    summary,
    (relativePath) => client.cat(remotePathFor(layout, relativePath), options),
    check,
  );
}

async function assertStagedCompanionOwnership(
  layout: RemoteSessionLayout,
  summary: RemoteSummary,
  stagingCompanions: ReadonlyMap<string, string>,
): Promise<void> {
  await assertSubagentManifestOwnership(layout, summary, async (relativePath) => {
    const staged = stagingCompanions.get(relativePath);
    if (!staged)
      throw new RemoteSummaryError(`Missing staged companion: ${relativePath}`);
    return readFileSync(staged, "utf8");
  });
}

function isoDate(value: Date): string | null {
  return Number.isFinite(value.getTime()) ? value.toISOString() : null;
}

function summaryFromInfo(
  info: LiteSessionInfo,
  layout: RemoteSessionLayout,
  archivedAt: string,
  jsonlSize: number,
  companions: readonly RemotePayloadEntry[],
): RemoteSummary {
  return {
    version: REMOTE_SUMMARY_VERSION,
    id: info.id ?? null,
    idPresent: info.idPresent,
    idNegativeZero: Object.is(info.id, -0),
    name: info.name ?? null,
    cwd: info.cwd,
    parentSessionPath: info.parentSessionPath ?? null,
    parentPresent: info.parentSessionPath !== undefined,
    firstEntryId: info.firstEntryId ?? null,
    firstMessage: info.firstMessage ?? null,
    created: isoDate(info.created),
    modified: isoDate(info.modified),
    archivedAt,
    messageCount: info.messageCount,
    jsonl: { path: layout.jsonlRelative, size: jsonlSize },
    companions: companions.map((entry) => ({
      path: entry.path,
      size: entry.size,
    })),
  };
}

function summaryMatchesInfo(
  summary: RemoteSummary,
  info: LiteSessionInfo,
): boolean {
  let summaryId: unknown = summary.id;
  if (!summary.idPresent) summaryId = undefined;
  else if (summary.idNegativeZero) summaryId = -0;
  if (
    summary.idPresent !== info.idPresent ||
    summary.idNegativeZero !== Object.is(info.id, -0) ||
    !Object.is(summaryId, info.id)
  )
    return false;
  return (
    (summary.name ?? undefined) === info.name &&
    summary.cwd === info.cwd &&
    summary.parentPresent === (info.parentSessionPath !== undefined) &&
    (summary.parentSessionPath ?? null) ===
      (info.parentSessionPath ?? null) &&
    (summary.firstEntryId ?? undefined) === info.firstEntryId &&
    (summary.firstMessage ?? undefined) === info.firstMessage &&
    summary.created === isoDate(info.created) &&
    summary.modified === isoDate(info.modified) &&
    summary.messageCount === info.messageCount
  );
}

interface LocalAncestorSnapshot {
  path: string;
  dev: number;
  ino: number;
  realPath: string;
  symbolicLink: boolean;
}

interface LocalFileSnapshot {
  path: string;
  relative: string;
  role: "jsonl" | "companion";
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  realPath: string;
  ancestors: LocalAncestorSnapshot[];
}

interface CompanionSnapshot {
  files: LocalFileSnapshot[];
  roots: string[];
  dirs: string[];
}

interface LocalPayloadSnapshot {
  dir: string;
  jsonl: LocalFileSnapshot;
  companions: CompanionSnapshot;
}

function snapshotRegularFile(
  path: string,
  relativePath: string,
  role: LocalFileSnapshot["role"],
): LocalFileSnapshot {
  const absolute = resolve(path);
  const stat = lstatSync(absolute);
  if (stat.isSymbolicLink())
    throw new Error(`Session or companion is a symbolic link: ${absolute}`);
  if (!stat.isFile())
    throw new Error(`Session or companion is not a regular file: ${absolute}`);
  const realPath = realpathSync(absolute);
  if (
    !Number.isSafeInteger(stat.dev) ||
    !Number.isSafeInteger(stat.ino) ||
    !Number.isFinite(stat.mtimeMs)
  )
    throw new Error(`Reliable source attributes are unavailable: ${absolute}`);
  const rootPath = resolve(sessionsRoot());
  const rootReal = realpathSync(rootPath);
  const ancestors: LocalAncestorSnapshot[] = [];
  let parent = dirname(absolute);
  while (true) {
    const parentStat = lstatSync(parent);
    if (!parentStat.isDirectory() && !parentStat.isSymbolicLink())
      throw new Error(`Session or companion ancestor is not a directory: ${parent}`);
    const parentReal = realpathSync(parent);
    if (!inside(rootReal, parentReal))
      throw new Error(`Session or companion ancestor escapes the session root: ${parent}`);
    ancestors.push({
      path: parent,
      dev: parentStat.dev,
      ino: parentStat.ino,
      realPath: parentReal,
      symbolicLink: parentStat.isSymbolicLink(),
    });
    if (parent === rootPath) break;
    const next = dirname(parent);
    if (next === parent)
      throw new Error(`Session or companion is outside the session root: ${absolute}`);
    parent = next;
  }
  return {
    path: absolute,
    relative: relativePath,
    role,
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    realPath,
    ancestors,
  };
}

function verifyApprovedLocalFile(snapshot: LocalFileSnapshot): void {
  const root = realpathSync(sessionsRoot());
  const current = snapshotRegularFile(
    snapshot.path,
    snapshot.relative,
    snapshot.role,
  );
  if (!inside(root, current.realPath) || !sameLocalFile(snapshot, current))
    throw new Error(`Approved local source changed or escaped: ${snapshot.path}`);
}

function sameLocalFile(
  left: LocalFileSnapshot,
  right: LocalFileSnapshot,
): boolean {
  return (
    left.path === right.path &&
    left.relative === right.relative &&
    left.realPath === right.realPath &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.ancestors.length === right.ancestors.length &&
    left.ancestors.every((ancestor, index) => {
      const next = right.ancestors[index];
      return (
        next !== undefined &&
        ancestor.path === next.path &&
        ancestor.dev === next.dev &&
        ancestor.ino === next.ino &&
        ancestor.realPath === next.realPath &&
        ancestor.symbolicLink === next.symbolicLink
      );
    })
  );
}

function collectCompanionFiles(
  dir: string,
  file: string,
  roots: readonly string[],
): CompanionSnapshot {
  const rootReal = realpathSync(sessionsRoot());
  const files: LocalFileSnapshot[] = [];
  const dirs: string[] = [];
  const rootList: string[] = [];
  const filename = basename(file);
  const visit = (path: string): void => {
    const absolute = resolve(path);
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink())
      throw new Error(
        `Companion payload contains a symbolic link, refusing remote transfer: ${absolute}`,
      );
    const real = realpathSync(absolute);
    if (!inside(rootReal, real))
      throw new Error(`Companion escapes the session root: ${absolute}`);
    if (stat.isDirectory()) {
      dirs.push(absolute);
      for (const name of readdirSync(absolute).sort())
        visit(join(absolute, name));
      return;
    }
    if (!stat.isFile())
      throw new Error(`Unsupported companion entry: ${absolute}`);
    const relativePath = relative(resolve(dir), absolute)
      .split(sep)
      .join("/");
    if (
      !isSafeRemoteRelativePath(relativePath) ||
      !isAllowedCompanionRelativePath(relativePath, filename)
    )
      throw new Error(`Unsafe companion payload path: ${relativePath}`);
    files.push(snapshotRegularFile(absolute, relativePath, "companion"));
  };
  for (const root of roots) {
    const absolute = resolve(root);
    rootList.push(absolute);
    visit(absolute);
  }
  files.sort((a, b) => a.relative.localeCompare(b.relative));
  dirs.sort(
    (a, b) =>
      b.split(sep).length - a.split(sep).length || b.localeCompare(a),
  );
  return {
    files,
    roots: [...new Set(rootList)].sort(),
    dirs: [...new Set(dirs)],
  };
}

function recheckLocalPayload(
  source: string,
  snapshot: LocalPayloadSnapshot,
): string | undefined {
  try {
    const currentJsonl = snapshotRegularFile(
      source,
      snapshot.jsonl.relative,
      "jsonl",
    );
    if (!sameLocalFile(snapshot.jsonl, currentJsonl))
      return `local session file changed: ${source}`;
    const roots = safeCompanions(
      snapshot.dir,
      source,
      sessionsRoot(),
    );
    if (!roots)
      return `local companions are unavailable or unsafe: ${snapshot.dir}`;
    const current = collectCompanionFiles(snapshot.dir, source, roots);
    if (
      snapshot.companions.roots.length !== current.roots.length ||
      snapshot.companions.roots.some(
        (root, index) => root !== current.roots[index],
      )
    )
      return `local companion set changed: ${snapshot.dir}`;
    const before = new Map(
      snapshot.companions.files.map((entry) => [entry.relative, entry]),
    );
    for (const entry of current.files) {
      const previous = before.get(entry.relative);
      if (!previous)
        return `new local companion payload appeared: ${entry.path}`;
      if (!sameLocalFile(previous, entry))
        return `local companion changed: ${entry.path}`;
      before.delete(entry.relative);
    }
    if (before.size > 0) {
      const missing = [...before.values()][0]!;
      return `local companion payload disappeared: ${missing.path}`;
    }
    return undefined;
  } catch (error) {
    return `local source recheck failed: ${errorMessage(error)}`;
  }
}

function cleanupLocalPayload(
  snapshot: LocalPayloadSnapshot,
  report: ReportBuilder,
): void {
  for (const entry of snapshot.companions.files) {
    try {
      unlinkSync(entry.path);
    } catch (error) {
      report.mark(
        "retained",
        localItem(entry.path, "companion", `cleanup failed: ${errorMessage(error)}`),
      );
      fail(
        "cleanup",
        `Failed to remove local companion ${entry.path}: ${errorMessage(error)}`,
        error,
      );
    }
    report.complete(localItem(entry.path, "companion"));
  }
  for (const directory of snapshot.companions.dirs) {
    try {
      rmdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      report.mark(
        "residual",
        localItem(
          directory,
          "directory",
          `directory cleanup failed: ${errorMessage(error)}`,
        ),
      );
      fail(
        "cleanup",
        `Failed to remove local companion directory ${directory}: ${errorMessage(error)}`,
        error,
      );
    }
  }
  try {
    unlinkSync(snapshot.jsonl.path);
  } catch (error) {
    report.mark(
      "retained",
      localItem(
        snapshot.jsonl.path,
        "jsonl",
        `cleanup failed: ${errorMessage(error)}`,
      ),
    );
    fail(
      "cleanup",
      `Failed to remove local session ${snapshot.jsonl.path}: ${errorMessage(error)}`,
      error,
    );
  }
  report.complete(localItem(snapshot.jsonl.path, "jsonl"));
}

interface RemoteTarget {
  path: string;
  role: RemoteTransferRole;
  directoryRoot?: boolean;
}

function remoteTargetList(
  layout: RemoteSessionLayout,
  summary: RemoteSummary,
): RemoteTarget[] {
  const targets = new Map<string, RemoteTarget>();
  targets.set(layout.summaryPath, {
    path: layout.summaryPath,
    role: "summary",
  });
  targets.set(layout.jsonlPath, { path: layout.jsonlPath, role: "jsonl" });
  for (const entry of summary.companions) {
    const path = remotePathFor(layout, entry.path);
    targets.set(path, { path, role: "companion" });
  }
  for (const root of companionRootsFor(
    layout.filename,
    summary.companions.map((entry) => entry.path),
  )) {
    const path = remotePathFor(layout, root);
    if (!targets.has(path))
      targets.set(path, {
        path,
        role: "companion",
        directoryRoot: true,
      });
  }
  return [...targets.values()];
}

function localTargetList(
  layout: RemoteSessionLayout,
  summary: RemoteSummary,
): RemoteTarget[] {
  const targets = new Map<string, RemoteTarget>();
  targets.set(layout.localJsonlPath, {
    path: layout.localJsonlPath,
    role: "jsonl",
  });
  for (const entry of summary.companions) {
    const path = join(layout.localDir, ...entry.path.split("/"));
    targets.set(path, { path, role: "companion" });
  }
  for (const root of companionRootsFor(
    layout.filename,
    summary.companions.map((entry) => entry.path),
  )) {
    const path = join(layout.localDir, ...root.split("/"));
    if (!targets.has(path))
      targets.set(path, { path, role: "companion" });
  }
  return [...targets.values()];
}

type LocalTargetState = "missing" | "exists" | "unsafe";

function inspectLocalTarget(path: string, root: string): LocalTargetState {
  try {
    const rootAbs = resolve(root);
    const target = resolve(path);
    const part = relative(rootAbs, target);
    if (
      part === "" ||
      part === ".." ||
      part.startsWith(`..${sep}`) ||
      isAbsolute(part)
    )
      return "unsafe";
    const pieces = part.split(sep);
    let current = rootAbs;
    for (let index = 0; index < pieces.length; index++) {
      current = join(current, pieces[index]!);
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return "missing";
        return "unsafe";
      }
      if (stat.isSymbolicLink()) return "unsafe";
      if (index < pieces.length - 1 && !stat.isDirectory()) return "unsafe";
      if (index === pieces.length - 1) return "exists";
    }
    return "missing";
  } catch {
    return "unsafe";
  }
}

function markLocalTargetObservation(
  report: ReportBuilder,
  path: string,
  role: RemoteTransferRole,
  root: string,
  detail: string,
): void {
  const state = inspectLocalTarget(path, root);
  report.reclassify(
    state === "exists"
      ? "retained"
      : state === "missing"
        ? "missing"
        : "unconfirmed",
    localItem(path, role, detail),
  );
}

function markLocalSourceObservation(
  report: ReportBuilder,
  path: string,
  role: RemoteTransferRole,
  root: string,
  detail: string,
): void {
  let state: RemoteObservationState = "unconfirmed";
  const tree = twinInTree(path, root);
  if (tree.kind === "missing") state = "missing";
  else if (tree.kind === "inside") {
    try {
      const stat = lstatSync(path);
      if (!stat.isSymbolicLink() && stat.isFile()) state = "present";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") state = "missing";
    }
  }
  const category: ReportCategory =
    state === "present"
      ? "retained"
      : state === "missing"
        ? "missing"
        : "unconfirmed";
  report.reclassify(category, localItem(path, role, detail));
}

export function remoteRestoreTargetConflict(
  layout: RemoteSessionLayout,
  summary: RemoteSummary,
): { kind: "exists" | "unsafe"; path: string } | undefined {
  for (const target of localTargetList(layout, summary)) {
    const state = inspectLocalTarget(target.path, sessionsRoot());
    if (state !== "missing") return { kind: state, path: target.path };
  }
  return undefined;
}

function ensureManagedRoot(root: string): void {
  const rootAbs = resolve(root);
  let rootStat: ReturnType<typeof lstatSync> | undefined;
  try {
    rootStat = lstatSync(rootAbs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (rootStat?.isSymbolicLink()) {
    if (!statSync(rootAbs).isDirectory())
      throw new Error(`Sessions root is not a directory: ${rootAbs}`);
    return;
  }
  if (rootStat !== undefined) {
    if (!rootStat.isDirectory())
      throw new Error(`Sessions root is not a directory: ${rootAbs}`);
    return;
  }
  const parent = dirname(rootAbs);
  if (!statSync(parent).isDirectory())
    throw new Error(`Sessions root parent is not a directory: ${parent}`);
  try {
    mkdirSync(rootAbs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const created = lstatSync(rootAbs);
  if (created.isSymbolicLink() || !created.isDirectory())
    throw new Error(`Sessions root is unsafe: ${rootAbs}`);
}

function ensureSafeParentDirectories(parent: string, root: string): void {
  ensureManagedRoot(root);
  const rootAbs = resolve(root);
  const parentAbs = resolve(parent);
  const part = relative(rootAbs, parentAbs);
  if (
    part === ".." ||
    part.startsWith(`..${sep}`) ||
    isAbsolute(part)
  )
    throw new Error(`Restore target escapes the sessions root: ${parent}`);
  if (part === "") return;
  let current = rootAbs;
  for (const piece of part.split(sep)) {
    current = join(current, piece);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink())
        throw new Error(`Unsafe symbolic link in restore path: ${current}`);
      if (!stat.isDirectory())
        throw new Error(`Restore path component is not a directory: ${current}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        mkdirSync(current);
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST")
          throw mkdirError;
        const stat = lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory())
          throw new Error(
            `Restore path component is unsafe: ${current}`,
          );
      }
    }
  }
}

function installNoOverwrite(source: string, target: string): void {
  try {
    linkSync(source, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST")
      throw new Error(`Restore target already exists: ${target}`);
    if (code === "EXDEV")
      throw new Error(
        `Restore staging is not on the destination filesystem (EXDEV): ${source} -> ${target}`,
      );
    throw error;
  }
}

interface RemoteSourceSnapshot extends RemoteObservedAttributes {
  remotePath: string;
  role: RemoteTransferRole;
}

export function remoteAttributes(
  entry: RcloneLsjsonEntry,
): RemoteObservedAttributes {
  return {
    ...(typeof entry.Size === "number" && Number.isFinite(entry.Size)
      ? { size: entry.Size }
      : {}),
    ...(typeof entry.ModTime === "string" && entry.ModTime !== ""
      ? { modTime: entry.ModTime }
      : {}),
    ...(typeof entry.ID === "string" && entry.ID !== ""
      ? { version: entry.ID }
      : {}),
  };
}

function hasRemoteAttributes(attributes: RemoteObservedAttributes): boolean {
  return (
    attributes.size !== undefined ||
    attributes.modTime !== undefined ||
    attributes.version !== undefined
  );
}

async function snapshotRemoteSource(
  client: RcloneClient,
  layout: RemoteSessionLayout,
  summary: RemoteSummary,
  options: RcloneRunOptions,
  report: ReportBuilder,
  check?: InteractiveCheck,
  verifyIdentity?: (summary: RemoteSourceSnapshot, body: RemoteSourceSnapshot) => void,
): Promise<RemoteSourceSnapshot[]> {
  const entries: Array<{ remotePath: string; role: RemoteTransferRole }> = [
    { remotePath: layout.summaryPath, role: "summary" },
    { remotePath: layout.jsonlPath, role: "jsonl" },
    ...summary.companions.map((entry) => ({
      remotePath: remotePathFor(layout, entry.path),
      role: "companion" as const,
    })),
  ];
  const snapshots: RemoteSourceSnapshot[] = [];
  const markUninspected = (start: number, detail: string): void => {
    for (const entry of entries.slice(start))
      markRemoteObservation(
        report,
        entry.remotePath,
        entry.role,
        "unconfirmed",
        detail,
      );
  };
  markUninspected(0, "not yet inspected during restore preflight");
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    let value: RcloneLsjsonEntry | undefined;
    try {
      value = await client.stat(entry.remotePath, options);
    } catch (error) {
      if (check && entry.role === "companion")
        check.failure ??= new CompanionFailure(
          { layout, summary }, `Cannot verify ${entry.remotePath}`, false,
        );
      markRemoteObservation(
        report,
        entry.remotePath,
        entry.role,
        "unconfirmed",
        `stat failed during restore preflight: ${errorMessage(error)}`,
      );
      markUninspected(
        index + 1,
        "not inspected after an earlier restore preflight failure",
      );
      throw new Error(
        `Remote source stat failed: ${entry.remotePath}: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    // Keep the first definite observation even if a later stat fails. The
    // transfer report still records every observed and uninspected path.
    if (check && entry.role === "companion" && !check.failure?.definite) {
      const companion = summary.companions[index - 2]!;
      const target = check.inspecting ?? { layout, summary };
      if (!value || value.IsDir)
        check.failure = new CompanionFailure(target, `Missing remote payload: ${companion.path}`);
      else if (!comparableSize(value.Size)) {
        check.failure = new CompanionFailure(target, `Cannot verify size: ${companion.path}`, false);
        markRemoteObservation(report, entry.remotePath, entry.role, "unconfirmed", check.failure.reason);
        markUninspected(index + 1, "not inspected after an earlier restore preflight failure");
        throw check.failure;
      } else if (value.Size !== companion.size)
        check.failure = new CompanionFailure(target, `Remote payload size mismatch: ${companion.path}`);
    }
    if (!value) {
      markRemoteObservation(
        report,
        entry.remotePath,
        entry.role,
        "missing",
        "remote path confirmed missing during restore preflight",
      );
      markUninspected(
        index + 1,
        "not inspected after an earlier restore preflight failure",
      );
      throw new Error(`Remote source is missing: ${entry.remotePath}`);
    }
    if (value.IsDir === true) {
      markRemoteObservation(
        report,
        entry.remotePath,
        entry.role,
        "present",
        "remote path is present as a directory, not the expected file",
      );
      markUninspected(
        index + 1,
        "not inspected after an earlier restore preflight failure",
      );
      throw new Error(`Remote source is not a file: ${entry.remotePath}`);
    }
    const attributes = remoteAttributes(value);
    if (!hasRemoteAttributes(attributes)) {
      markRemoteObservation(
        report,
        entry.remotePath,
        entry.role,
        "unconfirmed",
        "remote file was present but attributes were unavailable during restore preflight",
      );
      markUninspected(
        index + 1,
        "not inspected after an earlier restore preflight failure",
      );
      throw new Error(
        `Remote source attributes are unavailable: ${entry.remotePath}`,
      );
    }
    markRemoteObservation(
      report,
      entry.remotePath,
      entry.role,
      "present",
      "observed present during restore preflight",
    );
    snapshots.push({
      remotePath: entry.remotePath,
      role: entry.role,
      ...attributes,
    });
    // A stale body must not turn an obsolete companion path into a cached anomaly.
    if (entry.role === "jsonl" && check)
      verifyIdentity?.(snapshots[0]!, snapshots[1]!);
  }
  // Successful observations follow the manifest order: summary, body, companions.
  // Validate sizes only after every stat, so failures still report uninspected paths.
  const jsonl = snapshots[1]!;
  if (jsonl.size !== undefined && jsonl.size !== summary.jsonl.size)
    throw new Error(
      `Remote body size ${jsonl.size} does not match summary size ${summary.jsonl.size}: ${layout.jsonlPath}`,
    );
  for (const [index, entry] of summary.companions.entries()) {
    const snapshot = snapshots[index + 2]!;
    if (snapshot.size !== undefined && snapshot.size !== entry.size)
      throw new Error(
        `Remote companion size ${snapshot.size} does not match summary size ${entry.size}: ${snapshot.remotePath}`,
      );
  }
  return snapshots;
}

interface RemoteRecheckObservation {
  remotePath: string;
  role: RemoteTransferRole;
  state: RemoteObservationState;
  detail: string;
}

interface RemoteRecheckFailure {
  message: string;
  observations: RemoteRecheckObservation[];
}

async function recheckRemoteSource(
  client: RcloneClient,
  snapshots: readonly RemoteSourceSnapshot[],
  options: RcloneRunOptions,
): Promise<RemoteRecheckFailure | undefined> {
  const observations: RemoteRecheckObservation[] = [];
  const failureAt = (
    index: number,
    current: RemoteRecheckObservation,
  ): RemoteRecheckFailure => ({
    message: current.detail,
    observations: [
      ...observations,
      current,
      ...snapshots.slice(index + 1).map((snapshot) => ({
        remotePath: snapshot.remotePath,
        role: snapshot.role,
        state: "unconfirmed" as const,
        detail: "not rechecked after an earlier remote source mismatch",
      })),
    ],
  });
  for (let index = 0; index < snapshots.length; index++) {
    const snapshot = snapshots[index]!;
    let value: RcloneLsjsonEntry | undefined;
    try {
      value = await client.stat(snapshot.remotePath, options);
    } catch (error) {
      return failureAt(index, {
        remotePath: snapshot.remotePath,
        role: snapshot.role,
        state: "unconfirmed",
        detail: `cannot recheck remote ${snapshot.remotePath}: ${errorMessage(error)}`,
      });
    }
    if (!value)
      return failureAt(index, {
        remotePath: snapshot.remotePath,
        role: snapshot.role,
        state: "missing",
        detail: `remote source is missing: ${snapshot.remotePath}`,
      });
    if (value.IsDir === true)
      return failureAt(index, {
        remotePath: snapshot.remotePath,
        role: snapshot.role,
        state: "present",
        detail: `remote source changed to a directory: ${snapshot.remotePath}`,
      });
    const attributes = remoteAttributes(value);
    if (!hasRemoteAttributes(attributes))
      return failureAt(index, {
        remotePath: snapshot.remotePath,
        role: snapshot.role,
        state: "unconfirmed",
        detail: `remote attributes unavailable: ${snapshot.remotePath}`,
      });
    const changes: string[] = [];
    if (snapshot.size !== undefined && attributes.size !== snapshot.size)
      changes.push("remote size changed");
    if (
      snapshot.modTime !== undefined &&
      attributes.modTime !== snapshot.modTime
    )
      changes.push("remote modification time changed");
    if (
      snapshot.version !== undefined &&
      attributes.version !== snapshot.version
    )
      changes.push("remote version changed");
    if (changes.length > 0)
      return failureAt(index, {
        remotePath: snapshot.remotePath,
        role: snapshot.role,
        state: "present",
        detail: `${changes.join(", ")}: ${snapshot.remotePath}`,
      });
    observations.push({
      remotePath: snapshot.remotePath,
      role: snapshot.role,
      state: "present",
      detail: "observed present and unchanged during remote source recheck",
    });
  }
  return undefined;
}

function verifyStagedPayload(
  layout: RemoteSessionLayout,
  summary: RemoteSummary,
  stagingRoot: string,
  stagingJsonl: string,
  stagingCompanions: ReadonlyMap<string, string>,
): void {
  const rootReal = realpathSync(stagingRoot);
  const verifyRegular = (path: string, expectedSize: number): void => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile())
      throw new Error(`Staged payload is not a regular file: ${path}`);
    const real = realpathSync(path);
    if (!inside(rootReal, real))
      throw new Error(`Staged payload escapes the staging directory: ${path}`);
    if (stat.size !== expectedSize)
      throw new Error(
        `Staged payload size ${stat.size} does not match summary size ${expectedSize}: ${path}`,
      );
  };
  verifyRegular(stagingJsonl, summary.jsonl.size);
  for (const entry of summary.companions) {
    const stagingPath = stagingCompanions.get(entry.path);
    if (!stagingPath)
      throw new Error(`Missing staged companion: ${entry.path}`);
    verifyRegular(stagingPath, entry.size);
  }
  const downloadedStat = lstatSync(stagingJsonl);
  const summaryModified =
    summary.modified === null ? undefined : new Date(summary.modified);
  let info: LiteSessionInfo | undefined;
  try {
    if (
      summaryModified !== undefined &&
      Number.isFinite(summaryModified.getTime())
    ) {
      // Use the summary timestamp only as the parser's filesystem fallback;
      // usable header/message timestamps still determine modified from content.
      utimesSync(stagingJsonl, downloadedStat.atime, summaryModified);
    }
    info = readLiteSessionInfoSync(stagingJsonl, stagingRoot);
  } finally {
    if (
      summaryModified !== undefined &&
      Number.isFinite(summaryModified.getTime())
    )
      utimesSync(stagingJsonl, downloadedStat.atime, downloadedStat.mtime);
  }
  if (!info || info.uncertifiableTail)
    throw new Error(
      `Downloaded session format is invalid for ${layout.jsonlPath}`,
    );
  if (!summaryMatchesInfo(summary, info))
    throw new Error(
      `Downloaded session does not match the remote summary: ${layout.jsonlPath}`,
    );
}

type ArchiveSource = { path: string; role: "jsonl" | "companion" };

function archiveTimestamp(options: RemoteArchiveOptions): string {
  const chosen = options.archivedAt ?? options.now ?? new Date();
  const archivedDate = chosen instanceof Date ? chosen : new Date(chosen);
  if (!Number.isFinite(archivedDate.getTime()))
    fail("preflight", "Invalid archivedAt timestamp");
  return archivedDate.toISOString();
}

function prepareRemoteArchive(
  location: RcloneArchiveLocation,
  sourcePath: string,
  options: RemoteArchiveOptions,
  archiveSources: ArchiveSource[],
): RemoteArchiveSourcePlan {
  if (!hostCapabilities().jsonl)
    fail("preflight", "Safe session access is unavailable on this host");
  if (
    !isSessionName(basename(sourcePath)) ||
    underRoot(sessionsRoot(), sourcePath) === undefined ||
    !regularSession(sourcePath, sessionsRoot())
  )
    fail("preflight", `Not a live regular session file: ${sourcePath}`);
  archiveSources.push({ path: sourcePath, role: "jsonl" });
  if (
    options.expectedIdentity !== undefined &&
    !matchesIdentity(sourcePath, options.expectedIdentity)
  )
    fail("preflight", `Session identity changed: ${sourcePath}`);
  if (
    options.protect !== undefined &&
    options.protect.some((path) => sameFile(path, sourcePath))
  )
    fail("preflight", `Protected session cannot be archived: ${sourcePath}`);
  const dir = dirname(sourcePath);
  const layout = localSessionLayout(location, sourcePath);
  const prepared = options.prepared;
  if (prepared) {
    const { snapshot, summary } = prepared;
    if (
      prepared.source !== sourcePath ||
      prepared.layout.jsonlPath !== layout.jsonlPath
    )
      fail("preflight", `Session identity changed: ${sourcePath}`);
    for (const entry of snapshot.companions.files)
      archiveSources.push({ path: entry.path, role: "companion" });
    const changed = recheckLocalPayload(sourcePath, snapshot);
    if (changed)
      fail(
        "preflight",
        `Session content changed since archive planning: ${sourcePath}; ${changed}`,
      );
    if (
      options.protect &&
      hasProtectedCompanion(snapshot.companions.roots, options.protect)
    )
      fail(
        "preflight",
        `A protected companion cannot be archived: ${sourcePath}`,
      );
    return {
      ...prepared,
      summary: { ...summary, archivedAt: archiveTimestamp(options) },
    };
  }
  const companions = safeCompanions(dir, sourcePath, sessionsRoot());
  if (!companions)
    fail(
      "preflight",
      `Companion paths are unsafe or unavailable for ${sourcePath}`,
    );
  if (
    options.protect !== undefined &&
    hasProtectedCompanion(companions, options.protect)
  )
    fail(
      "preflight",
      `A protected companion cannot be archived: ${sourcePath}`,
    );
  const companionSnapshot = collectCompanionFiles(dir, sourcePath, companions);
  archiveSources.push(
    ...companionSnapshot.files.map((entry) => ({
      path: entry.path,
      role: "companion" as const,
    })),
  );
  const jsonlBefore = snapshotRegularFile(
    sourcePath,
    layout.jsonlRelative,
    "jsonl",
  );
  if (
    options.expectedAttributes &&
    (jsonlBefore.size !== options.expectedAttributes.size ||
      jsonlBefore.mtimeMs !== options.expectedAttributes.mtimeMs)
  )
    fail(
      "preflight",
      `Session content changed since archive planning: ${sourcePath}`,
    );
  const info = readLiteSessionInfoSync(sourcePath, sessionsRoot());
  if (!info || info.uncertifiableTail)
    fail("preflight", `Session format cannot be certified: ${sourcePath}`);
  const jsonlAfter = snapshotRegularFile(
    sourcePath,
    layout.jsonlRelative,
    "jsonl",
  );
  if (
    !sameLocalFile(jsonlBefore, jsonlAfter) ||
    info.identity.realPath !== jsonlBefore.realPath ||
    info.identity.dev !== jsonlBefore.dev ||
    info.identity.ino !== jsonlBefore.ino ||
    info.identity.size !== jsonlBefore.size ||
    info.identity.mtimeMs !== jsonlBefore.mtimeMs
  )
    fail(
      "preflight",
      `Session changed while preparing the remote archive: ${sourcePath}`,
    );
  const summary = summaryFromInfo(
    info,
    layout,
    archiveTimestamp(options),
    jsonlBefore.size,
    companionSnapshot.files.map((entry) => ({
      path: entry.relative,
      size: entry.size,
    })),
  );
  validateRemoteSummaryForLayout(summary, layout);
  const snapshot: LocalPayloadSnapshot = {
    dir,
    jsonl: jsonlBefore,
    companions: companionSnapshot,
  };
  return { source: sourcePath, layout, summary, snapshot };
}

async function checkArchiveTargets(
  client: RcloneClient,
  { layout, summary }: RemoteArchiveSourcePlan,
  runOptions: RcloneRunOptions,
  report?: ReportBuilder,
): Promise<void> {
  for (const target of remoteTargetList(layout, summary)) {
    let existing: RcloneLsjsonEntry | undefined;
    try {
      existing = await client.stat(target.path, runOptions);
    } catch (error) {
      fail(
        "conflict",
        `Failed to inspect remote target ${target.path}: ${errorMessage(error)}`,
        error,
      );
    }
    if (existing !== undefined) {
      let emptyCompanionDirectory = false;
      if (target.directoryRoot === true && existing.IsDir === true) {
        let entries: RcloneLsjsonEntry[];
        try {
          entries = await client.lsjson(target.path, {
            ...runOptions,
            recursive: true,
            filesOnly: true,
            noMimeType: true,
          });
        } catch (error) {
          report?.mark(
            "retained",
            remoteItem(
              target.path,
              target.role,
              "existing target; directory could not be inspected",
            ),
          );
          fail(
            "conflict",
            `Failed to inspect remote companion directory ${target.path}: ${errorMessage(error)}`,
            error,
          );
        }
        emptyCompanionDirectory = entries.length === 0;
      }
      if (!emptyCompanionDirectory) {
        report?.mark(
          "retained",
          remoteItem(
            target.path,
            target.role,
            "existing target; not overwritten",
          ),
        );
        fail("conflict", `Remote target already exists: ${target.path}`);
      }
    }
  }
}

/** Read-only destination and source preflight for one planned live archive. */
export async function preflightRemoteArchiveSource(
  client: RcloneClient,
  location: RcloneArchiveLocation,
  file: string,
  options: Pick<
    RemoteArchiveOptions,
    | "expectedIdentity"
    | "expectedAttributes"
    | "protect"
    | "signal"
    | "timeoutMs"
    | "env"
  > = {},
): Promise<RemoteArchiveSourcePlan> {
  const plan = prepareRemoteArchive(location, resolve(file), options, []);
  await checkArchiveTargets(client, plan, runOptionsFrom(options));
  return plan;
}

export async function archiveSessionToRemote(
  client: RcloneClient,
  location: RcloneArchiveLocation,
  file: string,
  options: RemoteArchiveOptions = {},
): Promise<RemoteArchiveResult> {
  const report = new ReportBuilder("archive");
  let phase: RemoteTransferPhase = "preflight";
  let tempDir: string | undefined;
  let succeeded = false;
  const runOptions = runOptionsFrom(options);
  const sourcePath = resolve(file);
  const archiveSources: ArchiveSource[] = [];
  try {
    let cleanupFailure: { detail: string; cause: unknown } | undefined;
    let result: RemoteArchiveResult | undefined;
    try {
      const plan = prepareRemoteArchive(
        location,
        sourcePath,
        options,
        archiveSources,
      );
      const { layout, summary, snapshot } = plan;
      const companionSnapshot = snapshot.companions;
      phase = "conflict";
      await checkArchiveTargets(client, plan, runOptions, report);

      phase = "upload";
      try {
        verifyApprovedLocalFile(snapshot.jsonl);
        await client.copyto(sourcePath, layout.jsonlPath, {
          ...runOptions,
          payload: true,
        });
      } catch (error) {
        report.mark(
          "unconfirmed",
          remoteItem(
            layout.jsonlPath,
            "jsonl",
            `transfer failed: ${errorMessage(error)}`,
          ),
        );
        fail(
          "upload",
          `Failed to upload session body to ${layout.jsonlPath}: ${errorMessage(error)}`,
          error,
        );
      }
      report.complete(remoteItem(layout.jsonlPath, "jsonl"));

      for (const entry of companionSnapshot.files) {
        const remotePath = remotePathFor(layout, entry.relative);
        try {
          verifyApprovedLocalFile(entry);
          await client.copyto(entry.path, remotePath, {
            ...runOptions,
            payload: true,
          });
        } catch (error) {
          report.mark(
            "unconfirmed",
            remoteItem(
              remotePath,
              "companion",
              `transfer failed: ${errorMessage(error)}`,
            ),
          );
          fail(
            "upload",
            `Failed to upload companion ${entry.relative} to ${remotePath}: ${errorMessage(error)}`,
            error,
          );
        }
        report.complete(remoteItem(remotePath, "companion"));
      }

      phase = "summary";
      tempDir = mkdtempSync(join(tmpdir(), "pi-sessions-remote-summary-"));
      const tempSummary = join(tempDir, layout.summaryRelative);
      writeFileSync(tempSummary, serializeRemoteSummary(summary), {
        mode: 0o600,
      });
      try {
        await client.copyto(tempSummary, layout.summaryPath, runOptions);
      } catch (error) {
        report.mark(
          "unconfirmed",
          remoteItem(
            layout.summaryPath,
            "summary",
            `summary publish failed: ${errorMessage(error)}`,
          ),
        );
        fail(
          "summary",
          `Failed to publish remote summary ${layout.summaryPath}: ${errorMessage(error)}`,
          error,
        );
      }
      report.complete(remoteItem(layout.summaryPath, "summary"));

      phase = "recheck";
      const changed = recheckLocalPayload(sourcePath, snapshot);
      if (changed !== undefined) {
        fail(
          "recheck",
          `Local source changed before cleanup; remote archive is complete: ${changed}`,
        );
      }

      phase = "cleanup";
      cleanupLocalPayload(snapshot, report);
      result = {
        operation: "archive",
        source: sourcePath,
        layout,
        summary,
        uploaded: {
          jsonl: layout.jsonlPath,
          summary: layout.summaryPath,
          companions: companionSnapshot.files.map((entry) =>
            remotePathFor(layout, entry.relative),
          ),
        },
        report: report.success(
          "complete",
          "remote summary published and local source removed",
        ),
      };
      succeeded = true;
    } finally {
      if (tempDir !== undefined) {
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch (error) {
          report.mark(
            "residual",
            localItem(
              tempDir,
              "staging",
              `temporary summary cleanup failed: ${errorMessage(error)}`,
            ),
          );
          if (succeeded)
            cleanupFailure = {
              detail: `Temporary summary cleanup failed: ${errorMessage(error)}`,
              cause: error,
            };
        }
      }
    }
    if (cleanupFailure !== undefined)
      fail("cleanup", cleanupFailure.detail, cleanupFailure.cause);
    if (result === undefined)
      fail("cleanup", "Remote archive did not produce a result");
    return result;
  } catch (error) {
    if (error instanceof RemoteTransferError) throw error;
    const failure =
      error instanceof TransferFailure
        ? error
        : new TransferFailure(phase, errorMessage(error), error);
    for (const source of archiveSources) {
      if (report.isCompleted(localItem(source.path, source.role))) continue;
      markLocalSourceObservation(
        report,
        source.path,
        source.role,
        sessionsRoot(),
        "local source observation at archive failure",
      );
    }
    throw report.error(failure.phase, failure.message, failure.causeValue);
  }
}

export async function restoreSessionFromRemote(
  client: RcloneClient,
  location: RcloneArchiveLocation,
  key: RemoteSessionKey,
  options: RemoteRestoreOptions = {},
): Promise<RemoteRestoreResult> {
  const report = new ReportBuilder("restore");
  let phase: RemoteTransferPhase = "preflight";
  let stagingDir: string | undefined;
  let createdLiveDir: string | undefined;
  let succeeded = false;
  let restoreTargets: Array<{ path: string; role: RemoteTransferRole }>;
  let remoteTargets: Array<{ path: string; role: RemoteTransferRole }> = [];
  const layout = remoteSessionLayout(location, key);
  restoreTargets = [{ path: layout.localJsonlPath, role: "jsonl" }];
  remoteTargets = [
    { path: layout.summaryPath, role: "summary" },
    { path: layout.jsonlPath, role: "jsonl" },
  ];
  const runOptions = runOptionsFrom(options);
  try {
    let cleanupFailure: { detail: string; cause: unknown } | undefined;
    let result: RemoteRestoreResult | undefined;
    try {
      markRemoteObservation(
        report,
        layout.summaryPath,
        "summary",
        "unconfirmed",
        "summary has not yet been inspected",
      );
      markRemoteObservation(
        report,
        layout.jsonlPath,
        "jsonl",
        "unconfirmed",
        "not inspected because the remote summary is not yet verified",
      );
      report.mark(
        "unconfirmed",
        localItem(
          layout.localJsonlPath,
          "jsonl",
          "final local target not inspected before remote summary preflight",
        ),
      );
      let summary: RemoteSummary;
      let summaryFile: RemoteObservedAttributes;
      try {
        const observed = await readObservedRemoteSummary(
          client,
          layout,
          runOptions,
        );
        summary = observed.summary;
        summaryFile = observed.summaryFile;
      } catch (error) {
        const detail = errorMessage(error);
        const state: RemoteObservationState = detail.startsWith(
          "Remote summary is missing:",
        )
          ? "missing"
          : detail.startsWith("Remote summary is not a file:")
            ? "present"
            : "unconfirmed";
        markRemoteObservation(
          report,
          layout.summaryPath,
          "summary",
          state,
          `summary preflight failed: ${detail}`,
        );
        fail(
          "preflight",
          `Failed to read remote summary ${layout.summaryPath}: ${detail}`,
          error,
        );
      }
      markRemoteObservation(
        report,
        layout.summaryPath,
        "summary",
        "present",
        "observed present while reading the remote summary",
      );
      remoteTargets = [
        { path: layout.summaryPath, role: "summary" },
        { path: layout.jsonlPath, role: "jsonl" },
        ...summary.companions.map((entry) => ({
          path: remotePathFor(layout, entry.path),
          role: "companion" as const,
        })),
      ];
      restoreTargets = localTargetList(layout, summary);
      for (const entry of summary.companions)
        markRemoteObservation(
          report,
          remotePathFor(layout, entry.path),
          "companion",
          "unconfirmed",
          "not yet inspected during restore preflight",
        );
      if (options.expected) {
        try {
          assertExpectedRemoteIdentity({
            expected: options.expected,
            location,
            layout,
            summary,
            summaryFile,
          });
        } catch (error) {
          fail(
            "preflight",
            `Remote summary does not match the planned identity: ${errorMessage(error)}`,
            error,
          );
        }
      }

      try {
        await assertRemoteCompanionOwnership(
          client,
          layout,
          summary,
          runOptions,
          options.interactive,
        );
      } catch (error) {
        fail(
          "preflight",
          `Remote companion ownership cannot be verified for ${layout.jsonlPath}: ${errorMessage(error)}`,
          error,
        );
      }

      phase = "conflict";
      for (const target of restoreTargets) {
        const state = inspectLocalTarget(target.path, sessionsRoot());
        if (state === "exists") {
          report.mark(
            "retained",
            localItem(
              target.path,
              target.role,
              "existing target; not overwritten",
            ),
          );
          fail("conflict", `Local restore target already exists: ${target.path}`);
        }
        if (state === "unsafe") {
          report.mark(
            "residual",
            localItem(target.path, target.role, "unsafe target path"),
          );
          fail("conflict", `Local restore target path is unsafe: ${target.path}`);
        }
      }

      phase = "preflight";
      const verifyIdentity = (
        snapshotSummary: RemoteSourceSnapshot,
        body: RemoteSourceSnapshot,
      ) => {
        if (!sameObservedAttributes(summaryFile, snapshotSummary))
          throw new Error(
            `Remote summary changed after it was read: ${layout.summaryPath}`,
          );
        if (
          options.expected?.jsonl &&
          !matchesPlannedAttributes(options.expected.jsonl, body)
        )
          throw new Error(
            `Remote session body changed since planning: ${layout.jsonlPath}`,
          );
      };
      let remoteSnapshots: RemoteSourceSnapshot[];
      try {
        remoteSnapshots = await snapshotRemoteSource(
          client,
          layout,
          summary,
          runOptions,
          report,
          options.interactive,
          verifyIdentity,
        );
        if (!options.interactive)
          verifyIdentity(remoteSnapshots[0]!, remoteSnapshots[1]!);
      } catch (error) {
        fail(
          "preflight",
          `Remote source cannot be verified: ${errorMessage(error)}`,
          error,
        );
      }

      beginInteractiveWrite(options.interactive, { layout, summary });
      phase = "install";
      const liveDir = layout.localDir;
      const liveDirState = inspectLocalTarget(liveDir, sessionsRoot());
      if (liveDirState === "unsafe")
        fail("install", `Local session directory is unsafe: ${liveDir}`);
      if (liveDirState === "exists") {
        const stat = lstatSync(liveDir);
        if (stat.isSymbolicLink() || !stat.isDirectory())
          fail(
            "install",
            `Local session directory is not a directory: ${liveDir}`,
          );
      } else {
        try {
          ensureSafeParentDirectories(liveDir, sessionsRoot());
          createdLiveDir = liveDir;
        } catch (error) {
          fail(
            "install",
            `Failed to prepare local session directory ${liveDir}: ${errorMessage(error)}`,
            error,
          );
        }
      }

      phase = "download";
      stagingDir = mkdtempSync(join(liveDir, ".pi-sessions-restore-"));
      chmodSync(stagingDir, 0o700);
      const stagingJsonl = join(stagingDir, layout.filename);
      try {
        await client.copyto(layout.jsonlPath, stagingJsonl, {
          ...runOptions,
          payload: true,
        });
      } catch (error) {
        fail(
          "download",
          `Failed to download remote session ${layout.jsonlPath}: ${errorMessage(error)}`,
          error,
        );
      }
      const stagingCompanions = new Map<string, string>();
      for (const entry of summary.companions) {
        const stagingPath = join(stagingDir, ...entry.path.split("/"));
        mkdirSync(dirname(stagingPath), { recursive: true });
        const remotePath = remotePathFor(layout, entry.path);
        try {
          await client.copyto(remotePath, stagingPath, {
            ...runOptions,
            payload: true,
          });
        } catch (error) {
          fail(
            "download",
            `Failed to download remote companion ${remotePath}: ${errorMessage(error)}`,
            error,
          );
        }
        stagingCompanions.set(entry.path, stagingPath);
      }

      phase = "verify";
      try {
        verifyStagedPayload(
          layout,
          summary,
          stagingDir,
          stagingJsonl,
          stagingCompanions,
        );
        await assertStagedCompanionOwnership(
          layout,
          summary,
          stagingCompanions,
        );
      } catch (error) {
        fail(
          "verify",
          `Downloaded session verification failed: ${errorMessage(error)}`,
          error,
        );
      }

      phase = "install";
      const installedCompanions: string[] = [];
      for (const entry of summary.companions) {
        const target = join(liveDir, ...entry.path.split("/"));
        const state = inspectLocalTarget(target, sessionsRoot());
        if (state === "exists") {
          report.mark(
            "retained",
            localItem(target, "companion", "existing target; not overwritten"),
          );
          fail("install", `Restore target already exists: ${target}`);
        }
        if (state === "unsafe")
          fail("install", `Restore target path is unsafe: ${target}`);
        const stagingPath = stagingCompanions.get(entry.path)!;
        try {
          ensureSafeParentDirectories(dirname(target), sessionsRoot());
          installNoOverwrite(stagingPath, target);
        } catch (error) {
          markLocalTargetObservation(
            report,
            target,
            "companion",
            sessionsRoot(),
            `install failed; target observation: ${errorMessage(error)}`,
          );
          fail(
            "install",
            `Failed to install local companion ${target}: ${errorMessage(error)}`,
            error,
          );
        }
        report.complete(localItem(target, "companion"));
        installedCompanions.push(target);
      }
      const liveJsonl = layout.localJsonlPath;
      const jsonlState = inspectLocalTarget(liveJsonl, sessionsRoot());
      if (jsonlState === "exists") {
        report.mark(
          "retained",
          localItem(liveJsonl, "jsonl", "existing target; not overwritten"),
        );
        fail("install", `Restore target already exists: ${liveJsonl}`);
      }
      if (jsonlState === "unsafe")
        fail("install", `Restore target path is unsafe: ${liveJsonl}`);
      try {
        ensureSafeParentDirectories(liveDir, sessionsRoot());
        installNoOverwrite(stagingJsonl, liveJsonl);
      } catch (error) {
        markLocalTargetObservation(
          report,
          liveJsonl,
          "jsonl",
          sessionsRoot(),
          `install failed; target observation: ${errorMessage(error)}`,
        );
        fail(
          "install",
          `Failed to install local session ${liveJsonl}: ${errorMessage(error)}`,
          error,
        );
      }
      report.complete(localItem(liveJsonl, "jsonl"));
      const installedSnapshot = snapshotRegularFile(
        liveJsonl,
        layout.jsonlRelative,
        "jsonl",
      );
      const installedIdentity = {
        path: installedSnapshot.path,
        realPath: installedSnapshot.realPath,
        dev: installedSnapshot.dev,
        ino: installedSnapshot.ino,
      };
      const sdkHeaderId = readSdkHeaderId(liveJsonl, installedIdentity);
      if (sdkHeaderId === undefined)
        fail("install", `Installed session header is not readable: ${liveJsonl}`);

      phase = "recheck";
      const changed = await recheckRemoteSource(
        client,
        remoteSnapshots,
        runOptions,
      );
      if (changed !== undefined) {
        for (const observation of changed.observations)
          markRemoteObservation(
            report,
            observation.remotePath,
            observation.role,
            observation.state,
            observation.detail,
          );
        fail(
          "recheck",
          `Remote source changed or could not be rechecked before cleanup; local install is complete: ${changed.message}`,
        );
      }

      phase = "cleanup";
      const remoteCleanup: Array<{
        path: string;
        role: RemoteTransferRole;
      }> = [
        ...summary.companions.map((entry) => ({
          path: remotePathFor(layout, entry.path),
          role: "companion" as const,
        })),
        { path: layout.jsonlPath, role: "jsonl" },
        { path: layout.summaryPath, role: "summary" },
      ];
      for (const entry of remoteCleanup) {
        try {
          await client.deletefile(entry.path, runOptions);
        } catch (error) {
          let state: "missing" | "present" | "unknown";
          try {
            const current = await client.stat(entry.path, runOptions);
            state = current === undefined ? "missing" : "present";
          } catch {
            state = "unknown";
          }
          if (state === "missing") {
            report.complete(
              remoteItem(
                entry.path,
                entry.role,
                `remote path confirmed removed after cleanup error: ${errorMessage(error)}`,
              ),
            );
            fail(
              "cleanup",
              `Remote delete failed for ${entry.path} even though the path was confirmed removed; local installation is complete: ${errorMessage(error)}`,
              error,
            );
          }
          if (state === "present") {
            report.mark(
              "retained",
              remoteItem(
                entry.path,
                entry.role,
                `cleanup failed; remote source retained: ${errorMessage(error)}`,
              ),
            );
            fail(
              "cleanup",
              `Failed to remove remote source ${entry.path}; remote source is confirmed retained: ${errorMessage(error)}`,
              error,
            );
          }
          report.reclassify(
            "unconfirmed",
            remoteItem(
              entry.path,
              entry.role,
              `cleanup failed; remote removal could not be confirmed: ${errorMessage(error)}`,
            ),
          );
          fail(
            "cleanup",
            `Failed to confirm remote source removal after cleanup error ${entry.path}: ${errorMessage(error)}`,
            error,
          );
        }
        report.complete(remoteItem(entry.path, entry.role));
      }

      const resultValue: RemoteRestoreResult = {
        operation: "restore",
        layout,
        summary,
        installed: {
          jsonl: liveJsonl,
          companions: installedCompanions,
          identity: installedIdentity,
          sdkHeaderId,
        },
        removed: {
          jsonl: layout.jsonlPath,
          summary: layout.summaryPath,
          companions: summary.companions.map((entry) =>
            remotePathFor(layout, entry.path),
          ),
        },
        report: report.success(
          "complete",
          "local files installed and remote source removed",
        ),
      };
      result = resultValue;
      succeeded = true;
    } finally {
      if (stagingDir !== undefined) {
        try {
          rmSync(stagingDir, { recursive: true, force: true });
        } catch (error) {
          report.mark(
            "residual",
            localItem(
              stagingDir,
              "staging",
              `staging cleanup failed: ${errorMessage(error)}`,
            ),
          );
          if (succeeded)
            cleanupFailure = {
              detail: `Staging cleanup failed: ${errorMessage(error)}`,
              cause: error,
            };
        }
      }
      if (createdLiveDir !== undefined) {
        try {
          rmdirSync(createdLiveDir);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOENT") {
            report.mark(
              "residual",
              localItem(
                createdLiveDir,
                "target",
                `empty session directory cleanup failed: ${errorMessage(error)}`,
              ),
            );
          }
        }
      }
    }
    if (cleanupFailure !== undefined)
      fail("cleanup", cleanupFailure.detail, cleanupFailure.cause);
    if (result === undefined)
      fail("cleanup", "Remote restore did not produce a result");
    return result;
  } catch (error) {
    if (error instanceof RemoteTransferError) throw error;
    const failure =
      error instanceof TransferFailure
        ? error
        : new TransferFailure(phase, errorMessage(error), error);
    for (const target of restoreTargets) {
      if (report.isCompleted(localItem(target.path, target.role))) continue;
      markLocalTargetObservation(
        report,
        target.path,
        target.role,
        sessionsRoot(),
        "final target observation after staging cleanup",
      );
    }
    if (["download", "verify", "install"].includes(failure.phase)) {
      for (const target of remoteTargets) {
        try {
          const current = await client.stat(target.path, runOptions);
          markRemoteObservation(
            report,
            target.path,
            target.role,
            current === undefined ? "missing" : "present",
            current === undefined
              ? "confirmed missing during failure report"
              : "confirmed present during failure report",
          );
        } catch (statError) {
          markRemoteObservation(
            report,
            target.path,
            target.role,
            "unconfirmed",
            `could not confirm remote state during failure report: ${errorMessage(statError)}`,
          );
        }
      }
    }
    throw report.error(failure.phase, failure.message, failure.causeValue);
  }
}
