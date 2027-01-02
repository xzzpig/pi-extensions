import {fileSnapshot, observationFor} from "../../src/fork/storage/file-snapshot.ts";
import { publishMutation } from "../../src/fork/mutation-events.ts";
import { MutationScope } from "../../src/fork/mutation-log.ts";
import { setReadProbe } from "../../src/fork/io-probe.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";

import { runSessions } from "../../src/commands.ts";
import { readPending, setPending } from "../../src/state.ts";
import { SessionCatalog } from "../../src/fork/session-catalog.ts";
import { FullTextStore } from "../../src/fork/full-text.ts";
import { deleteRemoteSession } from "../../src/fork/delete-with-mutation.ts";
import { createRcloneClient, RcloneClient } from "../../src/fork/rclone/client.ts";
import {
  REMOTE_SUMMARY_VERSION,
  remotePathFor,
  remoteSessionLayout,
  serializeRemoteSummary,
  type RemoteSessionLayout,
  type RemoteSummary,
} from "../../src/fork/storage/remote.ts";
import { cwdDirName, sessionsRoot } from "../../src/paths.ts";
import {
  clearProcessBrowseSummaryCache,
  isRemoteSummaryReused,
  processBrowseSummaryCache,
} from "../../src/fork/storage/browse-summary-cache.ts";

const FIXTURE = resolve(
  import.meta.dirname,
  "fixtures",
  "fake-rclone.mjs",
);
const CWD = "/remote-project";
const slug = cwdDirName(CWD);
const LOCATION = {
  kind: "rclone" as const,
  remote: "nas",
  directory: "pi-sessions",
  target: "nas:pi-sessions",
};

interface Fixture {
  dir: string;
  agentDir: string;
  fakeRoot: string;
  cli: string;
  log: string;
}

interface Invocation {
  argv: string[];
  command: string;
  args: string[];
  cwd: string;
}

let fixtureQueue: Promise<void> = Promise.resolve();

async function withFixture(
  fn: (fixture: Fixture) => Promise<void> | void,
): Promise<void> {
  const previous = fixtureQueue;
  let release!: () => void;
  fixtureQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  let dir: string | undefined;
  let savedEnv: NodeJS.ProcessEnv | undefined;
  clearProcessBrowseSummaryCache();
  try {
    dir = mkdtempSync(join(tmpdir(), "remote-picker-"));
    savedEnv = { ...process.env };
    const agentDir = join(dir, "agent");
    mkdirSync(join(agentDir, "sessions"), { recursive: true });
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_SESSIONS_ARCHIVE_DIR = "rclone://nas/pi-sessions";
    const fakeRoot = join(dir, "fake-remote");
    mkdirSync(fakeRoot, { recursive: true });
    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const cli = join(binDir, "rclone");
    writeFileSync(cli, readFileSync(FIXTURE));
    chmodSync(cli, 0o755);
    process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
    const log = join(dir, "invocations.jsonl");
    process.env.FAKE_RCLONE_ROOT = fakeRoot;
    process.env.FAKE_RCLONE_LOG = log;
    await fn({ dir, agentDir, fakeRoot, cli, log });
  } finally {
    if (savedEnv) {
      for (const key of Object.keys(process.env))
        if (!(key in savedEnv)) delete process.env[key];
      for (const [key, value] of Object.entries(savedEnv))
        process.env[key] = value;
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
    clearProcessBrowseSummaryCache();
    release();
  }
}

function sessionText(
  id: string,
  messages: readonly string[],
  cwd = CWD,
  parentSession?: string,
): string {
  const header = {
    type: "session",
    version: 3,
    id,
    cwd,
    timestamp: "2025-01-01T00:00:00.000Z",
    ...(parentSession === undefined ? {} : { parentSession }),
  };
  const lines = [JSON.stringify(header)];
  messages.forEach((text, index) => {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `m${index + 1}`,
        parentId: index === 0 ? null : `m${index}`,
        timestamp: new Date(
          Date.UTC(2025, 0, 1, 0, 0, index + 1),
        ).toISOString(),
        message: { role: "user", content: text },
      }),
    );
  });
  return `${lines.join("\n")}\n`;
}

function seedLive(
  filename: string,
  id: string,
  messages: readonly string[] = ["hello"],
  options: { cwd?: string; parent?: string } = {},
): string {
  const file = join(sessionsRoot(), slug, filename);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    sessionText(id, messages, options.cwd ?? CWD, options.parent),
  );
  return file;
}

function remoteLocal(fixture: Fixture, remotePath: string): string {
  const index = remotePath.indexOf(":");
  assert.ok(index > 0, `not a remote path: ${remotePath}`);
  return join(fixture.fakeRoot, remotePath.slice(index + 1));
}

interface SeedRemoteOptions {
  slug?: string;
  filename: string;
  id?: string;
  cwd?: string;
  messages?: readonly string[];
  parentSessionPath?: string | null;
  companions?: Record<string, string>;
  summary?: Partial<RemoteSummary>;
  rawSummary?: string;
  writeSummary?: boolean;
}

interface SeededRemote {
  layout: RemoteSessionLayout;
  summary: RemoteSummary;
  body: string;
  bodyPath: string;
  summaryPath: string;
  companionPaths: Record<string, string>;
}

function seedRemoteSession(
  fixture: Fixture,
  options: SeedRemoteOptions,
): SeededRemote {
  const slugName = options.slug ?? slug;
  const layout = remoteSessionLayout(LOCATION, {
    slug: slugName,
    filename: options.filename,
  });
  const id = options.id ?? `id-${options.filename}`;
  const cwd = options.cwd ?? CWD;
  const messages = options.messages ?? ["hello"];
  const body = sessionText(
    id,
    messages,
    cwd,
    typeof options.parentSessionPath === "string"
      ? options.parentSessionPath
      : undefined,
  );
  const bodyPath = remoteLocal(fixture, layout.jsonlPath);
  mkdirSync(dirname(bodyPath), { recursive: true });
  writeFileSync(bodyPath, body);
  const companionEntries: RemoteSummary["companions"] = [];
  const companionPaths: Record<string, string> = {};
  for (const [relativePath, content] of Object.entries(
    options.companions ?? {},
  )) {
    const path = join(dirname(bodyPath), ...relativePath.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    companionPaths[relativePath] = path;
    companionEntries.push({
      path: relativePath,
      size: Buffer.byteLength(content),
    });
  }
  const summary: RemoteSummary = {
    version: REMOTE_SUMMARY_VERSION,
    id,
    idPresent: true,
    idNegativeZero: false,
    name: null,
    cwd,
    parentSessionPath: options.parentSessionPath ?? null,
    parentPresent: options.parentSessionPath !== undefined,
    firstEntryId: "m1",
    firstMessage: messages[0] ?? null,
    created: "2025-01-01T00:00:00.000Z",
    modified: new Date(
      Date.UTC(2025, 0, 1, 0, 0, Math.max(1, messages.length)),
    ).toISOString(),
    archivedAt: "2025-02-01T00:00:00.000Z",
    messageCount: messages.length,
    jsonl: { path: layout.jsonlRelative, size: Buffer.byteLength(body) },
    companions: companionEntries,
    ...options.summary,
  };
  const summaryPath = remoteLocal(fixture, layout.summaryPath);
  if (options.writeSummary !== false) {
    writeFileSync(
      summaryPath,
      options.rawSummary ?? serializeRemoteSummary(summary),
    );
  }
  return {
    layout,
    summary,
    body,
    bodyPath,
    summaryPath,
    companionPaths,
  };
}

function readInvocations(fixture: Fixture): Invocation[] {
  if (!existsSync(fixture.log)) return [];
  const text = readFileSync(fixture.log, "utf8").trim();
  if (!text) return [];
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Invocation);
}

function clearLog(fixture: Fixture): void {
  rmSync(fixture.log, { force: true });
}

const theme = {
  fg: (_: string, value: string) => value,
  bg: (_: string, value: string) => value,
  bold: (value: string) => value,
};

const keybindings = {
  matches: (data: string, action: string) =>
    (action === "tui.select.cancel" && data === "\u001b") ||
    (action === "tui.input.tab" && data === "\t") ||
    (action === "tui.select.confirm" && data === "\r") ||
    (action === "app.session.delete" && data === "\u0004") ||
    (action === "app.session.rename" && data === "\u0012") ||
    (action === "app.session.archive" && data === "\u0001") ||
    (action === "app.tools.expand" && data === "\u000f"),
};

interface PickerHandle {
  handleInput(data: string): void;
  handleMouse(event: TuiMouseEvent): unknown;
  render(width: number): string[];
}

interface DriverContext {
  picker: PickerHandle;
  frame: string;
  notices: string[];
  switched: string[];
  refreshWatchdog(): void;
}

// Multi-step companion checks spawn several CLI processes under parallel test load.
const companionWatchdog = { timeoutMs: 15_000 };

async function runTui(
  args: string,
  driver: (context: DriverContext) => void,
  options: {
    cwd?: string;
    currentFile?: string;
    currentId?: string;
    timeoutMs?: number;
  } = {},
): Promise<{ notices: string[]; switched: string[] }> {
  const notices: string[] = [];
  const switched: string[] = [];
  let refreshPicker: (() => void) | undefined;
  const ctx = {
    mode: "tui",
    cwd: options.cwd ?? CWD,
    sessionManager: {
      getSessionFile: () => options.currentFile,
      getSessionId: () => options.currentId,
    },
    ui: {
      notify: (message: string) => {
        notices.push(message);
        refreshPicker?.();
      },
      custom: (factory: Function) =>
        new Promise((done) => {
          let picker: PickerHandle;
          let queued = false;
          let finished = false;
          let watchdog: ReturnType<typeof setTimeout> | undefined;
          const refreshWatchdog = () => {
            if (watchdog) clearTimeout(watchdog);
            watchdog = setTimeout(() => {
              if (!finished) picker.handleInput("\u001b");
            }, options.timeoutMs ?? 30_000);
            watchdog.unref();
          };
          const tui = {
            requestRender() {
              if (queued || finished) return;
              queued = true;
              setTimeout(() => {
                queued = false;
                if (finished) return;
                const frame = picker.render(120).join("\n");
                driver({ picker, frame, notices, switched, refreshWatchdog });
              }, 16);
            },
          };
          refreshPicker = () => tui.requestRender();
          picker = factory(tui, theme, keybindings, (result: unknown) => {
            finished = true;
            if (watchdog) clearTimeout(watchdog);
            watchdog = undefined;
            done(result);
          });
          picker.render(120);
          refreshWatchdog();
        }),
    },
    switchSession: async (path: string) => {
      switched.push(path);
      return { cancelled: false };
    },
  } as unknown as ExtensionCommandContext;
  await runSessions({} as ExtensionAPI, ctx, args);
  return { notices, switched };
}

function fakePrintCtx(
  select: (labels: string[]) => string | undefined,
): {
  ctx: ExtensionCommandContext;
  switched: string[];
  notices: string[];
  labels: () => string[];
} {
  const switched: string[] = [];
  const notices: string[] = [];
  let shown: string[] = [];
  const ctx = {
    mode: "print",
    cwd: CWD,
    sessionManager: { getSessionFile: () => undefined },
    ui: {
      notify: (message: string) => notices.push(message),
      select: async (_title: string, labels: string[]) => {
        shown = labels;
        return select(labels);
      },
    },
    switchSession: async (path: string) => {
      switched.push(path);
      return { cancelled: false };
    },
  } as unknown as ExtensionCommandContext;
  return { ctx, switched, notices, labels: () => shown };
}

function deletefilePaths(fixture: Fixture): string[] {
  return readInvocations(fixture)
    .filter((entry) => entry.command === "deletefile")
    .map((entry) => entry.args.at(-1)!)
    .sort();
}

function setAuthFailure(command: string, match?: string): void {
  process.env.FAKE_RCLONE_FAIL_COMMAND = command;
  process.env.FAKE_RCLONE_FAIL_STDERR =
    "authentication failed: 401 Unauthorized token=FAKE_AUTH_TOKEN_12345 password=hunter2";
  if (match === undefined) delete process.env.FAKE_RCLONE_FAIL_MATCH;
  else process.env.FAKE_RCLONE_FAIL_MATCH = match;
}

function assertPreflightNotice(
  notice: string,
  operation: "archive" | "restore",
  localPaths: readonly string[],
  remotePaths: readonly string[],
): void {
  assert.ok(notice.includes(`Remote ${operation} preflight failed`), notice);
  assert.equal(notice.match(/completed 0 sessions/g)?.length, 1, notice);
  assert.ok(notice.includes("no transfers or cleanup attempted"), notice);
  assert.ok(notice.includes("status unconfirmed"), notice);
  assert.match(notice, /authentication failed/i);
  for (const path of [...localPaths, ...remotePaths]) assert.ok(notice.includes(path), `${path}\n${notice}`);
  assert.doesNotMatch(notice, /FAKE_AUTH_TOKEN_12345|hunter2/);
}

function assertNoRemoteMutation(fixture: Fixture): void {
  const commands = readInvocations(fixture).map((entry) => entry.command);
  assert.ok(
    commands.every((command) => !["copy", "copyto", "deletefile"].includes(command)),
    commands.join(", "),
  );
}

test("Enter and fallback open restore remote sessions and keep the file when cwd is missing", () =>
  withFixture(async (fixture) => {
    const existingCwd = join(fixture.dir, "existing-project");
    mkdirSync(existingCwd, { recursive: true });
    const existing = seedRemoteSession(fixture, {
      filename: "a_existing.jsonl",
      id: "existing-id",
      cwd: existingCwd,
      messages: ["existing title"],
      companions: { "a_existing/notes.txt": "existing note\n" },
    });
    const existingChild = seedRemoteSession(fixture, {
      filename: "a_existing_child.jsonl",
      id: "existing-child-id",
      cwd: existingCwd,
      messages: ["existing child title"],
      parentSessionPath: existing.layout.jsonlPath,
      companions: { "a_existing_child/note.txt": "child note\n" },
    });
    const missingCwd = join(fixture.dir, "missing-project");
    const missing = seedRemoteSession(fixture, {
      filename: "b_missing.jsonl",
      id: "missing-id",
      cwd: missingCwd,
      messages: ["missing title"],
    });
    const missingChild = seedRemoteSession(fixture, {
      filename: "b_missing_child.jsonl",
      id: "missing-child-id",
      cwd: missingCwd,
      messages: ["missing child title"],
      parentSessionPath: missing.layout.jsonlPath,
    });
    const fallback = seedRemoteSession(fixture, {
      filename: "c_fallback.jsonl",
      id: "fallback-id",
      cwd: existingCwd,
      messages: ["fallback title"],
    });
    const fallbackChild = seedRemoteSession(fixture, {
      filename: "c_fallback_child.jsonl",
      id: "fallback-child-id",
      cwd: existingCwd,
      messages: ["fallback child title"],
      parentSessionPath: fallback.layout.jsonlPath,
    });

    let sawPrompt = false;
    await runTui("archived", ({ picker, frame }) => {
      if (frame.includes("Unarchive ") || frame.includes("Archive this"))
        sawPrompt = true;
      if (!frame.includes("Loading") && frame.includes("existing title")) {
        picker.handleInput("\r");
      }
    });
    assert.equal(sawPrompt, false);
    const existingLocal = join(
      sessionsRoot(),
      slug,
      "a_existing.jsonl",
    );
    assert.equal(existsSync(existingLocal), true);
    assert.equal(readFileSync(existingLocal, "utf8"), existing.body);
    assert.equal(existsSync(existing.bodyPath), false);
    assert.equal(existsSync(existing.summaryPath), false);
    assert.equal(
      existsSync(join(sessionsRoot(), slug, "a_existing", "notes.txt")),
      true,
    );
    assert.equal(
      existsSync(existing.companionPaths["a_existing/notes.txt"]!),
      false,
    );
    const existingChildLocal = join(
      sessionsRoot(),
      slug,
      "a_existing_child.jsonl",
    );
    assert.equal(existsSync(existingChildLocal), true);
    assert.equal(
      readFileSync(existingChildLocal, "utf8"),
      existingChild.body,
    );
    assert.equal(existsSync(existingChild.bodyPath), false);
    assert.equal(existsSync(existingChild.summaryPath), false);
    assert.equal(
      readFileSync(
        join(sessionsRoot(), slug, "a_existing_child", "note.txt"),
        "utf8",
      ),
      "child note\n",
    );
    assert.equal(
      existsSync(existingChild.companionPaths["a_existing_child/note.txt"]!),
      false,
    );

    const missingRun = await runTui(
      "archived",
      ({ picker, frame }) => {
        if (!frame.includes("Loading") && frame.includes("missing title")) {
          picker.handleInput("\r");
        }
      },
    );
    assert.deepEqual(missingRun.switched, []);
    const missingLocal = join(sessionsRoot(), slug, "b_missing.jsonl");
    assert.equal(existsSync(missingLocal), true);
    assert.equal(readFileSync(missingLocal, "utf8"), missing.body);
    assert.equal(existsSync(missing.bodyPath), false);
    assert.equal(existsSync(missing.summaryPath), false);
    const missingChildLocal = join(
      sessionsRoot(),
      slug,
      "b_missing_child.jsonl",
    );
    assert.equal(existsSync(missingChildLocal), true);
    assert.equal(
      readFileSync(missingChildLocal, "utf8"),
      missingChild.body,
    );
    assert.equal(existsSync(missingChild.bodyPath), false);
    assert.equal(existsSync(missingChild.summaryPath), false);
    assert.ok(
      missingRun.notices.some(
        (message) =>
          message.includes("working directory does not exist") &&
          message.includes(missingCwd),
      ),
      JSON.stringify(missingRun.notices),
    );

    const printRun = fakePrintCtx((labels) =>
      labels.find((label) => label.includes("fallback title")),
    );
    await runSessions({} as ExtensionAPI, printRun.ctx, "archived");
    const fallbackLocal = join(
      sessionsRoot(),
      slug,
      "c_fallback.jsonl",
    );
    assert.deepEqual(printRun.switched, [fallbackLocal]);
    assert.equal(existsSync(fallbackLocal), true);
    assert.equal(existsSync(fallback.bodyPath), false);
    assert.equal(existsSync(fallback.summaryPath), false);
    const fallbackChildLocal = join(
      sessionsRoot(),
      slug,
      "c_fallback_child.jsonl",
    );
    assert.equal(existsSync(fallbackChildLocal), true);
    assert.equal(
      readFileSync(fallbackChildLocal, "utf8"),
      fallbackChild.body,
    );
    assert.equal(existsSync(fallbackChild.bodyPath), false);
    assert.equal(existsSync(fallbackChild.summaryPath), false);
    assert.ok(
      printRun.notices.includes("Restored to the active sessions list"),
    );
  }));

test("Enter and print fallback report remote restore preflight failures without changing either side", () =>
  withFixture(async (fixture) => {
    const enterRemote = seedRemoteSession(fixture, {
      filename: "a_enter_preflight.jsonl",
      id: "enter-preflight-id",
      messages: ["enter preflight title"],
    });
    const enterLocal = enterRemote.layout.localJsonlPath;
    const enterBody = readFileSync(enterRemote.bodyPath);
    const enterSummary = readFileSync(enterRemote.summaryPath);
    let stage = 0;
    const enterRun = await runTui("archived", ({ picker, frame }) => {
      if (stage === 0 && !frame.includes("Loading") && frame.includes("enter preflight title")) {
        stage = 1;
        setAuthFailure("cat", enterRemote.layout.summaryPath);
        picker.handleInput("\r");
      }
    });
    delete process.env.FAKE_RCLONE_FAIL_COMMAND;
    delete process.env.FAKE_RCLONE_FAIL_MATCH;
    delete process.env.FAKE_RCLONE_FAIL_STDERR;
    const enterNotice = enterRun.notices.find((message) => message.startsWith("Failed to resume session:"));
    assert.ok(enterNotice, JSON.stringify(enterRun.notices));
    assertPreflightNotice(
      enterNotice,
      "restore",
      [enterLocal],
      [enterRemote.layout.jsonlPath, enterRemote.layout.summaryPath],
    );
    assert.equal(enterRun.switched.length, 0);
    assert.equal(existsSync(enterLocal), false);
    assert.deepEqual(readFileSync(enterRemote.bodyPath), enterBody);
    assert.deepEqual(readFileSync(enterRemote.summaryPath), enterSummary);

    const fallbackRemote = seedRemoteSession(fixture, {
      filename: "b_fallback_preflight.jsonl",
      id: "fallback-preflight-id",
      messages: ["fallback preflight title"],
    });
    const fallbackLocal = fallbackRemote.layout.localJsonlPath;
    const fallbackBody = readFileSync(fallbackRemote.bodyPath);
    const fallbackSummary = readFileSync(fallbackRemote.summaryPath);
    const printRun = fakePrintCtx((labels) => {
      const selected = labels.find((label) => label.includes("fallback preflight title"));
      assert.ok(selected, labels.join("\\n"));
      setAuthFailure("cat", fallbackRemote.layout.summaryPath);
      return selected;
    });
    await runSessions({} as ExtensionAPI, printRun.ctx, "archived");
    const fallbackNotice = printRun.notices.find((message) => message.startsWith("Failed to resume session:"));
    assert.ok(fallbackNotice, JSON.stringify(printRun.notices));
    assertPreflightNotice(
      fallbackNotice,
      "restore",
      [fallbackLocal],
      [fallbackRemote.layout.jsonlPath, fallbackRemote.layout.summaryPath],
    );
    assert.equal(printRun.switched.length, 0);
    assert.equal(existsSync(fallbackLocal), false);
    assert.deepEqual(readFileSync(fallbackRemote.bodyPath), fallbackBody);
    assert.deepEqual(readFileSync(fallbackRemote.summaryPath), fallbackSummary);
    delete process.env.FAKE_RCLONE_FAIL_COMMAND;
    delete process.env.FAKE_RCLONE_FAIL_MATCH;
    delete process.env.FAKE_RCLONE_FAIL_STDERR;
    assertNoRemoteMutation(fixture);
  }));

test("Ctrl+A remote restore reports a post-confirmation preflight failure without installing or cleaning up", () =>
  withFixture(async (fixture) => {
    const remote = seedRemoteSession(fixture, {
      filename: "a_toggle_preflight.jsonl",
      id: "toggle-preflight-id",
      messages: ["toggle preflight title"],
    });
    const local = remote.layout.localJsonlPath;
    const body = readFileSync(remote.bodyPath);
    const summary = readFileSync(remote.summaryPath);
    let stage = 0;
    const run = await runTui("archived", ({ picker, frame, notices }) => {
      if (stage === 0 && !frame.includes("Loading") && frame.includes("toggle preflight title")) {
        stage = 1;
        picker.handleInput("\u0001");
      } else if (stage === 1 && frame.includes("Unarchive 1 session?")) {
        stage = 2;
        setAuthFailure("cat", remote.layout.summaryPath);
        picker.handleInput("\r");
      } else if (stage === 2 && notices.some((message) => message.includes("Remote restore preflight failed"))) {
        stage = 3;
        picker.handleInput("\u001b");
      }
    });
    delete process.env.FAKE_RCLONE_FAIL_COMMAND;
    delete process.env.FAKE_RCLONE_FAIL_MATCH;
    delete process.env.FAKE_RCLONE_FAIL_STDERR;
    assert.equal(stage, 3, JSON.stringify(run.notices));
    const notice = run.notices.find((message) => message.includes("Remote restore preflight failed"));
    assert.ok(notice, JSON.stringify(run.notices));
    assertPreflightNotice(
      notice,
      "restore",
      [local],
      [remote.layout.jsonlPath, remote.layout.summaryPath],
    );
    assert.equal(existsSync(local), false);
    assert.deepEqual(readFileSync(remote.bodyPath), body);
    assert.deepEqual(readFileSync(remote.summaryPath), summary);
    assertNoRemoteMutation(fixture);
  }));

test("Ctrl+A local remote-archive listing and source preflight failures retain source and avoid transfers", () =>
  withFixture(async (fixture) => {
    const cases = [
      { filename: "a_list_preflight.jsonl", id: "list-preflight", title: "list preflight title", match: undefined },
      { filename: "b_stat_preflight.jsonl", id: "stat-preflight", title: "stat preflight title", match: "--stat" },
    ] as const;
    for (const item of cases) {
      const local = seedLive(item.filename, item.id, [item.title]);
      const localBefore = readFileSync(local);
      const remoteLayout = remoteSessionLayout(LOCATION, {
        slug,
        filename: item.filename,
      });
      let stage = 0;
      const run = await runTui("active", ({ picker, frame, notices }) => {
        if (stage === 0 && !frame.includes("Loading") && frame.includes(item.title)) {
          stage = 1;
          picker.handleInput("\u0001");
        } else if (stage === 1 && frame.includes("Archive 1 session?")) {
          stage = 2;
          setAuthFailure("lsjson", item.match);
          picker.handleInput("\r");
        } else if (stage === 2 && notices.some((message) => message.startsWith("Failed to archive session:"))) {
          stage = 3;
          picker.handleInput("\u001b");
        }
      });
      delete process.env.FAKE_RCLONE_FAIL_COMMAND;
      delete process.env.FAKE_RCLONE_FAIL_MATCH;
      delete process.env.FAKE_RCLONE_FAIL_STDERR;
      assert.equal(stage, 3, JSON.stringify(run.notices));
      const notice = run.notices.find((message) => message.startsWith("Failed to archive session:"));
      assert.ok(notice, JSON.stringify(run.notices));
      assertPreflightNotice(
        notice,
        "archive",
        [local],
        [remoteLayout.jsonlPath, remoteLayout.summaryPath],
      );
      assert.deepEqual(readFileSync(local), localBefore);
      assert.equal(existsSync(remoteLocal(fixture, remoteLayout.jsonlPath)), false);
      assert.equal(existsSync(remoteLocal(fixture, remoteLayout.summaryPath)), false);
      rmSync(local);
    }
    assertNoRemoteMutation(fixture);
  }));

