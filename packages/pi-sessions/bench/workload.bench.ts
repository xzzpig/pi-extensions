import {fileSnapshot} from "../src/fork/storage/file-snapshot.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import {
  dirname,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { registerHooks } from "node:module";
import { performance } from "node:perf_hooks";
import { mock } from "node:test";
import { isDeepStrictEqual } from "node:util";

import type { PickerState } from "../src/picker-state.ts";
import type { SessionRecord } from "../src/types.ts";
import type { RcloneClient } from "../src/fork/rclone/client.ts";
import type {
  RemoteSessionLayout,
  RemoteSummary,
} from "../src/fork/storage/remote.ts";
import type { RcloneArchiveLocation } from "../src/fork/storage/config.ts";

const packageDir = resolve(import.meta.dirname, "..");
const benchDir = resolve(import.meta.dirname);
const baselinePath = join(benchDir, "workload-baseline.json");
const fakeRcloneFixturePath = join(
  packageDir,
  "test/fork/fixtures/fake-rclone.mjs",
);
const fixedTime = new Date("2025-01-01T00:00:00.000Z");
const fixedMs = fixedTime.getTime();

/**
 * Instrument upstream picker helpers that have no fork seam yet. This is a
 * benchmark-only runtime transform: the repository files stay byte-stable.
 * Later fork-only seams may emit the same probe events directly; the bench
 * keeps observing both while the event names stay stable.
 */
function installPickerProbeHook(): void {
  const searchUrl = new URL("../src/search.ts", import.meta.url).href;
  const sessionsUrl = new URL("../src/sessions.ts", import.meta.url).href;
  const replaceOnce = (
    source: string,
    needle: string,
    replacement: string,
    label: string,
  ): string => {
    const first = source.indexOf(needle);
    if (first < 0 || source.indexOf(needle, first + needle.length) >= 0)
      throw new Error(
        `Benchmark picker probe hook could not locate ${label} in transformed source`,
      );
    return `${source.slice(0, first)}${replacement}${source.slice(first + needle.length)}`;
  };
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url !== searchUrl && url !== sessionsUrl) return result;
      if (result.source === undefined || result.source === null) return result;
      const source =
        typeof result.source === "string"
          ? result.source
          : Buffer.from(result.source as ArrayBuffer).toString("utf8");
      let transformed =
        'import{noteRead as __benchNoteRead}from"./fork/io-probe.ts";' +
        source;
      if (url === searchUrl) {
        transformed = replaceOnce(
          transformed,
          "function matchScore(info,query){",
          'function matchScore(info,query){__benchNoteRead({kind:"pickerScore",path:info.path});',
          "matchScore",
        );
        transformed = replaceOnce(
          transformed,
          "function sortRecords(records,query,sort){",
          'function sortRecords(records,query,sort){__benchNoteRead({kind:"pickerSortInput",path:records[0]?.info?.path??"",count:records.length});',
          "sortRecords",
        );
      } else {
        transformed = replaceOnce(
          transformed,
          "function buildRows(records,options){",
          'function buildRows(records,options){__benchNoteRead({kind:"pickerBuildRows",path:records[0]?.info?.path??"",count:records.length});',
          "buildRows",
        );
      }
      return {
        ...result,
        format: "module",
        source: transformed,
        shortCircuit: true,
      };
    },
  });
}

installPickerProbeHook();

interface SavedEnv {
  values: Map<string, string | undefined>;
}

function saveEnv(keys: readonly string[]): SavedEnv {
  return {
    values: new Map(keys.map((key) => [key, process.env[key]])),
  };
}

function restoreEnv(saved: SavedEnv): void {
  for (const [key, value] of saved.values) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

const ENV_KEYS = [
  "PI_CODING_AGENT_DIR",
  "PI_SESSIONS_ARCHIVE_DIR",
  "PATH",
  "FAKE_RCLONE_ROOT",
  "FAKE_RCLONE_LOG",
  "FAKE_RCLONE_FAIL_COMMAND",
  "FAKE_RCLONE_FAIL_MATCH",
  "FAKE_RCLONE_FAIL_STDERR",
  "FAKE_RCLONE_FAIL_EXIT",
  "FAKE_RCLONE_HOOK_COMMAND",
  "FAKE_RCLONE_HOOK_MATCH",
  "FAKE_RCLONE_HOOK_TARGET",
  "FAKE_RCLONE_HOOK_ACTION",
  "FAKE_RCLONE_HOOK_CONTENT",
  "FAKE_RCLONE_SLEEP_COMMAND",
  "FAKE_RCLONE_SLEEP_MATCH",
  "FAKE_RCLONE_SLEEP_MS",
  "FAKE_RCLONE_DELETE_THEN_FAIL_MATCH",
  "FAKE_RCLONE_DELETE_THEN_FAIL_STDERR",
] as const;

function normalizePath(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function immediate(): Promise<void> {
  return new Promise((resolveImmediate) => setImmediate(resolveImmediate));
}

interface PickerHandle {
  render(width: number): string[];
  handleInput(data: string): void;
}

interface PickerDriver {
  readonly picker: PickerHandle;
  readonly pickerState: PickerState;
  readonly renders: number;
  readonly frame: string;
  waitFor(
    predicate: () => boolean,
    label: string,
    options?: { maxIterations?: number; tickMs?: number },
  ): Promise<void>;
  settleNextRender(): Promise<void>;
  settle(iterations?: number, tickMs?: number): Promise<void>;
}

interface PickerHost {
  readonly ctx: unknown;
  readonly ready: Promise<PickerDriver>;
  readonly notices: string[];
  readonly switched: string[];
  readonly run: Promise<void>;
  isFinished(): boolean;
}

function makePickerHost(options: {
  cwd: string;
  args?: string;
  currentFile?: string;
  mockedTimers?: boolean;
}): PickerHost {
  const notices: string[] = [];
  const switched: string[] = [];
  let resolveReady!: (driver: PickerDriver) => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<PickerDriver>((resolveDriver, reject) => {
    resolveReady = resolveDriver;
    rejectReady = reject;
  });
  let finished = false;
  let renderQueued = false;
  let renders = 0;
  let lastFrame = "";
  let picker!: PickerHandle;
  let pickerState!: PickerState;
  const renderWaiters = new Set<() => void>();

  const theme = {
    fg: (_: string, text: string) => text,
    bg: (_: string, text: string) => text,
    bold: (text: string) => text,
  };
  const keybindings = {
    matches: (data: string, action: string) =>
      (action === "tui.select.cancel" && data === "\u001b") ||
      (action === "tui.input.tab" && data === "\t") ||
      (action === "tui.select.confirm" && data === "\r") ||
      (action === "tui.select.down" && data === "\u001b[B") ||
      (action === "tui.select.up" && data === "\u001b[A") ||
      (action === "app.tools.expand" && data === "\u000f") ||
      (action === "app.session.delete" && data === "\u0004") ||
      (action === "app.session.rename" && data === "\u0012") ||
      (action === "app.session.archive" && data === "\u0001"),
  };
  const ctx = {
    mode: "tui",
    cwd: options.cwd,
    hasUI: true,
    sessionManager: {
      getSessionFile: () => options.currentFile,
      getSessionId: () => undefined,
    },
    ui: {
      notify(message: string) {
        notices.push(message);
      },
      custom: (factory: Function) =>
        new Promise<unknown>((done) => {
          try {
            const tui = {
              requestRender() {
                if (renderQueued || finished) return;
                renderQueued = true;
                queueMicrotask(() => {
                  renderQueued = false;
                  if (finished) return;
                  renders++;
                  lastFrame = picker.render(120).join("\n");
                  for (const wake of [...renderWaiters]) wake();
                });
              },
            };
            picker = factory(
              tui,
              theme,
              keybindings,
              (result: unknown) => {
                finished = true;
                done(result);
              },
            ) as PickerHandle;
            // SAFETY: SessionPicker exposes the PickerState it renders on props; tests and the bench read it.
            const stateCarrier = picker as unknown as {
              props: { state: PickerState };
            };
            pickerState = stateCarrier.props.state;
            renders++;
            lastFrame = picker.render(120).join("\n");
            const driver: PickerDriver = {
              picker,
              pickerState,
              get renders() {
                return renders;
              },
              get frame() {
                return lastFrame;
              },
              waitFor(predicate, label, waitOptions = {}) {
                return waitForCondition(
                  predicate,
                  label,
                  waitOptions.maxIterations ?? 20000,
                  waitOptions.tickMs,
                  options.mockedTimers === true,
                );
              },
              async settleNextRender() {
                const start = renders;
                await immediate();
                if (renders === start) {
                  renders++;
                  lastFrame = picker.render(120).join("\n");
                }
              },
              async settle(iterations = 4, tickMs = 0) {
                for (let index = 0; index < iterations; index++) {
                  if (tickMs > 0) mock.timers.tick(tickMs);
                  await immediate();
                }
              },
            };
            resolveReady(driver);
          } catch (error) {
            rejectReady(error);
          }
        }),
    },
    switchSession: async (
      path: string,
      switchOptions?: { withSession?: (next: unknown) => Promise<void> },
    ) => {
      switched.push(path);
      if (switchOptions?.withSession) await switchOptions.withSession(ctx);
      return { cancelled: false };
    },
  };

  async function waitForCondition(
    predicate: () => boolean,
    label: string,
    maxIterations: number,
    tickMs?: number,
    mockedTimers = false,
  ): Promise<void> {
    for (let index = 0; index < maxIterations; index++) {
      if (predicate()) return;
      if (tickMs !== undefined && tickMs > 0) mock.timers.tick(tickMs);
      if (mockedTimers) await immediate();
      else await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 2));
    }
    if (predicate()) return;
    throw new Error(
      `Timed out waiting for ${label} (last frame head: ${lastFrame.slice(0, 160).replace(/\n/g, " | ")})`,
    );
  }

  const run = (async () => {
    const { runSessions } = await import("../src/commands.ts");
    await runSessions({} as never, ctx as never, options.args ?? "");
  })();
  run.catch((error) => rejectReady(error));

  return {
    ctx,
    ready,
    notices,
    switched,
    run,
    isFinished: () => finished,
  };
}

