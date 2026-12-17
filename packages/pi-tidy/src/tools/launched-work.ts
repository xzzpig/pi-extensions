/**
 * Work a tool call launches that reports back after the call has ended: a
 * pi-processes job (a dev server, a test watcher), a billion-context sub-agent,
 * or a job of any other extension that names its jobs in `details`.
 *
 * The call itself finishes in milliseconds, so to pi it is done; the work's
 * real state arrives later, as a message of the extension that runs it, and
 * pi has no notion that the two belong together. Each source gets a reader
 * here that only translates: what a result says was started, what a message
 * says happened. Everything else reads one record (`LaunchedWork`) and follows
 * one set of rules, whichever source it came from:
 *
 * - The record hangs under the call that launched it, a row each.
 * - Its report messages are not drawn where they arrived while that call is
 *   drawn (folded counts as drawn): the row says the same thing, and opens to
 *   the message's text. A message whose call is not on screen keeps its block.
 * - A failure is counted on the group's summary and the folded turn's.
 *
 * State is derived, not persisted: on each session (and each branch, and each
 * compaction) it is rebuilt from the transcript, corrected by pi-processes'
 * live answer. pi does not keep the results of calls another tool made, so
 * jobs started inside one are saved on that tool's result
 * (`details.tidyBackgroundJobs`) and read back from there.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { liveSlot } from "../live.ts";
import { DELEGATE_NOTICE, noticeBodyText, noticeLabel, noticeText, toneOfStatus } from "../messages/extension-notice.ts";
import { nestedCallIds } from "./nested-calls.ts";

export type WorkStatus = "running" | "done" | "failed" | "stopped" | "gone";
/** Only decides the icon and the words: `1 job failed`, `1 sub-agent failed`. */
export type WorkKind = "job" | "sub-agent";

/** One thing a job printed that its row cannot hold: a matched log line, today. */
export interface WorkLine {
  /** One line, already stripped of what a terminal would obey. */
  text: string;
  /** Epoch ms, so the same line arriving twice (live event and its message) lands once. */
  at?: number;
}

/** A message that reported on the work. Its text is what the row opens to. */
export interface WorkReport {
  id: string;
  at: number;
  text: string;
}

export interface LaunchedWork {
  /** Unique across sources: the source's own id, prefixed by its reader. */
  key: string;
  /** The source's own id: a process id, a run id, an extension's job id. */
  id: string;
  /** The call that launched it, as the source names it; a call inside a program maps to the program's call. */
  origin?: string;
  kind: WorkKind;
  /** The tool that launched it, for the row's icon. */
  tool?: string;
  name: string;
  status: WorkStatus;
  /** The source's own word for how it ended (`killed`, `cancelled`, `partial`), when it has one. */
  said?: string;
  /** Epoch ms. */
  startTime?: number;
  endTime?: number;
  exitCode?: number | null;
  signal?: string;
  command?: string;
  cwd?: string;
  /** The latest thing worth surfacing on the row, e.g. `READY matched`. */
  note?: string;
  lines?: WorkLine[];
  reports: WorkReport[];
  /** pi-processes answers for its own jobs: their logs, and whether they still run. */
  live?: boolean;
  /** Bumped on every change, so a turn's summary rebuilds only when its own work moved. */
  version: number;
}

/** What a source says about the work: applied under the status rules below. */
export type WorkPatch = Partial<Pick<LaunchedWork, "status" | "said" | "startTime" | "endTime" | "exitCode" | "signal" | "note" | "lines">>;

/** What describes the work rather than its state: filled in where the record has none. */
type WorkSeed = Partial<Pick<LaunchedWork, "kind" | "tool" | "name" | "startTime" | "command" | "cwd" | "live">>;

/** One reader's view of one piece of work. */
interface Sighting {
  key: string;
  id: string;
  origin?: string;
  seed?: WorkSeed;
  patch?: WorkPatch;
  /**
   * The source's newest report says where the work stands, ended or not: a
   * sub-agent paused for a decision runs again, then completes. Without it an
   * ended state is final, whatever arrives after.
   */
  latest?: boolean;
}

export interface ToolSnapshot {
  toolCallId?: string;
  toolName: string;
  args?: unknown;
  isPartial?: boolean;
  result?: { isError?: boolean; details?: unknown };
}

export interface ReportMessage {
  customType?: unknown;
  content?: unknown;
  details?: unknown;
  timestamp?: unknown;
  display?: unknown;
}

export interface EventBusLike {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);
const fields = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/**
 * A raw log line on its way into a row. Matched text is whatever the process
 * printed, so it can carry colours and control sequences a terminal obeys.
 */