for (const action of ["replace", "overwrite"])
test(action === "replace" ? "Enter refuses to open a same-ID replacement installed during remote cleanup" : "Enter refuses in-place cwd drift during remote cleanup", () =>
  withFixture(async (fixture) => {
    const cwd = join(fixture.dir, "project");
    mkdirSync(cwd, { recursive: true });
    const remote = seedRemoteSession(fixture, {
      filename: "a_replaced.jsonl",
      id: "same-id",
      cwd,
      messages: ["replacement identity title"],
    });
    const local = join(sessionsRoot(), slug, "a_replaced.jsonl");
    process.env.FAKE_RCLONE_HOOK_COMMAND = "deletefile";
    process.env.FAKE_RCLONE_HOOK_MATCH = remote.layout.jsonlPath;
    process.env.FAKE_RCLONE_HOOK_ACTION = action;
    process.env.FAKE_RCLONE_HOOK_TARGET = local;
    const changed = action === "replace" ? remote.body : remote.body.replace(cwd, fixture.dir);
    process.env.FAKE_RCLONE_HOOK_CONTENT = changed;
    let stage = 0;
    const run = await runTui("archived", ({ picker, frame, notices }) => {
      if (stage === 0 && !frame.includes("Loading") && frame.includes("replacement identity title")) {
        stage = 1;
        picker.handleInput("\r");
      } else if (stage === 1 && notices.some((message) => message.startsWith("Failed to resume session:"))) {
        stage = 2;
        picker.handleInput("\u001b");
      }
    });
    assert.deepEqual(run.switched, []);
    assert.equal(existsSync(local), true);
    assert.equal(readFileSync(local, "utf8"), changed);
    assert.ok(run.notices.some((message) => /Session target identity changed/.test(message)));
  }));