async function runBatchWorkload(): Promise<WorkloadResult> {
  const { preview } = await import("../src/fork/batch-archive/plan.ts");
  const { execute } = await import("../src/fork/batch-archive/execute.ts");
  const { cwdDirName } = await import("../src/paths.ts");
  const { setReadProbe } = await import("../src/fork/io-probe.ts");
  const { clearLiteCache } = await import(
    "../src/fork/lite-session-info.ts"
  );
  const saved = saveEnv(ENV_KEYS);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-sessions-batch-")));
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.PI_SESSIONS_ARCHIVE_DIR;
  clearLiteCache();
  const cwd = "/batch-project";
  const baseTimestamp = "2020-01-01T00:00:00.000Z";
  const sessionFolder = (slugName: string): string => {
    const folder = join(dir, "sessions", slugName);
    mkdirSync(folder, { recursive: true });
    return folder;
  };
  const writeSession = (
    folder: string,
    cwdValue: string,
    name: string,
    id: string,
    parentSession?: string,
  ): string => {
    const file = join(folder, `2020-01-01T00-00-00-000Z_${name}.jsonl`);
    writeFileSync(
      file,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd: cwdValue,
        timestamp: baseTimestamp,
        ...(parentSession === undefined ? {} : { parentSession }),
      })}\n${JSON.stringify({
        type: "message",
        id: `m-${id}`,
        message: { role: "user", content: `title ${id}` },
      })}\n`,
    );
    utimesSync(file, fixedTime, fixedTime);
    return file;
  };

  // 128 same-parent children share one directory component.
  const sameCwd = "/batch-same";
  const sameFolder = sessionFolder(cwdDirName(sameCwd));
  const sharedParent = writeSession(
    sameFolder,
    sameCwd,
    "same-parent",
    "same-parent",
  );
  for (let index = 0; index < 128; index++) {
    writeSession(
      sameFolder,
      sameCwd,
      `same-child-${pad(index, 3)}`,
      `same-child-${pad(index, 3)}`,
      sharedParent,
    );
  }

  // 64 independent trees: 4 in one mixed directory for delete/modify/relation
  // changes, and 60 in their own directories.
  const mixedCwd = "/batch-mixed";
  const mixedFolder = sessionFolder(cwdDirName(mixedCwd));
  const independent: string[] = [];
  for (let index = 0; index < 4; index++) {
    independent.push(
      writeSession(
        mixedFolder,
        mixedCwd,
        `ind-${pad(index, 2)}`,
        `ind-${pad(index, 2)}`,
      ),
    );
  }
  for (let index = 4; index < 64; index++) {
    const singleCwd = `/batch-ind-${pad(index, 2)}`;
    const singleFolder = sessionFolder(cwdDirName(singleCwd));
    independent.push(
      writeSession(
        singleFolder,
        singleCwd,
        `ind-${pad(index, 2)}`,
        `ind-${pad(index, 2)}`,
      ),
    );
  }

  const req = {
    cwd,
    current: (): string | undefined => undefined,
    all: true,
    cutoff: Date.parse("2025-01-01T00:00:00.000Z"),
  };
  type Phase = "preview" | "execute";
  let phase: Phase = "preview";
  const counters = {
    previewCandidatePairs: 0,
    previewCandidatePairEvents: 0,
    previewComponents: 0,
    verifyCandidatePairs: 0,
    verifyCandidatePairEvents: 0,
    verifyComponents: 0,
    verifyCheckpoints: 0,
    verifyBeforeWriteCheckpoints: 0,
    verifyCheckpointPaths: 0,
  };
  const stop = setReadProbe((event) => {
    if (event.kind === "batchCandidatePairs") {
      if (phase === "preview") {
        counters.previewCandidatePairs += event.count;
        counters.previewCandidatePairEvents++;
      } else {
        counters.verifyCandidatePairs += event.count;
        counters.verifyCandidatePairEvents++;
      }
    } else if (event.kind === "batchComponent") {
      if (phase === "preview") counters.previewComponents++;
      else counters.verifyComponents++;
    } else if (event.kind === "batchCheckpoint") {
      counters.verifyCheckpoints++;
      counters.verifyCheckpointPaths += event.paths;
      if (event.checkpoint === "beforeWrite")
        counters.verifyBeforeWriteCheckpoints++;
    }
  });

  try {
    const batch = await preview(req);
    const outcomeList: unknown[] = [];
    // Mixed changes after preview: add, delete, content modification and a
    // relation change; the shared-parent component stays stable.
    writeSession(
      mixedFolder,
      mixedCwd,
      "extra-root",
      "extra-root",
    );
    unlinkSync(independent[0]!);
    appendFileSync(independent[1]!, "\n");
    writeFileSync(
      independent[2]!,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "ind-02",
        cwd: mixedCwd,
        timestamp: baseTimestamp,
        parentSession: independent[3]!,
      })}\n${JSON.stringify({
        type: "message",
        id: "m-ind-02",
        message: { role: "user", content: "title ind-02" },
      })}\n`,
    );
    utimesSync(independent[2]!, fixedTime, fixedTime);

    phase = "execute";
    const result = await execute(batch, {
      onTreeResult: (outcome) => outcomeList.push(outcome),
    });
    const relPath = (path: string): string => normalizePath(dir, path);
    const output = {
      preview: {
        trees: batch.trees.map((tree) => ({
          root: relPath(tree.root),
          members: tree.members.map(relPath),
          reason: tree.reason ?? null,
        })),
        skipped: batch.skipped,
      },
      execute: {
        completed: result.completed,
        skipped: result.skipped,
        failed: result.failed,
        remaining: result.remaining,
        error: result.error,
        reasons: [...result.reasons],
        outcomes: outcomeList.map((raw) => {
          const outcome = raw as {
            kind: string;
            treeIndex: number;
            root: string;
            reason?: string;
            error?: string;
          };
          return {
            kind: outcome.kind,
            treeIndex: outcome.treeIndex,
            root: relPath(outcome.root),
            ...(outcome.reason === undefined
              ? {}
              : { reason: outcome.reason }),
            ...(outcome.error === undefined ? {} : { error: outcome.error }),
          };
        }),
      },
    };
    return {
      metrics: {
        ...counters,
        previewTrees: batch.trees.length,
        previewSkipped: batch.skipped.length,
        completed: result.completed,
        skipped: result.skipped,
        failed: result.failed,
        remaining: result.remaining,
      },
      output,
    };
  } finally {
    stop();
    clearLiteCache();
    restoreEnv(saved);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runFullTextWorkload(): Promise<WorkloadResult> {
  const { cwdDirName } = await import("../src/paths.ts");
  const { setReadProbe } = await import("../src/fork/io-probe.ts");
  const { clearLiteCache } = await import(
    "../src/fork/lite-session-info.ts"
  );
  const { canFullText } = await import("../src/fork/full-text.ts");
  const { publishMutation } = await import(
    "../src/fork/mutation-events.ts"
  );
  if (!canFullText())
    throw new Error(
      "Full-text workload requires Linux safe descriptor capability; explicit refusal verified",
    );
  const saved = saveEnv(ENV_KEYS);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-sessions-full-")));
  const cwd = "/full-project";
  const slug = cwdDirName(cwd);
  const folder = join(dir, "sessions", slug);
  mkdirSync(folder, { recursive: true });
  const total = 512;
  const matchEvery = 8;
  const paths: string[] = [];
  for (let index = 0; index < total; index++) {
    const id = `id-${pad(index, 3)}`;
    const file = join(folder, `${id}.jsonl`);
    const timestamp = new Date(fixedMs + index * 1000).toISOString();
    const body = `body-${pad(index, 3)}${index % matchEvery === 0 ? " needle" : " plain"}`;
    writeFileSync(
      file,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd,
        timestamp,
      })}\n${JSON.stringify({
        type: "message",
        id: "m0",
        message: { role: "user", content: `title-${pad(index, 3)}` },
      })}\n${JSON.stringify({
        type: "message",
        id: "m1",
        message: { role: "assistant", content: body },
      })}\n`,
    );
    utimesSync(file, fixedTime, fixedTime);
    paths.push(file);
  }
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.PI_SESSIONS_ARCHIVE_DIR;
  clearLiteCache();

  type PhaseName = "setup" | "cold" | "hot";
  const phase: { name: PhaseName } = { name: "setup" };
  const metricsByPhase: Record<string, Record<string, number>> = {
    setup: {},
    cold: {},
    hot: {},
  };
  const bump = (key: string, amount = 1): void => {
    const bucket = metricsByPhase[phase.name]!;
    bucket[key] = (bucket[key] ?? 0) + amount;
  };
  const stop = setReadProbe((event) => {
    if (event.kind === "fullTextQueueItem") bump("queueItems");
    else if (event.kind === "fullTextVerifyTask") {
      bump("verifyTasks");
      bump(`verifyTasks.${event.source}`);
    } else if (event.kind === "fullTextProjectOpen")
      bump("projectSyncOpens");
    else if (event.kind === "scan" && event.requestId.startsWith("picker-text-"))
      bump("bodyScans");
    else if (
      event.kind === "readBlock" &&
      event.requestId.startsWith("picker-text-") &&
      event.bytesRead === 0
    )
      bump("bodyScansFinished");
  });

  mock.timers.enable({ apis: ["setTimeout", "Date"], now: fixedMs });
  try {
    const host = makePickerHost({ cwd, args: "", mockedTimers: true });
    const driver = await host.ready;
    const state = driver.pickerState;
    await driver.waitFor(
      () => !state.loading && state.rows().length === total,
      "initial 512-row load",
      { tickMs: 20 },
    );
    driver.picker.handleInput("needle");
    await driver.settle(2, 20);
    phase.name = "cold";
    driver.picker.handleInput("\u000f");
    await driver.waitFor(
      () =>
        !state.loading &&
        state.rows().length === total / matchEvery &&
        (metricsByPhase.cold!.bodyScansFinished ?? 0) >= total,
      "cold Full scan and projection",
      { tickMs: 20 },
    );
    await driver.settle(4, 20);
    const normalizeRows = () =>
      state.rows().map((row) => ({
        path: normalizePath(dir, row.record.info.path),
        title: row.record.info.firstMessage,
        text: row.record.info.allMessagesText,
      }));
    const coldRows = normalizeRows();
    if (coldRows.length !== total / matchEvery)
      throw new Error(
        `Cold Full scan expected ${total / matchEvery} matches, got ${coldRows.length}`,
      );
    phase.name = "hot";
    publishMutation({
      operationId: "benchmark-noop-hot-reload",
      touched: [join(dir, "sessions", "other", "ghost.jsonl")],
      writeIntents: [],
      performed: true,
      partial: false,
      mutationUncertain: false,
      conflicts: [],
      successfulSessions: [],
    });
    await driver.waitFor(
      () =>
        !state.loading &&
        state.rows().length === total / matchEvery &&
        (metricsByPhase.hot!.verifyTasks ?? 0) >= total,
      "hot same-range reload verification",
      { tickMs: 20 },
    );
    let previousVerify = -1;
    let stable = 0;
    for (let index = 0; index < 80 && stable < 5; index++) {
      mock.timers.tick(20);
      await immediate();
      const currentVerify = metricsByPhase.hot!.verifyTasks ?? 0;
      if (
        currentVerify === previousVerify &&
        !state.loading &&
        state.rows().length === total / matchEvery
      )
        stable++;
      else stable = 0;
      previousVerify = currentVerify;
    }
    const hotRows = normalizeRows();
    if (!isDeepStrictEqual(coldRows, hotRows))
      throw new Error("Hot same-range Full replay results differ from cold scan");
    driver.picker.handleInput("\u001b");
    await host.run;
    return {
      metrics: {
        coldQueueItems: metricsByPhase.cold!.queueItems ?? 0,
        coldVerifyTasks: metricsByPhase.cold!.verifyTasks ?? 0,
        coldScanTasks: metricsByPhase.cold!["verifyTasks.scan"] ?? 0,
        coldHasVerifyTasks: metricsByPhase.cold!["verifyTasks.has"] ?? 0,
        coldProjectSyncOpens:
          metricsByPhase.cold!.projectSyncOpens ?? 0,
        coldBodyScans: metricsByPhase.cold!.bodyScans ?? 0,
        hotQueueItems: metricsByPhase.hot!.queueItems ?? 0,
        hotVerifyTasks: metricsByPhase.hot!.verifyTasks ?? 0,
        hotScanTasks: metricsByPhase.hot!["verifyTasks.scan"] ?? 0,
        hotHasVerifyTasks: metricsByPhase.hot!["verifyTasks.has"] ?? 0,
        hotProjectSyncOpens: metricsByPhase.hot!.projectSyncOpens ?? 0,
        hotBodyScans: metricsByPhase.hot!.bodyScans ?? 0,
        matchedRows: coldRows.length,
      },
      output: {
        cold: coldRows,
        hot: hotRows,
      },
    };
  } finally {
    stop();
    mock.timers.reset();
    clearLiteCache();
    restoreEnv(saved);
    rmSync(dir, { recursive: true, force: true });
  }
}

interface LineCase {
  name: string;
  fileContent: Buffer;
  expected: {
    headerId: string;
    messageCount: number;
    firstMessage: string;
    fullText: string;
    uncertifiableTail: boolean;
  };
}

function buildFixedJsonl(options: {
  name: string;
  totalBytes: number;
  mode: "short" | "medium" | "long" | "long-header";
  tail: "complete-newline" | "complete-no-newline" | "torn";
}): LineCase {
  const cwd = "/line-project";
  const headerId = `line-${options.name}`;
  const timestamp = fixedTime.toISOString();
  const headerBase = {
    type: "session",
    version: 3,
    id: headerId,
    cwd,
    timestamp,
  };
  const makeMessage = (index: number, content: string) => ({
    type: "message",
    id: `m${index}`,
    message: { role: index % 2 === 0 ? "user" : "assistant", content },
  });
  const headerLine =
    options.mode === "long-header"
      ? JSON.stringify({ ...headerBase, padding: "h".repeat(120 * 1024) })
      : JSON.stringify(headerBase);
  const tail =
    options.tail === "torn"
      ? '{"type":"message","id":"m-torn","message":'
      : "";
  const trailer =
    options.tail === "complete-newline" || options.tail === "torn"
      ? "\n"
      : "";
  const fixedBytes =
    Buffer.byteLength(headerLine) +
    Buffer.byteLength(trailer) +
    Buffer.byteLength(tail);
  const messages: string[] = [];
  const contents: string[] = [];

  const buildMessagesWithSlack = (
    buildLine: (index: number, content: string) => string,
    makeContent: (index: number) => string,
  ): void => {
    const targetUsed = options.totalBytes - fixedBytes;
    let used = 0;
    let index = 0;
    while (true) {
      const content = makeContent(index);
      const line = buildLine(index, content);
      const lineUsed = Buffer.byteLength(line) + 1;
      if (messages.length > 0 && used + lineUsed > targetUsed) break;
      messages.push(line);
      contents.push(content);
      used += lineUsed;
      index++;
      if (used >= targetUsed) break;
    }
    if (messages.length === 0)
      throw new Error(`Line fixture ${options.name} produced no messages`);
    const slack = targetUsed - used;
    if (slack > 0) {
      const lastIndex = messages.length - 1;
      const lastContent = contents[lastIndex]! + "y".repeat(slack);
      messages[lastIndex] = buildLine(lastIndex, lastContent);
      contents[lastIndex] = lastContent;
    }
  };

  if (options.mode === "short" || options.mode === "medium") {
    const lineTarget = options.mode === "short" ? 120 : 4096;
    const emptyOverhead = (index: number): number =>
      Buffer.byteLength(
        JSON.stringify(makeMessage(index, "")),
      );
    buildMessagesWithSlack(
      (index, content) => JSON.stringify(makeMessage(index, content)),
      (index) => {
        const contentLength = Math.max(1, lineTarget - emptyOverhead(index));
        return `${index % 2 === 0 ? "user" : "assist"}-${pad(index, 4)}-${"x".repeat(contentLength)}`;
      },
    );
  } else {
    const emptyFileBytes =
      Buffer.byteLength(headerLine) +
      1 +
      Buffer.byteLength(
        JSON.stringify(makeMessage(0, "")),
      ) +
      Buffer.byteLength(trailer) +
      Buffer.byteLength(tail);
    const contentBytes = options.totalBytes - emptyFileBytes;
    if (contentBytes <= 0)
      throw new Error(`Line fixture ${options.name} has no content budget`);
    const multibyte = "汉字边界🙂";
    const prefixLength = Math.max(
      1,
      64 * 1024 - Buffer.byteLength(headerLine) - 1 - 64,
    );
    const prefix = "a".repeat(prefixLength);
    const baseContent = prefix + multibyte;
    const remaining =
      contentBytes - Buffer.byteLength(baseContent);
    if (remaining < 0)
      throw new Error(`Line fixture ${options.name} is too small for multibyte`);
    const content = baseContent + "b".repeat(remaining);
    if (Buffer.byteLength(content) !== contentBytes)
      throw new Error(`Line fixture ${options.name} content byte mismatch`);
    messages.push(JSON.stringify(makeMessage(0, content)));
    contents.push(content);
  }
  const joined = `${headerLine}\n${messages.join("\n")}${trailer}${tail}`;
  const fileContent = Buffer.from(joined, "utf8");
  if (fileContent.length !== options.totalBytes)
    throw new Error(
      `Line fixture ${options.name} expected ${options.totalBytes} bytes, got ${fileContent.length}`,
    );
  const fullText = contents.join(" ");
  return {
    name: options.name,
    fileContent,
    expected: {
      headerId,
      messageCount: contents.length,
      firstMessage: contents[0]!,
      fullText,
      uncertifiableTail: options.tail === "torn",
    },
  };
}

function normalizeLiteInfo(
  info:
    | {
        id: unknown;
        idPresent: boolean;
        cwd: string;
        name?: string;
        parentSessionPath?: string | null;
        created: Date;
        modified: Date;
        activitySource?: string;
        messageCount: number;
        firstMessage?: string;
        firstEntryId?: string;
        uncertifiableTail: boolean;
        stats: { retainedMessageTextChars: number };
      }
    | undefined,
): Record<string, unknown> | null {
  if (!info) return null;
  const firstMessage = info.firstMessage ?? "";
  return {
    id: info.id ?? null,
    idPresent: info.idPresent,
    cwd: info.cwd,
    name: info.name ?? null,
    parentSessionPath: info.parentSessionPath ?? null,
    created: Number.isNaN(info.created.getTime())
      ? "invalid"
      : info.created.toISOString(),
    modified: Number.isNaN(info.modified.getTime())
      ? "invalid"
      : info.modified.toISOString(),
    activitySource: info.activitySource ?? null,
    messageCount: info.messageCount,
    firstMessage: {
      length: firstMessage.length,
      sha256: sha256(firstMessage),
    },
    firstEntryId: info.firstEntryId ?? null,
    uncertifiableTail: info.uncertifiableTail,
    retainedMessageTextChars: info.stats.retainedMessageTextChars,
  };
}

function normalizeTextResult(text: string | undefined): Record<string, unknown> | null {
  if (text === undefined) return null;
  return { length: text.length, sha256: sha256(text) };
}

async function runLongLinesWorkload(): Promise<WorkloadResult> {
  const { cwdDirName } = await import("../src/paths.ts");
  const { SessionCatalog } = await import("../src/fork/session-catalog.ts");
  const { readLiteSessionInfoSync, readLiteSessionInfo, clearLiteCache } =
    await import("../src/fork/lite-session-info.ts");
  const { readSdkHeaderId } = await import("../src/fork/safe-read.ts");
  const { FullTextStore } = await import("../src/fork/full-text.ts");
  const { setReadProbe } = await import("../src/fork/io-probe.ts");
  const { remoteSessionLayout } = await import(
    "../src/fork/storage/remote.ts"
  );

  const saved = saveEnv(ENV_KEYS);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-sessions-lines-")));
  const totalBytes = 256 * 1024;
  const cases: LineCase[] = [
    buildFixedJsonl({
      name: "short-complete-no-newline",
      totalBytes,
      mode: "short",
      tail: "complete-no-newline",
    }),
    buildFixedJsonl({
      name: "medium-complete-newline",
      totalBytes,
      mode: "medium",
      tail: "complete-newline",
    }),
    buildFixedJsonl({
      name: "long-complete-no-newline",
      totalBytes,
      mode: "long",
      tail: "complete-no-newline",
    }),
    buildFixedJsonl({
      name: "long-torn-tail",
      totalBytes,
      mode: "long",
      tail: "torn",
    }),
    buildFixedJsonl({
      name: "long-header",
      totalBytes,
      mode: "long-header",
      tail: "complete-newline",
    }),
  ];

  const metrics: Record<string, number> = {};
  const output: Record<string, unknown> = {};
  let activeBucket: Record<string, number> | undefined;
  let activePath: string | undefined;
  const stop = setReadProbe((event) => {
    if (
      event.kind === "lineSplit" &&
      activeBucket &&
      event.path === activePath
    ) {
      activeBucket.chunks = (activeBucket.chunks ?? 0) + 1;
      activeBucket.decodedChars =
        (activeBucket.decodedChars ?? 0) + event.decodedChars;
      activeBucket.checkedChars =
        (activeBucket.checkedChars ?? 0) + event.checkedChars;
      activeBucket[`source.${event.source}.decodedChars`] =
        (activeBucket[`source.${event.source}.decodedChars`] ?? 0) +
        event.decodedChars;
      activeBucket[`source.${event.source}.checkedChars`] =
        (activeBucket[`source.${event.source}.checkedChars`] ?? 0) +
        event.checkedChars;
    }
  });

  try {
    for (const lineCase of cases) {
      const caseRoot = join(dir, lineCase.name);
      const agentDir = join(caseRoot, "agent");
      const cwd = "/line-project";
      const slug = cwdDirName(cwd);
      const liveFolder = join(agentDir, "sessions", slug);
      mkdirSync(liveFolder, { recursive: true });
      const file = join(liveFolder, `${lineCase.name}.jsonl`);
      writeFileSync(file, lineCase.fileContent);
      utimesSync(file, fixedTime, fixedTime);
      if (statSync(file).size !== totalBytes)
        throw new Error(`${lineCase.name}: unexpected file size`);
      process.env.PI_CODING_AGENT_DIR = agentDir;
      delete process.env.PI_SESSIONS_ARCHIVE_DIR;
      clearLiteCache();
      const caseOutput: Record<string, unknown> = {};
      const runBucket = async (
        step: string,
        pathForEvents: string,
        action: () => Promise<void> | void,
      ): Promise<void> => {
        const bucket: Record<string, number> = {};
        activeBucket = bucket;
        activePath = pathForEvents;
        try {
          await action();
        } finally {
          activeBucket = undefined;
          activePath = undefined;
        }
        for (const [key, value] of Object.entries(bucket))
          metrics[`${lineCase.name}.${step}.${key}`] = value;
      };
      const root = join(agentDir, "sessions");

      await runBucket("sdk-header", file, () => {
        caseOutput.sdkHeader = readSdkHeaderId(file) ?? null;
      });
      await runBucket("lite-sync", file, () => {
        caseOutput.liteSync = normalizeLiteInfo(
          readLiteSessionInfoSync(file, root, { strictIO: true }),
        );
      });
      await runBucket("lite-async", file, () => {
        return (async () => {
          caseOutput.liteAsync = normalizeLiteInfo(
            await readLiteSessionInfo(file, { root, fresh: true }),
          );
        })();
      });
      const records = await new SessionCatalog().load("current", cwd, {
        sources: ["live"],
      });
      if (records.length !== 1)
        throw new Error(
          `${lineCase.name}: expected one catalog record, got ${records.length}`,
        );
      const record = records[0]!;
      const store = new FullTextStore();
      await runBucket("full-local", file, async () => {
        caseOutput.fullLocal = normalizeTextResult(
          await store.scan(record),
        );
      });
      const syncInfo = caseOutput.liteSync as Record<string, unknown>;
      if (!isDeepStrictEqual(caseOutput.liteSync, caseOutput.liteAsync))
        throw new Error(`${lineCase.name}: sync and async lite info differ`);
      const fullLocal = caseOutput.fullLocal as {
        length: number;
        sha256: string;
      };
      if (
        fullLocal.length !== lineCase.expected.fullText.length ||
        fullLocal.sha256 !== sha256(lineCase.expected.fullText)
      )
        throw new Error(
          `${lineCase.name}: local full text differs from fixture expectation`,
        );
      if (caseOutput.sdkHeader !== lineCase.expected.headerId)
        throw new Error(`${lineCase.name}: unexpected sdk header id`);
      if (syncInfo.messageCount !== lineCase.expected.messageCount)
        throw new Error(`${lineCase.name}: unexpected message count`);
      if (
        syncInfo.uncertifiableTail !== lineCase.expected.uncertifiableTail
      )
        throw new Error(`${lineCase.name}: unexpected tail state`);

      if (lineCase.name === "long-complete-no-newline") {
        const location: RcloneArchiveLocation = {
          kind: "rclone",
          remote: "nas",
          directory: "pi-sessions-lines",
          target: "nas:pi-sessions-lines",
        };
        const layout = remoteSessionLayout(location, {
          slug,
          filename: `${lineCase.name}.jsonl`,
        });
        const summary: RemoteSummary = {
          version: 1,
          id: lineCase.expected.headerId,
          idPresent: true,
          idNegativeZero: false,
          name: null,
          cwd,
          parentSessionPath: null,
          parentPresent: false,
          firstEntryId: "m0",
          firstMessage: lineCase.expected.firstMessage.slice(0, 4096),
          created: fixedTime.toISOString(),
          modified: fixedTime.toISOString(),
          archivedAt: fixedTime.toISOString(),
          messageCount: lineCase.expected.messageCount,
          jsonl: {
            path: layout.jsonlRelative,
            size: lineCase.fileContent.length,
          },
          companions: [],
        };
        // SAFETY: the bench constructs a remote catalog record shape for FullTextStore.scanRemote.
        const remoteRecord = {
          rawId: summary.id,
          titleText: summary.firstMessage ?? "",
          info: {
            path: layout.jsonlPath,
            id: summary.id,
            cwd,
            name: undefined,
            parentSessionPath: undefined,
            created: fixedTime,
            modified: fixedTime,
            messageCount: summary.messageCount,
            firstMessage: summary.firstMessage ?? "(no messages)",
            allMessagesText: summary.firstMessage ?? "",
          },
          archived: true,
          archiveDate: fixedTime,
          actionable: true,
          remote: { location, layout, summary },
        } as unknown as SessionRecord;
        const remoteOutputs: Record<string, unknown> = {};
        for (const chunkSize of [16 * 1024, 64 * 1024, 128 * 1024]) {
          // SAFETY: FullTextStore.scanRemote only calls catStream on the injected client.
          const client = {
            catStream: async (
              remotePath: string,
              onChunk: (chunk: Buffer) => void,
              options: { signal?: AbortSignal } = {},
            ): Promise<void> => {
              if (remotePath !== layout.jsonlPath)
                throw new Error(`Unexpected remote body path ${remotePath}`);
              const data = lineCase.fileContent;
              for (let offset = 0; offset < data.length; offset += chunkSize) {
                options.signal?.throwIfAborted();
                onChunk(data.subarray(offset, offset + chunkSize));
              }
            },
          } as unknown as RcloneClient;
          const remoteStore = new FullTextStore({ remoteClient: client });
          let remoteText: string | undefined;
          await runBucket(`full-remote-${chunkSize}`, layout.jsonlPath, async () => {
            remoteText = await remoteStore.scan(remoteRecord);
          });
          remoteOutputs[String(chunkSize)] = normalizeTextResult(remoteText);
          if (remoteText !== lineCase.expected.fullText)
            throw new Error(
              `${lineCase.name}: remote text differs at chunk ${chunkSize}`,
            );
        }
        caseOutput.fullRemote = remoteOutputs;
      }
      output[lineCase.name] = caseOutput;
    }
    return { metrics, output };
  } finally {
    stop();
    clearLiteCache();
    restoreEnv(saved);
    rmSync(dir, { recursive: true, force: true });
  }
}

interface RemoteFixture {
  dir: string;
  agentDir: string;
  fakeRoot: string;
  binDir: string;
  cli: string;
  log: string;
}

function createRemoteFixture(prefix: string): RemoteFixture {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `pi-sessions-${prefix}-`)));
  const agentDir = join(dir, "agent");
  mkdirSync(join(agentDir, "sessions"), { recursive: true });
  const fakeRoot = join(dir, "remote");
  mkdirSync(fakeRoot, { recursive: true });
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const cli = join(binDir, "rclone");
  writeFileSync(cli, readFileSync(fakeRcloneFixturePath));
  chmodSync(cli, 0o755);
  return {
    dir,
    agentDir,
    fakeRoot,
    binDir,
    cli,
    log: join(dir, "invocations.jsonl"),
  };
}

function activateRemoteFixture(
  fixture: RemoteFixture,
  directory: string,
): void {
  const originalPath = process.env.PATH ?? "";
  process.env.PI_CODING_AGENT_DIR = fixture.agentDir;
  process.env.PI_SESSIONS_ARCHIVE_DIR = `rclone://nas/${directory}`;
  process.env.PATH = `${fixture.binDir}:${originalPath}`;
  process.env.FAKE_RCLONE_ROOT = fixture.fakeRoot;
  process.env.FAKE_RCLONE_LOG = fixture.log;
  for (const key of ENV_KEYS) {
    if (
      key.startsWith("FAKE_RCLONE_FAIL") ||
      key.startsWith("FAKE_RCLONE_HOOK") ||
      key.startsWith("FAKE_RCLONE_SLEEP") ||
      key.startsWith("FAKE_RCLONE_DELETE_THEN_FAIL")
    )
      delete process.env[key];
  }
}