function plainLine(value: string): string {
  return value
    .replace(/\x1b(?:\[[0-9;:?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?)/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

// ═══════════════════════════════════════════════════════════════════════════
// pi-processes (@aliou/pi-processes): `process` with `action: "start"`
// ═══════════════════════════════════════════════════════════════════════════

interface ProcessInfoLike {
  id?: unknown;
  name?: unknown;
  command?: unknown;
  cwd?: unknown;
  status?: unknown;
  startTime?: unknown;
  endTime?: unknown;
  exitCode?: unknown;
  success?: unknown;
  endReason?: unknown;
  signal?: { name?: unknown } | null;
  errorMessage?: unknown;
}

/**
 * pi-processes' reports. Since 0.14 it sends each one twice: the drawn one under
 * the new name and an undrawn copy under the old name, for older readers.
 * Sessions from before that have only the old name, drawn.
 */
const PROCESS_NOTIFICATIONS = new Set(["pi-processes:notification", "ad-process:notification"]);
const processKey = (id: string) => `p:${id}`;

/** pi-processes' `ProcessInfo` → a patch. */
function fromProcessInfo(info: ProcessInfoLike): WorkPatch {
  const live = info.status === "running" || info.status === "terminating" || info.status === "terminate_timeout";
  const killed = info.status === "killed" || info.endReason === "signal";
  const status: WorkStatus = live ? "running" : killed ? "stopped" : info.success === true ? "done" : "failed";
  const patch: WorkPatch = { status, startTime: num(info.startTime) };
  if (killed && !live) patch.said = "killed";
  if (!live) {
    patch.endTime = num(info.endTime);
    patch.exitCode = num(info.exitCode) ?? null;
    patch.signal = str(info.signal?.name);
    if (status === "failed" && info.endReason !== "exit") patch.note = str(info.errorMessage) ?? str(info.endReason);
  }
  return patch;
}

/** A notification payload (live event or persisted message details) → a patch. */
function fromProcessNotification(details: unknown): { id: string; patch: WorkPatch } | undefined {
  const d = details as {
    kind?: unknown;
    processId?: unknown;
    timestamp?: unknown;
    exitCode?: unknown;
    signal?: { name?: unknown } | null;
    logMatch?: { pattern?: unknown; line?: unknown; stream?: unknown };
  };
  const id = str(d?.processId);
  if (!id) return undefined;
  const endTime = num(d.timestamp);
  switch (d.kind) {
    case "success":
      return { id, patch: { status: "done", endTime, exitCode: num(d.exitCode) ?? 0 } };
    case "failure":
    case "crash":
      return { id, patch: { status: "failed", endTime, exitCode: num(d.exitCode) ?? null } };
    case "killed":
      return { id, patch: { status: "stopped", said: "killed", endTime, signal: str(d.signal?.name) } };
    case "log_match": {
      const pattern = str(d.logMatch?.pattern);
      if (!pattern) return undefined;
      // The pattern is what the row carries; the matched line is the part the
      // row cannot hold, and the reason it gets a row of its own.
      const line = plainLine(str(d.logMatch?.line) ?? "");
      const stream = str(d.logMatch?.stream) === "stderr" ? "stderr" : "stdout";
      return line
        ? { id, patch: { note: `${pattern} matched`, lines: [{ text: `matched ${stream}: ${line}`, at: endTime }] } }
        : { id, patch: { note: `${pattern} matched` } };
    }
    default:
      return undefined;
  }
}

function processStarted(tool: ToolSnapshot): Sighting[] {
  if (tool.toolName !== "process" || tool.isPartial || tool.result?.isError) return [];
  if (fields(tool.args)?.action !== "start") return [];
  const process = fields(tool.result?.details)?.process as ProcessInfoLike | undefined;
  const id = str(process?.id);
  if (!process || !id) return [];
  return [{
    key: processKey(id),
    id,
    origin: tool.toolCallId,
    seed: { kind: "job", tool: "process", name: str(process.name) ?? id, command: str(process.command), cwd: str(process.cwd), live: true },
    patch: fromProcessInfo(process),
  }];
}

function processReported(message: ReportMessage): Sighting[] {
  // The undrawn copy says the same as the drawn one, which is the report.
  if (!PROCESS_NOTIFICATIONS.has(message.customType as string) || message.display === false) return [];
  const hit = fromProcessNotification(message.details);
  return hit ? [{ key: processKey(hit.id), id: hit.id, seed: { kind: "job", tool: "process", live: true }, patch: hit.patch }] : [];
}

/** Ask pi-processes about a job: a patch, `null` when it does not know it, undefined when nobody answered. */
function processLookup(events: EventBusLike, id: string): WorkPatch | null | undefined {
  let reply: ProcessInfoLike | null | undefined;
  try {
    events.emit("processes:request:get", { id, reply: (info: ProcessInfoLike | null | undefined) => { reply = info ?? null; } });
  } catch {
    return undefined;
  }
  if (reply === undefined) return undefined;
  return reply ? fromProcessInfo(reply) : null;
}

// ═══════════════════════════════════════════════════════════════════════════
// billion-context: `billion-context:delegate-notification`
// ═══════════════════════════════════════════════════════════════════════════

/** billion-context's word → the record's status; the word itself stays on the row. */
function runStatus(word: string): WorkPatch {
  if (word === "running") return { status: "running" };
  if (word === "completed") return { status: "done", said: word };
  if (toneOfStatus(word) === "error") return { status: "failed", said: word };
  return { status: "stopped", said: word };
}

/**
 * Each run a notice reports on, named by the call that launched it
 * (`originToolCallId`). All or nothing: a list with one unreadable run says
 * nothing trustworthy about the notice, and its block stays where it is.
 */
function delegateReported(message: ReportMessage): Sighting[] {
  if (message.customType !== DELEGATE_NOTICE) return [];
  const details = fields(message.details);
  if (details?.version !== 1 || !Array.isArray(details.runs)) return [];
  const sightings: Sighting[] = [];
  for (const entry of details.runs) {
    const run = fields(entry);
    const id = str(run?.runId);
    const status = str(run?.status);
    if (!id || !status) return [];
    sightings.push({
      key: `a:${id}`,
      id,
      origin: str(run?.originToolCallId),
      seed: { kind: "sub-agent", tool: "acp_delegate", name: str(run?.agent) ?? id },
      patch: runStatus(status),
      latest: true,
    });
  }
  return sightings;
}

// ═══════════════════════════════════════════════════════════════════════════
// Any other extension: `details.backgroundJobs` on the start, `details.backgroundJob` on a report
// ═══════════════════════════════════════════════════════════════════════════

const extensionKey = (toolCallId: string, id: string) => `x:${toolCallId}\u0000${id}`;
const ENDINGS: Record<string, WorkPatch> = {
  done: { status: "done" },
  failed: { status: "failed" },
  killed: { status: "stopped", said: "killed" },
};

/** `details.backgroundJobs: [{ id, name?, startTime, command?, cwd? }]` on the result of the call that started them. */
function extensionStarted(tool: ToolSnapshot): Sighting[] {
  if (tool.isPartial || !tool.toolCallId) return [];
  const list = fields(tool.result?.details)?.backgroundJobs;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry): Sighting[] => {
    const e = fields(entry);
    const id = str(e?.id);
    const startTime = num(e?.startTime);
    // Without a start time a running row would never age out of its reveal delay.
    if (!e || !id || startTime === undefined) return [];
    return [{
      key: extensionKey(tool.toolCallId!, id),
      id,
      origin: tool.toolCallId,
      seed: { kind: "job", tool: tool.toolName, name: plainLine(str(e.name) ?? id) || id, startTime, command: str(e.command), cwd: str(e.cwd) },
      patch: { status: "running" },
    }];
  });
}

/** `details.backgroundJob: { toolCallId, id, status, exitCode?, signal?, endTime? }`: one job's end. */
function extensionReported(message: ReportMessage): Sighting[] {
  if (PROCESS_NOTIFICATIONS.has(message.customType as string)) return [];
  const e = fields(fields(message.details)?.backgroundJob);
  const toolCallId = str(e?.toolCallId);
  const id = str(e?.id);
  const ending = typeof e?.status === "string" ? ENDINGS[e.status] : undefined;
  if (!e || !toolCallId || !id || !ending) return [];
  const patch: WorkPatch = { ...ending };
  // An omitted field must not erase one an earlier answer gave.
  if (num(e.endTime) !== undefined) patch.endTime = num(e.endTime);
  if (e.exitCode === null || num(e.exitCode) !== undefined) patch.exitCode = e.exitCode as number | null;
  const signal = plainLine(str(e.signal) ?? "");
  if (signal) patch.signal = signal;
  return [{ key: extensionKey(toolCallId, id), id, origin: toolCallId, seed: { kind: "job", name: id }, patch }];
}

// ═══════════════════════════════════════════════════════════════════════════
// Saved on the result of a call that started jobs inside it
// ═══════════════════════════════════════════════════════════════════════════

/** The format already in users' sessions: a job's state as of the outer call's end. */
interface SavedJob {
  id: string;
  name: string;
  status: "running" | "done" | "failed" | "killed" | "gone";
  toolCallId?: string;
  toolName?: string;
  startTime?: number;
  endTime?: number;
  exitCode?: number | null;
  signal?: string;
  note?: string;
  notifications?: WorkLine[];
  command?: string;
  cwd?: string;
}

const SAVED_STATUSES = new Set(["running", "done", "failed", "killed", "gone"]);

function savedJobs(tool: ToolSnapshot): Sighting[] {
  const list = fields(tool.result?.details)?.tidyBackgroundJobs;
  if (!Array.isArray(list) || !tool.toolCallId) return [];
  return list.flatMap((entry): Sighting[] => {
    const e = fields(entry) as Partial<SavedJob> | undefined;
    const id = str(e?.id);
    const name = str(e?.name);
    if (!e || !id || !name || !SAVED_STATUSES.has(e.status as string)) return [];
    if (e.toolCallId !== undefined && !str(e.toolCallId)) return [];
    const toolCallId = str(e.toolCallId);
    const patch: WorkPatch = {
      status: e.status === "killed" ? "stopped" : (e.status as WorkStatus),
      ...(e.status === "killed" ? { said: "killed" } : {}),
      endTime: num(e.endTime),
      exitCode: e.exitCode === null ? null : num(e.exitCode),
      signal: str(e.signal),
      note: str(e.note),
      lines: Array.isArray(e.notifications) ? e.notifications.filter((line) => typeof line?.text === "string") : undefined,
    };
    return [{
      key: toolCallId ? extensionKey(toolCallId, id) : processKey(id),
      id,
      // The call inside that started it, when known: its report names that call.
      // Either way it hangs on the call that saved it (see readResult).
      origin: toolCallId ?? tool.toolCallId,
      seed: { kind: "job", tool: str(e.toolName) ?? "process", name, startTime: num(e.startTime), command: str(e.command), cwd: str(e.cwd), live: !toolCallId },
      patch,
    }];
  });
}

function toSaved(work: LaunchedWork, extension: string | undefined): SavedJob {
  const status = work.status === "stopped" ? "killed" : work.status;
  // Another extension's job is saved as it started: its report replays from the transcript.
  if (extension !== undefined) {
    return { id: work.id, toolCallId: extension, toolName: work.tool, name: work.name, status: "running", startTime: work.startTime, command: work.command, cwd: work.cwd };
  }
  return {
    id: work.id, name: work.name, status, startTime: work.startTime, endTime: work.endTime, exitCode: work.exitCode,
    signal: work.signal, note: work.note, notifications: work.lines, command: work.command, cwd: work.cwd,
  };
}

const STARTED = [processStarted, extensionStarted, savedJobs];
const REPORTED = [processReported, delegateReported, extensionReported];

// ═══════════════════════════════════════════════════════════════════════════
// Store
// ═══════════════════════════════════════════════════════════════════════════

interface Store {
  records: Map<string, LaunchedWork>;
  /** A call another tool made → the call on screen that made it. */
  parents: Map<string, string>;
  /** Report message → the records it reports on. Keyed by its time and text, the same however it was read. */
  messages: Map<string, string[]>;
  /** What each rendered message object was read as, and the last claim on each record it took. */
  read: WeakMap<object, { id: string; keys: string[]; took: number[] }>;
  /** Results already read at render: a result object is read once. */
  scanned: WeakSet<object>;
  /**
   * Record → the latest claim on it, numbered. A drawn call claims its records
   * each frame; each message takes a claim once (see takeReport).
   */
  claimed: Map<string, number>;
  claims: number;
  /** Records whose row is open. */
  open: Set<string>;
  /** A pi-processes job's command, cwd and log tail, read when its row opens and after each change. */
  logs: Map<string, WorkLogs | undefined>;
  /** Anything changed. */
  revision: number;
  /** Which records hang on which call changed. */
  shape: number;
  byCall?: { shape: number; map: Map<string, LaunchedWork[]> };
  events?: EventBusLike;
  ui?: { requestRender?(): void };
  unsubscribe?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  /** When the pending tick fires, on `performance.now()`'s clock, as timers run. */
  timerDue?: number;
  options: { jobs: boolean; hide: boolean };
}

export interface WorkLogs {
  command?: string;
  cwd?: string;
  /** Undefined means unavailable; an empty array means no output yet. */
  logs?: Array<{ type: "stdout" | "stderr"; text: string }>;
}

function emptyStore(options: Store["options"] = { jobs: true, hide: true }): Store {
  return {
    records: new Map(),
    parents: new Map(),
    messages: new Map(),
    read: new WeakMap(),
    scanned: new WeakSet(),
    claimed: new Map(),
    claims: 0,
    open: new Set(),
    logs: new Map(),
    revision: 0,
    shape: 0,
    options,
  };
}

/**
 * Global so a `/reload` shares it. A new name, not `background-jobs`: an older
 * version's patches stay installed across a reload and read that slot as their
 * own structure.
 */
const slot = liveSlot<Store | undefined>("launched-work", undefined);

function store(): Store {
  let s = slot.get();
  if (!s) {
    s = emptyStore();
    slot.set(s);
  }
  return s;
}

export function setWorkOptions(options: { jobs: boolean; hide: boolean }): void {
  const s = store();
  if (s.options.jobs !== options.jobs || s.options.hide !== options.hide) {
    s.options = options;
    s.revision++;
    s.shape++;
  }
}

/** Ended states never go back to running; `gone` yields to a real answer. */
function refuses(was: WorkStatus, next: WorkStatus | undefined): boolean {
  if (next === undefined || next === was) return false;
  return next === "running" || (was !== "running" && was !== "gone");
}

/** A watcher that matches every second must not grow the session file. */
const LINE_LIMIT = 10;

function addLines(list: WorkLine[], incoming: readonly WorkLine[]): boolean {
  let added = false;
  for (const line of incoming) {
    if (list.some((seen) => seen.text === line.text && seen.at === line.at)) continue;
    list.push(line);
    added = true;
  }
  if (list.length > LINE_LIMIT) list.splice(0, list.length - LINE_LIMIT);
  return added;
}

/**
 * Merge what a source says. A refused ending brings no exit code, signal or
 * times either: a done row must not read `exited 1` from a later, contradicting
 * answer.
 */
function apply(work: LaunchedWork, patch: WorkPatch, latest = false): boolean {
  let next = patch;
  let changed = false;
  if (latest && patch.status !== undefined) {
    // A new state brings its own word, or none.
    if (work.said !== undefined && work.said !== patch.said) {
      work.said = undefined;
      changed = true;
    }
  } else if (refuses(work.status, patch.status)) {
    const { status: _s, said: _w, exitCode: _e, signal: _g, startTime: _t, endTime: _n, ...rest } = patch;
    next = rest;
  }
  for (const [key, value] of Object.entries(next) as Array<[keyof WorkPatch, unknown]>) {
    if (value === undefined || key === "lines" || work[key] === value) continue;
    (work as unknown as Record<string, unknown>)[key] = value;
    changed = true;
  }
  if (next.lines?.length && addLines((work.lines ??= []), next.lines)) changed = true;
  return changed;
}

/** Fill what the record does not know yet; a name the record made up from its id gives way. */
function fill(work: LaunchedWork, seed: WorkSeed): boolean {
  let changed = false;
  for (const [key, value] of Object.entries(seed) as Array<[keyof WorkSeed, unknown]>) {
    if (value === undefined) continue;
    const current = work[key];
    if (current !== undefined && !(key === "name" && current === work.id && value !== work.id)) continue;
    if (current === value) continue;
    (work as unknown as Record<string, unknown>)[key] = value;
    changed = true;
  }
  return changed;
}

/** Record a sighting; with `report`, only the first time that message is read for this record. */
function sight(s: Store, sighting: Sighting, report?: WorkReport): LaunchedWork {
  let work = s.records.get(sighting.key);
  let changed = false;
  if (!work) {
    work = { key: sighting.key, id: sighting.id, kind: sighting.seed?.kind ?? "job", name: sighting.id, status: "running", reports: [], version: 0 };
    s.records.set(sighting.key, work);
    s.shape++;
    changed = true;
  }
  if (sighting.seed && fill(work, sighting.seed)) changed = true;
  if (sighting.origin && !work.origin) {
    work.origin = sighting.origin;
    s.shape++;
    changed = true;
  }
  const fresh = !report || !work.reports.some((each) => each.id === report.id);
  // Read out of order (a report first drawn after a newer one), it says nothing new.
  const stale = sighting.latest && report !== undefined && work.reports.some((each) => each.at > report.at);
  if (report && fresh) {
    work.reports.push(report);
    work.reports.sort((a, b) => a.at - b.at);
    changed = true;
  }
  if (fresh && !stale && sighting.patch && apply(work, sighting.patch, sighting.latest)) changed = true;
  if (changed) {
    work.version++;
    s.revision++;
  }
  return work;
}

/** Whether this reader's records count: `backgroundJobs: false` turns jobs off, sub-agents stay. */
function counts(s: Store, work: { kind: WorkKind }): boolean {
  return work.kind !== "job" || s.options.jobs;
}

/** The call on screen for a call id: itself, or the program call that made it. */
function onScreen(s: Store, id: string): string {
  let call = id;
  // A program inside a program: a few hops at most, and never a loop.
  for (let hop = 0; hop < 4; hop++) {
    const parent = s.parents.get(call);
    if (parent === undefined || parent === call) break;
    call = parent;
  }
  return call;
}

function noteParent(s: Store, child: string, parent: string): void {
  const root = onScreen(s, parent);
  if (s.parents.get(child) === root || child === root) return;
  s.parents.set(child, root);
  s.shape++;
  s.revision++;
}

/** What a tool result says was started, and which calls it made. */
function readResult(s: Store, tool: ToolSnapshot, message?: unknown): LaunchedWork[] {
  if (tool.toolCallId) {
    for (const child of nestedCallIds(message ?? { details: tool.result?.details })) noteParent(s, child, tool.toolCallId);
  }
  const found: LaunchedWork[] = [];
  for (const reader of STARTED) {
    for (const sighting of reader(tool)) {
      // A result that names work started by a call inside it: that call is drawn as this one.
      if (tool.toolCallId && sighting.origin && sighting.origin !== tool.toolCallId) noteParent(s, sighting.origin, tool.toolCallId);
      const known = s.records.has(sighting.key);
      const work = sight(s, sighting);
      if (!known && work.live && work.status === "running") lookup(s, work);
      found.push(work);
    }
  }
  return found;
}

function reportId(message: ReportMessage): { id: string; at: number; text: string } {
  const at = typeof message.timestamp === "number" ? message.timestamp : typeof message.timestamp === "string" ? Date.parse(message.timestamp) : 0;
  const text = noticeText(message as Parameters<typeof noticeText>[0]);
  return { id: `${String(message.customType)}\u0000${at}\u0000${text}`, at, text };
}

/** What a report message's row opens to: its text, less the title its row already says. */
function reportText(message: ReportMessage, kind: WorkKind): string {
  if (kind === "sub-agent") return noticeBodyText(message as Parameters<typeof noticeBodyText>[0], noticeLabel(message as Parameters<typeof noticeLabel>[0]));
  // pi-processes' text is for the model; its row opens to the job's own log instead.
  if (PROCESS_NOTIFICATIONS.has(message.customType as string)) return "";
  return noticeText(message as Parameters<typeof noticeText>[0]);
}

/**
 * Read a report message, once per object. Returns its id and records, or
 * undefined when no reader knows it. `fresh` is true the first time the
 * message is read at all, however it arrived.
 */
function readReport(s: Store, message: ReportMessage): { id: string; keys: string[]; took: number[]; fresh: boolean } | undefined {
  const known = s.read.get(message);
  if (known) return known.keys.length ? { ...known, fresh: false } : undefined;
  const sightings = REPORTED.flatMap((reader) => reader(message));
  const { id, at } = reportId(message);
  const keys = sightings.map((sighting) => sighting.key);
  const entry = { id, keys, took: keys.map(() => 0) };
  s.read.set(message, entry);
  if (!sightings.length) return undefined;
  const fresh = !s.messages.has(id);
  s.messages.set(id, keys);
  for (const sighting of sightings) {
    const kind = sighting.seed?.kind ?? s.records.get(sighting.key)?.kind ?? "job";
    sight(s, sighting, { id, at, text: reportText(message, kind) });
  }
  return { ...entry, fresh };
}

function repaint(s: Store): void {
  s.ui?.requestRender?.();
}

/** pi-processes' answer for one job. `null` only takes a running job to `gone`. */
function lookup(s: Store, work: LaunchedWork): void {
  if (!s.events || !work.live) return;
  const answer = processLookup(s.events, work.id);
  if (answer === undefined) return;
  if (apply(work, answer === null ? { status: "gone" } : answer)) {
    work.version++;
    s.revision++;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Feeding it
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Start over from a branch's entries: a new session, a reload, another branch,
 * a compaction. Results carry no arguments, so each is paired with its call.
 */
export function rebuildWork(entries: readonly unknown[]): void {
  const s = store();
  if (s.timer) clearTimeout(s.timer);
  // The same object, emptied: what the user opened, the options and the live
  // subscription outlive the session's records.
  const { open, options, events, ui, unsubscribe, revision, shape } = s;
  Object.assign(s, emptyStore(options), { open, events, ui, unsubscribe, revision: revision + 1, shape: shape + 1, timer: undefined, timerDue: undefined });
  const calls = new Map<string, unknown>();
  for (const entry of entries) {
    const record = fields(entry);
    if (record?.type === "custom_message") {
      readReport(s, record as ReportMessage);
      continue;
    }
    const message = fields(record?.type === "message" ? record.message : undefined);
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        const call = fields(block);
        if (call?.type === "toolCall" && typeof call.id === "string") calls.set(call.id, call.arguments);
      }
    } else if (message?.role === "toolResult" && typeof message.toolCallId === "string" && typeof message.toolName === "string") {
      readResult(s, {
        toolCallId: message.toolCallId,
        toolName: message.toolName,
        args: calls.get(message.toolCallId),
        isPartial: false,
        result: { isError: message.isError === true, details: message.details },
      }, message);
    }
  }
  // Whatever pi-processes still runs keeps running; what it forgot is gone.
  for (const work of s.records.values()) if (work.live && work.status === "running") lookup(s, work);
}

/** A tool's result as its row renders it: read once per result object. */
export function noteRenderedResult(tool: ToolSnapshot & { ui?: { requestRender?(): void } }): void {
  const s = store();
  if (tool.ui) s.ui = tool.ui;
  const result = tool.result;
  if (!result || tool.isPartial || s.scanned.has(result)) return;
  s.scanned.add(result);
  readResult(s, tool);
}

/**
 * A report message, as it renders or as pi announces it. pi does not tell
 * extensions about a message sent while it is idle, so the render is often the
 * first sight, after its call and the turn's summary drew this frame: one more
 * frame lets them take it in.
 */
export function noteReport(message: unknown, rendering = false): void {
  const record = fields(message);
  if (!record || (record.role !== undefined && record.role !== "custom")) return;
  const s = store();
  const read = readReport(s, record as ReportMessage);
  if (read?.fresh && rendering) repaint(s);
}

/** Subscribe to pi-processes' live updates (replacing an earlier load's). */
export function connectWork(events: EventBusLike | undefined): void {
  const s = store();
  s.unsubscribe?.();
  s.unsubscribe = undefined;
  s.events = events;
  if (!events) return;
  const update = (id: string, patch: WorkPatch) => {
    const key = processKey(id);
    const inspecting = s.logs.has(key);
    if (inspecting) s.logs.set(key, undefined);
    const before = s.revision;
    sight(s, { key, id, seed: { kind: "job", tool: "process", live: true }, patch });
    if (s.revision !== before || inspecting) repaint(s);
  };
  const disposers = [
    events.on("processes:ended", (info) => {
      const id = str((info as ProcessInfoLike)?.id);
      if (id) update(id, fromProcessInfo(info as ProcessInfoLike));
    }),
    events.on("processes:notification", (payload) => {
      const hit = fromProcessNotification(payload);
      if (hit) update(hit.id, hit.patch);
    }),
    events.on("processes:output_changed", (payload) => {
      const key = processKey(str((payload as { id?: unknown })?.id) ?? "");
      if (s.logs.has(key)) {
        s.logs.set(key, undefined);
        repaint(s);
      }
    }),
    events.on("processes:changed", (payload) => {
      if ((payload as { reason?: unknown })?.reason !== "cleared") return;
      for (const key of s.logs.keys()) s.logs.set(key, undefined);
      if (s.logs.size) repaint(s);
    }),
  ];
  s.unsubscribe = () => {
    for (const dispose of disposers) dispose();
  };
}

/** Wire the store to pi's events: calls made inside other calls, results, sessions. */
export function registerWork(pi: ExtensionAPI): void {
  pi.on("tool_execution_start", (event) => {
    if (event.parentToolCallId) noteParent(store(), event.toolCallId, event.parentToolCallId);
  });
  pi.on("tool_result", (event) => {
    const s = store();
    const tool = { toolCallId: event.toolCallId, toolName: event.toolName, args: event.input, isPartial: false, result: event };
    if (event.parentToolCallId) {
      noteParent(s, event.toolCallId, event.parentToolCallId);
      if (readResult(s, tool).length) repaint(s);
      return;
    }
    readResult(s, tool);
    if (!s.options.jobs) return;
    // Jobs started by calls inside this one: pi does not keep those calls'
    // results, so this one carries what they started for a resumed session.
    const inside = [...s.records.values()].filter(
      (work) => work.kind === "job" && work.origin !== undefined && work.origin !== event.toolCallId && onScreen(s, work.origin) === event.toolCallId,
    );
    if (!inside.length) return;
    // Preserve the tool's own details contract. Unknown non-object details keep
    // live tracking, but cannot carry our metadata safely on a resumed session.
    const details = event.details;
    if (details !== undefined && (details === null || typeof details !== "object" || Array.isArray(details))) return;
    const saved = inside.map((work) => toSaved(work, work.key.startsWith("x:") ? work.origin : undefined));
    return { details: { ...details, tidyBackgroundJobs: saved } };
  });
  pi.on("message_start", ({ message }) => noteReport(message));
  const rebuild = (_event: unknown, ctx: { sessionManager: { getBranch(): unknown[] } }) => rebuildWork(ctx.sessionManager.getBranch());
  pi.on("session_start", rebuild);
  pi.on("session_tree", rebuild);
  pi.on("session_compact", rebuild);
  pi.on("session_shutdown", () => {
    rebuildWork([]);
    connectWork(undefined);
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// Reading it
// ═══════════════════════════════════════════════════════════════════════════

/** The records hanging under a call on screen, oldest first. Costs one lookup per call per frame. */
export function workFor(toolCallId: string | undefined): readonly LaunchedWork[] {
  if (!toolCallId) return NONE;
  const s = store();
  if (s.byCall?.shape !== s.shape) {
    const map = new Map<string, LaunchedWork[]>();
    for (const work of s.records.values()) {
      if (!work.origin || !counts(s, work)) continue;
      const call = onScreen(s, work.origin);
      const list = map.get(call) ?? [];
      list.push(work);
      map.set(call, list);
    }
    s.byCall = { shape: s.shape, map };
  }
  return s.byCall.map.get(toolCallId) ?? NONE;
}

const NONE: readonly LaunchedWork[] = [];

/**
 * A call is drawn this frame — folded away counts — so the messages reporting
 * on its records are not drawn again where they arrived. Returns the records.
 */
export function claimWork(toolCallId: string | undefined, ui?: { requestRender?(): void }): readonly LaunchedWork[] {
  const list = workFor(toolCallId);
  if (!list.length) return list;
  const s = store();
  if (ui) s.ui = ui;
  if (!s.options.hide) return list;
  for (const work of list) s.claimed.set(work.key, ++s.claims);
  return list;
}

/** Content the row can give back: a block with an image keeps its place. */
function textOnly(content: unknown): boolean {
  if (content === undefined || typeof content === "string") return true;
  return Array.isArray(content) && content.every((part) => fields(part)?.type === "text");
}

/**
 * Whether a message draws nothing this frame: every record it reports on was
 * claimed by its call since this message last drew. Each message takes a claim
 * once, so a call that stops being drawn stops claiming and the message is
 * back on the next frame. A claim is per record, not per report: a call's cost
 * each frame does not grow with how many reports its work has had.
 */
export function takeReport(message: unknown): boolean {
  const record = fields(message);
  if (!record) return false;
  const s = store();
  const read = readReport(s, record as ReportMessage);
  if (!read) return false;
  if (read.fresh) repaint(s);
  let all = true;
  read.keys.forEach((key, index) => {
    const claim = s.claimed.get(key) ?? 0;
    if (claim > read.took[index]!) read.took[index] = claim;
    else all = false;
  });
  return all && s.options.hide && textOnly(record.content);
}

/** The records launched by these calls, for a turn's summary. */
export function workIn(callIds: Iterable<string>): LaunchedWork[] {
  const out: LaunchedWork[] = [];
  for (const id of callIds) out.push(...workFor(id));
  return out;
}

/** A number that changes when any of these calls' records changed: a summary keys on it. */
export function workStamp(callIds: Iterable<string>): number {
  let stamp = 0;
  for (const id of callIds) for (const work of workFor(id)) stamp += work.version + 1;
  return stamp;
}

/** Whether reports are hidden once their call draws them (`hideJobNotifications`). */
export function reportsHidden(): boolean {
  return store().options.hide;
}

export function isOpen(work: LaunchedWork): boolean {
  return store().open.has(work.key);
}

export function toggleWork(key: string): void {
  const s = store();
  if (s.open.has(key)) {
    s.open.delete(key);
    s.logs.delete(key);
  } else s.open.add(key);
}

export function closeWork(keys: Iterable<string>): void {
  const s = store();
  for (const key of keys) {
    s.open.delete(key);
    s.logs.delete(key);
  }
}

/**
 * A pi-processes job's command, cwd and last 20 output lines, asked for when
 * its row opens and again after each output or end event, never once per frame.
 */
export function workLogs(work: LaunchedWork): WorkLogs | undefined {
  const s = store();
  if (!work.live || !s.open.has(work.key)) return undefined;
  const cached = s.logs.get(work.key);
  if (cached) return cached;
  let info: ProcessInfoLike | null | undefined;
  let output: unknown;
  try {
    s.events?.emit("processes:request:get", { id: work.id, reply: (value: ProcessInfoLike | null) => { info = value; } });
    s.events?.emit("processes:request:combined_output", { id: work.id, tailLines: 20, reply: (value: unknown) => { output = value; } });
  } catch {
    // A missing or stale pi-processes must not break the transcript.
  }
  const logs: WorkLogs = { command: str(info?.command) ?? work.command, cwd: str(info?.cwd) ?? work.cwd };
  if (Array.isArray(output)) {
    logs.logs = output.slice(-20).filter((line): line is { type: "stdout" | "stderr"; text: string } =>
      !!line && (line.type === "stdout" || line.type === "stderr") && typeof line.text === "string",
    );
  }
  s.logs.set(work.key, logs);
  return logs;
}

// ═══════════════════════════════════════════════════════════════════════════
// Clock
// ═══════════════════════════════════════════════════════════════════════════

/** A spinner frame per second for the first minutes, then a still dot. */
const SPINNER = ["◐", "◓", "◑", "◒"];
export const ANIMATE_MS = 5 * 60_000;

export function spinnerFrame(work: { startTime?: number }, now = Date.now()): string {
  const age = work.startTime !== undefined ? now - work.startTime : 0;
  return age < ANIMATE_MS ? SPINNER[Math.floor(now / 1000) % SPINNER.length]! : "●";
}

/**
 * One repaint per second while a young record runs on screen, one per minute
 * once every one is past the animation window (a dev server can run for hours,
 * and the whole transcript re-renders on each tick). Only the records a call
 * drew ask for it: one compacted away, or on another branch, does not.
 */
export function tickFor(drawn: readonly LaunchedWork[]): void {
  const now = Date.now();
  const running = drawn.filter((work) => work.status === "running");
  if (!running.length) return;
  const s = store();
  const young = running.some((work) => work.startTime === undefined || now - work.startTime < ANIMATE_MS);
  if (s.timer) {
    // A job that just started does not wait out the minute an older one set.
    if ((s.timerDue ?? 0) <= performance.now() + 1000 || !young) return;
    clearTimeout(s.timer);
  }
  const delay = young ? 1000 : 60_000;
  s.timerDue = performance.now() + delay;
  s.timer = setTimeout(() => {
    s.timer = undefined;
    repaint(s);
  }, delay);
  s.timer.unref?.();
}

/** Test seam. */
export function resetWork(options: { jobs: boolean; hide: boolean } = { jobs: true, hide: true }): void {
  const s = slot.get();
  if (s?.timer) clearTimeout(s.timer);
  s?.unsubscribe?.();
  slot.set(emptyStore(options));
}