test("remote archive execution blocks conflicting picker actions until upload settles", () =>
  withFixture(async (fixture) => {
    const live = seedLive("a_gated.jsonl", "gated-id", ["gated archive title"]);
    const layout = remoteSessionLayout(LOCATION, {
      slug,
      filename: "a_gated.jsonl",
    });
    const releaseGate = join(fixture.dir, "release-upload");
    process.env.FAKE_RCLONE_HOOK_COMMAND = "copyto";
    process.env.FAKE_RCLONE_HOOK_MATCH = layout.jsonlPath;
    process.env.FAKE_RCLONE_HOOK_ACTION = "wait";
    process.env.FAKE_RCLONE_HOOK_TARGET = releaseGate;
    process.env.FAKE_RCLONE_HOOK_TIMEOUT_MS = "15000";
    let picker: PickerHandle | undefined;
    let switched: string[] = [];
    let stage = 0;
    let pickerClosed = false;
    const running = runTui("active", (context) => {
      picker = context.picker;
      switched = context.switched;
      if (stage === 0 && !context.frame.includes("Loading") && context.frame.includes("gated archive title")) {
        stage = 1;
        context.picker.handleInput("\u0001");
      } else if (stage === 1 && context.frame.includes("Archive 1 session?")) {
        stage = 2;
        context.picker.handleInput("\r");
      }
    }).then((result) => {
      pickerClosed = true;
      return result;
    });
    const waitUntil = async (predicate: () => boolean): Promise<void> => {
      const deadline = Date.now() + 12_000;
      while (!predicate() && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(predicate(), true, "condition was not met before timeout");
    };
    await waitUntil(() =>
      readInvocations(fixture).some(
        (entry) => entry.command === "copyto" && entry.args.includes(layout.jsonlPath),
      ),
    );
    assert.equal(pickerClosed, false);
    assert.ok(picker);
    picker.handleInput("\r");
    picker.handleInput("\u0001");
    picker.handleInput("\u0004");
    assert.equal(pickerClosed, false);
    assert.deepEqual(switched, []);
    const beforeRelease = readInvocations(fixture);
    assert.equal(
      beforeRelease.filter(
        (entry) => entry.command === "copyto" && entry.args.includes(layout.jsonlPath),
      ).length,
      1,
    );
    assert.equal(beforeRelease.some((entry) => entry.command === "deletefile"), false);
    assert.equal(existsSync(live), true);
    writeFileSync(releaseGate, "release\n");
    await waitUntil(
      () =>
        existsSync(remoteLocal(fixture, layout.summaryPath)) &&
        !existsSync(live),
    );
    assert.deepEqual(switched, []);
    picker.handleInput("\u0014");
    assert.match(picker.render(120).join("\n"), /Filter: Archived/);
    picker.handleInput("\u001b");
    const run = await running;
    assert.deepEqual(run.switched, []);
    assert.equal(existsSync(remoteLocal(fixture, layout.jsonlPath)), true);
  }));

test("closing during a remote archive prevents its settlement from reloading the catalog", () =>
  withFixture(async (fixture) => {
    const live = seedLive("a_closed_gated.jsonl", "closed-gated-id", ["closed gated title"]);
    const layout = remoteSessionLayout(LOCATION, {
      slug,
      filename: "a_closed_gated.jsonl",
    });
    const releaseGate = join(fixture.dir, "release-closed-upload");
    process.env.FAKE_RCLONE_HOOK_COMMAND = "copyto";
    process.env.FAKE_RCLONE_HOOK_MATCH = layout.jsonlPath;
    process.env.FAKE_RCLONE_HOOK_ACTION = "wait";
    process.env.FAKE_RCLONE_HOOK_TARGET = releaseGate;
    process.env.FAKE_RCLONE_HOOK_TIMEOUT_MS = "15000";
    let picker: PickerHandle | undefined;
    let stage = 0;
    const running = runTui("all", (context) => {
      picker = context.picker;
      if (stage === 0 && !context.frame.includes("Loading") && context.frame.includes("closed gated title")) {
        stage = 1;
        context.picker.handleInput("\u0001");
      } else if (stage === 1 && context.frame.includes("Archive 1 session?")) {
        stage = 2;
        context.picker.handleInput("\r");
      }
    });
    const waitUntil = async (predicate: () => boolean): Promise<void> => {
      const deadline = Date.now() + 12_000;
      while (!predicate() && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(predicate(), true, "condition was not met before timeout");
    };
    await waitUntil(() =>
      readInvocations(fixture).some(
        (entry) => entry.command === "copyto" && entry.args.includes(layout.jsonlPath),
      ),
    );
    assert.ok(picker);
    picker.handleInput("\u001b");
    await running;
    const isRemoteCatalogList = (entry: Invocation): boolean =>
      entry.command === "lsjson" && !entry.args.includes("--stat");
    const remoteListCallsBeforeRelease = readInvocations(fixture).filter(
      isRemoteCatalogList,
    ).length;
    writeFileSync(releaseGate, "release\n");
    await waitUntil(
      () =>
        existsSync(remoteLocal(fixture, layout.summaryPath)) &&
        !existsSync(live),
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    const lateLists = readInvocations(fixture).filter(isRemoteCatalogList);
    assert.equal(lateLists.length, remoteListCallsBeforeRelease, JSON.stringify(lateLists.slice(remoteListCallsBeforeRelease)));
  }));

test("Ctrl+A restores a remote session without requiring cwd and archives a local session to remote", () =>
  withFixture(async (fixture) => {
    const missingCwd = join(fixture.dir, "missing-cwd");
    const remote = seedRemoteSession(fixture, {
      filename: "a_remote.jsonl",
      id: "remote-id",
      cwd: missingCwd,
      messages: ["remote restore title"],
    });
    let prompt = "";
    let stage = 0;
    await runTui("archived", ({ picker, frame, notices }) => {
      if (stage === 0 && !frame.includes("Loading") && frame.includes("remote restore title")) {
        stage = 1;
        picker.handleInput("\u0001");
      } else if (stage === 1 && frame.includes("Unarchive 1 session?")) {
        stage = 2;
        prompt = frame;
        picker.handleInput("\r");
      } else if (stage === 2 && notices.some((message) => message.startsWith("Restored "))) {
        stage = 3;
        picker.handleInput("\u001b");
      }
    });
    assert.match(prompt, /Unarchive 1 session\?/);
    const local = join(sessionsRoot(), slug, "a_remote.jsonl");
    assert.equal(existsSync(local), true);
    assert.equal(readFileSync(local, "utf8"), remote.body);
    assert.equal(existsSync(remote.bodyPath), false);
    assert.equal(existsSync(remote.summaryPath), false);
    rmSync(local, { force: true });

    const live = seedLive("b_live.jsonl", "live-id", ["live archive title"]);
    const companion = join(sessionsRoot(), slug, "b_live", "notes.txt");
    mkdirSync(dirname(companion), { recursive: true });
    writeFileSync(companion, "live companion\n");
    let archivePrompt = "";
    let archiveStage = 0;
    await runTui(
      "active",
      ({ picker, frame, notices }) => {
        if (archiveStage === 0 && !frame.includes("Loading") && frame.includes("live archive title")) {
          archiveStage = 1;
          picker.handleInput("\u0001");
        } else if (archiveStage === 1 && frame.includes("Archive 1 session?")) {
          archiveStage = 2;
          archivePrompt = frame;
          picker.handleInput("\r");
        } else if (archiveStage === 2 && notices.some((message) => message.startsWith("Archived "))) {
          archiveStage = 3;
          picker.handleInput("\u001b");
        }
      },
      { cwd: CWD },
    );
    assert.match(archivePrompt, /Archive 1 session\?/);
    assert.equal(existsSync(live), false);
    assert.equal(existsSync(companion), false);
    const archivedLayout = remoteSessionLayout(LOCATION, {
      slug,
      filename: "b_live.jsonl",
    });
    assert.equal(existsSync(remoteLocal(fixture, archivedLayout.jsonlPath)), true);
    assert.equal(
      existsSync(remoteLocal(fixture, archivedLayout.summaryPath)),
      true,
    );
    assert.equal(
      existsSync(
        remoteLocal(
          fixture,
          remotePathFor(archivedLayout, "b_live/notes.txt"),
        ),
      ),
      true,
    );
  }));

test("live remote-archive plans and execution preflight every selected descendant destination", () =>
  withFixture(async (fixture) => {
    const parent = seedLive("a_plan_parent.jsonl", "plan-parent", ["plan parent title"]);
    const childPath = join(sessionsRoot(), slug, "b_plan_child.jsonl");
    seedLive("b_plan_child.jsonl", "plan-child", ["plan child title"], {
      parent: parent,
    });
    const collision = seedRemoteSession(fixture, {
      filename: "b_plan_child.jsonl",
      id: "remote-child-collision",
      messages: ["existing remote destination"],
    });
    let confirmationSeen = false;
    let stage = 0;
    const preflight = await runTui("active", ({ picker, frame, notices }) => {
      if (frame.includes("Archive ") && frame.includes("session?"))
        confirmationSeen = true;
      if (stage === 0 && !frame.includes("Loading") && frame.includes("plan parent title")) {
        stage = 1;
        picker.handleInput("\u0001");
      } else if (
        stage === 1 &&
        notices.some((message) => message.startsWith("Failed to check session operation:"))
      ) {
        stage = 2;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(confirmationSeen, false);
    assert.ok(
      preflight.notices.some(
        (message) =>
          message.includes(collision.layout.jsonlPath) ||
          message.includes(collision.layout.summaryPath),
      ),
      JSON.stringify(preflight.notices),
    );
    assert.equal(existsSync(parent), true);
    assert.equal(existsSync(childPath), true);
    assert.equal(
      readInvocations(fixture).some((entry) => entry.command === "copyto"),
      false,
    );
    assert.equal(existsSync(collision.bodyPath), true);
    rmSync(parent);
    rmSync(childPath);

    const parent2 = seedLive("c_exec_parent.jsonl", "exec-parent", ["exec parent title"]);
    const child2 = join(sessionsRoot(), slug, "d_exec_child.jsonl");
    seedLive("d_exec_child.jsonl", "exec-child", ["exec child title"], {
      parent: parent2,
    });
    let promptSeen = false;
    let execStage = 0;
    const execution = await runTui("active", ({ picker, frame, notices }) => {
      if (execStage === 0 && !frame.includes("Loading") && frame.includes("exec parent title")) {
        execStage = 1;
        picker.handleInput("\u0001");
      } else if (execStage === 1 && frame.includes("Archive 2 sessions?")) {
        promptSeen = true;
        execStage = 2;
        seedRemoteSession(fixture, {
          filename: "d_exec_child.jsonl",
          id: "remote-exec-collision",
          messages: ["execution collision"],
        });
        picker.handleInput("\r");
      } else if (
        execStage === 2 &&
        notices.some((message) =>
          message.startsWith("Failed to archive session:") ||
          message.startsWith("Failed to archive session after partial changes:") ||
          message.startsWith("Archived "),
        )
      ) {
        execStage = 3;
        picker.handleInput("\u001b");
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(promptSeen, true);
    assert.ok(
      execution.notices.some((message) => /Remote target already exists/.test(message)),
      JSON.stringify(execution.notices),
    );
    assert.equal(existsSync(parent2), true);
    assert.equal(existsSync(child2), true);
    const parent2Layout = remoteSessionLayout(LOCATION, {
      slug,
      filename: "c_exec_parent.jsonl",
    });
    assert.equal(existsSync(remoteLocal(fixture, parent2Layout.jsonlPath)), false);
  }));

test("Ctrl+A plans and archives a noncurrent session through a symlinked sessions root", (t) =>
  withFixture(async (fixture) => {
    const logicalRoot = sessionsRoot();
    const physicalRoot = join(fixture.agentDir, "physical-sessions");
    renameSync(logicalRoot, physicalRoot);
    symlinkSync(physicalRoot, logicalRoot);
    const live = seedLive("a_symlink_archive.jsonl", "symlink-archive", ["symlink archive title"]);
    const external = join(fixture.dir, "outside.jsonl");
    writeFileSync(external, sessionText("outside-id", ["outside"]));
    const fileLink = join(logicalRoot, slug, "z_file_link.jsonl");
    symlinkSync(external, fileLink);
    const { planSubtree } = await import("../../src/fork/subtree-plan.ts");
    assert.deepEqual(planSubtree(fileLink, "archive"), {
      kind: "refused",
      reason: "invalid-destination",
    });
    assert.deepEqual(planSubtree(external, "archive"), {
      kind: "refused",
      reason: "invalid-destination",
    });
    const layout = remoteSessionLayout(LOCATION, {
      slug,
      filename: "a_symlink_archive.jsonl",
    });
    let scans = 0;
    t.after(
      setReadProbe((event) => {
        if (event.kind === "scan" && event.path === live) scans++;
      }),
    );
    let stage = 0;
    let sawPlan = false;
    let confirmation = "";
    const run = await runTui("active", ({ picker, frame, notices }) => {
      if (frame.includes("Checking session plan")) sawPlan = true;
      if (stage === 0 && !frame.includes("Loading") && frame.includes("symlink archive title")) {
        scans = 0;
        stage = 1;
        picker.handleInput("\u0001");
      } else if (stage === 1 && frame.includes("Archive 1 session?")) {
        stage = 2;
        confirmation = frame;
        picker.handleInput("\r");
      } else if (stage === 2 && notices.some((message) => message.startsWith("Archived "))) {
        stage = 3;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(scans, 2);
    assert.equal(sawPlan, true);
    assert.match(confirmation, /Archive 1 session\?/);
    assert.equal(stage, 3);
    assert.equal(existsSync(live), false);
    assert.equal(existsSync(remoteLocal(fixture, layout.jsonlPath)), true);
    assert.match(run.notices.find((message) => message.startsWith("Archived ")) ?? "", /Archived/);
  }));

test("Enter reports partial remote restore, records completed mutations, and preserves failed pending source", () =>
  withFixture(async (fixture) => {
    const parent = seedRemoteSession(fixture, {
      filename: "a_enter_parent.jsonl",
      id: "enter-parent-id",
      messages: ["enter partial parent"],
    });
    const child = seedRemoteSession(fixture, {
      filename: "b_enter_child.jsonl",
      id: "enter-child-id",
      messages: ["enter partial child"],
      parentSessionPath: parent.layout.jsonlPath,
    });
    setPending("parent", {
      path: parent.layout.jsonlPath,
      cwd: CWD,
      requestedAt: new Date().toISOString(),
    });
    setPending("child", {
      path: child.layout.jsonlPath,
      cwd: CWD,
      requestedAt: new Date().toISOString(),
    });
    process.env.FAKE_RCLONE_HOOK_COMMAND = "copyto";
    process.env.FAKE_RCLONE_HOOK_MATCH = parent.layout.filename;
    process.env.FAKE_RCLONE_HOOK_ACTION = "append";
    process.env.FAKE_RCLONE_HOOK_TARGET = child.bodyPath;
    process.env.FAKE_RCLONE_HOOK_CONTENT = "\n# changed during parent restore\n";
    const write = fs.writeFileSync;
    fs.writeFileSync = ((path: import("node:fs").PathOrFileDescriptor, ...args: unknown[]) => {
      if (String(path).endsWith("pi-sessions-state.json.tmp"))
        throw new Error("pending bookkeeping denied");
      return (write as Function)(path, ...args);
    }) as typeof fs.writeFileSync;
    syncBuiltinESMExports();
    let run: { notices: string[]; switched: string[] };
    try {
      run = await runTui("archived", ({ picker, frame }) => {
        if (!frame.includes("Loading") && frame.includes("enter partial parent"))
          picker.handleInput("\r");
      });
    } finally {
      fs.writeFileSync = write;
      syncBuiltinESMExports();
    }
    delete process.env.FAKE_RCLONE_HOOK_COMMAND;
    delete process.env.FAKE_RCLONE_HOOK_MATCH;
    delete process.env.FAKE_RCLONE_HOOK_ACTION;
    delete process.env.FAKE_RCLONE_HOOK_TARGET;
    delete process.env.FAKE_RCLONE_HOOK_CONTENT;
    assert.deepEqual(run.switched, []);
    assert.ok(
      run.notices.some(
        (message) =>
          message.startsWith("Failed to resume session:") &&
          message.includes("completed 1 session") &&
          message.includes(child.layout.jsonlPath) &&
          message.includes("pending bookkeeping denied"),
      ),
      JSON.stringify(run.notices),
    );
    assert.equal(existsSync(parent.layout.localJsonlPath), true);
    assert.equal(existsSync(parent.bodyPath), false);
    assert.equal(existsSync(parent.summaryPath), false);
    assert.equal(existsSync(child.layout.localJsonlPath), false);
    assert.equal(existsSync(child.bodyPath), true);
    assert.equal(readFileSync(child.bodyPath, "utf8").includes("changed during parent restore"), true);
    assert.ok(readPending().parent);
    assert.ok(readPending().child);
  }));

test("restore succeeds and reports pending-marker write failure without masking the move", () =>
  withFixture(async (fixture) => {
    const session = seedRemoteSession(fixture, {
      filename: "a_pending_restore.jsonl",
      id: "pending-restore-id",
      messages: ["pending restore title"],
    });
    setPending("restore", {
      path: session.layout.localJsonlPath,
      cwd: CWD,
      requestedAt: new Date().toISOString(),
    });
    const write = fs.writeFileSync;
    fs.writeFileSync = ((path: import("node:fs").PathOrFileDescriptor, ...args: unknown[]) => {
      if (String(path).endsWith("pi-sessions-state.json.tmp"))
        throw new Error("pending bookkeeping denied");
      return (write as Function)(path, ...args);
    }) as typeof fs.writeFileSync;
    syncBuiltinESMExports();
    let stage = 0;
    let run: { notices: string[]; switched: string[] };
    try {
      run = await runTui("archived", ({ picker, frame, notices }) => {
        if (stage === 0 && !frame.includes("Loading") && frame.includes("pending restore title")) {
          stage = 1;
          picker.handleInput("\r");
        } else if (stage === 1 && notices.some((message) => message.includes("pending archive marker cleanup failed"))) {
          stage = 2;
          picker.handleInput("\u001b");
        }
      });
    } finally {
      fs.writeFileSync = write;
      syncBuiltinESMExports();
    }
    assert.equal(stage, 1);
    assert.deepEqual(run.switched, []);
    assert.ok(run.notices.some((message) => message.includes("pending bookkeeping denied")), JSON.stringify(run.notices));
    assert.equal(existsSync(session.bodyPath), false);
    assert.equal(existsSync(session.layout.localJsonlPath), true);
    assert.ok(readPending().restore);

    const noPending = readPending();
    let writes = 0;
    fs.writeFileSync = ((path: import("node:fs").PathOrFileDescriptor, ...args: unknown[]) => {
      if (String(path).endsWith("pi-sessions-state.json.tmp")) writes++;
      return (write as Function)(path, ...args);
    }) as typeof fs.writeFileSync;
    syncBuiltinESMExports();
    try {
      assert.equal(readPending()["missing-marker"], undefined);
      const { clearRemotePending } = await import("../../src/fork/storage/remote-actions.ts");
      assert.equal(clearRemotePending("missing-marker"), undefined);
      assert.equal(writes, 0);
      assert.ok(noPending.restore);
    } finally {
      fs.writeFileSync = write;
      syncBuiltinESMExports();
    }
  }));

test("Ctrl+A reports one accurate success-with-pending-cleanup warning", () =>
  withFixture(async (fixture) => {
    const remote = seedRemoteSession(fixture, {
      filename: "a_toggle_restore.jsonl",
      id: "toggle-restore-id",
      messages: ["toggle restore title"],
    });
    setPending("restore", {
      path: remote.layout.localJsonlPath,
      cwd: CWD,
      requestedAt: new Date().toISOString(),
    });
    const write = fs.writeFileSync;
    fs.writeFileSync = ((path: import("node:fs").PathOrFileDescriptor, ...args: unknown[]) => {
      if (String(path).endsWith("pi-sessions-state.json.tmp"))
        throw new Error("pending bookkeeping denied");
      return (write as Function)(path, ...args);
    }) as typeof fs.writeFileSync;
    syncBuiltinESMExports();
    let stage = 0;
    let run: { notices: string[]; switched: string[] };
    try {
      run = await runTui("archived", ({ picker, frame, notices }) => {
        if (stage === 0 && !frame.includes("Loading") && frame.includes("toggle restore title")) {
          stage = 1;
          picker.handleInput("\u0001");
        } else if (stage === 1 && frame.includes("Unarchive 1 session?")) {
          stage = 2;
          picker.handleInput("\r");
        } else if (stage === 2 && notices.some((message) => message.includes("pending bookkeeping denied"))) {
          stage = 3;
          picker.handleInput("\u001b");
        }
      });
    } finally {
      fs.writeFileSync = write;
      syncBuiltinESMExports();
    }
    assert.equal(stage, 3, JSON.stringify(run.notices));
    const cleanupWarnings = run.notices.filter((message) => message.includes("pending bookkeeping denied"));
    assert.equal(cleanupWarnings.length, 1, JSON.stringify(run.notices));
    assert.match(cleanupWarnings[0]!, /Restored 1 session/);
    assert.ok(cleanupWarnings[0]!.includes(remote.layout.localJsonlPath));
    assert.doesNotMatch(cleanupWarnings[0]!, /could not be moved|partial failure/i);
    assert.deepEqual(run.switched, []);
    assert.equal(existsSync(remote.layout.localJsonlPath), true);
    assert.equal(existsSync(remote.bodyPath), false);
    assert.ok(readPending().restore);
  }));

test("Enter reports a delete error after confirmed removal and preserves remaining remote files", () =>
  withFixture(async (fixture) => {
    const session = seedRemoteSession(fixture, {
      filename: "a_cleanup_error.jsonl",
      id: "cleanup-error-id",
      messages: ["cleanup error title"],
      companions: { "a_cleanup_error/notes.txt": "remote note\n" },
    });
    const companionPath = remotePathFor(
      session.layout,
      "a_cleanup_error/notes.txt",
    );
    process.env.FAKE_RCLONE_DELETE_THEN_FAIL_MATCH = companionPath;
    process.env.FAKE_RCLONE_DELETE_THEN_FAIL_STDERR =
      "simulated delete error after removal";
    let stage = 0;
    const run = await runTui("archived", ({ picker, frame, notices }) => {
      if (stage === 0 && !frame.includes("Loading") && frame.includes("cleanup error title")) {
        stage = 1;
        picker.handleInput("\r");
      } else if (
        stage === 1 &&
        notices.some((message) => message.startsWith("Failed to resume session:"))
      ) {
        stage = 2;
        picker.handleInput("\u001b");
      }
    });

    assert.equal(run.switched.length, 0);
    assert.ok(
      run.notices.some(
        (message) =>
          message.startsWith("Failed to resume session:") &&
          message.includes("local installation is complete") &&
          message.includes(session.layout.jsonlPath) &&
          message.includes(session.layout.summaryPath),
      ),
      JSON.stringify(run.notices),
    );
    assert.equal(existsSync(session.layout.localJsonlPath), true);
    assert.equal(existsSync(session.bodyPath), true);
    assert.equal(existsSync(session.summaryPath), true);
    assert.equal(existsSync(session.companionPaths["a_cleanup_error/notes.txt"]!), false);
    assert.equal(
      readInvocations(fixture).filter((entry) => entry.command === "deletefile").length,
      1,
    );
  }));

test("remote archive bookkeeping failure keeps completed counts distinct from unattempted sessions", () =>
  withFixture(async () => {
    const parent = seedLive("a_pending_parent.jsonl", "pending-parent-id", ["pending parent"]);
    const child = seedLive("b_pending_child.jsonl", "pending-child-id", ["pending child"], { parent });
    setPending("parent", {
      path: parent,
      cwd: CWD,
      requestedAt: new Date().toISOString(),
    });
    const write = fs.writeFileSync;
    fs.writeFileSync = ((path: import("node:fs").PathOrFileDescriptor, ...args: unknown[]) => {
      if (String(path).endsWith("pi-sessions-state.json.tmp"))
        throw new Error("pending bookkeeping denied");
      return (write as Function)(path, ...args);
    }) as typeof fs.writeFileSync;
    syncBuiltinESMExports();
    let stage = 0;
    let run: { notices: string[]; switched: string[] };
    try {
      run = await runTui("active", ({ picker, frame, notices }) => {
        if (stage === 0 && !frame.includes("Loading") && frame.includes("pending parent")) {
          stage = 1;
          picker.handleInput("\u0001");
        } else if (stage === 1 && frame.includes("Archive 2 sessions?")) {
          stage = 2;
          picker.handleInput("\r");
        } else if (stage === 2 && notices.some((message) => message.includes("pending bookkeeping denied"))) {
          stage = 3;
          picker.handleInput("\u001b");
        }
      });
    } finally {
      fs.writeFileSync = write;
      syncBuiltinESMExports();
    }
    assert.equal(stage, 3, JSON.stringify(run.notices));
    const notice = run.notices.find((message) => message.includes("pending bookkeeping denied"));
    assert.ok(notice);
    assert.match(notice, /Completed 1 session/);
    assert.ok(notice.includes(parent));
    assert.match(notice, /Not attempted/);
    assert.ok(notice.includes(child));
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(child), true);
    assert.ok(readPending().parent);
  }));

test("remote picker archive and restore clear pending keys for completed descendants", () =>
  withFixture(async () => {
    const parent = seedLive("a_parent_parent-id.jsonl", "parent-id", ["pending parent"]);
    const child = seedLive(
      "b_child_child-id.jsonl",
      "child-id",
      ["pending child"],
      { parent },
    );
    for (const [id, path] of [["parent-id", parent], ["child-id", child]] as const)
      setPending(id, {
        path,
        cwd: CWD,
        requestedAt: new Date().toISOString(),
      });

    let archiveStage = 0;
    await runTui("active", ({ picker, frame, notices }) => {
      if (archiveStage === 0 && !frame.includes("Loading") && frame.includes("pending parent")) {
        archiveStage = 1;
        picker.handleInput("\u0001");
      } else if (archiveStage === 1 && frame.includes("Archive 2 sessions?")) {
        archiveStage = 2;
        picker.handleInput("\r");
      } else if (archiveStage === 2 && notices.some((message) => message.startsWith("Archived "))) {
        archiveStage = 3;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(readPending()["parent-id"], undefined);
    assert.equal(readPending()["child-id"], undefined);

    for (const [id, path] of [["parent-id", parent], ["child-id", child]] as const)
      setPending(id, {
        path,
        cwd: CWD,
        requestedAt: new Date().toISOString(),
      });
    let restoreStage = 0;
    const restore = await runTui("archived", ({ picker, frame, notices }) => {
      if (restoreStage === 0 && !frame.includes("Loading") && frame.includes("pending parent")) {
        restoreStage = 1;
        picker.handleInput("\u0001");
      } else if (restoreStage === 1 && frame.includes("Unarchive 2 sessions?")) {
        restoreStage = 2;
        picker.handleInput("\r");
      } else if (restoreStage === 2 && notices.some((message) => message.startsWith("Restored 2 sessions"))) {
        restoreStage = 3;
        picker.handleInput("\u001b");
      }
    });
    assert.ok(restore.notices.includes("Restored 2 sessions"), JSON.stringify(restore.notices));
    assert.equal(readPending()["parent-id"], undefined);
    assert.equal(readPending()["child-id"], undefined);
  }));

test("live remote archive pins descendants before the first upload", () =>
  withFixture(async (fixture) => {
    const parent = seedLive("a_pinned_parent.jsonl", "pinned-parent", ["pinned parent title"]);
    const child = join(sessionsRoot(), slug, "b_pinned_child.jsonl");
    seedLive("b_pinned_child.jsonl", "pinned-child", ["pinned child title"], {
      parent,
    });
    const originalChild = readFileSync(child, "utf8");
    let stage = 0;
    const run = await runTui("active", ({ picker, frame, notices }) => {
      if (stage === 0 && !frame.includes("Loading") && frame.includes("pinned parent title")) {
        stage = 1;
        picker.handleInput("\u0001");
      } else if (stage === 1 && frame.includes("Archive 2 sessions?")) {
        stage = 2;
        process.env.FAKE_RCLONE_HOOK_COMMAND = "copyto";
        process.env.FAKE_RCLONE_HOOK_MATCH = "a_pinned_parent.jsonl";
        process.env.FAKE_RCLONE_HOOK_ACTION = "append";
        process.env.FAKE_RCLONE_HOOK_TARGET = child;
        process.env.FAKE_RCLONE_HOOK_CONTENT = "\n# changed during earlier transfer\n";
        picker.handleInput("\r");
      } else if (
        stage === 2 &&
        notices.some((message) =>
          message.startsWith("Failed to archive session after partial changes:") ||
          message.startsWith("Failed to archive session:") ||
          message.startsWith("Archived "),
        )
      ) {
        stage = 3;
        picker.handleInput("\u001b");
      }
    });
    delete process.env.FAKE_RCLONE_HOOK_COMMAND;
    delete process.env.FAKE_RCLONE_HOOK_MATCH;
    delete process.env.FAKE_RCLONE_HOOK_ACTION;
    delete process.env.FAKE_RCLONE_HOOK_TARGET;
    delete process.env.FAKE_RCLONE_HOOK_CONTENT;
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(child), true);
    assert.equal(readFileSync(child, "utf8"), `${originalChild}\n# changed during earlier transfer\n`);
    const childLayout = remoteSessionLayout(LOCATION, {
      slug,
      filename: "b_pinned_child.jsonl",
    });
    const childNotice = run.notices.find((message) => message.includes(child));
    assert.ok(childNotice, JSON.stringify(run.notices));
    assert.ok(childNotice.includes("1 completed session"), childNotice);
    assert.ok(childNotice.includes(childLayout.jsonlPath), childNotice);
    assert.ok(childNotice.includes(childLayout.summaryPath), childNotice);
    assert.ok(childNotice.includes(`local source retained: ${child}`), childNotice);
    assert.match(childNotice, /remote destination status unconfirmed/i);
    assert.match(childNotice, /no transfer or cleanup attempted for this session/i);
    const parentLayout = remoteSessionLayout(LOCATION, {
      slug,
      filename: "a_pinned_parent.jsonl",
    });
    assert.equal(existsSync(remoteLocal(fixture, parentLayout.jsonlPath)), true);
    assert.equal(existsSync(remoteLocal(fixture, childLayout.jsonlPath)), false);
    assert.equal(existsSync(remoteLocal(fixture, childLayout.summaryPath)), false);
    const transferInvocations = readInvocations(fixture).filter(
      (entry) => entry.command === "copyto" || entry.command === "deletefile",
    );
    assert.ok(
      transferInvocations.every(
        (entry) =>
          !entry.args.includes(childLayout.jsonlPath) &&
          !entry.args.includes(childLayout.summaryPath),
      ),
      JSON.stringify(transferInvocations),
    );
  }));

test("Ctrl+A child deletion during the parent upload reports unconfirmed child status without contradicting source state", () =>
  withFixture(async (fixture) => {
    const parent = seedLive("a_delete_preflight_parent.jsonl", "delete-preflight-parent", ["delete preflight parent"]);
    const child = seedLive("b_delete_preflight_child.jsonl", "delete-preflight-child", ["delete preflight child"], { parent });
    const parentLayout = remoteSessionLayout(LOCATION, { slug, filename: "a_delete_preflight_parent.jsonl" });
    const childLayout = remoteSessionLayout(LOCATION, { slug, filename: "b_delete_preflight_child.jsonl" });
    process.env.FAKE_RCLONE_HOOK_COMMAND = "copyto";
    process.env.FAKE_RCLONE_HOOK_MATCH = parentLayout.jsonlPath;
    process.env.FAKE_RCLONE_HOOK_ACTION = "delete";
    process.env.FAKE_RCLONE_HOOK_TARGET = child;
    let stage = 0;
    const run = await runTui("active", ({ picker, frame, notices }) => {
      if (stage === 0 && !frame.includes("Loading") && frame.includes("delete preflight parent")) {
        stage = 1;
        picker.handleInput("\u0001");
      } else if (stage === 1 && frame.includes("Archive 2 sessions?")) {
        stage = 2;
        picker.handleInput("\r");
      } else if (stage === 2 && notices.some((message) => message.includes("remote destination status unconfirmed"))) {
        stage = 3;
        picker.handleInput("\u001b");
      }
    });
    delete process.env.FAKE_RCLONE_HOOK_COMMAND;
    delete process.env.FAKE_RCLONE_HOOK_MATCH;
    delete process.env.FAKE_RCLONE_HOOK_ACTION;
    delete process.env.FAKE_RCLONE_HOOK_TARGET;
    assert.equal(stage, 3, JSON.stringify(run.notices));
    const notice = run.notices.find((message) => message.includes("remote destination status unconfirmed"));
    assert.ok(notice, JSON.stringify(run.notices));
    assert.match(notice, /1 completed session/i);
    assert.ok(notice.includes(parent));
    assert.ok(notice.includes(child));
    assert.ok(notice.includes(childLayout.jsonlPath));
    assert.ok(notice.includes(childLayout.summaryPath));
    assert.match(notice, /local source status unconfirmed/);
    assert.doesNotMatch(notice, /local source (?:retained|missing): .*b_delete_preflight_child/);
    assert.match(notice, /no transfer or cleanup attempted for this session/i);
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(child), false);
    assert.equal(existsSync(remoteLocal(fixture, parentLayout.jsonlPath)), true);
    assert.equal(existsSync(remoteLocal(fixture, parentLayout.summaryPath)), true);
    assert.equal(existsSync(remoteLocal(fixture, childLayout.jsonlPath)), false);
    assert.equal(existsSync(remoteLocal(fixture, childLayout.summaryPath)), false);
    const invocations = readInvocations(fixture);
    assert.ok(!invocations.some((entry) => entry.command === "copyto" && entry.args.includes(childLayout.jsonlPath)));
    assert.ok(!invocations.some((entry) => entry.command === "deletefile"));
  }));

test("remote restore planning checks companion roots and unsafe target ancestors", () =>
  withFixture(async (fixture) => {
    const conflict = seedRemoteSession(fixture, {
      filename: "a_companion_conflict.jsonl",
      id: "companion-conflict-id",
      messages: ["companion root conflict"],
      companions: { "a_companion_conflict/note.txt": "note\n" },
    });
    const companionRoot = join(sessionsRoot(), slug, "a_companion_conflict");
    mkdirSync(companionRoot, { recursive: true });
    let prompted = false;
    let stage = 0;
    const conflictRun = await runTui("archived", ({ picker, frame, notices }) => {
      if (frame.includes("Unarchive ")) prompted = true;
      if (stage === 0 && !frame.includes("Loading") && frame.includes("companion root conflict")) {
        stage = 1;
        picker.handleInput("\u0001");
      } else if (stage === 1 && notices.some((message) => /live copy already exists/i.test(message))) {
        stage = 2;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(prompted, false);
    assert.ok(conflictRun.notices.some((message) => /live copy already exists/i.test(message)));
    assert.equal(existsSync(conflict.bodyPath), true);
    rmSync(conflict.bodyPath);
    rmSync(conflict.summaryPath);
    rmSync(companionRoot, { recursive: true, force: true });

    const unsafe = seedRemoteSession(fixture, {
      filename: "b_unsafe_parent.jsonl",
      id: "unsafe-parent-id",
      messages: ["unsafe restore target"],
      companions: { "b_unsafe_parent/note.txt": "unsafe note\n" },
    });
    const outside = join(fixture.dir, "outside-companion-root");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(sessionsRoot(), slug, "b_unsafe_parent"));
    let unsafePrompt = false;
    let unsafeStage = 0;
    const unsafeRun = await runTui("archived", ({ picker, frame, notices }) => {
      if (frame.includes("Unarchive ")) unsafePrompt = true;
      if (unsafeStage === 0 && !frame.includes("Loading") && frame.includes("unsafe restore target")) {
        unsafeStage = 1;
        picker.handleInput("\u0001");
      } else if (unsafeStage === 1 && notices.includes("Invalid session destination")) {
        unsafeStage = 2;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(unsafePrompt, false);
    assert.ok(unsafeRun.notices.includes("Invalid session destination"));
    assert.equal(existsSync(unsafe.bodyPath), true);
    assert.equal(existsSync(join(outside, "note.txt")), false);
  }));

test("Ctrl+R refuses remote rename with a restore hint and leaves remote bytes unchanged", () =>
  withFixture(async (fixture) => {
    const remote = seedRemoteSession(fixture, {
      filename: "a_rename.jsonl",
      id: "rename-id",
      messages: ["rename target title"],
    });
    const bodyBefore = readFileSync(remote.bodyPath);
    const summaryBefore = readFileSync(remote.summaryPath);
    let sawRenamePanel = false;
    let stage = 0;
    const run = await runTui("archived", ({ picker, frame, notices }) => {
      if (frame.includes("Rename Session")) sawRenamePanel = true;
      if (stage === 0 && !frame.includes("Loading") && frame.includes("rename target title")) {
        stage = 1;
        picker.handleInput("\u0012");
      } else if (stage === 1 && notices.some((message) => /restore.*renam/i.test(message))) {
        stage = 2;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(sawRenamePanel, false);
    assert.ok(
      run.notices.some((message) => /restore.*renam/i.test(message)),
      JSON.stringify(run.notices),
    );
    assert.deepEqual(readFileSync(remote.bodyPath), bodyBefore);
    assert.deepEqual(readFileSync(remote.summaryPath), summaryBefore);
    assert.equal(
      readInvocations(fixture).some(
        (entry) =>
          entry.command === "copyto" || entry.command === "deletefile",
      ),
      false,
    );
  }));

test("Ctrl+D remote delete shows shared impact, includes newly added descendants, and deletes exact remote files", () =>
  withFixture(async (fixture) => {
    const parent = seedRemoteSession(fixture, {
      filename: "a_parent.jsonl",
      id: "parent-id",
      messages: ["parent title"],
      companions: { "a_parent/notes.txt": "parent note\n" },
    });
    const externalParent = join(
      fixture.dir,
      "agent-a",
      "sessions",
      slug,
      "a_parent.jsonl",
    );
    const child = seedRemoteSession(fixture, {
      filename: "b_child.jsonl",
      id: "child-id",
      messages: ["child one title"],
      parentSessionPath: externalParent,
      companions: { "b_child/data.txt": "child data\n" },
    });
    const unrelated = seedRemoteSession(fixture, {
      filename: "z_unrelated.jsonl",
      id: "unrelated-id",
      messages: ["unrelated title"],
    });
    const liveTwin = seedLive(
      "b_child.jsonl",
      "child-id",
      ["live child title"],
    );
    const liveTwinBytes = readFileSync(liveTwin);
    const localUnrelated = seedLive(
      "z_local.jsonl",
      "local-id",
      ["local unrelated"],
    );
    const localUnrelatedBytes = readFileSync(localUnrelated);

    let confirmation = "";
    let sawPlanPending = false;
    let stage = 0;
    const run = await runTui("archived", ({ picker, frame, notices }) => {
      if (frame.includes("Checking session plan")) sawPlanPending = true;
      if (stage === 0 && !frame.includes("Loading") && frame.includes("parent title")) {
        stage = 1;
        picker.handleInput("\u0004");
      } else if (stage === 1 && frame.includes("Delete 2 sessions?")) {
        stage = 2;
        confirmation = frame;
        seedRemoteSession(fixture, {
          filename: "c_child2.jsonl",
          id: "child2-id",
          messages: ["child two title"],
          parentSessionPath: parent.layout.jsonlPath,
          companions: { "c_child2/new.txt": "new child\n" },
        });
        picker.handleInput("\r");
      } else if (stage === 2 && notices.some((message) => message.includes("Deleted 3 sessions"))) {
        stage = 3;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(sawPlanPending, true);
    assert.match(confirmation, /Delete 2 sessions\?/);
    assert.match(confirmation, /shared remote/i);
    assert.match(confirmation, /other devices/i);
    assert.match(confirmation, /recycle bin/i);
    assert.ok(
      run.notices.includes("Deleted 3 sessions"),
      JSON.stringify(run.notices),
    );

    const child2Layout = remoteSessionLayout(LOCATION, {
      slug,
      filename: "c_child2.jsonl",
    });
    for (const path of [
      parent.bodyPath,
      parent.summaryPath,
      parent.companionPaths["a_parent/notes.txt"]!,
      child.bodyPath,
      child.summaryPath,
      child.companionPaths["b_child/data.txt"]!,
      remoteLocal(fixture, child2Layout.jsonlPath),
      remoteLocal(fixture, child2Layout.summaryPath),
      remoteLocal(
        fixture,
        remotePathFor(child2Layout, "c_child2/new.txt"),
      ),
    ])
      assert.equal(existsSync(path), false, path);
    assert.equal(existsSync(unrelated.bodyPath), true);
    assert.equal(existsSync(unrelated.summaryPath), true);
    assert.deepEqual(readFileSync(liveTwin), liveTwinBytes);
    assert.deepEqual(readFileSync(localUnrelated), localUnrelatedBytes);

    const expectedDeletes = [
      remotePathFor(parent.layout, "a_parent/notes.txt"),
      parent.layout.jsonlPath,
      parent.layout.summaryPath,
      remotePathFor(child.layout, "b_child/data.txt"),
      child.layout.jsonlPath,
      child.layout.summaryPath,
      remotePathFor(child2Layout, "c_child2/new.txt"),
      child2Layout.jsonlPath,
      child2Layout.summaryPath,
    ].sort();
    assert.deepEqual(deletefilePaths(fixture), expectedDeletes);
    assert.equal(
      readInvocations(fixture).some((entry) => entry.command === "copyto"),
      false,
    );
  }));

for (const unsafe of [false, true])
  test(`Ctrl+A excludes an ambiguous child through the logical symlink slug (unsafe companion: ${unsafe})`, (t) =>
    withFixture(async (fixture) => {
      const physicalSlug = "physical-archive-alias";
      const logicalDir = join(sessionsRoot(), slug);
      mkdirSync(join(sessionsRoot(), physicalSlug), { recursive: true });
      symlinkSync(join(sessionsRoot(), physicalSlug), logicalDir, "dir");
      const parentFilename = "a_alias_archive_parent.jsonl";
      const parent = seedLive(parentFilename, "alias-archive-parent", [
        "alias archive parent",
      ]);
      const child = seedLive(
        "b_alias_archive_child.jsonl",
        "alias-archive-child",
        ["alias archive child"],
        { parent: `/other/agent/sessions/${slug}/${parentFilename}` },
      );
      const companion = join(
        dirname(child),
        "b_alias_archive_child",
        "notes.txt",
      );
      mkdirSync(dirname(companion), { recursive: true });
      const payload = unsafe ? join(fixture.dir, "outside.txt") : companion;
      writeFileSync(payload, "keep child companion\n");
      if (unsafe) symlinkSync(payload, companion);
      let plans = 0;
      t.after(
        setReadProbe((event) => {
          if (event.kind === "subtreePlan") plans++;
        }),
      );
      const remoteCollision = seedRemoteSession(fixture, {
        slug,
        filename: parentFilename,
        id: "different-archive-parent",
        messages: ["remote logical collision"],
      });
      const childBytes = readFileSync(child);
      const physicalLayout = remoteSessionLayout(LOCATION, {
        slug: physicalSlug,
        filename: parentFilename,
      });
      let confirmation = "";
      let stage = 0;
      const run = await runTui("active", ({ picker, frame, notices }) => {
        if (
          stage === 0 &&
          !frame.includes("Loading") &&
          frame.includes("alias archive parent")
        ) {
          stage = 1;
          picker.handleInput("\u0001");
        } else if (stage === 1 && frame.includes("Archive 1 session?")) {
          confirmation = frame;
          stage = 2;
          picker.handleInput("\r");
        } else if (
          stage === 2 &&
          notices.some((message) => message.startsWith("Archived "))
        ) {
          stage = 3;
          picker.handleInput("\u001b");
        }
      });
      assert.equal(plans, 1);
      assert.equal(readFileSync(payload, "utf8"), "keep child companion\n");
      assert.equal(stage, 3, JSON.stringify(run.notices));
      assert.match(confirmation, /Archive 1 session\?/);
      assert.equal(existsSync(parent), false);
      assert.equal(existsSync(child), true);
      assert.deepEqual(readFileSync(child), childBytes);
      assert.equal(existsSync(companion), true);
      assert.equal(existsSync(remoteCollision.bodyPath), true);
      assert.equal(
        existsSync(remoteLocal(fixture, physicalLayout.jsonlPath)),
        true,
      );
    }));

test("Ctrl+D keeps a foreign remote child when a file alias makes its parent key ambiguous", () =>
  withFixture(async (fixture) => {
    const parentFilename = "a_remote_parent_alias.jsonl";
    const localTarget = seedLive("z_local_target.jsonl", "local-parent-id", [
      "local target title",
    ]);
    const localAlias = join(sessionsRoot(), slug, parentFilename);
    symlinkSync(localTarget, localAlias, "file");
    const parent = seedRemoteSession(fixture, {
      filename: parentFilename,
      id: "remote-parent-id",
      messages: ["remote aliased parent title"],
    });
    const child = seedRemoteSession(fixture, {
      filename: "b_foreign_child.jsonl",
      id: "foreign-child-id",
      messages: ["foreign child title"],
      parentSessionPath: `/other/agent/sessions/${slug}/${parentFilename}`,
      companions: { "b_foreign_child/notes.txt": "retain child companion\n" },
    });
    const targetBytes = readFileSync(localTarget);
    const childBody = remoteLocal(fixture, child.layout.jsonlPath);
    const childSummary = remoteLocal(fixture, child.layout.summaryPath);
    const childCompanion = remoteLocal(
      fixture,
      remotePathFor(child.layout, "b_foreign_child/notes.txt"),
    );
    const mixedRows = await new SessionCatalog().load("current", CWD, {
      sources: ["live", "archive"],
      archiveFilter: "all",
      remoteClient: createRcloneClient(),
    });
    const childRow = mixedRows.find(
      (row) => row.info.path === child.layout.jsonlPath,
    )!;
    assert.equal(childRow.relation, undefined);
    assert.equal(childRow.resolvedParentPath, null);

    let confirmation = "";
    let stage = 0;
    const run = await runTui("archived", ({ picker, frame, notices }) => {
      if (
        stage === 0 &&
        !frame.includes("Loading") &&
        frame.includes("remote aliased parent title")
      ) {
        stage = 1;
        picker.handleInput("\u0004");
      } else if (stage === 1 && frame.includes("Delete 1 session?")) {
        confirmation = frame;
        stage = 2;
        picker.handleInput("\r");
      } else if (
        stage === 2 &&
        notices.includes("Deleted 1 session")
      ) {
        stage = 3;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(stage, 3, JSON.stringify(run.notices));
    assert.match(confirmation, /Delete 1 session\?/);
    assert.match(confirmation, /service may not provide a recycle bin/i);
    assert.equal(existsSync(parent.bodyPath), false);
    assert.equal(existsSync(parent.summaryPath), false);
    assert.equal(existsSync(childBody), true);
    assert.equal(existsSync(childSummary), true);
    assert.equal(existsSync(childCompanion), true);
    assert.deepEqual(readFileSync(localTarget), targetBytes);
    assert.equal(existsSync(localAlias), true);
  }));

test("Ctrl+D on a symlinked live directory leaves an ambiguous remote child and its companion untouched", () =>
  withFixture(async (fixture) => {
    const physicalSlug = "physical-alias";
    const logicalDir = join(sessionsRoot(), slug);
    mkdirSync(join(sessionsRoot(), physicalSlug), { recursive: true });
    symlinkSync(join(sessionsRoot(), physicalSlug), logicalDir, "dir");
    const parentFilename = "a_alias_parent.jsonl";
    const parent = seedLive(parentFilename, "alias-parent-id", ["alias parent title"]);
    const child = seedLive(
      "b_ambiguous_child.jsonl",
      "ambiguous-child-id",
      ["ambiguous child title"],
      { parent: `/other/agent/sessions/${physicalSlug}/${parentFilename}` },
    );
    const companion = join(dirname(child), "b_ambiguous_child", "notes.txt");
    mkdirSync(dirname(companion), { recursive: true });
    writeFileSync(companion, "keep companion\n");
    const parentRemote = seedRemoteSession(fixture, {
      slug: physicalSlug,
      filename: parentFilename,
      id: "different-remote-parent-id",
      messages: ["different remote parent"],
    });
    const childBytes = readFileSync(child);
    let confirmation = "";
    let stage = 0;
    const run = await runTui("active", ({ picker, frame, notices }) => {
      if (stage === 0 && !frame.includes("Loading") && frame.includes("alias parent title")) {
        stage = 1;
        picker.handleInput("\u0004");
      } else if (stage === 1 && frame.includes("Delete 1 session?")) {
        confirmation = frame;
        stage = 2;
        picker.handleInput("\r");
      } else if (stage === 2 && notices.includes("Deleted 1 session")) {
        stage = 3;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(stage, 3, JSON.stringify(run.notices));
    assert.match(confirmation, /Delete 1 session\?/);
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(child), true);
    assert.deepEqual(readFileSync(child), childBytes);
    assert.equal(existsSync(companion), true);
    assert.equal(existsSync(parentRemote.bodyPath), true);
    assert.equal(existsSync(parentRemote.summaryPath), true);
  }));

test("Ctrl+A preserves a true partial remote restore failure notification", (t) =>
  withFixture(async (fixture) => {
    const drain = t.mock.method(MutationScope.prototype, "endMutation");
    const parent = seedRemoteSession(fixture, {
      filename: "a_toggle_partial_parent.jsonl",
      id: "toggle-partial-parent",
      messages: ["toggle partial parent"],
    });
    const child = seedRemoteSession(fixture, {
      filename: "b_toggle_partial_child.jsonl",
      id: "toggle-partial-child",
      messages: ["toggle partial child"],
      parentSessionPath: parent.layout.jsonlPath,
    });
    process.env.FAKE_RCLONE_HOOK_COMMAND = "copyto";
    process.env.FAKE_RCLONE_HOOK_MATCH = parent.layout.filename;
    process.env.FAKE_RCLONE_HOOK_ACTION = "append";
    process.env.FAKE_RCLONE_HOOK_TARGET = child.bodyPath;
    process.env.FAKE_RCLONE_HOOK_CONTENT = "\n# changed during restore\n";
    let stage = 0;
    let run: { notices: string[]; switched: string[] };
    try {
      run = await runTui("archived", ({ picker, frame, notices }) => {
        if (stage === 0 && !frame.includes("Loading") && frame.includes("toggle partial parent")) {
          stage = 1;
          picker.handleInput("\u0001");
        } else if (stage === 1 && frame.includes("Unarchive 2 sessions?")) {
          stage = 2;
          picker.handleInput("\r");
        } else if (stage === 2 && !frame.includes("Loading") && !frame.includes("toggle partial parent") && notices.some((message) => message.startsWith("Failed to restore session after partial changes:"))) {
          stage = 3;
          picker.handleInput("\u001b");
        }
      });
    } finally {
      delete process.env.FAKE_RCLONE_HOOK_COMMAND;
      delete process.env.FAKE_RCLONE_HOOK_MATCH;
      delete process.env.FAKE_RCLONE_HOOK_ACTION;
      delete process.env.FAKE_RCLONE_HOOK_TARGET;
      delete process.env.FAKE_RCLONE_HOOK_CONTENT;
    }
    assert.equal(stage, 3, JSON.stringify(run.notices));
    const mutation = drain.mock.calls.at(-1)?.result;
    assert.ok(mutation?.performed && mutation.partial);
    assert.ok(mutation.touched.includes(parent.layout.localJsonlPath));
    assert.equal(readInvocations(fixture).filter(c => c.command === "lsjson" && c.args.includes(parent.layout.directory) && !c.argv.includes("--recursive")).length, 2);
    const failures = run.notices.filter((message) => message.startsWith("Failed to restore session after partial changes:"));
    assert.equal(failures.length, 1, JSON.stringify(run.notices));
    assert.match(failures[0]!, /completed 1 session/);
    assert.ok(failures[0]!.includes(parent.layout.localJsonlPath));
    assert.ok(failures[0]!.includes(child.layout.jsonlPath));
    assert.equal(run.notices.some((message) => message.startsWith("Restored ")), false);
    assert.equal(existsSync(parent.layout.localJsonlPath), true);
    assert.equal(existsSync(parent.bodyPath), false);
    assert.equal(existsSync(child.layout.localJsonlPath), false);
    assert.equal(existsSync(child.bodyPath), true);
  }));

test("remote delete mouse input cannot retarget a pending plan or confirmation", () =>
  withFixture(async (fixture) => {
    const parent = seedRemoteSession(fixture, {
      filename: "a_mouse_target.jsonl",
      id: "mouse-target",
      messages: ["mouse target title"],
    });
    const other = seedRemoteSession(fixture, {
      filename: "z_mouse_other.jsonl",
      id: "mouse-other",
      messages: ["mouse other title"],
    });
    let stage = 0;
    let confirmation = "";
    let otherY = -1;
    const run = await runTui("archived", ({ picker, frame, notices }) => {
      if (stage === 0 && !frame.includes("Loading") && frame.includes("mouse target title")) {
        stage = 1;
        process.env.FAKE_RCLONE_SLEEP_COMMAND = "lsjson";
        process.env.FAKE_RCLONE_SLEEP_MATCH = "nas:pi-sessions";
        process.env.FAKE_RCLONE_SLEEP_MS = "250";
        picker.handleInput("\u0004");
      } else if (stage === 1 && frame.includes("Checking session plan")) {
        stage = 2;
        otherY = frame.split("\n").findIndex((line) => line.includes("mouse other title"));
        assert.ok(otherY >= 0);
        const mouse = { type: "click", button: "left", x: 1, y: otherY, screenX: 1, screenY: otherY, width: 120, height: 40, shift: false, alt: false, ctrl: false } as TuiMouseEvent;
        picker.handleMouse(mouse);
        picker.handleMouse({ ...mouse, type: "wheel", wheelDelta: 1 });
        picker.handleInput("\r");
      } else if (stage === 2 && frame.includes("Delete 1 session?")) {
        stage = 3;
        confirmation = frame;
        const mouse = { type: "click", button: "left", x: 1, y: otherY, screenX: 1, screenY: otherY, width: 120, height: 40, shift: false, alt: false, ctrl: false } as TuiMouseEvent;
        picker.handleMouse(mouse);
        picker.handleMouse({ ...mouse, type: "wheel", wheelDelta: -1 });
        picker.handleInput("\r");
      } else if (stage === 3 && notices.some((message) => message.includes("Deleted 1 session"))) {
        stage = 4;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(stage, 4);
    assert.match(confirmation, /Delete 1 session\\?/);
    assert.equal(existsSync(parent.bodyPath), false);
    assert.equal(existsSync(other.bodyPath), true);
    assert.deepEqual(deletefilePaths(fixture), [parent.layout.jsonlPath, parent.layout.summaryPath].sort());
    assert.equal(deletefilePaths(fixture).includes(other.layout.jsonlPath), false);
    assert.deepEqual(run.switched, []);
  }));

test("cancelling a pending remote plan never executes a late result", () =>
  withFixture(async (fixture) => {
    const remote = seedRemoteSession(fixture, {
      filename: "a_cancel.jsonl",
      id: "cancel-id",
      messages: ["cancel title"],
    });
    let prompted = false;
    let pendingStage = 0;
    await runTui("archived", ({ picker, frame }) => {
      if (frame.includes("Delete ")) prompted = true;
      if (pendingStage === 0 && !frame.includes("Loading") && frame.includes("cancel title")) {
        pendingStage = 1;
        process.env.FAKE_RCLONE_SLEEP_COMMAND = "lsjson";
        process.env.FAKE_RCLONE_SLEEP_MATCH = "nas:pi-sessions";
        process.env.FAKE_RCLONE_SLEEP_MS = "400";
        picker.handleInput("\u0004");
        picker.handleInput("\r");
      } else if (pendingStage === 1 && frame.includes("Checking session plan")) {
        pendingStage = 2;
        picker.handleInput("\u001b");
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 700));
    delete process.env.FAKE_RCLONE_SLEEP_COMMAND;
    delete process.env.FAKE_RCLONE_SLEEP_MATCH;
    delete process.env.FAKE_RCLONE_SLEEP_MS;
    assert.equal(prompted, false);
    assert.equal(existsSync(remote.bodyPath), true);
    assert.equal(existsSync(remote.summaryPath), true);
    assert.deepEqual(deletefilePaths(fixture), []);

    let confirmation = "";
    let normalStage = 0;
    const normal = await runTui("archived", ({ picker, frame }) => {
      if (normalStage === 0 && !frame.includes("Loading") && frame.includes("cancel title")) {
        normalStage = 1;
        picker.handleInput("\u0004");
      } else if (normalStage === 1 && frame.includes("Delete 1 session?")) {
        normalStage = 2;
        confirmation = frame;
        picker.handleInput("\u001b");
      } else if (normalStage === 2 && !frame.includes("Delete 1 session?")) {
        normalStage = 3;
        picker.handleInput("\u001b");
      }
    });
    assert.match(confirmation, /Delete 1 session\?/);
    assert.deepEqual(normal.notices, []);
    assert.deepEqual(deletefilePaths(fixture), []);
    assert.equal(existsSync(remote.bodyPath), true);
    assert.equal(existsSync(remote.summaryPath), true);
  }));

test("partial remote delete counts completed sessions and separates unconfirmed and unattempted paths", () =>
  withFixture(async (fixture) => {
    const parentFilename = "a_partial-parent.jsonl";
    const parent = seedRemoteSession(fixture, {
      filename: parentFilename,
      id: "partial-parent-id",
      messages: ["partial parent"],
    });
    const child = seedRemoteSession(fixture, {
      filename: "b_partial-child.jsonl",
      id: "partial-child-id",
      messages: ["partial child"],
      parentSessionPath: join(sessionsRoot(), slug, parentFilename),
    });
    const rows = await new SessionCatalog().load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: createRcloneClient(),
    });
    const record = rows.find((row) => fileSnapshot(row?.observation)?.layout.jsonlPath === parent.layout.jsonlPath);
    assert.ok(record);
    process.env.FAKE_RCLONE_FAIL_COMMAND = "deletefile";
    process.env.FAKE_RCLONE_FAIL_MATCH = child.layout.jsonlPath;
    process.env.FAKE_RCLONE_FAIL_STDERR = "simulated delete failure";
    const notices: string[] = [];
    let mutation: import("../../src/fork/mutation-log.ts").MutationResult | undefined;
    const result = await deleteRemoteSession(
      { ui: { notify: (message) => notices.push(message) } },
      record,
      (value) => {
        mutation = value;
      },
    );
    assert.equal(result.sessions, 1);
    assert.equal(result.deleted.length, 2);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.unconfirmed, [child.layout.jsonlPath]);
    assert.deepEqual(result.notAttempted, [child.layout.summaryPath]);
    assert.ok(
      notices.some(
        (message) =>
          message.includes("Fully deleted 1 of 2 sessions") &&
          message.includes("outcome is unconfirmed") &&
          message.includes("later paths were not attempted"),
      ),
      JSON.stringify(notices),
    );
    assert.equal(mutation?.mutationUncertain, true);
    assert.ok(mutation?.writeIntents.includes(child.layout.jsonlPath));
    assert.deepEqual(deletefilePaths(fixture), [
      parent.layout.jsonlPath,
      parent.layout.summaryPath,
      child.layout.jsonlPath,
    ]);
    assert.equal(existsSync(parent.bodyPath), false);
    assert.equal(existsSync(parent.summaryPath), false);
    assert.equal(existsSync(child.bodyPath), true);
    assert.equal(existsSync(child.summaryPath), true);
  }));

test("remote delete rechecks the selected target at plan and execution time and refreshes on failure", () =>
  withFixture(async (fixture) => {
    const planStale = seedRemoteSession(fixture, {
      filename: "a_plan_stale.jsonl",
      id: "plan-stale-id",
      messages: ["plan stale title"],
    });
    let prompted = false;
    let planStage = 0;
    const planRun = await runTui("archived", ({ picker, frame, notices }) => {
      if (frame.includes("Delete ")) prompted = true;
      if (planStage === 0 && !frame.includes("Loading") && frame.includes("plan stale title")) {
        planStage = 1;
        rmSync(planStale.bodyPath);
        picker.handleInput("\u0004");
      } else if (planStage === 1 && notices.some((message) => message.startsWith("Failed to check session operation:"))) {
        planStage = 2;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(prompted, false);
    assert.ok(
      planRun.notices.some((message) =>
        message.includes("Failed to check session operation: Remote session target is missing"),
      ),
      JSON.stringify(planRun.notices),
    );
    assert.deepEqual(deletefilePaths(fixture), []);
    assert.equal(existsSync(planStale.summaryPath), true);

    const execStale = seedRemoteSession(fixture, {
      filename: "b_exec_stale.jsonl",
      id: "exec-stale-id",
      messages: ["exec stale title"],
      companions: { "b_exec_stale/note.txt": "keep note\n" },
    });
    let confirmation = "";
    let reloadSeen = false;
    let execStage = 0;
    const execRun = await runTui("archived", ({ picker, frame, notices }) => {
      if (execStage === 0 && !frame.includes("Loading") && frame.includes("exec stale title")) {
        execStage = 1;
        picker.handleInput("\u0004");
      } else if (execStage === 1 && frame.includes("Delete 1 session?")) {
        execStage = 2;
        confirmation = frame;
        rmSync(execStale.bodyPath);
        picker.handleInput("\r");
      } else if (execStage === 2 && notices.some((message) => message.startsWith("Failed to delete remote session:"))) {
        if (!frame.includes("Loading") && !frame.includes("exec stale title")) {
          reloadSeen = true;
          execStage = 3;
          picker.handleInput("\u001b");
        }
      } else if (execStage === 2) {
        if (!frame.includes("Loading") && !frame.includes("exec stale title")) {
          reloadSeen = true;
          execStage = 3;
          picker.handleInput("\u001b");
        }
      }
    });
    assert.match(confirmation, /Delete 1 session\?/);
    assert.ok(
      execRun.notices.some(
        (message) =>
          message.startsWith("Failed to delete remote session:") &&
          message.includes("Remote session target is missing"),
      ),
      JSON.stringify(execRun.notices),
    );
    assert.equal(reloadSeen, true);
    assert.deepEqual(deletefilePaths(fixture), []);
    assert.equal(existsSync(execStale.summaryPath), true);
    assert.equal(
      existsSync(execStale.companionPaths["b_exec_stale/note.txt"]!),
      true,
    );
  }));

test("remote Full refreshes after a stale delete plan and drops old matches", () =>
  withFixture(async (fixture) => {
    const seeded = seedRemoteSession(fixture, {
      filename: "a_full-refresh.jsonl",
      id: "full-refresh-id",
      messages: ["refresh title", "oldneedle"],
    });
    clearLog(fixture);
    let stage = 0;
    let lastFrame = "";
    const stageTrace: string[] = [];
    const run = await runTui("archived", ({ picker, frame, notices }) => {
      lastFrame = frame;
      if (
        stage === 0 &&
        !frame.includes("Loading") &&
        frame.includes("refresh title")
      ) {
        stage = 1;
        stageTrace.push("query-and-enable-full");
        picker.handleInput("oldneedle");
        picker.handleInput("\u000f");
      } else if (
        stage === 1 &&
        frame.includes("Text: Full") &&
        frame.includes("refresh title")
      ) {
        stage = 2;
        stageTrace.push("full-body-ready");
        picker.handleInput("\u0004");
      } else if (stage === 2 && frame.includes("Delete 1 session?")) {
        stage = 3;
        stageTrace.push("replacement-written-during-confirmation");
        const replacement = `${seeded.bodyPath}.replacement`;
        const body = sessionText("full-refresh-id", ["refresh title", "newneedle"]);
        assert.equal(Buffer.byteLength(body), Buffer.byteLength(seeded.body));
        writeFileSync(replacement, body);
        renameSync(replacement, seeded.bodyPath);
        picker.handleInput("\r");
      } else if (
        stage === 3 &&
        notices.some((message) =>
          message.startsWith("Failed to delete remote session:"),
        )
      ) {
        const bodyReads = readInvocations(fixture).filter(
          (entry) =>
            entry.command === "cat" &&
            entry.args.at(-1) === seeded.layout.jsonlPath,
        ).length;
        if (
          bodyReads >= 2 &&
          !frame.includes("Loading") &&
          !frame.includes("refresh title")
        ) {
          stage = 4;
          assert.match(frame, /Text: Full/);
          assert.match(frame, /No sessions match the current filter/);
          stageTrace.push("refreshed-row-no-longer-matches-old-query");
          for (let index = 0; index < "oldneedle".length; index++)
            picker.handleInput("\u007f");
          picker.handleInput("newneedle");
          picker.handleInput("\u000f");
        }
      } else if (
        stage === 4 &&
        !frame.includes("Loading") &&
        frame.includes("Text: Full") &&
        frame.includes("refresh title")
      ) {
        stage = 5;
        stageTrace.push("new-body-match-visible");
        picker.handleInput("\u001b");
      }
    });
    assert.equal(stage, 5, JSON.stringify({ stageTrace, lastFrame, notices: run.notices, invocations: readInvocations(fixture) }));
    assert.ok(
      run.notices.some((message) =>
        message.startsWith("Failed to delete remote session:"),
      ),
    );
    assert.equal(existsSync(seeded.bodyPath), true);
    assert.deepEqual(deletefilePaths(fixture), []);
    assert.ok(
      readInvocations(fixture).filter(
        (entry) =>
          entry.command === "cat" &&
          entry.args.at(-1) === seeded.layout.jsonlPath,
      ).length >= 2,
    );
  }));

test("active deletion recomputes foreign-parent ambiguity before deleting a live subtree", () =>
  withFixture(async (fixture) => {
    const localParent = seedLive("a_collision.jsonl", "collision-id", ["local collision"]);
    const foreignParent = join(
      fixture.dir,
      "foreign-agent",
      "sessions",
      slug,
      "a_collision.jsonl",
    );
    const child = seedLive("b_foreign_child.jsonl", "foreign-child", ["foreign child"], {
      parent: foreignParent,
    });
    const remote = seedRemoteSession(fixture, {
      filename: "a_collision.jsonl",
      id: "collision-id",
      messages: ["remote collision"],
    });
    const writeRemoteId = (id: string): void =>
      writeFileSync(
        remote.summaryPath,
        serializeRemoteSummary({ ...remote.summary, id }),
      );
    writeRemoteId("different-remote-id");
    const all = await new SessionCatalog().load("current", CWD, {
      sources: ["live", "archive"],
      archiveFilter: "all",
      remoteClient: createRcloneClient(),
    });
    const allChild = all.find((row) => row.rawId === "foreign-child")!;
    assert.equal(allChild.relation, "subagent");
    assert.equal(allChild.resolvedParentPath, null);

    writeRemoteId("collision-id");
    let prompt = "";
    let stage = 0;
    const run = await runTui("active", ({ picker, frame, notices }) => {
      if (stage === 0 && !frame.includes("Loading") && frame.includes("local collision")) {
        stage = 1;
        picker.handleInput("\u0004");
      } else if (stage === 1 && frame.includes("Delete 2 sessions?")) {
        prompt = frame;
        stage = 2;
        writeRemoteId("different-remote-id");
        picker.handleInput("\r");
      } else if (stage === 2 && notices.includes("Deleted 1 session")) {
        stage = 3;
        picker.handleInput("\u001b");
      }
    });
    assert.match(prompt, /Delete 2 sessions\?/);
    assert.ok(run.notices.includes("Deleted 1 session"));
    assert.equal(existsSync(localParent), false);
    assert.equal(existsSync(child), true);
    assert.equal(existsSync(remote.bodyPath), true);
    assert.equal(existsSync(remote.summaryPath), true);
  }));

test("physical parent slugs stay eligible when the managed sessions root and slug are symlinks", () =>
  withFixture(async (fixture) => {
    const physicalRoot = join(fixture.dir, "data", "live");
    mkdirSync(physicalRoot, { recursive: true });
    rmSync(join(fixture.agentDir, "sessions"), { recursive: true, force: true });
    symlinkSync(physicalRoot, join(fixture.agentDir, "sessions"), "dir");
    const physicalSlug = "B";
    mkdirSync(join(physicalRoot, physicalSlug), { recursive: true });
    symlinkSync(join(physicalRoot, physicalSlug), join(physicalRoot, slug), "dir");
    const parentFilename = "a_root_alias_parent.jsonl";
    const parent = seedLive(parentFilename, "root-alias-parent", ["root alias parent"]);
    const child = seedLive(
      "b_root_alias_child.jsonl",
      "root-alias-child",
      ["root alias child"],
      { parent: `/other/agent/sessions/${physicalSlug}/${parentFilename}` },
    );
    const companion = join(dirname(child), "b_root_alias_child", "notes.txt");
    mkdirSync(dirname(companion), { recursive: true });
    writeFileSync(companion, "keep child companion\n");
    const remote = seedRemoteSession(fixture, {
      slug: physicalSlug,
      filename: parentFilename,
      id: "different-remote-parent",
      messages: ["different remote parent"],
    });
    const childBytes = readFileSync(child);
    let confirmation = "";
    let stage = 0;
    const run = await runTui("active", ({ picker, frame, notices }) => {
      if (stage === 0 && !frame.includes("Loading") && frame.includes("root alias parent")) {
        stage = 1;
        picker.handleInput("\u0004");
      } else if (stage === 1 && frame.includes("Delete 1 session?")) {
        confirmation = frame;
        stage = 2;
        picker.handleInput("\r");
      } else if (stage === 2 && notices.includes("Deleted 1 session")) {
        stage = 3;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(stage, 3, JSON.stringify(run.notices));
    assert.match(confirmation, /Delete 1 session\?/);
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(child), true);
    assert.deepEqual(readFileSync(child), childBytes);
    assert.equal(existsSync(companion), true);
    assert.equal(existsSync(remote.bodyPath), true);
    assert.equal(existsSync(remote.summaryPath), true);
  }));

test("active delete in remote mode preserves remote twins and keeps existing filter dedup", () =>
  withFixture(async (fixture) => {
    const live = seedLive("a_same.jsonl", "same-id", ["live same title"]);
    const liveCompanion = join(sessionsRoot(), slug, "a_same", "notes.txt");
    mkdirSync(dirname(liveCompanion), { recursive: true });
    writeFileSync(liveCompanion, "live note\n");
    const remote = seedRemoteSession(fixture, {
      filename: "a_same.jsonl",
      id: "same-id",
      messages: ["remote same title"],
      companions: { "a_same/remote.txt": "remote note\n" },
    });
    const remoteBody = readFileSync(remote.bodyPath);
    const remoteSummary = readFileSync(remote.summaryPath);
    const remoteCompanion = readFileSync(
      remote.companionPaths["a_same/remote.txt"]!,
    );

    const active = await new SessionCatalog().load("current", CWD, {
      sources: ["live"],
      archiveFilter: "active",
    });
    assert.deepEqual(active.map((row) => row.rawId), ["same-id"]);
    assert.equal(active[0]?.archived, false);
    const archived = await new SessionCatalog().load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
    });
    assert.deepEqual(archived, []);
    const all = await new SessionCatalog().load("current", CWD, {
      sources: ["live", "archive"],
      archiveFilter: "all",
    });
    assert.deepEqual(all.map((row) => row.rawId), ["same-id"]);
    assert.equal(all[0]?.archived, false);
    assert.equal(all[0]?.info.path, live);

    clearLog(fixture);
    let stage = 0;
    const run = await runTui("active", ({ picker, frame, notices }) => {
      if (stage === 0 && !frame.includes("Loading") && frame.includes("live same title")) {
        stage = 1;
        picker.handleInput("\u0004");
      } else if (stage === 1 && frame.includes("Delete 1 session?")) {
        stage = 2;
        picker.handleInput("\r");
      } else if (stage === 2 && notices.includes("Deleted 1 session")) {
        stage = 3;
        picker.handleInput("\u001b");
      }
    });
    assert.ok(run.notices.includes("Deleted 1 session"));
    assert.equal(existsSync(live), false);
    assert.equal(existsSync(liveCompanion), false);
    assert.equal(existsSync(remote.bodyPath), true);
    assert.equal(existsSync(remote.summaryPath), true);
    assert.deepEqual(readFileSync(remote.bodyPath), remoteBody);
    assert.deepEqual(readFileSync(remote.summaryPath), remoteSummary);
    assert.deepEqual(
      readFileSync(remote.companionPaths["a_same/remote.txt"]!),
      remoteCompanion,
    );
    assert.equal(
      readInvocations(fixture).some(
        (entry) =>
          entry.command === "deletefile" || entry.command === "copyto",
      ),
      false,
    );
  }));

test("Ctrl+A restores the actual remote same-slug subtree, skips existing and protected branches, and includes a child added during confirmation", () =>
  withFixture(async (fixture) => {
    const parent = seedRemoteSession(fixture, {
      filename: "a_parent.jsonl",
      id: "parent-id",
      messages: ["parent restore title"],
      companions: { "a_parent/parent.txt": "parent companion\n" },
    });
    const externalParent = join(
      fixture.dir,
      "other-agent",
      "sessions",
      slug,
      "a_parent.jsonl",
    );
    const child = seedRemoteSession(fixture, {
      filename: "b_child.jsonl",
      id: "child-id",
      messages: ["child restore title"],
      parentSessionPath: externalParent,
      companions: { "b_child/child.txt": "child companion\n" },
    });
    const protectedRemote = seedRemoteSession(fixture, {
      filename: "c_protected.jsonl",
      id: "protected-remote-id",
      messages: ["protected remote title"],
      parentSessionPath: parent.layout.jsonlPath,
      companions: {
        "c_protected/protected.txt": "protected companion\n",
      },
    });
    const grandchild = seedRemoteSession(fixture, {
      filename: "d_grandchild.jsonl",
      id: "grandchild-id",
      messages: ["grandchild title"],
      parentSessionPath: protectedRemote.layout.jsonlPath,
      companions: { "d_grandchild/grand.txt": "grandchild companion\n" },
    });
    const existingRemote = seedRemoteSession(fixture, {
      filename: "e_existing.jsonl",
      id: "existing-remote-id",
      messages: ["existing child title"],
      parentSessionPath: parent.layout.jsonlPath,
      companions: { "e_existing/existing.txt": "existing companion\n" },
    });
    const unrelated = seedRemoteSession(fixture, {
      filename: "z_unrelated.jsonl",
      id: "unrelated-id",
      messages: ["unrelated remote title"],
    });

    const protectedLocal = seedLive(
      "c_protected.jsonl",
      "live-current-id",
      ["live protected title"],
    );
    const protectedBefore = readFileSync(protectedLocal);
    const existingLocal = seedLive(
      "e_existing.jsonl",
      "existing-local-id",
      ["existing local title"],
    );
    const existingBefore = readFileSync(existingLocal);

    let prompt = "";
    let added: SeededRemote | undefined;
    let sawPending = false;
    let stage = 0;
    const run = await runTui(
      "archived",
      ({ picker, frame, notices, refreshWatchdog }) => {
        if (frame.includes("Checking session plan")) sawPending = true;
        if (stage === 0 && !frame.includes("Loading") && frame.includes("parent restore title")) {
          stage = 1;
          picker.handleInput("\u0001");
        } else if (stage === 1 && frame.includes("Unarchive 2 sessions?")) {
          stage = 2;
          prompt = frame;
          added = seedRemoteSession(fixture, {
            filename: "f_added.jsonl",
            id: "added-id",
            messages: ["added child title"],
            parentSessionPath: parent.layout.jsonlPath,
            companions: { "f_added/added.txt": "added companion\n" },
          });
          picker.handleInput("\r");
          refreshWatchdog();
        } else if (stage === 2 && notices.some((message) => message.startsWith("Restored "))) {
          stage = 3;
          picker.handleInput("\u001b");
        }
      },
      { currentFile: protectedLocal, currentId: "live-current-id" },
    );
    assert.equal(sawPending, true);
    assert.match(prompt, /Unarchive 2 sessions\?/);
    assert.ok(
      run.notices.includes("Restored 3 sessions"),
      JSON.stringify(run.notices),
    );
    assert.deepEqual(run.switched, []);

    assert.ok(added);
    const addedLayout = added.layout;
    const local = (filename: string): string =>
      join(sessionsRoot(), slug, filename);
    assert.equal(readFileSync(local("a_parent.jsonl"), "utf8"), parent.body);
    assert.equal(
      readFileSync(join(local("a_parent"), "parent.txt"), "utf8"),
      "parent companion\n",
    );
    assert.equal(readFileSync(local("b_child.jsonl"), "utf8"), child.body);
    assert.equal(
      readFileSync(join(local("b_child"), "child.txt"), "utf8"),
      "child companion\n",
    );
    assert.equal(
      readFileSync(local("f_added.jsonl"), "utf8"),
      added.body,
    );
    assert.equal(
      readFileSync(join(local("f_added"), "added.txt"), "utf8"),
      "added companion\n",
    );
    assert.equal(existsSync(local("d_grandchild.jsonl")), false);
    assert.deepEqual(readFileSync(protectedLocal), protectedBefore);
    assert.deepEqual(readFileSync(existingLocal), existingBefore);

    for (const path of [
      parent.bodyPath,
      parent.summaryPath,
      parent.companionPaths["a_parent/parent.txt"]!,
      child.bodyPath,
      child.summaryPath,
      child.companionPaths["b_child/child.txt"]!,
      remoteLocal(fixture, addedLayout.jsonlPath),
      remoteLocal(fixture, addedLayout.summaryPath),
      remoteLocal(fixture, remotePathFor(addedLayout, "f_added/added.txt")),
    ])
      assert.equal(existsSync(path), false, path);
    for (const path of [
      protectedRemote.bodyPath,
      protectedRemote.summaryPath,
      protectedRemote.companionPaths["c_protected/protected.txt"]!,
      grandchild.bodyPath,
      grandchild.summaryPath,
      grandchild.companionPaths["d_grandchild/grand.txt"]!,
      existingRemote.bodyPath,
      existingRemote.summaryPath,
      existingRemote.companionPaths["e_existing/existing.txt"]!,
      unrelated.bodyPath,
      unrelated.summaryPath,
    ])
      assert.equal(existsSync(path), true, path);

    const expectedDeletes = [
      remotePathFor(parent.layout, "a_parent/parent.txt"),
      parent.layout.jsonlPath,
      parent.layout.summaryPath,
      remotePathFor(child.layout, "b_child/child.txt"),
      child.layout.jsonlPath,
      child.layout.summaryPath,
      remotePathFor(addedLayout, "f_added/added.txt"),
      addedLayout.jsonlPath,
      addedLayout.summaryPath,
    ].sort();
    assert.deepEqual(deletefilePaths(fixture), expectedDeletes);
  }));

test("remote restore refuses an occupied root without prompting or touching either copy", () =>
  withFixture(async (fixture) => {
    const remote = seedRemoteSession(fixture, {
      filename: "a_occupied.jsonl",
      id: "occupied-id",
      messages: ["occupied title"],
      companions: { "a_occupied/note.txt": "remote note\n" },
    });
    const local = seedLive(
      "a_occupied.jsonl",
      "local-occupied-id",
      ["local occupied title"],
    );
    const localBefore = readFileSync(local);
    let prompted = false;
    let stage = 0;
    const run = await runTui("archived", ({ picker, frame, notices }) => {
      if (frame.includes("Unarchive ")) prompted = true;
      if (stage === 0 && !frame.includes("Loading") && frame.includes("occupied title")) {
        stage = 1;
        picker.handleInput("\u0001");
      } else if (stage === 1 && notices.some((message) => message.includes("A live copy already exists"))) {
        stage = 2;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(prompted, false);
    assert.ok(
      run.notices.some((message) => message.includes("A live copy already exists")),
      JSON.stringify(run.notices),
    );
    assert.deepEqual(readFileSync(local), localBefore);
    assert.equal(existsSync(remote.bodyPath), true);
    assert.equal(existsSync(remote.summaryPath), true);
    assert.deepEqual(deletefilePaths(fixture), []);
    assert.equal(
      readInvocations(fixture).some((entry) => entry.command === "copyto"),
      false,
    );
  }));

test("remote picker restores a valid owned subagent companion run", () =>
  withFixture(async (fixture) => {
    const ownerId = "01a0bbbb-0000-7000-8000-000000000041";
    const filename = `a_${ownerId}.jsonl`;
    const runName = "run_valid";
    const companions: Record<string, string> = {
      [`subagent-artifacts/${runName}_meta.json`]: JSON.stringify({
        parentSessionId: ownerId,
      }),
      [`subagent-artifacts/${runName}_input.md`]: "valid picker input\n",
      [`subagent-artifacts/${runName}_output.md`]: "valid picker output\n",
    };
    const remote = seedRemoteSession(fixture, {
      filename,
      id: ownerId,
      messages: ["valid subagent picker title"],
      companions,
    });
    clearLog(fixture);
    let stage = 0;
    const pickerRun = await runTui(
      "archived",
      ({ picker, frame, notices }) => {
        if (
          stage === 0 &&
          !frame.includes("Loading") &&
          frame.includes("valid subagent picker title")
        ) {
          stage = 1;
          picker.handleInput("\u0001");
        } else if (
          stage === 1 &&
          frame.includes("Unarchive 1 session?")
        ) {
          stage = 2;
          picker.handleInput("\r");
        } else if (
          stage === 2 &&
          notices.some((message) => message.startsWith("Restored "))
        ) {
          stage = 3;
          picker.handleInput("\u001b");
        }
      },
    );
    assert.ok(
      pickerRun.notices.some((message) =>
        message.startsWith("Restored "),
      ),
      JSON.stringify(pickerRun.notices),
    );
    assert.deepEqual(pickerRun.switched, []);
    const local = (relative: string) =>
      join(sessionsRoot(), slug, ...relative.split("/"));
    assert.equal(readFileSync(local(filename), "utf8"), remote.body);
    for (const [relative, content] of Object.entries(companions))
      assert.equal(readFileSync(local(relative), "utf8"), content);

    for (const path of [
      remote.bodyPath,
      remote.summaryPath,
      ...Object.values(remote.companionPaths),
    ])
      assert.equal(existsSync(path), false, path);
    assert.equal(
      deletefilePaths(fixture).some((path) =>
        path.endsWith(`${runName}_meta.json`),
      ),
      true,
    );
    const cats = readInvocations(fixture).filter(
      (entry) => entry.command === "cat",
    );
    assert.equal(
      cats.some((entry) => entry.args.at(-1) === remote.layout.jsonlPath),
      false,
    );
  }));

test("remote picker rejects forged subagent metadata for restore and delete without mutating either side", () =>
  withFixture(async (fixture) => {
    const ownerId = "01a0bbbb-0000-7000-8000-000000000042";
    const filename = `a_${ownerId}.jsonl`;
    const runName = "forged_run";
    const remote = seedRemoteSession(fixture, {
      filename,
      id: ownerId,
      messages: ["forged subagent picker title"],
      companions: {
        [`subagent-artifacts/${runName}_meta.json`]: JSON.stringify({
          parentSessionId: "unrelated-owner-id",
        }),
        [`subagent-artifacts/${runName}_input.md`]: "forged picker input\n",
      },
    });
    const remoteSnapshot = new Map(
      [
        remote.bodyPath,
        remote.summaryPath,
        ...Object.values(remote.companionPaths),
      ].map((path) => [path, readFileSync(path)]),
    );
    clearLog(fixture);

    for (const [action, key, promptText] of [
      ["delete", "\u0004", "Delete "],
      ["restore", "\u0001", "Unarchive "],
    ] as const) {
      clearLog(fixture);
      let prompted = false;
      let stage = 0;
      const pickerRun = await runTui(
        "archived",
        ({ picker, frame, notices }) => {
          if (frame.includes(promptText)) prompted = true;
          if (
            stage === 0 &&
            !frame.includes("Loading") &&
            frame.includes("forged subagent picker title")
          ) {
            stage = 1;
            picker.handleInput(key);
          } else if (
            stage === 1 &&
            notices.some((message) =>
              message.startsWith("Failed to check session operation:"),
            )
          ) {
            stage = 2;
            picker.handleInput("\u001b");
          }
        },
      );
      assert.equal(prompted, false, action);
      assert.ok(
        pickerRun.notices.some(
          (message) =>
            message.startsWith("Failed to check session operation:") &&
            /subagent|metadata|unverified|parentSessionId/i.test(message),
        ),
        `${action}: ${JSON.stringify(pickerRun.notices)}`,
      );
      const invocations = readInvocations(fixture);
      assert.equal(
        invocations.some(
          (entry) =>
            entry.command === "copyto" || entry.command === "deletefile",
        ),
        false,
        action,
      );
      assert.equal(
        invocations.some(
          (entry) =>
            entry.command === "cat" &&
            entry.args.at(-1) === remote.layout.jsonlPath,
        ),
        false,
        action,
      );
      assert.equal(existsSync(remote.layout.localJsonlPath), false, action);
      for (const [path, bytes] of remoteSnapshot)
        assert.deepEqual(readFileSync(path), bytes, `${action}: ${path}`);
    }
  }));

test("picker frames precede remote requests and count hidden batches, cached and mixed scopes", async () => {
  await withFixture(async (f) => {
    for (let i = 0; i < 11; i++) {
      const filename = `t${i}.jsonl`,
        id = `twin-${i}`;
      seedLive(filename, id, ["live title"]);
      seedRemoteSession(f, { filename, id });
    }
    const other = { slug: cwdDirName("/else"), cwd: "/else" };
    seedRemoteSession(f, {
      ...other,
      filename: "a.jsonl",
      companions: { "a/n": "x" },
      messages: ["with note"],
    });
    seedRemoteSession(f, {
      ...other,
      filename: "b.jsonl",
      messages: ["plain title"],
    });
    seedRemoteSession(f, {
      ...other,
      filename: "c.jsonl",
      writeSummary: false,
    });
    let stage = 0;
    const frames: string[] = [];
    await runTui("archived", ({ frame, picker }) => {
      frames.push(frame);
      if (stage === 0 && frame.includes("scanning remote"))
        assert.equal(readInvocations(f).length, 0);
      if (stage === 0 && frame.includes("0/11") && !frame.includes("10/11"))
        assert.equal(readInvocations(f).length, 1);
      if (frame.includes("Loading")) return;
      if (stage++ === 0) picker.handleInput("\t");
      else picker.handleInput("\x1b");
    });
    const output = frames.join("\n");
    assert.match(
      output,
      /scanning remote[\s\S]* 0\/11[\s\S]* 10\/11[\s\S]* 11\/11/,
    );
    assert.match(output, / 0\/3[\s\S]* 3\/3/);
    assert.match(output, /companions unchecked.*with note/);
    assert.match(output, /plain title/);
    assert.doesNotMatch(output, /unchecked.*plain title/);
    assert.match(
      output,
      /c.jsonl — Missing remote summary metadata:.*?\.json\s*$/m,
    );
    assert.equal(
      readInvocations(f).filter((c) => c.command === "cat").length,
      13,
    );
    clearLog(f);
    await runTui("active", ({ frame, picker }) => {
      if (!frame.includes("Loading")) picker.handleInput("\x1b");
    });
    assert.equal(readInvocations(f).length, 0);
    let cancelled = false;
    await runTui("all", ({ frame, picker }) => {
      if (frame.includes("scanning remote")) {
        assert.match(frame, /live title/);
        cancelled = true;
        picker.handleInput("\x1b");
      }
    });
    assert.ok(cancelled);
    assert.equal(readInvocations(f).length, 0);
  });
});

const checkedSeed = (f: Fixture) =>
  seedRemoteSession(f, {
    filename: "a.jsonl",
    messages: ["sample title"],
    companions: { "a/n": "ok" },
  });

for (const key of ["\r", "\x01", "\x04", "\x0f"])
  test(`on-demand missing companion blocks key ${key.charCodeAt(0)} through cache replay`, () =>
    withFixture(async (f) => {
      const a = checkedSeed(f);
      rmSync(a.companionPaths["a/n"]!);
      let phase = 0;
      const result = await runTui(
        "archived",
        ({ picker, frame }) => {
          if (frame.includes("Loading")) return;
          assert.doesNotMatch(frame, /enter confirm/);
          if (!phase && frame.includes("sample title")) {
            phase++;
            picker.handleInput(key);
            return;
          }
          if (!frame.includes("Missing remote payload")) return;
          assert.match(frame, /a.jsonl — Missing remote payload: a\/n\s*$/m);
          assert.doesNotMatch(frame, /sample title|companions unchecked/);
          if (phase++ === 1) picker.handleInput("\t");
          else picker.handleInput("\x1b");
        },
        companionWatchdog,
      );
      assert.equal(phase, 3, JSON.stringify(result.notices));
      assertNoRemoteMutation(f);
      assert.ok(
        !readInvocations(f).some(
          (c) => c.command === "cat" && c.args.includes(a.layout.jsonlPath),
        ),
      );
    }));

for (const key of ["\x01", "\x04"])
  for (const failure of ["missing", "size", "offline"])
    test(`confirmed ${key.charCodeAt(0)} rejects ${failure} without losing snapshot`, (t) =>
      withFixture(async (f) => {
        const a = checkedSeed(f);
        let phase = 0;
        const original = RcloneClient.prototype.lsjson;
        t.mock.method(
          RcloneClient.prototype,
          "lsjson",
          async function (
            this: RcloneClient,
            ...args: Parameters<typeof original>
          ) {
            const rows = await original.apply(this, args);
            if (phase >= 2 && failure === "offline")
              for (const r of rows) if (r.Path === "a/n") delete r.Size;
            return rows;
          },
        );
        const result = await runTui(
          "archived",
          ({ picker, frame, notices }) => {
            if (frame.includes("Loading")) return;
            if (!phase && frame.includes("sample title")) {
              phase++;
              picker.handleInput(key);
            } else if (phase === 1 && frame.includes("session?")) {
              phase++;
              const path = a.companionPaths["a/n"]!;
              if (failure === "offline")
                t.mock.method(RcloneClient.prototype, "stat", async () => {
                  throw new Error("offline");
                });
              else if (failure === "size") writeFileSync(path, "wrong");
              else rmSync(path);
              picker.handleInput("\r");
            } else if (phase >= 2 && notices.length) {
              if (failure === "offline") {
                assert.match(frame, /sample title/);
                assert.doesNotMatch(frame, /Missing remote/);
                assert.match(notices.join(" "), /offline/);
              } else {
                if (
                  !frame.includes("remote payload") &&
                  !frame.includes("size mismatch")
                )
                  return;
                assert.doesNotMatch(frame, /sample title/);
              }
              if (phase++ === 2) picker.handleInput("\t");
              else picker.handleInput("\x1b");
            }
          },
          companionWatchdog,
        );
        assert.equal(phase, 4, JSON.stringify(result.notices));
        assertNoRemoteMutation(f);
      }));

test("late Full success cannot override confirmed missing companion", (t) =>
  withFixture(async (f) => {
    const a = checkedSeed(f);
    rmSync(a.companionPaths["a/n"]!);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let phase = 0;
    t.mock.method(RcloneClient.prototype, "stat", async () => {
      await gate;
      return { Size: 2 };
    });
    await runTui(
      "archived",
      ({ picker, frame }) => {
        if (frame.includes("Loading")) return;
        if (!phase && frame.includes("sample title")) {
          phase++;
          picker.handleInput("\x0f");
        } else if (phase === 1 && frame.includes("Text: Full")) {
          phase++;
          picker.handleInput("\x04");
        } else if (phase === 2 && frame.includes("Missing remote payload")) {
          phase++;
          release();
          setTimeout(() => picker.handleInput("\t"), 80);
        } else if (phase === 3 && frame.includes("Sessions (All)")) {
          assert.match(frame, /Missing remote payload/);
          phase++;
          picker.handleInput("\x1b");
        }
      },
      companionWatchdog,
    );
    release();
    assert.equal(phase, 4);
    assert.ok(
      !readInvocations(f).some(
        (c) => c.command === "cat" && c.args.includes(a.layout.jsonlPath),
      ),
    );
  }));

test("unknown size blocks interactive Enter but not the original non-interactive restore", (t) =>
  withFixture(async (f) => {
    const a = checkedSeed(f);
    const stat = RcloneClient.prototype.stat;
    t.mock.method(
      RcloneClient.prototype,
      "stat",
      async function (this: RcloneClient, ...args: Parameters<typeof stat>) {
        const entry = await stat.apply(this, args);
        if (entry && args[0].endsWith("/a/n")) delete entry.Size;
        return entry;
      },
    );
    let phase = 0;
    await runTui(
      "archived",
      ({ frame, picker, notices }) => {
        if (frame.includes("Loading")) return;
        if (!phase) {
          phase++;
          picker.handleInput("\r");
        } else if (notices.some((n) => n.includes("Cannot verify size"))) {
          phase++;
          picker.handleInput("\x1b");
        }
      },
      companionWatchdog,
    );
    assert.equal(phase, 2);
    assertNoRemoteMutation(f);
    clearLog(f);
    const run = fakePrintCtx((labels) => labels[0]);
    await runSessions({} as ExtensionAPI, run.ctx, "archived");
    // Only the original pre-download and cleanup recheck stats, no picker probe.
    const stats = readInvocations(f).filter(
      (c) =>
        c.argv.includes("--stat") &&
        c.args.includes(a.layout.directory + "/a/n"),
    );
    assert.equal(stats.length, 2);
    assert.ok(existsSync(a.layout.localJsonlPath), JSON.stringify(run.notices));
  }));

for (const key of ["\x0f", "\t"])
  test(`cancel Full companion checks on key ${key.charCodeAt(0)}`, (t) =>
    withFixture(async (f) => {
      const a = checkedSeed(f);
      let phase = 0,
        aborted = false;
      t.mock.method(
        RcloneClient.prototype,
        "stat",
        async (_path: string, opts: { signal: AbortSignal }) => {
          await new Promise<void>((resolve) =>
            opts.signal.addEventListener("abort", () => {
              aborted = true;
              resolve();
            }),
          );
          return { Size: 2 };
        },
      );
      await runTui(
        "archived",
        ({ frame, picker }) => {
          if (frame.includes("Loading")) return;
          if (!phase) {
            phase++;
            picker.handleInput("\x0f");
          } else if (phase === 1) {
            phase++;
            picker.handleInput(key);
          } else if (aborted) {
            phase++;
            picker.handleInput("\x1b");
          }
        },
        companionWatchdog,
      );
      assert.ok(aborted);
      assert.equal(phase, 3);
      assert.ok(
        !readInvocations(f).some(
          (c) => c.command === "cat" && c.args.includes(a.layout.jsonlPath),
        ),
      );
    }));

for (const key of ["\x01", "\x04"]) {
  for (const stale of ["removed", "replaced"])
    test(`old companion does not mask ${stale} target ${key.charCodeAt(0)}`, () =>
      withFixture(async (f) => {
        const a = checkedSeed(f);
        let phase = 0;
        const result = await runTui(
          "archived",
          ({ picker, frame, notices }) => {
            if (frame.includes("Loading")) return;
            if (!phase) {
              phase++;
              rmSync(a.companionPaths["a/n"]!);
              rmSync(a.bodyPath);
              if (stale === "replaced")
                seedRemoteSession(f, {
                  filename: "a.jsonl",
                  messages: ["different"],
                });
              picker.handleInput(key);
            } else if (notices.length && !frame.includes("sample title")) {
              assert.doesNotMatch(frame, /Missing remote payload/);
              phase++;
              picker.handleInput("\x1b");
            }
          },
          companionWatchdog,
        );
        assert.equal(phase, 2, JSON.stringify(result.notices));
        assertNoRemoteMutation(f);
      }));
  for (const mode of ["listed", "stat", "detached", "removed", "version"])
    test(`confirmed child ${mode} at execution ${key.charCodeAt(0)}`, (t) =>
      withFixture(async (f) => {
        const parent = seedRemoteSession(f, {
          filename: "a.jsonl",
          messages: ["parent title"],
        });
        const child = seedRemoteSession(f, {
          filename: "b.jsonl",
          parentSessionPath: parent.layout.jsonlPath,
          companions: { "b/n": "ok" },
        });
        let phase = 0;
        const stop = mode === "listed" || mode === "stat" || mode === "version";
        const original = RcloneClient.prototype.lsjson;
        t.mock.method(
          RcloneClient.prototype,
          "lsjson",
          async function (
            this: RcloneClient,
            ...args: Parameters<typeof original>
          ) {
            const rows = await original.apply(this, args);
            if (phase >= 2 && mode === "stat")
              for (const row of rows) if (row.Path === "b/n") delete row.Size;
            return rows;
          },
        );
        const result = await runTui(
          "archived",
          ({ picker, frame, notices }) => {
            if (frame.includes("Loading")) return;
            if (!phase) {
              phase++;
              if (mode === "version") {
                picker.handleInput("\x05");
                writeFileSync(child.bodyPath + ".next", child.body);
                renameSync(child.bodyPath + ".next", child.bodyPath);
              }
              picker.handleInput(key);
            } else if (phase === 1 && frame.includes("2 sessions?")) {
              phase++;
              if (mode === "listed" || mode === "version")
                rmSync(child.companionPaths["b/n"]!);
              if (mode === "stat")
                writeFileSync(child.companionPaths["b/n"]!, "changed");
              if (mode === "removed") rmSync(child.bodyPath);
              if (mode === "detached")
                seedRemoteSession(f, { filename: "b.jsonl" });
              picker.handleInput("\r");
            } else if (phase >= 2 && notices.length) {
              if (!stop) {
                phase++;
                picker.handleInput("\x1b");
                return;
              }
              if (mode === "version") {
                assert.doesNotMatch(frame, /b.jsonl —/);
                assert.match(frame, /companions unchecked/);
              } else {
                if (!frame.includes("b.jsonl —")) return;
                assert.match(frame, /payload/i);
              }
              assert.match(notices.join(" "), /b.jsonl/);
              if (phase++ === 2) picker.handleInput("\t");
              else picker.handleInput("\x1b");
            }
          },
          companionWatchdog,
        );
        assert.equal(phase, stop ? 4 : 3, JSON.stringify(result.notices));
        if (stop) assertNoRemoteMutation(f);
        assert.equal(existsSync(parent.bodyPath), stop);
        assert.equal(existsSync(child.bodyPath), mode !== "removed");
      }));
}

for (const mode of [
  "missing",
  "size",
  "metadata",
  "delete-meta",
  "offline",
  "size-offline",
  "null-size",
])
  test(`restore read-only preflight ${mode} after strict plan preserves anomaly`, (t) =>
    withFixture(async (f) => {
      const drain = t.mock.method(MutationScope.prototype, "endMutation");
      const deleting = mode === "delete-meta";
      const metadata = "subagent-artifacts/run_meta.json";
      const a = seedRemoteSession(f, {
        filename: "a.jsonl",
        id: "a",
        companions:
          mode === "metadata" || deleting
            ? { [metadata]: JSON.stringify({ parentSessionId: "a" }) }
            : { "a/a": "a", "a/b": "b", "a/c": "c" },
      });
      let phase = 0,
        reads = 0;
      const stat = RcloneClient.prototype.stat,
        cat = RcloneClient.prototype.cat;
      t.mock.method(
        RcloneClient.prototype,
        "stat",
        async function (this: RcloneClient, ...args: Parameters<typeof stat>) {
          if (
            phase >= 2 &&
            mode.endsWith("offline") &&
            args[0].endsWith("/a/c")
          )
            throw new Error("offline");
          if (phase >= 2 && mode !== "offline" && args[0].endsWith("/a/b")) {
            reads++;
            if (mode === "missing") return undefined;
            if (mode === "null-size") return { Size: null };
            return { Size: 999 };
          }
          return stat.apply(this, args);
        },
      );
      t.mock.method(
        RcloneClient.prototype,
        "cat",
        async function (this: RcloneClient, ...args: Parameters<typeof cat>) {
          if (
            phase >= 2 &&
            args[0].endsWith(metadata) &&
            ++reads === (deleting ? 1 : 2)
          )
            rmSync(a.companionPaths[metadata]!);
          return cat.apply(this, args);
        },
      );
      const result = await runTui(
        "archived",
        ({ picker, frame, notices }) => {
          if (frame.includes("Loading")) return;
          if (!phase) {
            phase++;
            picker.handleInput(deleting ? "\x04" : "\x01");
          } else if (phase === 1 && frame.includes("1 session?")) {
            phase++;
            picker.handleInput("\r");
          } else if (
            phase >= 2 &&
            notices.length &&
            frame.includes(
              mode === "offline" || mode === "null-size"
                ? "companions unchecked"
                : "a.jsonl —",
            )
          ) {
            if (phase++ === 2) picker.handleInput("\t");
            else picker.handleInput("\x1b");
          }
        },
        companionWatchdog,
      );
      assert.equal(phase, 4, JSON.stringify(result.notices));
      assertNoRemoteMutation(f);
      const mutation = drain.mock.calls.at(-1)?.result;
      assert.deepEqual(mutation?.touched, []);
      assert.deepEqual(mutation?.writeIntents, []);
      assert.equal(mutation?.mutationUncertain, false);
      assert.equal(mutation?.performed, false);
      if (mode.endsWith("offline"))
        assert.match(result.notices.join(" "), /offline/);
      if (mode === "missing")
        assert.match(result.notices.join(" "), /unconfirmed: [^;]*a\/c/);
      assert.equal(
        readInvocations(f).filter(
          (c) =>
            c.command === "lsjson" &&
            c.args.includes(a.layout.directory) &&
            !c.argv.includes("--recursive") &&
            !c.argv.includes("--stat"),
        ).length,
        1,
      );
    }));

test("restore refreshes changed body identity before classifying a missing companion", (t) =>
  withFixture(async (f) => {
    const a = checkedSeed(f);
    let phase = 0;
    const stat = RcloneClient.prototype.stat;
    t.mock.method(
      RcloneClient.prototype,
      "stat",
      async function (this: RcloneClient, ...args: Parameters<typeof stat>) {
        if (phase === 2 && args[0] === a.layout.jsonlPath) {
          phase++;
          writeFileSync(
            a.bodyPath + ".next",
            a.body.replace("sample title", "edited title"),
          );
          renameSync(a.bodyPath + ".next", a.bodyPath);
          rmSync(a.companionPaths["a/n"]!);
          writeFileSync(
            a.summaryPath,
            serializeRemoteSummary({
              ...a.summary,
              firstMessage: "edited title",
              companions: [],
            }),
          );
        }
        return stat.apply(this, args);
      },
    );
    const result = await runTui(
      "archived",
      ({ picker, frame, notices }) => {
        if (frame.includes("Loading")) return;
        if (!phase) {
          phase++;
          picker.handleInput("\x01");
        } else if (phase === 1 && frame.includes("Unarchive 1 session?")) {
          phase++;
          picker.handleInput("\r");
        } else if (
          phase === 3 &&
          notices.length &&
          frame.includes("edited title")
        ) {
          phase++;
          assert.doesNotMatch(frame, /Missing remote payload/);
          picker.handleInput("\x1b");
        }
      },
      companionWatchdog,
    );
    assert.equal(phase, 4, JSON.stringify(result.notices));
    assert.match(result.notices.join(" "), /body changed since planning/);
    assertNoRemoteMutation(f);
  }));

test("Full retries only superseded snapshots when an unrelated stale plan reloads", (t) =>
  withFixture(async (f) => {
    const b = seedRemoteSession(f, {
      filename: "a.jsonl",
      messages: ["selected title"],
    });
    const a = seedRemoteSession(f, {
      filename: "b.jsonl",
      messages: ["waiting title", "selectedneedle"],
      companions: { "b/n": "ok" },
    });
    const stat = RcloneClient.prototype.stat;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let phase = 0,
      attempts = 0;
    t.mock.method(
      RcloneClient.prototype,
      "stat",
      async function (this: RcloneClient, ...args: Parameters<typeof stat>) {
        if (args[0].endsWith("/b/n") && ++attempts === 1) await gate;
        return stat.apply(this, args);
      },
    );
    const run = await runTui(
      "archived",
      ({ picker, frame, notices }) => {
        if (frame.includes("Loading")) return;
        if (!phase) {
          phase++;
          picker.handleInput("selected");
          picker.handleInput("\x0f");
        } else if (
          phase === 1 &&
          attempts === 1 &&
          frame.includes("selected title")
        ) {
          phase++;
          rmSync(b.bodyPath);
          picker.handleInput("\x04");
        } else if (
          phase === 2 &&
          notices.length &&
          !frame.includes("selected title")
        ) {
          phase++;
          release();
          picker.handleInput("needle");
        } else if (phase === 3 && frame.includes("waiting title")) {
          phase++;
          picker.handleInput("\x1b");
        }
      },
      companionWatchdog,
    );
    release();
    assert.equal(attempts, 2, JSON.stringify(run.notices));
    assert.equal(phase, 4);
    assert.ok(
      readInvocations(f).some(
        (c) => c.command === "cat" && c.args.includes(a.layout.jsonlPath),
      ),
    );
  }));

for (const key of ["\r", "\x0f", "\x01", "\x04"])
  test(`transient failure and successful retry key ${key.charCodeAt(0)}`, (t) =>
    withFixture(async (f) => {
      const a = seedRemoteSession(f, {
        filename: "a.jsonl",
        messages: ["retry title", "deepneedle"],
        companions: { "a/n": "ok" },
      });
      const full = key === "\x0f",
        plan = key === "\x01" || key === "\x04";
      const other = full
        ? seedRemoteSession(f, {
            filename: "b.jsonl",
            messages: ["other title", "deepneedle"],
          })
        : undefined;
      const stat = RcloneClient.prototype.stat,
        list = RcloneClient.prototype.lsjson;
      let attempts = 0,
        phase = 0;
      t.mock.method(
        RcloneClient.prototype,
        "lsjson",
        async function (this: RcloneClient, ...args: Parameters<typeof list>) {
          const rows = await list.apply(this, args);
          if (plan)
            for (const row of rows) if (row.Path === "a/n") delete row.Size;
          return rows;
        },
      );
      t.mock.method(
        RcloneClient.prototype,
        "stat",
        async function (this: RcloneClient, ...args: Parameters<typeof stat>) {
          if (args[0].endsWith("/a/n") && ++attempts === 1)
            throw new Error("transient offline");
          return stat.apply(this, args);
        },
      );
      const run = await runTui(
        "archived",
        ({ frame, picker, notices }) => {
          if (frame.includes("Loading")) return;
          if (!phase) {
            phase++;
            if (full) picker.handleInput("deepneedle");
            picker.handleInput(key);
            return;
          }
          if (
            phase === 1 &&
            notices.some((n) => n.includes("transient offline")) &&
            (!full || frame.includes("other title"))
          ) {
            assert.equal(attempts, 1);
            assertNoRemoteMutation(f);
            assert.doesNotMatch(frame, /Missing remote payload/);
            const cats = readInvocations(f).filter((c) => c.command === "cat");
            assert.ok(!cats.some((c) => c.args.includes(a.layout.jsonlPath)));
            if (other)
              assert.ok(
                cats.some((c) => c.args.includes(other.layout.jsonlPath)),
              );
            phase++;
            if (full) picker.handleInput(key);
            picker.handleInput(key);
            return;
          }
          if (phase === 2 && full && frame.includes("retry title")) {
            phase++;
            picker.handleInput("\x1b");
            return;
          }
          if (phase === 2 && plan && frame.includes("1 session?")) {
            phase++;
            picker.handleInput("\r");
            return;
          }
          if (phase === 3 && notices.length > 1) picker.handleInput("\x1b");
        },
        companionWatchdog,
      );
      assert.ok(attempts >= 2, JSON.stringify(run.notices));
      assert.equal(phase, full || plan ? 3 : 2, JSON.stringify(run.notices));
      if (!full) {
        assert.ok(!existsSync(a.bodyPath), JSON.stringify(run.notices));
        assert.equal(existsSync(a.layout.localJsonlPath), key !== "\x04");
      }
    }));

test("live session opens while the mixed remote listing is still pending", (t) =>
  withFixture(async () => {
    const live = seedLive("live.jsonl", "live", ["live title"]);
    let opened = false,
      aborted = false;
    let handle: PickerHandle;
    t.mock.method(
      RcloneClient.prototype,
      "lsjson",
      async (_path: string, options: { signal: AbortSignal }) => {
        const frame = handle.render(120).join("\n");
        assert.match(frame, /scanning remote directory/);
        assert.match(frame, /live title/);
        options.signal.addEventListener("abort", () => {
          aborted = true;
        });
        handle.handleInput("\r");
        opened = aborted;
        return [];
      },
    );
    const run = await runTui(
      "all",
      ({ picker }) => {
        handle = picker;
      },
      companionWatchdog,
    );
    assert.ok(opened);
    assert.deepEqual(run.switched, [live]);
  }));

for (const late of ["pass", "fail"])
  test(`opening discards late ${late} after snapshot replacement`, (t) =>
    withFixture(async (f) => {
      const a = checkedSeed(f);
      let phase = 0;
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      t.mock.method(RcloneClient.prototype, "stat", async () => {
        if (phase === 1) {
          phase++;
          writeFileSync(
            a.bodyPath + ".next",
            a.body.replace("sample title", "edited title"),
          );
          renameSync(a.bodyPath + ".next", a.bodyPath);
          const mutation = new MutationScope();
          mutation.recordTouched(a.layout.jsonlPath);
          publishMutation(mutation.endMutation());
          await gate;
        }
        return late === "pass" ? { Size: 2 } : undefined;
      });
      const result = await runTui(
        "archived",
        ({ picker, frame }) => {
          if (frame.includes("Loading")) return;
          if (!phase) {
            phase++;
            picker.handleInput("\r");
          } else if (phase === 2 && frame.includes("sample title")) {
            phase++;
            release();
          } else if (phase === 3) {
            phase++;
            assert.match(frame, /companions unchecked/);
            assert.doesNotMatch(frame, /Missing remote payload/);
            picker.handleInput("\x1b");
          }
        },
        companionWatchdog,
      );
      release();
      assert.equal(phase, 4);
      assert.deepEqual(result.switched, []);
      assert.deepEqual(result.notices, []);
      assertNoRemoteMutation(f);
    }));

for (const key of ["\x01", "\x04"])
  for (const at of ["plan", "execution", "execution-success"])
    test(`discard superseded companion failure at ${at} ${key.charCodeAt(0)}`, (t) =>
      withFixture(async (f) => {
        const a = checkedSeed(f);
        let phase = 0;
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
        });
        const list = RcloneClient.prototype.lsjson;
        t.mock.method(
          RcloneClient.prototype,
          "lsjson",
          async function (
            this: RcloneClient,
            ...args: Parameters<typeof list>
          ) {
            const rows = await list.apply(this, args);
            if (phase === 2)
              for (const row of rows) if (row.Path === "a/n") delete row.Size;
            return rows;
          },
        );
        const stat = RcloneClient.prototype.stat;
        t.mock.method(
          RcloneClient.prototype,
          "stat",
          async function (
            this: RcloneClient,
            ...args: Parameters<typeof stat>
          ) {
            if (phase !== 2) return stat.apply(this, args);
            if (phase === 2) {
              phase++;
              writeFileSync(
                a.bodyPath + ".next",
                a.body.replace("sample title", "edited title"),
              );
              renameSync(a.bodyPath + ".next", a.bodyPath);
              const mutation = new MutationScope();
              mutation.recordTouched(a.layout.jsonlPath);
              publishMutation(mutation.endMutation());
              await gate;
            }
            return at === "execution-success" ? { Size: 2 } : undefined;
          },
        );
        const run = await runTui(
          "archived",
          ({ picker, frame }) => {
            if (frame.includes("Loading")) return;
            if (!phase) {
              phase = at === "plan" ? 2 : 1;
              picker.handleInput(key);
            } else if (phase === 1 && frame.includes("1 session?")) {
              phase++;
              picker.handleInput("\r");
            } else if (phase === 3 && frame.includes("sample title")) {
              phase++;
              release();
            } else if (phase >= 4) {
              assert.match(frame, /companions unchecked.*sample title/);
              assert.doesNotMatch(frame, /Missing remote payload/);
              if (phase++ === 4) picker.handleInput("\t");
              else picker.handleInput("\x1b");
            }
          },
          companionWatchdog,
        );
        release();
        assert.equal(phase, 6, JSON.stringify(run.notices));
        assertNoRemoteMutation(f);
      }));

for (const key of ["\x01", "\x04"])
  test(`Full anomaly wins before first write ${key.charCodeAt(0)}`, (t) =>
    withFixture(async (f) => {
      const a = checkedSeed(f);
      let phase = 0;
      const list = RcloneClient.prototype.lsjson,
        stat = RcloneClient.prototype.stat;
      let releaseFull!: () => void, releasePlan!: () => void;
      const full = new Promise<void>((r) => {
          releaseFull = r;
        }),
        plan = new Promise<void>((r) => {
          releasePlan = r;
        });
      t.mock.method(
        RcloneClient.prototype,
        "lsjson",
        async function (this: RcloneClient, ...args: Parameters<typeof list>) {
          const rows = await list.apply(this, args);
          if (phase === 3)
            for (const row of rows) if (row.Path === "a/n") delete row.Size;
          return rows;
        },
      );
      t.mock.method(
        RcloneClient.prototype,
        "stat",
        async function (this: RcloneClient, ...args: Parameters<typeof stat>) {
          if (phase === 1) {
            await full;
            return undefined;
          }
          if (phase === 3) {
            phase++;
            releaseFull();
            await plan;
            return { Size: 2 };
          }
          return stat.apply(this, args);
        },
      );
      const result = await runTui(
        "archived",
        ({ frame, picker, notices }) => {
          if (frame.includes("Loading")) return;
          if (!phase) {
            phase++;
            picker.handleInput("\x0f");
          } else if (phase === 1 && frame.includes("Text: Full")) {
            phase++;
            picker.handleInput(key);
          } else if (phase === 2 && frame.includes("1 session?")) {
            phase++;
            picker.handleInput("\r");
          } else if (phase === 4 && notices.length) {
            phase++;
            releasePlan();
          } else if (phase === 5 && notices.length >= 2) {
            assert.match(frame, /Missing remote payload/);
            phase++;
            picker.handleInput("\x1b");
          }
        },
        companionWatchdog,
      );
      releaseFull();
      releasePlan();
      assert.equal(phase, 6, JSON.stringify(result.notices));
      assertNoRemoteMutation(f);
      assert.ok(existsSync(a.bodyPath));
    }));

for (const outcome of ["pass", "missing", "offline"])
  test(`Full resumes temporarily omitted cached rows after live-only progress: ${outcome}`, (t) =>
    withFixture(async (f) => {
      const live = seedLive("live.jsonl", "live");
      const remote = seedRemoteSession(f, {
        filename: "a.jsonl",
        messages: ["remote title", "bodyneedle"],
        companions: { "a/n": "ok" },
      });
      let startReload!: () => void, releaseRetry!: () => void;
      const retry = new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      const reloading = new Promise<void>((resolve) => {
        startReload = resolve;
      });
      let attempts = 0,
        loads = 0,
        phase = 0;
      t.mock.method(RcloneClient.prototype, "stat", async () => {
        attempts++;
        if (attempts === 1) await reloading;
        if (attempts === 2) {
          await retry;
          if (outcome === "missing") return undefined;
          if (outcome === "offline") throw new Error("offline");
        }
        return { Size: 2 };
      });
      const load = SessionCatalog.prototype.load;
      t.mock.method(
        SessionCatalog.prototype,
        "load",
        async function (
          this: SessionCatalog,
          ...args: Parameters<typeof load>
        ) {
          if (++loads === 2) {
            startReload();
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          return load.apply(this, args);
        },
      );
      const result = await runTui(
        "all",
        ({ frame, picker, notices }) => {
          if (!phase && !frame.includes("Loading")) {
            phase++;
            if (outcome === "pass") picker.handleInput("bodyneedle");
            picker.handleInput("\x0f");
          } else if (phase === 1 && attempts === 1) {
            phase++;
            const mutation = new MutationScope();
            mutation.recordTouched(live);
            publishMutation(mutation.endMutation());
          } else if (phase === 2 && frame.includes("Loading sessions… 1/1")) {
            phase++;
            releaseRetry();
          } else if (
            phase === 3 &&
            outcome !== "pass" &&
            !frame.includes("Loading")
          ) {
            assert.equal(attempts, 2);
            assert.equal(notices.length, 1);
            if (outcome === "missing") {
              assert.match(frame, /a.jsonl — Missing remote payload/);
              assert.doesNotMatch(frame, /remote title/);
              phase++;
              picker.handleInput("\x1b");
            } else {
              assert.match(notices[0]!, /offline/);
              assert.match(frame, /companions unchecked.*remote title/);
              phase++;
              picker.handleInput("\x0f");
              picker.handleInput("bodyneedle");
              picker.handleInput("\x0f");
            }
          } else if (
            ((phase === 3 && outcome === "pass") ||
              (phase === 4 && outcome === "offline")) &&
            frame.includes("remote title")
          ) {
            phase++;
            picker.handleInput("\x1b");
          }
        },
        companionWatchdog,
      );
      assert.equal(
        phase,
        outcome === "offline" ? 5 : 4,
        JSON.stringify({ attempts, loads, notices: result.notices }),
      );
      const calls = readInvocations(f);
      assert.equal(calls.filter((c) => c.command === "lsjson").length, 1);
      assert.equal(
        calls.filter(
          (c) =>
            c.command === "cat" && c.args.includes(remote.layout.jsonlPath),
        ).length,
        outcome === "missing" ? 0 : 1,
      );
    }));

test("a missing companion during live-only progress leaves unrelated Full hits warm", (t) =>
  withFixture(async (f) => {
    const live = seedLive("live.jsonl", "live");
    const warm = seedRemoteSession(f, {
      filename: "a.jsonl",
      messages: ["warm title", "bodyneedle"],
    });
    seedRemoteSession(f, {
      filename: "b.jsonl",
      messages: ["blocked title"],
      companions: { "b/n": "ok" },
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let phase = 0;
    t.mock.method(RcloneClient.prototype, "stat", async () => {
      await gate;
      return undefined;
    });
    const result = await runTui(
      "all",
      ({ frame, picker, notices }) => {
        if (!phase && !frame.includes("Loading")) {
          phase++;
          picker.handleInput("bodyneedle");
          picker.handleInput("\x0f");
        } else if (phase === 1 && frame.includes("warm title")) {
          phase++;
          const mutation = new MutationScope();
          mutation.recordTouched(dirname(live));
          publishMutation(mutation.endMutation());
        } else if (phase === 2 && frame.includes("Loading sessions… 1/1")) {
          phase++;
          release();
        } else if (
          phase === 3 &&
          !frame.includes("Loading") &&
          notices.length
        ) {
          phase++;
          assert.match(frame, /warm title/);
          picker.handleInput("\x1b");
        }
      },
      companionWatchdog,
    );
    release();
    assert.equal(phase, 4);
    assert.match(result.notices.join(" "), /Missing remote payload/);
    assert.equal(
      readInvocations(f).filter(
        (c) => c.command === "cat" && c.args.includes(warm.layout.jsonlPath),
      ).length,
      1,
    );
  }));

test("mixed scope shows local rows first, then per-directory 0/N and ten-row remote batches immediately while protecting loading actions", (t) =>
  withFixture(async (f) => {
    seedLive("live-a.jsonl", "live-a", ["local first title"]);
    seedLive("live-b.jsonl", "live-b", ["local second title"]);
    for (let index = 0; index < 25; index++) {
      seedRemoteSession(f, {
        filename: `r${String(index).padStart(2, "0")}.jsonl`,
        id: `remote-${index}`,
        messages: [`remote title ${index}`],
      });
    }
    let allowSecond!: () => void;
    let allowThird!: () => void;
    const secondGate = new Promise<void>((resolve) => (allowSecond = resolve));
    const thirdGate = new Promise<void>((resolve) => (allowThird = resolve));
    t.after(() => {
      allowSecond();
      allowThird();
    });
    let cats = 0;
    const originalCat = RcloneClient.prototype.cat;
    t.mock.method(
      RcloneClient.prototype,
      "cat",
      async function (
        this: RcloneClient,
        path: string,
        options?: Parameters<RcloneClient["cat"]>[1],
      ) {
        const call = ++cats;
        if (call === 11) await secondGate;
        if (call === 21) await thirdGate;
        return originalCat.call(this, path, options);
      },
    );

    const frames: string[] = [];
    let sawLiveBeforeRemote = false;
    let protectedLoading = false;
    let rowsAtFirstBatch = 0;
    let rowsAtSecondBatch = 0;
    let allowedSecond = false;
    let allowedThird = false;
    let finished = false;
    const run = await runTui(
      "all",
      ({ picker, frame }) => {
        frames.push(frame);
        if (
          !sawLiveBeforeRemote &&
          frame.includes("local first title") &&
          !frame.includes("remote title")
        )
          sawLiveBeforeRemote = true;
        const state = (picker as any).props.state;
        if (!protectedLoading && frame.includes("0/25")) {
          protectedLoading = true;
          picker.handleInput("\u0001");
          picker.handleInput("\u0004");
        }
        if (!allowedSecond && frame.includes("10/25")) {
          allowedSecond = true;
          rowsAtFirstBatch = state.rows().length;
          assert.equal(state.rows().length, 12); // 2 live + first 10 remote
          allowSecond();
        }
        if (allowedSecond && !allowedThird && frame.includes("20/25")) {
          allowedThird = true;
          rowsAtSecondBatch = state.rows().length;
          assert.equal(state.rows().length, 22);
          allowThird();
        }
        if (!finished && !state.loading && state.rows().length === 27) {
          finished = true;
          picker.handleInput("\u001b");
        }
      },
      { timeoutMs: 12_000 },
    );
    assert.equal(sawLiveBeforeRemote, true);
    assert.ok(protectedLoading, frames.join("\n---\n"));
    assert.equal(rowsAtFirstBatch, 12);
    assert.equal(rowsAtSecondBatch, 22);
    assert.equal(finished, true, frames.join("\n---\n"));
    const occurrences = (text: string): number => {
      const index = frames.findIndex((frame) => frame.includes(text));
      assert.ok(index >= 0, `missing frame containing ${text}`);
      return index;
    };
    assert.ok(occurrences("scanning remote") < occurrences("0/25"));
    assert.ok(occurrences("0/25") <= occurrences("10/25"));
    assert.ok(occurrences("10/25") < occurrences("20/25"));
    assert.ok(occurrences("20/25") < occurrences("25/25"));
    assert.ok(
      frames.some(
        (frame) =>
          frame.includes("scanning remote") &&
          frame.includes("local first title"),
      ),
    );
    assert.ok(
      frames.some(
        (frame) => frame.includes("10/25") && frame.includes("remote title"),
      ),
    );
    assert.equal(
      run.notices.filter((message) =>
        message.includes("Please wait for sessions to finish loading"),
      ).length,
      2,
    );
    assert.ok(frames.every((frame) => !/Archive this session|Delete this session/.test(frame)));
    const invocations = readInvocations(f);
    assert.equal(
      invocations.some(
        (entry) => entry.command === "copyto" || entry.command === "deletefile",
      ),
      false,
    );
    assert.equal(cats, 25);
  }));

test("cancelling a pending remote mixture discards late batches without stale records or errors", (t) =>
  withFixture(async (f) => {
    const live = seedLive("live.jsonl", "live-cancel", ["live cancel title"]);
    for (let index = 0; index < 12; index++) {
      seedRemoteSession(f, {
        filename: `r${String(index).padStart(2, "0")}.jsonl`,
        id: `cancel-${index}`,
        messages: [`late remote ${index}`],
      });
    }
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const catEntered = new Promise<void>((resolve) => (entered = resolve));
    t.after(() => release());
    let cats = 0;
    const originalCat = RcloneClient.prototype.cat;
    t.mock.method(
      RcloneClient.prototype,
      "cat",
      async function (
        this: RcloneClient,
        path: string,
        options?: Parameters<RcloneClient["cat"]>[1],
      ) {
        if (++cats === 1) {
          entered();
          await gate;
          options?.signal?.throwIfAborted();
        }
        return originalCat.call(this, path, options);
      },
    );
    let ready!: () => void;
    const framesReady = new Promise<void>((resolve) => (ready = resolve));
    let pickerRef: PickerHandle | undefined;
    let stateRef: any;
    let readyResolved = false;
    const runPromise = runTui("all", ({ picker, frame }) => {
      pickerRef = picker;
      stateRef = (picker as any).props.state;
      if (!readyResolved && frame.includes("0/12")) {
        readyResolved = true;
        ready();
      }
    });
    try {
      await Promise.race([
        Promise.all([framesReady, catEntered]),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("remote cancel fixture did not reach the pending gate")),
            5000,
          ),
        ),
      ]);
    } catch (error) {
      pickerRef?.handleInput("\u001b");
      release();
      await runPromise.catch(() => {});
      throw error;
    }
    assert.match(pickerRef!.render(120).join("\n"), /live cancel title/);
    pickerRef!.handleInput("\u001b");
    const run = await runPromise;
    const before = stateRef.records.map(
      (record: any) => record.info.path,
    );
    release();
    await new Promise<void>((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(
      stateRef.records.map((record: any) => record.info.path),
      before,
    );
    assert.deepEqual(before, [live]);
    assert.equal(
      stateRef.rows().some((row: any) => row.record.observation),
      false,
    );
    assert.deepEqual(run.notices, []);
    assert.deepEqual(run.switched, []);
  }));


function remoteSummaryCatPaths(fixture: Fixture): string[] {
  return readInvocations(fixture)
    .filter(
      (entry) =>
        entry.command === "cat" &&
        typeof entry.args.at(-1) === "string" &&
        entry.args.at(-1)!.endsWith(".meta.json"),
    )
    .map((entry) => entry.args.at(-1)!);
}

test("closed picker mutations invalidate remote browse summaries independently of picker subscriptions", () =>
  withFixture(async (f) => {
    const remote = seedRemoteSession(f, {
      filename: "mutated.jsonl",
      id: "mutated-id",
      messages: ["mutated title"],
    });
    const openAndClose = async (expectedTitle: RegExp): Promise<void> => {
      let seen = false;
      await runTui("archived", ({ picker, frame }) => {
        if (expectedTitle.test(frame)) {
          seen = true;
          picker.handleInput("\u001b");
        }
      });
      assert.equal(seen, true);
    };
    await openAndClose(/mutated title/);
    assert.equal(processBrowseSummaryCache.size, 1);

    // A direct touched remote path removes only that cached summary.
    clearLog(f);
    const touchedMutation = new MutationScope();
    touchedMutation.recordTouched(remote.layout.jsonlPath);
    touchedMutation.endMutation();
    assert.equal(processBrowseSummaryCache.size, 0);
    await openAndClose(/mutated title/);
    assert.equal(remoteSummaryCatPaths(f).length, 1);

    // Write intents alone also invalidate matching remote entries.
    clearLog(f);
    const intentMutation = new MutationScope();
    intentMutation.noteWriteIntent(remote.layout.summaryPath);
    intentMutation.endMutation();
    assert.equal(processBrowseSummaryCache.size, 0);
    await openAndClose(/mutated title/);
    assert.equal(remoteSummaryCatPaths(f).length, 1);

    // Partial failure clears all summaries, even for untouched paths.
    clearLog(f);
    const partialMutation = new MutationScope();
    partialMutation.recordTouched("nas:pi-sessions/other/unrelated.jsonl");
    partialMutation.markPartial();
    partialMutation.endMutation();
    assert.equal(processBrowseSummaryCache.size, 0);
    await openAndClose(/mutated title/);
    assert.equal(remoteSummaryCatPaths(f).length, 1);

    // Uncertain mutations also clear everything conservatively.
    clearLog(f);
    const uncertainMutation = new MutationScope();
    uncertainMutation.markUncertain();
    uncertainMutation.endMutation();
    assert.equal(processBrowseSummaryCache.size, 0);
    await openAndClose(/mutated title/);
    assert.equal(remoteSummaryCatPaths(f).length, 1);

    // Remote delete and same-path recreate must not reuse the deleted summary.
    rmSync(remote.bodyPath);
    rmSync(remote.summaryPath);
    const deleteMutation = new MutationScope();
    deleteMutation.recordTouched(remote.layout.jsonlPath);
    deleteMutation.recordTouched(remote.layout.summaryPath);
    deleteMutation.endMutation();
    const recreated = seedRemoteSession(f, {
      filename: "mutated.jsonl",
      id: "recreated-id",
      messages: ["recreated remote title"],
    });
    assert.notEqual(recreated.body, remote.body);
    clearLog(f);
    let recreatedSeen = false;
    await runTui("archived", ({ picker, frame }) => {
      if (frame.includes("recreated remote title")) {
        recreatedSeen = true;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(recreatedSeen, true);
    assert.equal(remoteSummaryCatPaths(f).length, 1);
  }));

test("cancelled or invalidated in-flight remote picker loads never refill the browse cache", (t) =>
  withFixture(async (f) => {
    const remote = seedRemoteSession(f, {
      filename: "inflight.jsonl",
      id: "inflight-id",
      messages: ["inflight remote title"],
    });
    const sleepCat = (ms: number) => {
      process.env.FAKE_RCLONE_SLEEP_COMMAND = "cat";
      process.env.FAKE_RCLONE_SLEEP_MATCH = remote.layout.summaryPath;
      process.env.FAKE_RCLONE_SLEEP_MS = String(ms);
    };
    const clearSleep = () => {
      delete process.env.FAKE_RCLONE_SLEEP_COMMAND;
      delete process.env.FAKE_RCLONE_SLEEP_MATCH;
      delete process.env.FAKE_RCLONE_SLEEP_MS;
    };
    t.after(() => {
      clearSleep();
      delete process.env.FAKE_RCLONE_SLEEP_MATCH;
    });
    const waitForCatStarted = (): Promise<void> =>
      new Promise((resolve) => {
        const poll = setInterval(() => {
          if (remoteSummaryCatPaths(f).length > 0) {
            clearInterval(poll);
            resolve();
          }
        }, 5);
        t.after(() => clearInterval(poll));
      });

    // Cancel while the summary cat is still running.
    clearLog(f);
    sleepCat(250);
    let cancelRequested = false;
    const cancelRun = await runTui("archived", ({ picker, frame }) => {
      if (!cancelRequested && frame.includes("Loading")) {
        cancelRequested = true;
        void waitForCatStarted().then(() => picker.handleInput("\u001b"));
      }
    });
    assert.equal(cancelRequested, true);
    assert.equal(cancelRun.notices.some((message) => message.includes("remote")), false);
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    assert.equal(processBrowseSummaryCache.size, 0);
    clearSleep();
    clearLog(f);
    let reopened = false;
    await runTui("archived", ({ picker, frame }) => {
      if (!reopened && frame.includes("inflight remote title")) {
        reopened = true;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(reopened, true);
    assert.equal(remoteSummaryCatPaths(f).length, 1);

    // A mutation while the summary cat is in flight bumps the cache
    // generation, so the late-arriving browse summary is not stored.
    clearProcessBrowseSummaryCache();
    clearLog(f);
    sleepCat(200);
    let mutated = false;
    let reused: boolean | undefined;
    const mutationRun = runTui("archived", ({ picker, frame }) => {
      if (!mutated && frame.includes("Loading")) {
        mutated = true;
        void waitForCatStarted().then(() => {
          const mutation = new MutationScope();
          mutation.recordTouched(remote.layout.jsonlPath);
          mutation.endMutation();
        });
      } else if (mutated && frame.includes("inflight remote title")) {
        const record = ((picker as any).props.state.records as any[]).find(
          (item) => item.observation !== undefined,
        );
        reused = record?.observation ? isRemoteSummaryReused(record.observation) : undefined;
        picker.handleInput("\u001b");
      }
    });
    await mutationRun;
    assert.equal(mutated, true);
    assert.equal(reused, false);
    assert.equal(processBrowseSummaryCache.size, 0);
    clearSleep();
    clearLog(f);
    let refetched = false;
    await runTui("archived", ({ picker, frame }) => {
      if (!refetched && frame.includes("inflight remote title")) {
        refetched = true;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(refetched, true);
    assert.equal(remoteSummaryCatPaths(f).length, 1);
    assert.equal(processBrowseSummaryCache.size, 1);
  }));

test("removing a strict restored child from the confirmed set only allows a renamed fresh child", () =>
  withFixture(async (f) => {
    const parent = seedRemoteSession(f, {
      filename: "a_renamed_parent.jsonl",
      id: "renamed-parent-id",
      messages: ["renamed parent title"],
    });
    const child = seedRemoteSession(f, {
      filename: "b_renamed_child.jsonl",
      id: "renamed-child-id",
      messages: ["renamed child title"],
      parentSessionPath: parent.layout.jsonlPath,
    });
    let prompt = "";
    let stage = 0;
    const run = await runTui("archived", ({ picker, frame, notices }) => {
      if (
        stage === 0 &&
        !frame.includes("Loading") &&
        frame.includes("renamed parent title")
      ) {
        stage = 1;
        picker.handleInput("\u0001");
      } else if (stage === 1 && frame.includes("Unarchive 2 sessions?")) {
        stage = 2;
        prompt = frame;
        const renamedLayout = remoteSessionLayout(LOCATION, {
          slug,
          filename: "renamed_child.jsonl",
        });
        const renamedBodyPath = remoteLocal(f, renamedLayout.jsonlPath);
        const renamedSummaryPath = remoteLocal(f, renamedLayout.summaryPath);
        writeFileSync(renamedBodyPath, child.body);
        rmSync(child.bodyPath);
        rmSync(child.summaryPath);
        writeFileSync(
          renamedSummaryPath,
          serializeRemoteSummary({
            ...child.summary,
            jsonl: {
              ...child.summary.jsonl,
              path: renamedLayout.jsonlRelative,
            },
          }),
        );
        picker.handleInput("\r");
      } else if (
        stage === 2 &&
        notices.some((message) => message.startsWith("Restored 2 sessions"))
      ) {
        stage = 3;
        picker.handleInput("\u001b");
      }
    });
    assert.match(prompt, /Unarchive 2 sessions\?/);
    assert.equal(stage, 3, JSON.stringify(run.notices));
    assert.equal(
      run.notices.some((message) => /Failed|changed|Missing/.test(message)),
      false,
      JSON.stringify(run.notices),
    );
    const localDir = join(sessionsRoot(), slug);
    assert.equal(
      readFileSync(join(localDir, "a_renamed_parent.jsonl"), "utf8"),
      parent.body,
    );
    assert.equal(
      readFileSync(join(localDir, "renamed_child.jsonl"), "utf8"),
      child.body,
    );
    assert.equal(existsSync(join(localDir, "b_renamed_child.jsonl")), false);
    assert.equal(existsSync(remoteLocal(f, remoteSessionLayout(LOCATION, {
      slug,
      filename: "renamed_child.jsonl",
    }).jsonlPath)), false);
  }));

test("reused remote Enter blocks changed summaries, reports missing companions, and Full retries failed fresh verification", (t) =>
  withFixture(async (f) => {
    const remote = seedRemoteSession(f, {
      filename: "enter_reuse.jsonl",
      id: "enter-reuse-id",
      messages: ["enter reuse title"],
    });
    const openAndClose = async (title: RegExp) => {
      let seen = false;
      await runTui("archived", ({ picker, frame }) => {
        if (!seen && title.test(frame)) {
          seen = true;
          picker.handleInput("\u001b");
        }
      });
      assert.equal(seen, true);
    };

    // Prime the interactive browse cache.
    await openAndClose(/enter reuse title/);
    assert.equal(processBrowseSummaryCache.size, 1);
    const summaryFile = fs.statSync(remote.summaryPath);
    const originalSummaryText = readFileSync(remote.summaryPath, "utf8");
    const changed = JSON.parse(originalSummaryText);
    changed.firstMessage = "enter reuse titlX";
    const changedText = `${JSON.stringify(changed)}\n`;
    assert.equal(Buffer.byteLength(changedText), Buffer.byteLength(originalSummaryText));
    writeFileSync(remote.summaryPath, changedText);
    fs.utimesSync(remote.summaryPath, summaryFile.atime, summaryFile.mtime);

    clearLog(f);
    let enterStage = 0;
    const enterRun = await runTui("archived", ({ picker, frame, notices }) => {
      if (enterStage === 0 && frame.includes("enter reuse title")) {
        enterStage = 1;
        picker.handleInput("\r");
      } else if (
        enterStage === 1 &&
        notices.some((message) => /changed since browsing/.test(message))
      ) {
        enterStage = 2;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(enterStage, 2, JSON.stringify(enterRun.notices));
    assert.deepEqual(enterRun.switched, []);
    assert.equal(
      readInvocations(f).some(
        (entry) =>
          entry.command === "cat" &&
          entry.args.at(-1) === remote.layout.jsonlPath,
      ),
      false,
    );
    assert.match(enterRun.notices.join("\n"), /changed since browsing/);

    fs.utimesSync(remote.summaryPath, summaryFile.atime, summaryFile.mtime);
    writeFileSync(remote.summaryPath, originalSummaryText);
    fs.utimesSync(remote.summaryPath, summaryFile.atime, summaryFile.mtime);

    // A missing companion on a cached summary blocks Enter after fresh
    // summary comparison.
    const withCompanion = seedRemoteSession(f, {
      filename: "companion_reuse.jsonl",
      id: "companion-reuse-id",
      messages: ["companion reuse title"],
      companions: { "companion_reuse/notes.txt": "companion body\n" },
    });
    await openAndClose(/companion reuse title/);
    rmSync(withCompanion.companionPaths["companion_reuse/notes.txt"]!);
    clearLog(f);
    let companionStage = 0;
    const companionRun = await runTui("archived", ({ picker, frame, notices }) => {
      if (companionStage === 0 && frame.includes("companion reuse title")) {
        companionStage = 1;
        picker.handleInput("\r");
      } else if (
        companionStage === 1 &&
        notices.some((message) =>
          /Missing remote (?:payload|companion)/i.test(message),
        )
      ) {
        companionStage = 2;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(companionStage, 2, JSON.stringify(companionRun.notices));
    assert.deepEqual(companionRun.switched, []);
    assert.equal(
      readInvocations(f).some(
        (entry) =>
          entry.command === "cat" &&
          entry.args.at(-1) === withCompanion.layout.jsonlPath,
      ),
      false,
    );

    // Full queue verification and body scan re-read a reused summary; a
    // network failure blocks body use and a later retry succeeds.
    const fullRemote = seedRemoteSession(f, {
      filename: "full_reuse.jsonl",
      id: "full-reuse-id",
      messages: ["full reuse title", "bodyneedle reuse"],
    });
    await openAndClose(/full reuse title/);
    clearLog(f);
    process.env.FAKE_RCLONE_FAIL_COMMAND = "cat";
    process.env.FAKE_RCLONE_FAIL_MATCH = fullRemote.layout.summaryPath;
    process.env.FAKE_RCLONE_FAIL_STDERR = "network unavailable";
    t.after(() => {
      delete process.env.FAKE_RCLONE_FAIL_COMMAND;
      delete process.env.FAKE_RCLONE_FAIL_MATCH;
      delete process.env.FAKE_RCLONE_FAIL_STDERR;
    });
    let fullStage = 0;
    let sawFailure = false;
    let retried = false;
    const fullRun = await runTui("archived", ({ picker, frame, notices, refreshWatchdog }) => {
      if (fullStage === 0 && frame.includes("full reuse title")) {
        fullStage = 1;
        picker.handleInput("bodyneedle");
        picker.handleInput("\u000f");
      } else if (
        fullStage === 1 &&
        notices.some(
          (message) =>
            /Remote summary could not be verified|network unavailable/i.test(
              message,
            ),
        )
      ) {
        fullStage = 2;
        sawFailure = true;
        delete process.env.FAKE_RCLONE_FAIL_COMMAND;
        delete process.env.FAKE_RCLONE_FAIL_MATCH;
        delete process.env.FAKE_RCLONE_FAIL_STDERR;
        picker.handleInput("\u000f");
        picker.handleInput("\u000f");
        refreshWatchdog();
      } else if (fullStage === 2 && frame.includes("full reuse title")) {
        fullStage = 3;
        retried = true;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(sawFailure, true, JSON.stringify(fullRun.notices));
    assert.equal(retried, true, JSON.stringify(fullRun.notices));
    const cats = readInvocations(f).filter((entry) => entry.command === "cat");
    assert.ok(
      cats.some((entry) => entry.args.at(-1) === fullRemote.layout.jsonlPath),
      JSON.stringify(cats.map((entry) => entry.args.at(-1))),
    );
  }));

test("reused root stays cached while a child added after browse and renamed at confirmation still restores", () =>
  withFixture(async (f) => {
    const parent = seedRemoteSession(f, {
      filename: "a_mounted_parent.jsonl",
      id: "mounted-parent-id",
      messages: ["mounted parent title"],
    });
    let prewarmed = false;
    await runTui("archived", ({ picker, frame }) => {
      if (!prewarmed && frame.includes("mounted parent title")) {
        prewarmed = true;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(prewarmed, true);
    assert.equal(processBrowseSummaryCache.size, 1);

    clearLog(f);
    let child: SeededRemote | undefined;
    let prompt = "";
    let stage = 0;
    let summaryCatsBeforeAdd = -1;
    const run = await runTui("archived", ({ picker, frame, notices }) => {
      if (
        stage === 0 &&
        !frame.includes("Loading") &&
        frame.includes("mounted parent title")
      ) {
        stage = 1;
        summaryCatsBeforeAdd = remoteSummaryCatPaths(f).length;
        // The child does not exist during browsing; strict planning only
        // discovers it on the first Ctrl+A.
        child = seedRemoteSession(f, {
          filename: "b_mounted_child.jsonl",
          id: "mounted-child-id",
          messages: ["mounted child title"],
          parentSessionPath: parent.layout.jsonlPath,
          summary: { name: "old-child-name" },
        });
        picker.handleInput("\u0001");
      } else if (stage === 1 && frame.includes("Unarchive 2 sessions?")) {
        stage = 2;
        prompt = frame;
        const summary = JSON.parse(readFileSync(child!.summaryPath, "utf8"));
        summary.name = null;
        writeFileSync(child!.summaryPath, serializeRemoteSummary(summary));
        picker.handleInput("\r");
      } else if (
        stage === 2 &&
        notices.some((message) => message.startsWith("Restored 2 sessions"))
      ) {
        stage = 3;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(summaryCatsBeforeAdd, 0);
    assert.match(prompt, /Unarchive 2 sessions\?/);
    assert.equal(stage, 3, JSON.stringify(run.notices));
    assert.equal(
      run.notices.some((message) => /Failed|changed|Missing/.test(message)),
      false,
      JSON.stringify(run.notices),
    );
    const localDir = join(sessionsRoot(), slug);
    assert.equal(
      readFileSync(join(localDir, "a_mounted_parent.jsonl"), "utf8"),
      parent.body,
    );
    assert.equal(
      readFileSync(join(localDir, "b_mounted_child.jsonl"), "utf8"),
      child!.body,
    );
    assert.equal(existsSync(join(localDir, "b_mounted_child.jsonl")), true);
    assert.equal(existsSync(parent.bodyPath), false);
    assert.equal(existsSync(child!.bodyPath), false);
  }));

test("same-fingerprint overwrite of a reused root after confirmation writes nothing", () =>
  withFixture(async (f) => {
    const root = seedRemoteSession(f, {
      filename: "a_confirm_root.jsonl",
      id: "confirm-root-id",
      messages: ["root confirm title"],
    });
    let prewarmed = false;
    await runTui("archived", ({ picker, frame }) => {
      if (!prewarmed && frame.includes("root confirm title")) {
        prewarmed = true;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(prewarmed, true);
    assert.equal(processBrowseSummaryCache.size, 1);

    clearLog(f);
    let stage = 0;
    let prompt = "";
    let summaryCatsBeforeConfirm = -1;
    let refreshedFrame = "";
    let refreshedSummaryCats = -1;
    const run = await runTui("archived", ({ picker, frame, notices }) => {
      if (
        stage === 0 &&
        !frame.includes("Loading") &&
        frame.includes("root confirm title")
      ) {
        stage = 1;
        summaryCatsBeforeConfirm = remoteSummaryCatPaths(f).length;
        picker.handleInput("\u0001");
      } else if (stage === 1 && frame.includes("Unarchive 1 session?")) {
        stage = 2;
        prompt = frame;
        const stat = fs.statSync(root.summaryPath);
        const originalText = readFileSync(root.summaryPath, "utf8");
        const summary = JSON.parse(originalText);
        summary.firstMessage = "root confirm titlX";
        const changedText = serializeRemoteSummary(summary);
        assert.equal(
          Buffer.byteLength(changedText),
          Buffer.byteLength(originalText),
        );
        writeFileSync(root.summaryPath, changedText);
        fs.utimesSync(root.summaryPath, stat.atime, stat.mtime);
        picker.handleInput("\r");
      } else if (
        stage === 2 &&
        notices.some((message) =>
          /Failed to archive session|Remote session target changed/.test(
            message,
          ),
        )
      ) {
        stage = 3;
      } else if (
        stage === 3 &&
        !frame.includes("Loading") &&
        frame.includes("root confirm titlX") &&
        !frame.includes("root confirm title")
      ) {
        stage = 4;
        refreshedFrame = frame;
        refreshedSummaryCats = remoteSummaryCatPaths(f).length;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(summaryCatsBeforeConfirm, 0);
    assert.match(prompt, /Unarchive 1 session\?/);
    assert.equal(stage, 4, JSON.stringify({ notices: run.notices, refreshedFrame }));
    assert.match(run.notices.join("\n"), /Remote session target changed/);
    assert.ok(refreshedSummaryCats >= 1);
    assert.match(refreshedFrame, /root confirm titlX/);
    assert.doesNotMatch(refreshedFrame, /root confirm title/);
    assert.equal(existsSync(root.layout.localJsonlPath), false);
    assert.equal(readFileSync(root.bodyPath, "utf8"), root.body);
    assert.equal(existsSync(root.summaryPath), true);
    assert.equal(
      readInvocations(f).some(
        (entry) =>
          entry.command === "copyto" || entry.command === "deletefile",
      ),
      false,
    );
  }));

test("mounted Full reports a definite reused-summary change once and does not requeue the invalid ref while relisting is blocked", (t) =>
  withFixture(async (f) => {
    const seeded = seedRemoteSession(f, {
      filename: "a_full_blocked.jsonl",
      id: "full-blocked-id",
      messages: ["blocked title", "oldneedle"],
    });
    let prewarmed = false;
    await runTui("archived", ({ picker, frame }) => {
      if (!prewarmed && frame.includes("blocked title")) {
        prewarmed = true;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(prewarmed, true);
    assert.equal(processBrowseSummaryCache.size, 1);
    clearLog(f);

    let blockRelist = false;
    let listingBlocked = false;
    let releaseListing!: () => void;
    const listingGate = new Promise<void>((resolve) => {
      releaseListing = resolve;
    });
    t.after(() => releaseListing());
    const originalLsjson = RcloneClient.prototype.lsjson;
    t.mock.method(
      RcloneClient.prototype,
      "lsjson",
      async function (
        this: RcloneClient,
        path: string,
        options?: Parameters<RcloneClient["lsjson"]>[1],
      ) {
        if (blockRelist) {
          blockRelist = false;
          listingBlocked = true;
          await listingGate;
        }
        return originalLsjson.call(this, path, options);
      },
    );

    let stage = 0;
    let blockedFrame = "";
    let blockedErrorNotices = 0;
    let finalErrorNotices = 0;
    let releaseScheduled = false;
    let lastFrame = "";
    const run = await runTui("archived", ({ picker, frame, notices }) => {
      lastFrame = frame;
      if (
        stage === 0 &&
        !frame.includes("Loading") &&
        frame.includes("blocked title")
      ) {
        stage = 1;
        picker.handleInput("oldneedle");
        picker.handleInput("\u000f");
      } else if (
        stage === 1 &&
        frame.includes("Text: Full") &&
        frame.includes("blocked title") &&
        readInvocations(f).some(
          (entry) =>
            entry.command === "cat" &&
            entry.args.at(-1) === seeded.layout.jsonlPath,
        )
      ) {
        stage = 2;
        const stat = fs.statSync(seeded.summaryPath);
        const originalText = readFileSync(seeded.summaryPath, "utf8");
        const changedText = serializeRemoteSummary({
          ...seeded.summary,
          firstMessage: "changed title",
        });
        assert.equal(
          Buffer.byteLength(changedText),
          Buffer.byteLength(originalText),
        );
        writeFileSync(seeded.summaryPath, changedText);
        fs.utimesSync(seeded.summaryPath, stat.atime, stat.mtime);
        blockRelist = true;
        picker.handleInput("\u000f");
        picker.handleInput("\u000f");
      } else if (
        stage === 2 &&
        notices.some((message) =>
          message.startsWith("Full-text search failed:"),
        )
      ) {
        stage = 3;
        blockedFrame = frame;
        blockedErrorNotices = notices.filter((message) =>
          message.startsWith("Full-text search failed:"),
        ).length;
        assert.doesNotMatch(frame, /blocked title/);
        const waitForListingGate = (attempt = 0): void => {
          if (releaseScheduled) return;
          if (!listingBlocked) {
            assert.ok(attempt < 200, "relist was never blocked");
            setTimeout(() => waitForListingGate(attempt + 1), 5);
            return;
          }
          releaseScheduled = true;
          setTimeout(() => {
            assert.equal(
              notices.filter((message) =>
                message.startsWith("Full-text search failed:"),
              ).length,
              1,
            );
            releaseListing();
          }, 150);
        };
        waitForListingGate();
      } else if (
        stage === 3 &&
        !frame.includes("Loading") &&
        frame.includes("Text: Full") &&
        frame.includes("changed title")
      ) {
        stage = 4;
        finalErrorNotices = notices.filter((message) =>
          message.startsWith("Full-text search failed:"),
        ).length;
        assert.doesNotMatch(frame, /blocked title/);
        picker.handleInput("\u001b");
      }
    });
    assert.equal(stage, 4, JSON.stringify({ blockedFrame, lastFrame, notices: run.notices }));
    assert.equal(blockedErrorNotices, 1);
    assert.equal(finalErrorNotices, 1);
    assert.match(blockedFrame, /No sessions match|Loading/);
    assert.match(run.notices.join("\n"), /changed since browsing/);
    assert.equal(
      run.notices.filter((message) =>
        message.startsWith("Full-text search failed:"),
      ).length,
      1,
    );
    assert.equal(
      readInvocations(f).some(
        (entry) =>
          entry.command === "copyto" || entry.command === "deletefile",
      ),
      false,
    );
  }));

test("mounted Full keeps a newer same-fingerprint reference hit when an older reused verification fails late", (t) =>
  withFixture(async (f) => {
    const remote = seedRemoteSession(f, {
      filename: "a_late_verify.jsonl",
      id: "late-verify-id",
      messages: ["late verify title", "bodyneedle"],
    });
    let prewarmed = false;
    await runTui("archived", ({ picker, frame }) => {
      if (!prewarmed && frame.includes("late verify title")) {
        prewarmed = true;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(prewarmed, true);
    assert.equal(processBrowseSummaryCache.size, 1);
    clearLog(f);

    let cloneRemoteRefs = false;
    const originalLoad = SessionCatalog.prototype.load;
    t.mock.method(
      SessionCatalog.prototype,
      "load",
      async function (
        this: SessionCatalog,
        ...args: Parameters<typeof originalLoad>
      ) {
        const records = await originalLoad.apply(this, args);
        if (!cloneRemoteRefs) return records;
        return records.map((record: any) =>
          record.observation
            ? { ...record, observation:observationFor({...fileSnapshot(record.observation)}) }
            : record,
        );
      },
    );

    let blockNextSummary = false;
    let blocked = false;
    let releaseBlocked!: () => void;
    const blockedGate = new Promise<void>((resolve) => {
      releaseBlocked = resolve;
    });
    t.after(() => releaseBlocked());
    const originalCat = RcloneClient.prototype.cat;
    t.mock.method(
      RcloneClient.prototype,
      "cat",
      async function (
        this: RcloneClient,
        path: string,
        options?: Parameters<RcloneClient["cat"]>[1],
      ) {
        if (blockNextSummary && path === remote.layout.summaryPath) {
          blockNextSummary = false;
          blocked = true;
          await blockedGate;
          throw new Error("stale summary network failure");
        }
        return originalCat.call(this, path, options);
      },
    );

    let stage = 0;
    let oldRemote: unknown;
    let newRemote: unknown;
    let lastFrame = "";
    let summaryCatsBeforeRelease = -1;
    let bodyCatsBeforeRelease = -1;
    let afterRelease:
      | {
          summaryCats: number;
          bodyCats: number;
          notices: string[];
          currentSame: boolean;
          frame: string;
          rows: string[];
        }
      | undefined;
    const summaryCatCount = (): number =>
      readInvocations(f).filter(
        (entry) =>
          entry.command === "cat" &&
          entry.args.at(-1) === remote.layout.summaryPath,
      ).length;
    const bodyCatCount = (): number =>
      readInvocations(f).filter(
        (entry) =>
          entry.command === "cat" &&
          entry.args.at(-1) === remote.layout.jsonlPath,
      ).length;

    const run = await runTui(
      "archived",
      ({ picker, frame, notices }) => {
        lastFrame = frame;
        const state = (picker as any).props.state;
        if (
          stage === 0 &&
          !frame.includes("Loading") &&
          frame.includes("late verify title")
        ) {
          stage = 1;
          picker.handleInput("bodyneedle");
          picker.handleInput("\u000f");
        } else if (
          stage === 1 &&
          frame.includes("Text: Full") &&
          frame.includes("late verify title") &&
          bodyCatCount() >= 1
        ) {
          stage = 2;
          oldRemote = state.records.find((row: any) => row.observation)?.observation;
          blockNextSummary = true;
          cloneRemoteRefs = true;
          (picker as any).props.onReload(state.scope);
        } else if (
          stage === 2 &&
          !frame.includes("Loading") &&
          frame.includes("Text: Full") &&
          frame.includes("late verify title") &&
          bodyCatCount() >= 2
        ) {
          const current = state.records.find((row: any) => row.observation)?.observation;
          if (current && current !== oldRemote) {
            stage = 3;
            newRemote = current;
            summaryCatsBeforeRelease = summaryCatCount();
            bodyCatsBeforeRelease = bodyCatCount();
            releaseBlocked();
            setTimeout(() => {
              if (stage !== 3) return;
              afterRelease = {
                summaryCats: summaryCatCount(),
                bodyCats: bodyCatCount(),
                notices: [...notices],
                currentSame:
                  state.records.find((row: any) => row.observation)?.observation ===
                  newRemote,
                frame: picker.render(120).join("\n"),
                rows: state.rows().map((row: any) => row.record.info.path),
              };
              stage = 5;
              picker.handleInput("\u001b");
            }, 150);
          }
        }
      },
      { timeoutMs: 6000 },
    );
    assert.equal(
      stage,
      5,
      JSON.stringify({ blocked, lastFrame, notices: run.notices }),
    );
    assert.equal(blocked, true);
    assert.ok(afterRelease, JSON.stringify({ blocked, lastFrame }));
    assert.equal(afterRelease.summaryCats, summaryCatsBeforeRelease);
    assert.equal(afterRelease.bodyCats, bodyCatsBeforeRelease);
    assert.equal(afterRelease.currentSame, true);
    assert.equal(
      afterRelease.notices.filter((message) =>
        message.includes("Full-text search failed:"),
      ).length,
      0,
    );
    assert.match(afterRelease.frame, /late verify title/);
    assert.ok(afterRelease.rows.includes(remote.layout.jsonlPath));
    assert.deepEqual(run.notices, []);
  }));

test("remote plan network failure revokes reused summary and body state before retrying", (t) =>
  withFixture(async (f) => {
    const remote = seedRemoteSession(f, {
      filename: "a_plan_network.jsonl",
      id: "plan-network-id",
      messages: ["plan reuse title", "planneedle body"],
    });
    let prewarmed = false;
    await runTui("archived", ({ picker, frame }) => {
      if (!prewarmed && frame.includes("plan reuse title")) {
        prewarmed = true;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(prewarmed, true);
    assert.equal(processBrowseSummaryCache.size, 1);
    clearLog(f);

    let queueItems = 0;
    t.after(
      setReadProbe((event) => {
        if (
          event.kind === "fullTextQueueItem" &&
          event.path === remote.layout.jsonlPath
        )
          queueItems++;
      }),
    );
    const bodyCatCount = (): number =>
      readInvocations(f).filter(
        (entry) =>
          entry.command === "cat" &&
          entry.args.at(-1) === remote.layout.jsonlPath,
      ).length;
    const summaryCatCount = (): number => remoteSummaryCatPaths(f).length;

    let failNextPlanSummary = false;
    let gateNextReloadSummary = false;
    let reloadBlocked = false;
    let releaseReload!: () => void;
    const reloadGate = new Promise<void>((resolve) => {
      releaseReload = resolve;
    });
    t.after(() => releaseReload());
    const originalCat = RcloneClient.prototype.cat;
    t.mock.method(
      RcloneClient.prototype,
      "cat",
      async function (
        this: RcloneClient,
        path: string,
        options?: Parameters<RcloneClient["cat"]>[1],
      ) {
        if (path === remote.layout.summaryPath) {
          if (failNextPlanSummary) {
            failNextPlanSummary = false;
            throw new Error("network unavailable during plan");
          }
          if (gateNextReloadSummary) {
            gateNextReloadSummary = false;
            reloadBlocked = true;
            await reloadGate;
          }
        }
        return originalCat.call(this, path, options);
      },
    );

    let stage = 0;
    let oldRemote: unknown;
    let queueBeforePlan = -1;
    let queueAtFailure = -1;
    let queueAfterReload = -1;
    let cacheAtFailure = -1;
    let oldRefAtFailure = true;
    let summaryCatsAfterReload = -1;
    let failureNotice = "";
    let confirmation = "";
    const run = await runTui(
      "archived",
      ({ picker, frame, notices }) => {
        const state = (picker as any).props.state;
        if (
          stage === 0 &&
          !frame.includes("Loading") &&
          frame.includes("plan reuse title")
        ) {
          stage = 1;
          picker.handleInput("planneedle");
          picker.handleInput("\u000f");
        } else if (
          stage === 1 &&
          frame.includes("Text: Full") &&
          frame.includes("plan reuse title") &&
          bodyCatCount() >= 1
        ) {
          stage = 2;
          oldRemote = state.records.find((row: any) => row.observation)?.observation;
          assert.ok(oldRemote);
          clearLog(f);
          queueBeforePlan = queueItems;
          failNextPlanSummary = true;
          gateNextReloadSummary = true;
          picker.handleInput("\u0001");
        } else if (
          stage === 2 &&
          notices.some((message) =>
            message.startsWith("Failed to check session operation:"),
          )
        ) {
          stage = 3;
          failureNotice =
            notices.find((message) =>
              message.startsWith("Failed to check session operation:"),
            ) ?? "";
          cacheAtFailure = processBrowseSummaryCache.size;
          queueAtFailure = queueItems;
          oldRefAtFailure = state.records.some(
            (row: any) => row.observation === oldRemote,
          );
          releaseReload();
        } else if (
          stage === 3 &&
          reloadBlocked &&
          !frame.includes("Loading") &&
          frame.includes("Text: Full") &&
          frame.includes("plan reuse title") &&
          bodyCatCount() >= 1
        ) {
          stage = 4;
          queueAfterReload = queueItems;
          summaryCatsAfterReload = summaryCatCount();
          picker.handleInput("\u0001");
        } else if (stage === 4 && frame.includes("Unarchive 1 session?")) {
          stage = 5;
          confirmation = frame;
          picker.handleInput("\r");
        } else if (
          stage === 5 &&
          notices.some((message) =>
            message.startsWith("Restored 1 session"),
          )
        ) {
          stage = 6;
          picker.handleInput("\u001b");
        }
      },
      { timeoutMs: 12_000 },
    );
    assert.equal(
      stage,
      6,
      JSON.stringify({ failureNotice, confirmation, notices: run.notices }),
    );
    assert.match(failureNotice, /network unavailable during plan/);
    assert.equal(cacheAtFailure, 0);
    assert.equal(oldRefAtFailure, false);
    assert.equal(reloadBlocked, true);
    assert.equal(queueAtFailure, queueBeforePlan);
    assert.equal(queueAfterReload, queueBeforePlan + 1);
    assert.equal(summaryCatsAfterReload, 1);
    assert.ok(bodyCatCount() >= 1);
    assert.match(confirmation, /Unarchive 1 session\?/);
    assert.equal(existsSync(remote.layout.localJsonlPath), true);
    assert.equal(existsSync(remote.bodyPath), false);
  }));

test("late Full stream after a non-definite summary failure cannot backfill the revoked reference", (t) =>
  withFixture(async (f) => {
    const remote = seedRemoteSession(f, {
      filename: "a_inflight_revoke.jsonl",
      id: "inflight-revoke-id",
      messages: ["inflight title", "stalebodytoken"],
    });
    let prewarmed = false;
    await runTui("archived", ({ picker, frame }) => {
      if (!prewarmed && frame.includes("inflight title")) {
        prewarmed = true;
        picker.handleInput("\u001b");
      }
    });
    assert.equal(prewarmed, true);
    assert.equal(processBrowseSummaryCache.size, 1);

    let summaryCatCalls = 0;
    let failNextSummaryCat = false;
    const originalCat = RcloneClient.prototype.cat;
    t.mock.method(
      RcloneClient.prototype,
      "cat",
      async function (
        this: RcloneClient,
        path: string,
        options?: Parameters<RcloneClient["cat"]>[1],
      ) {
        if (path === remote.layout.summaryPath) {
          summaryCatCalls++;
          if (failNextSummaryCat) {
            failNextSummaryCat = false;
            throw new Error("network unavailable during Enter");
          }
        }
        return originalCat.call(this, path, options);
      },
    );

    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    t.after(() => releaseStream());
    let streamStarted!: () => void;
    const streamStartedPromise = new Promise<void>((resolve) => {
      streamStarted = resolve;
    });
    let streamFinished!: () => void;
    const streamFinishedPromise = new Promise<void>((resolve) => {
      streamFinished = resolve;
    });
    let blockNextStream = true;
    const originalCatStream = RcloneClient.prototype.catStream;
    t.mock.method(
      RcloneClient.prototype,
      "catStream",
      async function (
        this: RcloneClient,
        path: string,
        onChunk: (chunk: Buffer) => void,
        options?: Parameters<RcloneClient["catStream"]>[2],
      ) {
        if (blockNextStream && path === remote.layout.jsonlPath) {
          blockNextStream = false;
          streamStarted();
          await streamGate;
          await originalCatStream.call(this, path, onChunk, options);
          streamFinished();
          return;
        }
        await originalCatStream.call(this, path, onChunk, options);
      },
    );

    const waitFor = async (
      predicate: () => boolean,
      label: string,
    ): Promise<void> => {
      const deadline = Date.now() + 8_000;
      while (!predicate()) {
        if (Date.now() > deadline)
          throw new Error(`timed out waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };

    let pickerRef: PickerHandle | undefined;
    let liveNotices: string[] = [];
    let ready!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let started = false;
    const runPromise = runTui(
      "archived",
      ({ picker, frame, notices }) => {
        pickerRef = picker;
        liveNotices = notices;
        if (
          !started &&
          !frame.includes("Loading") &&
          frame.includes("inflight title")
        ) {
          started = true;
          ready();
        }
      },
      { timeoutMs: 15_000 },
    );
    await readyPromise;
    assert.ok(pickerRef);
    pickerRef.handleInput("\u000f");
    await streamStartedPromise;
    assert.equal(summaryCatCalls, 1);

    failNextSummaryCat = true;
    pickerRef.handleInput("\r");
    await waitFor(
      () =>
        liveNotices.some((message) =>
          /network unavailable during Enter/.test(message),
        ),
      "Enter summary network warning",
    );
    assert.equal(summaryCatCalls, 2);
    assert.equal(
      liveNotices.some((message) => /Failed|Missing|changed/i.test(message)),
      false,
      JSON.stringify(liveNotices),
    );

    releaseStream();
    await streamFinishedPromise;
    await new Promise((resolve) => setTimeout(resolve, 160));
    const state = (pickerRef as any).props.state;
    assert.equal(
      state.records.some((row: any) =>
        String(row.info.allMessagesText).includes("stalebodytoken"),
      ),
      false,
      "late old stream body must not be projected",
    );

    pickerRef.handleInput("stalebodytoken");
    await waitFor(() => state.query === "stalebodytoken", "body query");
    assert.deepEqual(
      state.rows().map((row: any) => row.record.info.path),
      [],
      "old body must not become searchable after the reference is revoked",
    );

    pickerRef.handleInput("\u000f");
    await waitFor(() => state.fullText === false, "Full off");
    pickerRef.handleInput("\u000f");
    await waitFor(
      () =>
        state.fullText === true &&
        state
          .rows()
          .some(
            (row: any) => row.record.info.path === remote.layout.jsonlPath,
          ),
      "retried Full hit",
    );
    assert.equal(summaryCatCalls, 3);
    const retried = state
      .rows()
      .find(
        (row: any) => row.record.info.path === remote.layout.jsonlPath,
      );
    assert.ok(retried);
    assert.match(retried.record.info.allMessagesText, /stalebodytoken/);
    pickerRef.handleInput("\u001b");
    await runPromise;
  }));

async function waitForCompanionPlan(
  predicate: () => boolean,
  label: string,
): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (!predicate()) {
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

for (const mode of ["missing", "transient"] as const)
  for (const action of [
    { key: "\u0001", label: "restore", prompt: /Unarchive 2 sessions\?/ },
    { key: "\u0004", label: "delete", prompt: /Delete 2 sessions\?/ },
  ] as const)
    test(`${mode} child companion failure during ${action.label} preflight keeps the verified parent Full hit`, (t) =>
      withFixture(async (f) => {
        const parent = seedRemoteSession(f, {
          filename: "a_companion_parent.jsonl",
          id: "companion-parent-id",
          messages: ["healthy parent title", "healthyneedle body"],
        });
        const childCompanion = "b_companion_child/healthyneedle.txt";
        const child = seedRemoteSession(f, {
          filename: "b_companion_child.jsonl",
          id: "companion-child-id",
          messages: ["child title", "childbodytoken"],
          parentSessionPath: parent.layout.jsonlPath,
          companions: { [childCompanion]: "child companion note\n" },
        });
        const companionRemote = remotePathFor(child.layout, childCompanion);
        let breakCompanion = false;
        const originalLsjson = RcloneClient.prototype.lsjson;
        t.mock.method(
          RcloneClient.prototype,
          "lsjson",
          async function (
            this: RcloneClient,
            path: string,
            options?: Parameters<RcloneClient["lsjson"]>[1],
          ) {
            const entries = await originalLsjson.call(this, path, options);
            if (breakCompanion && options?.recursive === true) {
              for (const entry of entries)
                if (entry.Path === childCompanion) delete entry.Size;
            }
            return entries;
          },
        );
        const originalStat = RcloneClient.prototype.stat;
        t.mock.method(
          RcloneClient.prototype,
          "stat",
          async function (
            this: RcloneClient,
            path: string,
            options?: Parameters<RcloneClient["stat"]>[1],
          ) {
            if (breakCompanion && path === companionRemote) {
              if (mode === "missing") return undefined;
              throw new Error("transient stat outage");
            }
            return originalStat.call(this, path, options);
          },
        );
        const forgotten: string[] = [];
        const originalForget = FullTextStore.prototype.forgetRemoteBody;
        t.mock.method(
          FullTextStore.prototype,
          "forgetRemoteBody",
          function (
            this: FullTextStore,
            remote: Parameters<FullTextStore["forgetRemoteBody"]>[0],
          ) {
            forgotten.push(fileSnapshot(remote).layout.filename);
            return originalForget.call(this, remote);
          },
        );

        let pickerRef: PickerHandle | undefined;
        let liveFrame = "";
        let liveNotices: string[] = [];
        let promptedBeforeRetry = false;
        let allowPrompt = false;
        let ready!: () => void;
        const readyPromise = new Promise<void>((resolve) => {
          ready = resolve;
        });
        let started = false;
        const runPromise = runTui(
          "archived",
          ({ picker, frame, notices }) => {
            pickerRef = picker;
            liveFrame = frame;
            liveNotices = notices;
            if (
              !allowPrompt &&
              /(?:Unarchive|Delete) \d+ sessions?\?/.test(frame)
            )
              promptedBeforeRetry = true;
            if (
              !started &&
              !frame.includes("Loading") &&
              frame.includes("healthy parent title")
            ) {
              started = true;
              ready();
            }
          },
          { timeoutMs: 15_000 },
        );
        await readyPromise;
        assert.ok(pickerRef);
        pickerRef.handleInput("healthyneedle");
        pickerRef.handleInput("\u000f");
        const state = (pickerRef as any).props.state;
        await waitForCompanionPlan(() => {
          const records = state.records as any[];
          return (
            state.fullText === true &&
            records.some(
              (row: any) =>
                row.info.path === parent.layout.jsonlPath &&
                String(row.info.allMessagesText).includes("healthyneedle"),
            ) &&
            records.some(
              (row: any) =>
                row.info.path === child.layout.jsonlPath &&
                String(row.info.allMessagesText).includes("childbodytoken"),
            )
          );
        }, "parent and child Full verification");
        assert.deepEqual(
          state
            .rows()
            .map((row: any) => row.record.info.path),
          [parent.layout.jsonlPath],
        );

        forgotten.length = 0;
        breakCompanion = true;
        pickerRef.handleInput(action.key);
        const expectedNotice =
          mode === "missing"
            ? /Missing remote payload: b_companion_child\/healthyneedle\.txt/
            : /transient stat outage/;
        await waitForCompanionPlan(
          () => liveNotices.some((message) => expectedNotice.test(message)),
          `${mode} companion warning`,
        );
        breakCompanion = false;
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(
          forgotten.includes(parent.layout.filename),
          false,
          `parent body was revoked: ${forgotten.join(", ")}`,
        );
        const parentRow = state.records.find(
          (row: any) => row.info.path === parent.layout.jsonlPath,
        );
        assert.ok(parentRow);
        assert.match(parentRow.info.allMessagesText, /healthyneedle/);
        assert.ok(
          state
            .rows()
            .some(
              (row: any) =>
                row.record.info.path === parent.layout.jsonlPath,
            ),
        );
        assert.match(liveFrame, /healthy parent title/);

        if (mode === "missing") {
          const childRow = state.records.find(
            (row: any) => row.info.path === child.layout.jsonlPath,
          );
          assert.ok(childRow);
          assert.match(
            childRow.observation?.error ?? "",
            /Missing remote payload: b_companion_child\/healthyneedle\.txt/,
          );
          assert.equal(forgotten.includes(child.layout.filename), true);
          assert.ok(
            state
              .rows()
              .some(
                (row: any) =>
                  row.record.info.path === child.layout.jsonlPath,
              ),
          );
          assert.match(liveFrame, /Missing remote payload/);
        } else {
          const childRow = state.records.find(
            (row: any) => row.info.path === child.layout.jsonlPath,
          );
          assert.ok(childRow);
          assert.equal(childRow.observation?.error, undefined);
          assert.match(childRow.info.allMessagesText, /childbodytoken/);
          allowPrompt = true;
          pickerRef.handleInput(action.key);
          await waitForCompanionPlan(
            () => action.prompt.test(liveFrame),
            `${action.label} retry confirmation`,
          );
          pickerRef.handleInput("\u001b");
          await new Promise((resolve) => setTimeout(resolve, 40));
        }

        assert.equal(promptedBeforeRetry, false);
        pickerRef.handleInput("\u001b");
        await runPromise;
        assertNoRemoteMutation(f);
        assert.equal(existsSync(parent.layout.localJsonlPath), false);
        assert.equal(existsSync(child.layout.localJsonlPath), false);
        assert.equal(existsSync(parent.bodyPath), true);
        assert.equal(existsSync(child.bodyPath), true);
        assert.equal(existsSync(parent.summaryPath), true);
        assert.equal(existsSync(child.summaryPath), true);
        assert.equal(existsSync(child.companionPaths[childCompanion]!), true);
      }));