function remoteLocalPath(fixture: RemoteFixture, remotePath: string): string {
  const index = remotePath.indexOf(":");
  if (index <= 0) throw new Error(`Not a remote path: ${remotePath}`);
  return join(fixture.fakeRoot, remotePath.slice(index + 1));
}

function sessionBody(
  id: string,
  messages: readonly string[],
  cwd: string,
  parentSession?: string,
): string {
  const header = {
    type: "session",
    version: 3,
    id,
    cwd,
    timestamp: fixedTime.toISOString(),
    ...(parentSession === undefined ? {} : { parentSession }),
  };
  const lines = [JSON.stringify(header)];
  messages.forEach((content, index) => {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `m${index + 1}`,
        message: {
          role: index % 2 === 0 ? "user" : "assistant",
          content,
        },
      }),
    );
  });
  return `${lines.join("\n")}\n`;
}

function locationFor(directory: string): RcloneArchiveLocation {
  return {
    kind: "rclone",
    remote: "nas",
    directory,
    target: `nas:${directory}`,
  };
}

function seedRemoteSession(
  fixture: RemoteFixture,
  location: RcloneArchiveLocation,
  options: {
    slug: string;
    filename: string;
    id: string;
    cwd: string;
    messages: readonly string[];
    name?: string | null;
    parentSessionPath?: string | null;
    archivedAt?: string;
  },
): { layout: RemoteSessionLayout; summary: RemoteSummary; summaryPath: string } {
  const layout = remoteSessionLayout(location, {
    slug: options.slug,
    filename: options.filename,
  });
  const body = sessionBody(
    options.id,
    options.messages,
    options.cwd,
    options.parentSessionPath ?? undefined,
  );
  const bodyPath = remoteLocalPath(fixture, layout.jsonlPath);
  mkdirSync(dirname(bodyPath), { recursive: true });
  writeFileSync(bodyPath, body);
  utimesSync(bodyPath, fixedTime, fixedTime);
  const summary: RemoteSummary = {
    version: 1,
    id: options.id,
    idPresent: true,
    idNegativeZero: false,
    name: options.name ?? null,
    cwd: options.cwd,
    parentSessionPath: options.parentSessionPath ?? null,
    parentPresent: options.parentSessionPath !== undefined,
    firstEntryId: "m1",
    firstMessage: options.messages[0] ?? null,
    created: fixedTime.toISOString(),
    modified: fixedTime.toISOString(),
    archivedAt: options.archivedAt ?? "2025-02-01T00:00:00.000Z",
    messageCount: options.messages.length,
    jsonl: { path: layout.jsonlRelative, size: Buffer.byteLength(body) },
    companions: [],
  };
  const summaryPath = remoteLocalPath(fixture, layout.summaryPath);
  mkdirSync(dirname(summaryPath), { recursive: true });
  writeFileSync(summaryPath, serializeRemoteSummary(summary));
  utimesSync(summaryPath, fixedTime, fixedTime);
  return { layout, summary, summaryPath };
}

let remoteHelpers:
  | {
      remoteSessionLayout: typeof import("../src/fork/storage/remote.ts").remoteSessionLayout;
      serializeRemoteSummary: typeof import("../src/fork/storage/remote.ts").serializeRemoteSummary;
    }
  | undefined;

async function prepareRemoteHelpers(): Promise<void> {
  if (remoteHelpers) return;
  const remote = await import("../src/fork/storage/remote.ts");
  remoteHelpers = {
    remoteSessionLayout: remote.remoteSessionLayout,
    serializeRemoteSummary: remote.serializeRemoteSummary,
  };
}

function remoteSessionLayout(
  ...args: Parameters<
    typeof import("../src/fork/storage/remote.ts").remoteSessionLayout
  >
): ReturnType<typeof import("../src/fork/storage/remote.ts").remoteSessionLayout> {
  if (!remoteHelpers)
    throw new Error("Remote helpers not initialized");
  return remoteHelpers.remoteSessionLayout(...args);
}

function serializeRemoteSummary(summary: RemoteSummary): string {
  if (!remoteHelpers)
    throw new Error("Remote helpers not initialized");
  return remoteHelpers.serializeRemoteSummary(summary);
}

interface Invocation {
  command: string;
  args: string[];
}

function readInvocations(fixture: RemoteFixture): Invocation[] {
  if (!existsSync(fixture.log)) return [];
  const text = readFileSync(fixture.log, "utf8").trim();
  if (!text) return [];
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const parsed = JSON.parse(line) as Invocation;
      return { command: parsed.command, args: parsed.args };
    });
}

function clearRemoteLog(fixture: RemoteFixture): void {
  rmSync(fixture.log, { force: true });
}

function summarizeInvocations(
  invocations: readonly Invocation[],
): {
  topLevelListings: number;
  summaryReads: number;
  summaryReadPaths: string[];
  stats: number;
  bodyReads: number;
} {
  const listings = invocations.filter(
    (entry) =>
      entry.command === "lsjson" &&
      !entry.args.includes("--stat"),
  );
  const summaryCats = invocations
    .filter(
      (entry) =>
        entry.command === "cat" &&
        typeof entry.args.at(-1) === "string" &&
        entry.args.at(-1)!.endsWith(".meta.json"),
    )
    .map((entry) => entry.args.at(-1)!);
  const bodyCats = invocations.filter(
    (entry) =>
      entry.command === "cat" &&
      typeof entry.args.at(-1) === "string" &&
      entry.args.at(-1)!.endsWith(".jsonl"),
  );
  const stats = invocations.filter(
    (entry) => entry.command === "lsjson" && entry.args.includes("--stat"),
  );
  return {
    topLevelListings: listings.length,
    summaryReads: summaryCats.length,
    summaryReadPaths: summaryCats
      .map((path) => path.replace(/^[^:]+:\/?/, ""))
      .sort(),
    stats: stats.length,
    bodyReads: bodyCats.length,
  };
}

function normalizeRemoteRow(
  row: {
    record: SessionRecord;
  },
): Record<string, unknown> {
  const info = row.record.info;
  const remote = fileSnapshot(row.record.observation);
  const layout = remote?.layout;
  return {
    path: layout ? `${layout.slug}/${layout.filename}` : info.path,
    id: row.record.rawId ?? null,
    name: info.name ?? null,
    title: info.firstMessage,
    messageCount: info.messageCount,
    created: Number.isNaN(info.created.getTime())
      ? "invalid"
      : info.created.toISOString(),
    modified: Number.isNaN(info.modified.getTime())
      ? "invalid"
      : info.modified.toISOString(),
    archiveDate: Number.isNaN(row.record.archiveDate.getTime())
      ? "invalid"
      : row.record.archiveDate.toISOString(),
    actionable: row.record.actionable ?? null,
    error: remote?.error ?? null,
  };
}

async function openRemotePicker(options: {
  cwd: string;
  expectedRows: number;
}): Promise<{
  rows: Record<string, unknown>[];
  notices: string[];
  switched: string[];
}> {
  const host = makePickerHost({ cwd: options.cwd, args: "archived" });
  const driver = await host.ready;
  const state = driver.pickerState;
  try {
    await driver.waitFor(
      () => !state.loading && state.rows().length === options.expectedRows,
      `remote rows ${options.expectedRows}`,
    );
  } catch (error) {
    throw new Error(
      `${String(error)}; notices=${JSON.stringify(host.notices)}; rows=${state.rows().length}`,
    );
  }
  await driver.settle(2);
  const rows = state.rows().map(normalizeRemoteRow);
  driver.picker.handleInput("\u001b");
  await host.run;
  return { rows, notices: host.notices, switched: host.switched };
}

async function runRemoteReopenWorkload(): Promise<WorkloadResult> {
  const { setReadProbe } = await import("../src/fork/io-probe.ts");
  const { clearLiteCache } = await import(
    "../src/fork/lite-session-info.ts"
  );
  const { cwdDirName } = await import("../src/paths.ts");
  await prepareRemoteHelpers();
  const saved = saveEnv(ENV_KEYS);
  const originalDateNow = Date.now;
  let nowMs = fixedMs;
  Date.now = () => nowMs;
  const fixtures: RemoteFixture[] = [];
  const makeFixture = (prefix: string): RemoteFixture => {
    const fixture = createRemoteFixture(prefix);
    fixtures.push(fixture);
    return fixture;
  };
  const metrics: Record<string, number> = {};
  const output: Record<string, unknown> = {};
  const stop = setReadProbe(() => {});
  try {
    // Two interactive opens of the same simulated remote; only the stable
    // summaries are eligible for cross-open reuse after 6.1.
    const reopenFixture = makeFixture("reopen");
    const reopenDirectory = "pi-sessions-reopen";
    activateRemoteFixture(reopenFixture, reopenDirectory);
    const reopenLocation = locationFor(reopenDirectory);
    const reopenCwd = "/remote-project";
    const reopenSlug = cwdDirName(reopenCwd);
    for (let index = 0; index < 12; index++) {
      seedRemoteSession(reopenFixture, reopenLocation, {
        slug: reopenSlug,
        filename: `reopen-${pad(index, 2)}.jsonl`,
        id: `reopen-${pad(index, 2)}`,
        cwd: reopenCwd,
        messages: [`reopen title ${pad(index, 2)}`],
        archivedAt: new Date(fixedMs + index * 1000).toISOString(),
      });
    }
    clearRemoteLog(reopenFixture);
    nowMs = fixedMs;
    const open1 = await openRemotePicker({
      cwd: reopenCwd,
      expectedRows: 12,
    });
    const inv1 = summarizeInvocations(readInvocations(reopenFixture));
    clearRemoteLog(reopenFixture);
    nowMs = fixedMs + 1000;
    const open2 = await openRemotePicker({
      cwd: reopenCwd,
      expectedRows: 12,
    });
    const inv2 = summarizeInvocations(readInvocations(reopenFixture));
    if (!isDeepStrictEqual(open1.rows, open2.rows))
      throw new Error("Remote reopen rows differ between first and second open");
    metrics["twoOpens.open1.topLevelListings"] = inv1.topLevelListings;
    metrics["twoOpens.open1.summaryReads"] = inv1.summaryReads;
    metrics["twoOpens.open2.topLevelListings"] = inv2.topLevelListings;
    metrics["twoOpens.open2.summaryReads"] = inv2.summaryReads;
    output.twoOpens = {
      rows: open1.rows,
      notices: open1.notices,
    };

    // Expiry boundary: access at 299999 ms still reuses without renewal, and
    // exactly 300000 ms is expired. Use a fresh target to isolate the cache.
    const expiryFixture = makeFixture("expiry");
    const expiryDirectory = "pi-sessions-expiry";
    activateRemoteFixture(expiryFixture, expiryDirectory);
    const expiryLocation = locationFor(expiryDirectory);
    const expiryCwd = "/expiry-project";
    const expirySlug = cwdDirName(expiryCwd);
    for (let index = 0; index < 2; index++) {
      seedRemoteSession(expiryFixture, expiryLocation, {
        slug: expirySlug,
        filename: `expiry-${index}.jsonl`,
        id: `expiry-${index}`,
        cwd: expiryCwd,
        messages: [`expiry title ${index}`],
      });
    }
    nowMs = fixedMs;
    await openRemotePicker({ cwd: expiryCwd, expectedRows: 2 });
    clearRemoteLog(expiryFixture);
    nowMs = fixedMs + 299_999;
    const nearExpiry = await openRemotePicker({
      cwd: expiryCwd,
      expectedRows: 2,
    });
    const nearExpiryInv = summarizeInvocations(readInvocations(expiryFixture));
    clearRemoteLog(expiryFixture);
    nowMs = fixedMs + 300_000;
    const expired = await openRemotePicker({
      cwd: expiryCwd,
      expectedRows: 2,
    });
    const expiredInv = summarizeInvocations(readInvocations(expiryFixture));
    if (!isDeepStrictEqual(nearExpiry.rows, expired.rows))
      throw new Error("Remote expiry rows differ before and after timeout");
    metrics["expiry.beforeTimeoutSummaryReads"] =
      nearExpiryInv.summaryReads;
    metrics["expiry.atTimeoutSummaryReads"] = expiredInv.summaryReads;
    metrics["expiry.topLevelListings"] =
      nearExpiryInv.topLevelListings + expiredInv.topLevelListings;
    output.expiry = {
      rows: nearExpiry.rows,
      notices: nearExpiry.notices,
    };

    // Summary attribute change and removal must invalidate only the affected
    // item; unaffected items remain cache-eligible in later implementations.
    const changeFixture = makeFixture("changes");
    const changeDirectory = "pi-sessions-changes";
    activateRemoteFixture(changeFixture, changeDirectory);
    const changeLocation = locationFor(changeDirectory);
    const changeCwd = "/changes-project";
    const changeSlug = cwdDirName(changeCwd);
    const seededChange = ["a", "b", "c"].map((letter) =>
      seedRemoteSession(changeFixture, changeLocation, {
        slug: changeSlug,
        filename: `change-${letter}.jsonl`,
        id: `change-${letter}`,
        cwd: changeCwd,
        messages: [`change title ${letter}`],
      }),
    );
    nowMs = fixedMs;
    await openRemotePicker({ cwd: changeCwd, expectedRows: 3 });
    const changed = seededChange[0]!;
    const changedSummary: RemoteSummary = {
      ...changed.summary,
      name: "changed-name",
      firstMessage: "changed-title",
      archivedAt: "2025-03-01T00:00:00.000Z",
    };
    writeFileSync(
      changed.summaryPath,
      serializeRemoteSummary(changedSummary),
    );
    const changedMtime = new Date(fixedMs + 5000);
    utimesSync(changed.summaryPath, changedMtime, changedMtime);
    clearRemoteLog(changeFixture);
    nowMs = fixedMs + 2000;
    const afterChange = await openRemotePicker({
      cwd: changeCwd,
      expectedRows: 3,
    });
    const changeInv = summarizeInvocations(readInvocations(changeFixture));
    const changedPath = changed.layout.summaryPath.replace(
      /^[^:]+:\/?/,
      "",
    );
    metrics["changedSummary.summaryReads"] = changeInv.summaryReads;
    metrics["changedSummary.changedPathReads"] =
      changeInv.summaryReadPaths.filter((path) => path === changedPath).length;
    metrics["changedSummary.unchangedPathReads"] = changeInv.summaryReadPaths
      .filter((path) => path !== changedPath).length;

    const missing = seededChange[1]!;
    unlinkSync(missing.summaryPath);
    clearRemoteLog(changeFixture);
    nowMs = fixedMs + 3000;
    const afterMissing = await openRemotePicker({
      cwd: changeCwd,
      expectedRows: 3,
    });
    const missingInv = summarizeInvocations(readInvocations(changeFixture));
    const missingPath = missing.layout.summaryPath.replace(
      /^[^:]+:\/?/,
      "",
    );
    metrics["missingSummary.summaryReads"] = missingInv.summaryReads;
    metrics["missingSummary.missingPathReads"] =
      missingInv.summaryReadPaths.filter((path) => path === missingPath).length;
    metrics["missingSummary.otherPathReads"] = missingInv.summaryReadPaths
      .filter((path) => path !== missingPath).length;
    metrics["missingSummary.abnormalRows"] = afterMissing.rows.filter(
      (row) => row.error !== null,
    ).length;
    output.changedSummary = { rows: afterChange.rows };
    output.missingSummary = { rows: afterMissing.rows };

    // Actual use: an interactive restore must still observe fresh summary
    // requests even after a cached browse open.
    const useFixture = makeFixture("use");
    const useDirectory = "pi-sessions-use";
    activateRemoteFixture(useFixture, useDirectory);
    const useLocation = locationFor(useDirectory);
    const useCwd = join(useFixture.dir, "existing-cwd");
    mkdirSync(useCwd, { recursive: true });
    const useSlug = cwdDirName(useCwd);
    seedRemoteSession(useFixture, useLocation, {
      slug: useSlug,
      filename: "use-a.jsonl",
      id: "use-a",
      cwd: useCwd,
      messages: ["use a title"],
    });
    seedRemoteSession(useFixture, useLocation, {
      slug: useSlug,
      filename: "use-b.jsonl",
      id: "use-b",
      cwd: useCwd,
      messages: ["use b title"],
    });
    nowMs = fixedMs;
    await openRemotePicker({ cwd: useCwd, expectedRows: 2 });
    clearRemoteLog(useFixture);
    nowMs = fixedMs + 1000;
    const useHost = makePickerHost({ cwd: useCwd, args: "archived" });
    const useDriver = await useHost.ready;
    const useState = useDriver.pickerState;
    await useDriver.waitFor(
      () => !useState.loading && useState.rows().length === 2,
      "actual-use picker rows",
    );
    await useDriver.settle(2);
    const browseInv = summarizeInvocations(readInvocations(useFixture));
    clearRemoteLog(useFixture);
    useDriver.picker.handleInput("\r");
    await useHost.run;
    const actualUseInv = summarizeInvocations(readInvocations(useFixture));
    metrics["actualUse.browseSummaryReads"] = browseInv.summaryReads;
    metrics["actualUse.useSummaryReads"] = actualUseInv.summaryReads;
    metrics["actualUse.useTopLevelListings"] =
      actualUseInv.topLevelListings;
    output.actualUse = {
      notices: useHost.notices.map((message) =>
        message
          .split(useFixture.dir)
          .join("<fixture>")
          .split(useCwd)
          .join("<use-cwd>"),
      ),
      switched: useHost.switched.map((path) =>
        normalizePath(useFixture.agentDir, path)
          .split(useSlug)
          .join("<use-slug>"),
      ),
    };
    return { metrics, output };
  } finally {
    stop();
    Date.now = originalDateNow;
    clearLiteCache();
    restoreEnv(saved);
    for (const fixture of fixtures)
      rmSync(fixture.dir, { recursive: true, force: true });
  }
}

async function runProgressiveRowsWorkload(): Promise<WorkloadResult> {
  const { cwdDirName } = await import("../src/paths.ts");
  const { setReadProbe } = await import("../src/fork/io-probe.ts");
  const { clearLiteCache } = await import(
    "../src/fork/lite-session-info.ts"
  );
  const saved = saveEnv(ENV_KEYS);
  const dir = realpathSync(
    mkdtempSync(join(tmpdir(), "pi-sessions-progress-")),
  );
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.PI_SESSIONS_ARCHIVE_DIR;
  clearLiteCache();
  const slugCount = 12;
  const perSlug = 4;
  const slugs: string[] = [];
  let sequence = 0;
  for (let slugIndex = 0; slugIndex < slugCount; slugIndex++) {
    const cwd = `/dir-${pad(slugIndex, 2)}`;
    const slug = cwdDirName(cwd);
    slugs.push(slug);
    const folder = join(dir, "sessions", slug);
    mkdirSync(folder, { recursive: true });
    for (let index = 0; index < perSlug; index++, sequence++) {
      const id = `row-${pad(slugIndex, 2)}-${index}`;
      const timestamp = new Date(fixedMs + sequence * 1000).toISOString();
      const file = join(folder, `${id}.jsonl`);
      writeFileSync(
        file,
        `${JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd,
          timestamp,
        })}\n${JSON.stringify({
          type: "message",
          id: "m0",
          message: { role: "user", content: `title ${id}` },
        })}\n`,
      );
      utimesSync(file, fixedTime, fixedTime);
    }
  }
  type PhaseName = "setup" | "load-all" | "stable-empty" | "stable-query";
  const phase: { name: PhaseName } = { name: "setup" };
  const metricsByPhase: Record<PhaseName, Record<string, number>> = {
    setup: {},
    "load-all": {},
    "stable-empty": {},
    "stable-query": {},
  };
  const bump = (key: string, amount = 1): void => {
    const bucket = metricsByPhase[phase.name];
    bucket[key] = (bucket[key] ?? 0) + amount;
  };
  const stop = setReadProbe((event) => {
    if (event.kind === "catalogMerge") {
      bump("mergeCalls");
      bump("mergeRows", event.rows);
      bump("mergeSorted", event.sorted);
    } else if (event.kind === "pickerBuildRows") {
      bump("buildRowsCalls");
      bump("buildRowsInput", event.count);
    } else if (event.kind === "pickerSortInput") {
      bump("sortInputCalls");
      bump("sortInputRows", event.count);
    } else if (event.kind === "pickerScore") bump("scoreCalls");
  });

  mock.timers.enable({ apis: ["setTimeout", "Date"], now: fixedMs });
  try {
    const initialCwd = "/dir-00";
    const host = makePickerHost({
      cwd: initialCwd,
      args: "",
      mockedTimers: true,
    });
    const driver = await host.ready;
    const state = driver.pickerState;
    await driver.waitFor(
      () => !state.loading && state.rows().length === perSlug,
      "initial current scope load",
    );
    await driver.settle(2);
    const selectedPath = (): string | null => {
      const row = state.selectedRow();
      return row ? normalizePath(dir, row.record.info.path) : null;
    };
    const rowPaths = (): string[] =>
      state.rows().map((row) => normalizePath(dir, row.record.info.path));

    phase.name = "load-all";
    driver.picker.handleInput("\t");
    await driver.waitFor(
      () =>
        state.scope === "all" &&
        !state.loading &&
        state.rows().length === slugCount * perSlug,
      "all-scope load",
    );
    await driver.settle(2);
    const loadedRows = rowPaths();
    const loadedSelected = selectedPath();

    phase.name = "stable-empty";
    for (let step = 0; step < 6; step++) {
      driver.picker.handleInput("\u001b[B");
      await driver.settleNextRender();
    }
    for (let step = 0; step < 6; step++) {
      driver.picker.handleInput("\u001b[A");
      await driver.settleNextRender();
    }
    const afterEmptyRows = rowPaths();
    const afterEmptySelected = selectedPath();

    driver.picker.handleInput("title");
    await driver.waitFor(
      () => state.query === "title" && state.rows().length === slugCount * perSlug,
      "query applied",
    );
    await driver.settleNextRender();
    phase.name = "stable-query";
    for (let step = 0; step < 6; step++) {
      driver.picker.handleInput("\u001b[B");
      await driver.settleNextRender();
    }
    for (let step = 0; step < 6; step++) {
      driver.picker.handleInput("\u001b[A");
      await driver.settleNextRender();
    }
    const afterQueryRows = rowPaths();
    const afterQuerySelected = selectedPath();

    driver.picker.handleInput("\u001b");
    await host.run;
    const flatten = (prefix: string, bucket: Record<string, number>) =>
      Object.fromEntries(
        Object.entries(bucket).map(([key, value]) => [
          `${prefix}.${key}`,
          value,
        ]),
      );
    return {
      metrics: {
        ...flatten("loadAll", metricsByPhase["load-all"]),
        ...flatten("stableEmpty", metricsByPhase["stable-empty"]),
        ...flatten("stableQuery", metricsByPhase["stable-query"]),
        rowCount: loadedRows.length,
      },
      output: {
        loadedRows,
        loadedSelected,
        afterEmptyMoves: {
          rows: afterEmptyRows,
          selected: afterEmptySelected,
        },
        afterQueryMoves: {
          rows: afterQueryRows,
          selected: afterQuerySelected,
        },
        slugs,
      },
    };
  } finally {
    stop();
    mock.timers.reset();
    clearLiteCache();
    restoreEnv(saved);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function verifyProbeGating(): Promise<boolean> {
  const { setReadProbe } = await import("../src/fork/io-probe.ts");
  const { readLiteSessionInfoSync } = await import(
    "../src/fork/lite-session-info.ts"
  );
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-sessions-probe-")));
  const saved = saveEnv(ENV_KEYS);
  try {
    const cwd = "/probe-project";
    const { cwdDirName } = await import("../src/paths.ts");
    const folder = join(dir, "sessions", cwdDirName(cwd));
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "probe.jsonl");
    writeFileSync(
      file,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "probe",
        cwd,
        timestamp: fixedTime.toISOString(),
      })}\n${JSON.stringify({
        type: "message",
        id: "m0",
        message: { role: "user", content: "probe" },
      })}\n`,
    );
    process.env.PI_CODING_AGENT_DIR = dir;
    delete process.env.PI_SESSIONS_ARCHIVE_DIR;
    let observed = 0;
    const stop = setReadProbe(() => {
      observed++;
    });
    readLiteSessionInfoSync(file, join(dir, "sessions"));
    const enabledCount = observed;
    stop();
    readLiteSessionInfoSync(file, join(dir, "sessions"));
    return enabledCount > 0 && observed === enabledCount;
  } finally {
    restoreEnv(saved);
    rmSync(dir, { recursive: true, force: true });
  }
}

interface WorkloadResult {
  metrics: Record<string, number>;
  output: unknown;
}

interface BaselineFile {
  schemaVersion: number;
  recordedCommit: string;
  recordedAt: string;
  workloads: Record<string, WorkloadResult>;
}

function outputDigest(output: unknown): string {
  return sha256(JSON.stringify(output));
}

function parseArgs(argv: string[]): {
  writeBaseline: boolean;
  only?: string;
} {
  let writeBaseline = false;
  let only: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--write-baseline") writeBaseline = true;
    else if (arg === "--only") {
      const value = argv[++index];
      if (!value) throw new Error("--only needs a workload name");
      only = value;
    } else if (arg.startsWith("--only=")) only = arg.slice("--only=".length);
    else
      throw new Error(
        `Unknown argument ${arg}; usage: workload.bench.ts [--write-baseline] [--only <name>]`,
      );
  }
  return { writeBaseline, only };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const workloadNames = [
    "batch-relations",
    "full-text-queue",
    "long-lines",
    "progressive-rows",
    "remote-reopen",
  ] as const;
  const runners: Record<string, () => Promise<WorkloadResult>> = {
    "batch-relations": runBatchWorkload,
    "full-text-queue": runFullTextWorkload,
    "long-lines": runLongLinesWorkload,
    "progressive-rows": runProgressiveRowsWorkload,
    "remote-reopen": runRemoteReopenWorkload,
  };
  if (args.only && !workloadNames.includes(args.only as never))
    throw new Error(
      `Unknown workload ${args.only}; expected one of ${workloadNames.join(", ")}`,
    );
  const selected = args.only
    ? ([args.only] as string[])
    : [...workloadNames];
  const results: Record<string, WorkloadResult> = {};
  const timings: Record<string, number> = {};
  for (const name of selected) {
    const start = performance.now();
    results[name] = await runners[name]!();
    timings[name] = Number((performance.now() - start).toFixed(3));
  }
  const probeDisabledNoCollection = await verifyProbeGating();

  if (args.writeBaseline) {
    if (args.only)
      throw new Error("--write-baseline cannot be combined with --only");
    const { execFileSync } = await import("node:child_process");
    const commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: packageDir,
      encoding: "utf8",
    }).trim();
    const baseline: BaselineFile = {
      schemaVersion: 1,
      recordedCommit: commit,
      recordedAt: new Date().toISOString(),
      workloads: results,
    };
    writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
    console.log(
      JSON.stringify(
        {
          mode: "write-baseline",
          baselinePath: normalizePath(packageDir, baselinePath),
          probeDisabledNoCollection,
          timings,
          workloads: Object.fromEntries(
            Object.entries(results).map(([name, result]) => [
              name,
              {
                metrics: result.metrics,
                outputDigest: outputDigest(result.output),
              },
            ]),
          ),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (!existsSync(baselinePath)) {
    if (args.only) {
      console.log(
        JSON.stringify(
          {
            mode: "single-workload",
            probeDisabledNoCollection,
            timingMs: timings[args.only],
            metrics: results[args.only]!.metrics,
            outputDigest: outputDigest(results[args.only]!.output),
          },
          null,
          2,
        ),
      );
      return;
    }
    throw new Error(
      `Missing ${normalizePath(packageDir, baselinePath)}; record the pre-optimization baseline first with --write-baseline`,
    );
  }
  const baseline = JSON.parse(
    readFileSync(baselinePath, "utf8"),
  ) as BaselineFile;
  const report: Record<string, unknown> = {};
  let anyOutputMismatch = false;
  for (const [name, result] of Object.entries(results)) {
    const saved = baseline.workloads[name];
    if (!saved) throw new Error(`Baseline does not contain workload ${name}`);
    const outputMatchesBaseline = isDeepStrictEqual(
      result.output,
      saved.output,
    );
    if (!outputMatchesBaseline) anyOutputMismatch = true;
    report[name] = {
      elapsedMs: timings[name],
      metrics: result.metrics,
      baselineMetrics: args.only ? undefined : saved.metrics,
      metricsMatchBaseline: args.only
        ? undefined
        : isDeepStrictEqual(result.metrics, saved.metrics),
      outputMatchesBaseline,
      outputDigest: outputDigest(result.output),
    };
  }
  const reportObject = {
    mode: "compare",
    baseline: {
      schemaVersion: baseline.schemaVersion,
      recordedCommit: baseline.recordedCommit,
    },
    probeDisabledNoCollection,
    workloads: report,
  };
  console.log(JSON.stringify(reportObject, null, 2));
  if (anyOutputMismatch)
    throw new Error("Workload output/order differs from the recorded baseline");
}

await main();
