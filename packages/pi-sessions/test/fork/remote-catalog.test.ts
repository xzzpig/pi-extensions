import {fileSnapshot} from "../../src/fork/storage/file-snapshot.ts";
import assert from "node:assert/strict";
import {
  chmodSync,
  linkSync,
  symlinkSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";

import { ambiguousRemoteParentKeys } from "./file-parent-fixture.ts";
import { runSessions } from "../../src/commands.ts";
import { FullTextStore } from "../../src/fork/full-text.ts";
import {
  createRcloneClient,
  type RcloneRunOptions,
  type RcloneClient,
} from "../../src/fork/rclone/client.ts";
import {
  assertDistinctSessionRoots,
  SessionCatalog,
} from "../../src/fork/session-catalog.ts";
import {
  planRemoteDelete,
  planRemoteRestore,
  recordRemoteRestoreProgress,
  restoreRemoteSubtree,
} from "../../src/fork/storage/remote-actions.ts";
import { invalidateCatalog } from "../../src/fork/catalog-invalidation.ts";
import {
  BrowseSummaryCache,
  isRemoteSummaryReused,
} from "../../src/fork/storage/browse-summary-cache.ts";
import { listRemoteSessions } from "../../src/fork/storage/remote-catalog.ts";
import { beginMutation } from "../../src/fork/mutation-log.ts";
import { setReadProbe, type ProbeEvent } from "../../src/fork/io-probe.ts";
import {
  ARCHIVE_DIR_ENV,
  type RcloneArchiveLocation,
} from "../../src/fork/storage/config.ts";
import {
  REMOTE_SUMMARY_VERSION,
  archiveSessionToRemote,
  remoteSessionLayout,
  serializeRemoteSummary,
  type RemoteSessionLayout,
  type RemoteSummary,
} from "../../src/fork/storage/remote.ts";
import { cwdDirName, sessionsRoot } from "../../src/paths.ts";

const FIXTURE = resolve(
  import.meta.dirname,
  "fixtures",
  "fake-rclone.mjs",
);
const CWD = "/remote-project";
const OTHER_CWD = "/other-project";
const slug = cwdDirName(CWD);
const otherSlug = cwdDirName(OTHER_CWD);
const LOCATION: RcloneArchiveLocation = {
  kind: "rclone",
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
  baseEnv: NodeJS.ProcessEnv;
}

interface Invocation {
  argv: string[];
  command: string;
  args: string[];
  cwd: string;
}

async function withFixture(
  fn: (fixture: Fixture) => Promise<void> | void,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "remote-catalog-"));
  const savedEnv = { ...process.env };
  const agentDir = join(dir, "agent");
  mkdirSync(join(agentDir, "sessions"), { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env[ARCHIVE_DIR_ENV] = "rclone://nas/pi-sessions";
  const fakeRoot = join(dir, "fake-remote");
  mkdirSync(fakeRoot, { recursive: true });
  const cli = join(dir, "fake-rclone");
  writeFileSync(cli, readFileSync(FIXTURE));
  chmodSync(cli, 0o755);
  const log = join(dir, "invocations.jsonl");
  const fixture: Fixture = {
    dir,
    agentDir,
    fakeRoot,
    cli,
    log,
    baseEnv: { FAKE_RCLONE_ROOT: fakeRoot, FAKE_RCLONE_LOG: log },
  };
  try {
    await fn(fixture);
  } finally {
    for (const key of Object.keys(process.env))
      if (!(key in savedEnv)) delete process.env[key];
    for (const [key, value] of Object.entries(savedEnv))
      process.env[key] = value;
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeClient(
  fixture: Fixture,
  extraEnv: NodeJS.ProcessEnv = {},
): RcloneClient {
  return createRcloneClient({
    command: fixture.cli,
    env: { ...fixture.baseEnv, ...extraEnv },
    timeoutMs: 20_000,
  });
}

function installFakeRcloneOnPath(
  fixture: Fixture,
  extraEnv: NodeJS.ProcessEnv = {},
): void {
  const binDir = join(fixture.dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const cli = join(binDir, "rclone");
  writeFileSync(cli, readFileSync(FIXTURE));
  chmodSync(cli, 0o755);
  process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
  process.env.FAKE_RCLONE_ROOT = fixture.fakeRoot;
  process.env.FAKE_RCLONE_LOG = fixture.log;
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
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
    const timestamp = new Date(
      Date.UTC(2025, 0, 1, 0, 0, index + 1),
    ).toISOString();
    lines.push(
      JSON.stringify({
        type: "message",
        id: `m${index + 1}`,
        parentId: index === 0 ? null : `m${index}`,
        timestamp,
        message: { role: index % 2 === 0 ? "user" : "assistant", content: text },
      }),
    );
  });
  return `${lines.join("\n")}\n`;
}

function seedLive(
  filename: string,
  id: string,
  messages: readonly string[] = ["hello"],
  cwd = CWD,
): string {
  const file = join(sessionsRoot(), cwdDirName(cwd), filename);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, sessionText(id, messages, cwd));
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
  name?: string | null;
  parentSessionPath?: string | null;
  archivedAt?: string;
  modified?: string;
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
  const cwd = options.cwd ?? (slugName === otherSlug ? OTHER_CWD : CWD);
  const messages = options.messages ?? ["hello"];
  const body = sessionText(id, messages, cwd);
  const bodyPath = remoteLocal(fixture, layout.jsonlPath);
  mkdirSync(dirname(bodyPath), { recursive: true });
  writeFileSync(bodyPath, body);
  const companionEntries: RemoteSummary["companions"] = [];
  for (const [relativePath, content] of Object.entries(
    options.companions ?? {},
  )) {
    const path = join(dirname(bodyPath), ...relativePath.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    companionEntries.push({
      path: relativePath,
      size: Buffer.byteLength(content),
    });
  }
  const baseSummary: RemoteSummary = {
    version: REMOTE_SUMMARY_VERSION,
    id,
    idPresent: true,
    idNegativeZero: false,
    name: options.name ?? null,
    cwd,
    parentSessionPath: options.parentSessionPath ?? null,
    parentPresent: options.parentSessionPath !== undefined,
    firstEntryId: "m1",
    firstMessage: messages[0] ?? null,
    created: "2025-01-01T00:00:00.000Z",
    modified: options.modified ?? "2025-01-02T00:00:00.000Z",
    archivedAt: options.archivedAt ?? "2025-02-01T00:00:00.000Z",
    messageCount: messages.length,
    jsonl: { path: layout.jsonlRelative, size: Buffer.byteLength(body) },
    companions: companionEntries,
  };
  const summary: RemoteSummary = {
    ...baseSummary,
    ...options.summary,
  };
  const summaryPath = remoteLocal(fixture, layout.summaryPath);
  if (options.writeSummary !== false) {
    writeFileSync(
      summaryPath,
      options.rawSummary ?? serializeRemoteSummary(summary),
    );
  }
  return { layout, summary, body, bodyPath, summaryPath };
}

function seedOrphanSummary(
  fixture: Fixture,
  filename: string,
  id: string,
): void {
  const layout = remoteSessionLayout(LOCATION, { slug, filename });
  const summary: RemoteSummary = {
    version: REMOTE_SUMMARY_VERSION,
    id,
    idPresent: true,
    idNegativeZero: false,
    name: "orphan",
    cwd: CWD,
    parentSessionPath: null,
    parentPresent: false,
    firstEntryId: "m1",
    firstMessage: "orphan",
    created: "2025-01-01T00:00:00.000Z",
    modified: "2025-01-02T00:00:00.000Z",
    archivedAt: "2025-02-01T00:00:00.000Z",
    messageCount: 1,
    jsonl: { path: layout.jsonlRelative, size: 10 },
    companions: [],
  };
  const summaryPath = remoteLocal(fixture, layout.summaryPath);
  mkdirSync(dirname(summaryPath), { recursive: true });
  writeFileSync(summaryPath, serializeRemoteSummary(summary));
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

function fakeCtx(
  mode: "print" | "tui",
  select?: (labels: string[]) => string | undefined,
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
    mode,
    cwd: CWD,
    sessionManager: { getSessionFile: () => undefined },
    ui: {
      notify: (message: string) => notices.push(message),
      select: async (_title: string, labels: string[]) => {
        shown = labels;
        return select?.(labels);
      },
    },
    switchSession: async (path: string) => {
      switched.push(path);
      return { cancelled: false };
    },
  } as unknown as ExtensionCommandContext;
  return { ctx, switched, notices, labels: () => shown };
}

test("active browsing makes zero remote calls and remote root checks pass", () =>
  withFixture(async (fixture) => {
    const live = seedLive(`live_${"active"}.jsonl`, "live-id", [
      "active title",
    ]);
    seedRemoteSession(fixture, {
      filename: `a_${"remote-id"}.jsonl`,
      id: "remote-id",
      messages: ["remote title"],
    });
    assert.doesNotThrow(() => assertDistinctSessionRoots());
    clearLog(fixture);
    const missingClient = createRcloneClient({
      command: join(fixture.dir, "missing-rclone"),
      env: fixture.baseEnv,
    });
    const warnings: string[] = [];
    const rows = await new SessionCatalog().load("current", CWD, {
      sources: ["live"],
      archiveFilter: "active",
      remoteClient: missingClient,
      onWarning: (message) => warnings.push(message),
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.archived, false);
    assert.equal(rows[0]?.rawId, "live-id");
    assert.equal(rows[0]?.info.path, live);
    assert.equal(rows[0]?.info.firstMessage, "active title");
    assert.deepEqual(warnings, []);
    assert.deepEqual(readInvocations(fixture), []);
    const store = new FullTextStore({ remoteClient: missingClient });
    assert.equal(await store.scan(rows[0]!), "active title");
    assert.equal(
      store.project([rows[0]!], true)[0]?.info.allMessagesText,
      "active title",
    );
    assert.deepEqual(readInvocations(fixture), []);
  }));

test("current scope limits remote calls to the current slug and batches summaries", () =>
  withFixture(async (fixture) => {
    for (let index = 0; index < 12; index++)
      seedRemoteSession(fixture, {
        filename: `a_${String(index).padStart(2, "0")}.jsonl`,
        id: `current-${index}`,
        messages: [`title ${index}`],
      });
    for (const index of [0, 1])
      seedRemoteSession(fixture, {
        slug: otherSlug,
        filename: `b_${index}.jsonl`,
        id: `other-${index}`,
        messages: [`other ${index}`],
      });
    const client = makeClient(fixture);
    const originalCat = client.cat.bind(client);
    let inFlight = 0;
    let maxConcurrent = 0;
    let catCalls = 0;
    client.cat = async (
      remotePath: string,
      options: RcloneRunOptions = {},
    ): Promise<string> => {
      catCalls++;
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return await originalCat(remotePath, options);
      } finally {
        inFlight--;
      }
    };
    const progress: Array<{ loaded: number; total: number; phase: string }> =
      [];
    const warnings: string[] = [];
    const catalog = new SessionCatalog();
    const rows = await catalog.load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: client,
      onProgress: (_records, value) => progress.push(value),
      onWarning: (message) => warnings.push(message),
    });
    assert.deepEqual(warnings, []);
    assert.equal(rows.length, 12);
    assert.equal(catCalls, 12);
    assert.ok(maxConcurrent > 1, `expected batched concurrency, got ${maxConcurrent}`);
    assert.ok(
      maxConcurrent <= 10,
      `expected at most 10 concurrent summaries, got ${maxConcurrent}`,
    );
    assert.deepEqual(
      progress
        .filter((item) => item.phase === "archive")
        .map((item) => [item.loaded, item.total]),
      [
        [10, 12],
        [12, 12],
      ],
    );
    assert.deepEqual(
      rows.map((row) => row.rawId).sort(),
      Array.from({ length: 12 }, (_, index) => `current-${index}`).sort(),
    );
    for (const row of rows) {
      assert.equal(row.archived, true);
      assert.equal(row.actionable, true);
      assert.ok(fileSnapshot(row?.observation)?.summary);
      assert.ok(row.info.path.startsWith(`${LOCATION.target}/${slug}/`));
      assert.equal(row.physicalIdentity, undefined);
    }
    const invocations = readInvocations(fixture);
    const lsjson = invocations.filter((entry) => entry.command === "lsjson");
    assert.equal(lsjson.length, 1);
    assert.equal(lsjson[0]?.args.at(-1), `${LOCATION.target}/${slug}`);
    assert.ok(lsjson[0]?.args.includes("--recursive"));
    assert.ok(lsjson[0]?.args.includes("--files-only"));
    assert.equal(
      invocations.some((entry) =>
        entry.argv.some((arg) => arg.includes(otherSlug)),
      ),
      false,
    );
    assert.equal(
      invocations.some((entry) => entry.command === "cat" && entry.args.at(-1)?.endsWith(".jsonl")),
      false,
    );
    assert.equal(
      invocations.some(
        (entry) => entry.command === "copyto" || entry.command === "deletefile",
      ),
      false,
    );

    clearLog(fixture);
    const snapshot = await catalog.load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: client,
    });
    assert.equal(snapshot.length, 12);
    assert.deepEqual(readInvocations(fixture), []);
    assert.equal(catCalls, 12);

    const allCatalog = new SessionCatalog();
    const allRows = await allCatalog.load("all", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: client,
    });
    assert.equal(allRows.length, 14);
    const allInvocations = readInvocations(fixture);
    assert.ok(
      allInvocations.some(
        (entry) =>
          entry.command === "lsjson" &&
          entry.args.includes("--dirs-only") &&
          entry.args.at(-1) === LOCATION.target,
      ),
    );
    assert.ok(
      allRows.some((row) => row.info.path.includes(`${otherSlug}/`)),
    );
  }));

test("abnormal remote rows are non-actionable, never download bodies, and ignore orphan summaries", () =>
  withFixture(async (fixture) => {
    const valid = seedRemoteSession(fixture, {
      filename: "a_valid.jsonl",
      id: "valid-id",
      messages: ["valid title"],
    });
    const missingSummary = seedRemoteSession(fixture, {
      filename: "b_missing.jsonl",
      id: "missing-id",
      messages: ["missing summary"],
      writeSummary: false,
    });
    const invalidSummary = seedRemoteSession(fixture, {
      filename: "c_invalid.jsonl",
      id: "invalid-id",
      messages: ["invalid summary"],
      rawSummary: "{not json\n",
    });
    const missingCompanion = seedRemoteSession(fixture, {
      filename: "d_companion.jsonl",
      id: "companion-id",
      messages: ["missing companion"],
      summary: {
        companions: [{ path: "d_companion/notes.txt", size: 5 }],
      },
    });
    const sizeMismatch = seedRemoteSession(fixture, {
      filename: "e_size.jsonl",
      id: "size-id",
      messages: ["size mismatch"],
      summary: {
        jsonl: { path: "e_size.jsonl", size: 999999 },
      },
    });
    const incompleteRun = seedRemoteSession(fixture, {
      filename: "f_incomplete-run.jsonl",
      id: "incomplete-run-id",
      messages: ["incomplete subagent manifest"],
      companions: {
        "subagent-artifacts/orphanrun_input.md": "unowned input\n",
      },
    });
    seedOrphanSummary(fixture, "g_orphan.jsonl", "orphan-id");

    const client = makeClient(fixture);
    const catalog = new SessionCatalog();
    const rows = await catalog.load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: client,
    });
    assert.equal(rows.length, 6);
    const byPath = new Map(rows.map((row) => [row.info.path, row]));
    const validRow = byPath.get(valid.layout.jsonlPath);
    assert.ok(validRow);
    assert.equal(validRow.actionable, true);
    assert.equal(fileSnapshot(validRow?.observation)?.summary?.id, "valid-id");

    const expectations: Array<[string, RegExp]> = [
      [missingSummary.layout.jsonlPath, /Missing remote summary metadata/],
      [invalidSummary.layout.jsonlPath, /Invalid remote summary/],
      [missingCompanion.layout.jsonlPath, /Missing remote payload: d_companion\/notes\.txt/],
      [sizeMismatch.layout.jsonlPath, /does not match summary size/],
      [
        incompleteRun.layout.jsonlPath,
        /without subagent-artifacts\/orphanrun_meta\.json/,
      ],
    ];
    for (const [path, pattern] of expectations) {
      const row = byPath.get(path);
      assert.ok(row, path);
      assert.equal(row.actionable, false);
      assert.equal(fileSnapshot(row?.observation)?.summary, undefined);
      assert.match(row.observation?.error ?? "", pattern);
      assert.match(row.info.name ?? "", /\.jsonl/);
      assert.match(row.info.name ?? "", pattern);
    }
    assert.equal(
      rows.some((row) => row.info.path.includes("g_orphan")),
      false,
    );

    const invocations = readInvocations(fixture);
    assert.equal(
      invocations.some((entry) => entry.command === "copyto"),
      false,
    );
    assert.equal(
      invocations.some(
        (entry) => entry.command === "cat" && entry.args.at(-1)?.endsWith(".jsonl"),
      ),
      false,
    );
    assert.equal(
      invocations.some(
        (entry) =>
          entry.command === "cat" &&
          entry.args.at(-1)?.includes("orphanrun_meta.json"),
      ),
      false,
    );
    assert.equal(
      invocations.some((entry) => entry.args.some((arg) => arg.includes("g_orphan"))),
      false,
    );

    const store = new FullTextStore({ remoteClient: client });
    const before = readInvocations(fixture).length;
    for (const path of expectations.map(([value]) => value)) {
      const row = byPath.get(path)!;
      assert.equal(await store.scan(row), undefined);
      assert.equal(store.has(row), false);
      assert.equal(store.size, 0);
      assert.equal(
        store.project([row], true)[0]?.info.allMessagesText,
        row.titleText,
      );
    }
    assert.equal(readInvocations(fixture).length, before);

    installFakeRcloneOnPath(fixture);
    clearLog(fixture);
    const abnormalPath = missingSummary.layout.jsonlPath;
    const fallback = fakeCtx("print", (labels) =>
      labels.find((label) => label.includes("b_missing.jsonl")),
    );
    await runSessions({} as ExtensionAPI, fallback.ctx, "archived");
    assert.deepEqual(fallback.switched, []);
    assert.ok(
      fallback.notices.some(
        (message) =>
          message.includes("Cannot open") &&
          message.includes("b_missing.jsonl"),
      ),
      JSON.stringify(fallback.notices),
    );
    assert.equal(
      readInvocations(fixture).some(
        (entry) => entry.command === "cat" && entry.args.at(-1) === abnormalPath,
      ),
      false,
    );
  }));

test("existing raw-ID dedup and archived twin hiding apply to remote rows", () =>
  withFixture(async (fixture) => {
    const sameFile = "a_same.jsonl";
    seedLive(sameFile, "same-id", ["live same"]);
    seedRemoteSession(fixture, {
      filename: sameFile,
      id: "same-id",
      messages: ["remote same"],
    });
    const remoteOnly = seedRemoteSession(fixture, {
      filename: "b_remote.jsonl",
      id: "remote-only",
      messages: ["remote only"],
    });
    seedLive("different.jsonl", "live-different", ["live different"]);
    seedRemoteSession(fixture, {
      filename: "different.jsonl",
      id: "remote-different",
      messages: ["remote different"],
    });
    seedRemoteSession(fixture, {
      filename: "dup1.jsonl",
      id: "dup-id",
      messages: ["dup one"],
    });
    seedRemoteSession(fixture, {
      filename: "dup2.jsonl",
      id: "dup-id",
      messages: ["dup two"],
    });

    clearLog(fixture);
    const client = makeClient(fixture);
    const active = await new SessionCatalog().load("current", CWD, {
      sources: ["live"],
      archiveFilter: "active",
      remoteClient: client,
    });
    assert.deepEqual(
      active.map((row) => row.rawId).sort(),
      ["live-different", "same-id"],
    );
    assert.deepEqual(readInvocations(fixture), []);

    const archived = await new SessionCatalog().load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: client,
    });
    assert.deepEqual(
      archived.map((row) => row.rawId).sort(),
      ["dup-id", "remote-different", "remote-only"],
    );
    assert.ok(
      archived.some((row) => row.info.path === remoteOnly.layout.jsonlPath),
    );

    const all = await new SessionCatalog().load("current", CWD, {
      sources: ["live", "archive"],
      archiveFilter: "all",
      remoteClient: client,
    });
    const sameRows = all.filter((row) => row.rawId === "same-id");
    assert.equal(sameRows.length, 1);
    assert.equal(sameRows[0]?.archived, false);
    assert.equal(sameRows[0]?.info.path, join(sessionsRoot(), slug, sameFile));
    assert.equal(
      all.filter((row) => row.rawId === "dup-id").length,
      1,
    );
    assert.equal(
      all.some((row) => row.rawId === "remote-different"),
      true,
    );
  }));

test("remote Full reads chunks progressively and cancellation releases in-flight body", () =>
  withFixture(async (fixture) => {
    const bigTail = `prefix 🌊 ${"x".repeat(150_000)} needle-tail`;
    const seeded = seedRemoteSession(fixture, {
      filename: "big.jsonl",
      id: "big-id",
      messages: ["big title", bigTail],
    });
    const catalog = new SessionCatalog();
    const client = makeClient(fixture);
    const [row] = await catalog.load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: client,
    });
    assert.ok(row);
    assert.equal(row.info.path, seeded.layout.jsonlPath);

    clearLog(fixture);
    const stream = client.catStream.bind(client);
    let chunks = 0;
    let splitUtf8 = false;
    client.catStream = (path, consume, options) =>
      stream(
        path,
        (chunk) => {
          chunks++;
          const at = chunk.indexOf(0xf0);
          if (at < 0) return consume(chunk);
          splitUtf8 = true;
          consume(chunk.subarray(0, at + 1));
          consume(chunk.subarray(at + 1));
        },
        options,
      );
    const store = new FullTextStore({ remoteClient: client });
    const expected = `big title ${bigTail}`;
    assert.equal(await store.scan(row), expected);
    assert.ok(splitUtf8 && chunks > 1);
    assert.deepEqual(
      readInvocations(fixture).map((call) => call.command),
      ["cat"],
    );
    assert.equal(store.has(row), true);
    assert.equal(store.project([row], true)[0]?.info.allMessagesText, expected);
    assert.ok(row.archiveRef);
    const revised={...row,archiveRef:{...row.archiveRef,revision:'different-summary'}};
    assert.equal(store.has(revised),false);
    assert.equal(store.project([revised],true)[0]?.info.allMessagesText,row.titleText);
    assert.equal(store.verifyCached(revised),false);
    assert.equal(store.has(row),true);
    assert.equal(
      store.project([row], false)[0]?.info.allMessagesText,
      row.titleText,
    );
    assert.equal(row.info.allMessagesText, row.titleText);
    store.clear();
    assert.equal(store.size, 0);
    assert.equal(store.has(row), false);

    clearLog(fixture);
    const slowClient = makeClient(fixture, {
      FAKE_RCLONE_HOOK_COMMAND: "cat",
      FAKE_RCLONE_HOOK_ACTION: "wait",
      FAKE_RCLONE_HOOK_TARGET: join(fixture.dir, "hold-cat-open"),
    });
    const slowStore = new FullTextStore({ remoteClient: slowClient });
    const controller = new AbortController();
    let startedReading!: () => void;
    const first = new Promise<void>((resolve) => {
      startedReading = resolve;
    });
    const slowStream = slowClient.catStream.bind(slowClient);
    slowClient.catStream = (path, consume, options) =>
      slowStream(
        path,
        (chunk) => {
          consume(chunk);
          startedReading();
        },
        options,
      );
    const scan = slowStore.scan(row, { signal: controller.signal });
    await Promise.race([first, scan]);
    assert.deepEqual(
      readInvocations(fixture).map((call) => call.command),
      ["cat"],
    );
    assert.equal(slowStore.size, 0);
    const started = Date.now();
    controller.abort();
    await assert.rejects(scan, { name: "AbortError" });
    assert.ok(Date.now() - started < 3_000);
    assert.equal(slowStore.size, 0);
    assert.equal(slowStore.has(row), false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(slowStore.size, 0);
  }));

test("remote Full refuses truncated, oversized and unsuccessful streams without caching", () =>
  withFixture(async (fixture) => {
    const seeded = seedRemoteSession(fixture, {
      filename: "stream.jsonl",
      messages: ["needle"],
    });
    const client = makeClient(fixture);
    const [row] = await new SessionCatalog().load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: client,
    });
    assert.ok(row);
    const store = new FullTextStore({ remoteClient: client });
    writeFileSync(seeded.bodyPath, seeded.body.slice(0, -1));
    await assert.rejects(store.scan(row), /ended before/);
    writeFileSync(seeded.bodyPath, seeded.body + "extra");
    await assert.rejects(store.scan(row), /exceeded/);
    assert.equal(store.size, 0);
    writeFileSync(seeded.bodyPath, seeded.body);
    const failing = new FullTextStore({
      remoteClient: makeClient(fixture, {
        FAKE_RCLONE_HOOK_COMMAND: "cat",
        FAKE_RCLONE_HOOK_ACTION: "wait",
        FAKE_RCLONE_HOOK_TIMEOUT_MS: "1",
        FAKE_RCLONE_HOOK_TARGET: join(fixture.dir, "missing"),
      }),
    });
    await assert.rejects(failing.scan(row), /test gate timed out/);
    assert.equal(failing.size, 0);
    const timeout = new FullTextStore({
      remoteClient: createRcloneClient({
        command: fixture.cli,
        env: {
          ...fixture.baseEnv,
          FAKE_RCLONE_SLEEP_COMMAND: "cat",
          FAKE_RCLONE_SLEEP_MS: "5000",
        },
        timeoutMs: 500,
      }),
    });
    await assert.rejects(timeout.scan(row), { kind: "timeout" });
    assert.equal(timeout.size, 0);
    const stream = client.catStream.bind(client);
    client.catStream = async (...args) => {
      await stream(...args);
      store.clear();
    };
    assert.equal(await store.scan(row), undefined);
    assert.equal(store.size, 0);
  }));

test("remote Full cache refreshes on observed attributes and late scans stay scoped", () =>
  withFixture(async (fixture) => {
    const oldBody = sessionText("replacement-id", ["refresh title", "oldneedle"]);
    const seeded = seedRemoteSession(fixture, {
      filename: "refresh.jsonl",
      id: "replacement-id",
      messages: ["refresh title", "oldneedle"],
    });
    assert.equal(Buffer.byteLength(oldBody), Buffer.byteLength(seeded.body));
    const client = makeClient(fixture);
    const catalog = new SessionCatalog();
    const load = () =>
      catalog.load("current", CWD, {
        sources: ["archive"],
        archiveFilter: "archived",
        remoteClient: client,
      });
    const [oldRow] = await load();
    assert.ok(fileSnapshot(oldRow?.observation)?.jsonl?.version);

    let releaseOld!: () => void;
    let capturedOld!: () => void;
    const oldChunk = new Promise<void>((resolve) => {
      capturedOld = resolve;
    });
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const originalCat = client.catStream.bind(client);
    let delayed = false;
    client.catStream = async (path, consume, options) => {
      await originalCat(path, consume, options);
      if (!delayed) {
        delayed = true;
        capturedOld();
        await oldGate;
      }
    };

    const store = new FullTextStore({ remoteClient: client });
    const oldScan = store.scan(oldRow!);
    await oldChunk;
    const newBody = sessionText("replacement-id", ["refresh title", "newneedle"]);
    assert.equal(Buffer.byteLength(oldBody), Buffer.byteLength(newBody));
    const replacement = `${seeded.bodyPath}.replacement`;
    writeFileSync(replacement, newBody);
    renameSync(replacement, seeded.bodyPath);
    catalog.forgetRemote();
    const [newRow] = await load();
    assert.ok(newRow);
    assert.equal(fileSnapshot(newRow?.observation)?.jsonl?.size, fileSnapshot(oldRow!.observation)?.jsonl?.size);
    assert.notEqual(
      fileSnapshot(newRow?.observation)?.jsonl?.version,
      fileSnapshot(oldRow!.observation)?.jsonl?.version,
    );
    store.prune([newRow]);
    assert.equal(store.has(newRow), false);
    const newScan = await store.scan(newRow);
    assert.match(newScan ?? "", /newneedle/);
    assert.doesNotMatch(newScan ?? "", /oldneedle/);
    releaseOld();
    assert.match((await oldScan) ?? "", /oldneedle/);
    const projection = store.project([newRow], true)[0];
    assert.match(projection?.info.allMessagesText ?? "", /newneedle/);
    assert.doesNotMatch(projection?.info.allMessagesText ?? "", /oldneedle/);
    assert.equal(store.has(newRow), true);
    store.forgetText([newRow.info.path]);
    assert.equal(store.has(newRow), false);
  }));

test("remote Full on a stable mounted catalog does not prune per body", (t) =>
  withFixture(async (fixture) => {
    const prune = t.mock.method(FullTextStore.prototype, "prune");
    let initialPrunes = 0;
    seedRemoteSession(fixture, {
      filename: "second.jsonl",
      id: "second-id",
      messages: ["second title", "another needle"],
    });
    seedRemoteSession(fixture, {
      filename: "picker.jsonl",
      id: "picker-id",
      messages: ["picker title", "hidden body needle"],
    });
    installFakeRcloneOnPath(fixture);
    clearLog(fixture);
    let stage = 0;
    const theme = {
      fg: (_: string, value: string) => value,
      bg: (_: string, value: string) => value,
      bold: (value: string) => value,
    };
    const bindings = {
      matches: (data: string, action: string) =>
        (action === "tui.select.cancel" && data === "\u001b") ||
        (action === "app.tools.expand" && data === "\u000f"),
    };
    const ctx = {
      mode: "tui",
      cwd: CWD,
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        custom: (factory: Function) =>
          new Promise<void>((done) => {
            let picker: {
              render(width: number): string[];
              handleInput(data: string): void;
            };
            let queued = false;
            const tui = {
              requestRender() {
                if (queued) return;
                queued = true;
                setTimeout(() => {
                  queued = false;
                  const frame = picker.render(120).join("\n");
                  if (
                    stage === 0 &&
                    !frame.includes("Loading") &&
                    frame.includes("picker title")
                  ) {
                    initialPrunes = prune.mock.callCount();
                    stage = 1;
                    picker.handleInput("needle");
                    picker.handleInput("\u000f");
                  } else if (
                    stage === 1 &&
                    frame.includes("Text: Full") &&
                    frame.includes("second title") &&
                    frame.includes("picker title")
                  ) {
                    stage = 2;
                    picker.handleInput("\u001b");
                  }
                }, 16);
              },
            };
            picker = factory(tui, theme, bindings, done);
            picker.render(120);
            setTimeout(() => picker.handleInput("\u001b"), 5000).unref();
          }),
      },
    } as unknown as ExtensionCommandContext;
    await runSessions({} as ExtensionAPI, ctx, "archived");
    assert.equal(stage, 2);
    assert.ok(initialPrunes > 0);
    assert.equal(prune.mock.callCount(), initialPrunes);
    const invocations = readInvocations(fixture);
    assert.ok(
      invocations.some(
        (entry) =>
          entry.command === "cat" &&
          entry.args.at(-1)?.endsWith(".jsonl") === true,
      ),
      "mounted Full should read the remote body",
    );
  }));

test("offline remote leaves active rows usable in catalog and fallback", () =>
  withFixture(async (fixture) => {
    seedLive("live_offline.jsonl", "offline-live", ["offline active title"]);
    seedRemoteSession(fixture, {
      filename: "remote_offline.jsonl",
      id: "offline-remote",
      messages: ["offline remote title"],
    });
    installFakeRcloneOnPath(fixture, {
      FAKE_RCLONE_FAIL_COMMAND: "lsjson",
      FAKE_RCLONE_FAIL_MATCH: LOCATION.target,
      FAKE_RCLONE_FAIL_STDERR: "lookup nas: no such host",
      FAKE_RCLONE_FAIL_EXIT: "1",
    });

    clearLog(fixture);
    const active = fakeCtx("print", () => undefined);
    await runSessions({} as ExtensionAPI, active.ctx, "active");
    assert.equal(active.labels().length, 1);
    assert.match(active.labels()[0] ?? "", /offline active title/);
    assert.deepEqual(active.notices, []);
    assert.deepEqual(readInvocations(fixture), []);

    clearLog(fixture);
    const browsing = fakeCtx("print", () => undefined);
    await runSessions({} as ExtensionAPI, browsing.ctx, "");
    assert.equal(browsing.labels().length, 1);
    assert.match(browsing.labels()[0] ?? "", /offline active title/);
    assert.equal(
      browsing.notices.some((message) => /authentication|Failed to load remote archive/i.test(message)),
      true,
      JSON.stringify(browsing.notices),
    );
    assert.equal(
      browsing.notices.includes("No sessions found"),
      false,
    );
    assert.ok(readInvocations(fixture).length > 0);
    assert.equal(
      readInvocations(fixture).some(
        (entry) => entry.command === "cat" && entry.args.at(-1)?.endsWith(".jsonl"),
      ),
      false,
    );

    clearLog(fixture);
    const archived = fakeCtx("print", () => undefined);
    await runSessions({} as ExtensionAPI, archived.ctx, "archived");
    assert.equal(
      archived.notices.some((message) => /Failed to load sessions/i.test(message)),
      true,
      JSON.stringify(archived.notices),
    );
    assert.equal(archived.notices.includes("No sessions found"), false);
    assert.deepEqual(archived.labels(), []);
  }));

test("remote rows resolve relative parent references across agent roots", () =>
  withFixture(async (fixture) => {
    const parent = seedRemoteSession(fixture, {
      filename: "a_parent.jsonl",
      id: "parent-id",
      messages: ["parent title"],
    });
    const externalParent = join(
      fixture.dir,
      "agent-a",
      "sessions",
      slug,
      "a_parent.jsonl",
    );
    mkdirSync(dirname(externalParent), { recursive: true });
    writeFileSync(externalParent, sessionText("external-parent", [], CWD));
    seedRemoteSession(fixture, {
      filename: "b_child.jsonl",
      id: "child-id",
      messages: ["child title"],
      parentSessionPath: externalParent,
    });
    const unmatchedExternal = join(
      fixture.dir,
      "agent-a",
      "sessions",
      slug,
      "z_missing.jsonl",
    );
    writeFileSync(unmatchedExternal, sessionText("external-missing", ["x"], CWD));
    seedRemoteSession(fixture, {
      filename: "c_unmatched.jsonl",
      id: "unmatched-child",
      messages: ["unmatched child"],
      parentSessionPath: unmatchedExternal,
    });

    const probeEvents: ProbeEvent[] = [];
    const stop = setReadProbe((event) => probeEvents.push(event));
    let rows: Awaited<ReturnType<SessionCatalog["load"]>> = [];
    try {
      rows = await new SessionCatalog().load("current", CWD, {
        sources: ["archive"],
        archiveFilter: "archived",
        remoteClient: makeClient(fixture),
      });
    } finally {
      stop();
    }
    assert.equal(
      probeEvents.some(
        (event) =>
          event.path === externalParent &&
          (event.kind === "readStart" || event.kind === "firstEntry"),
      ),
      false,
    );
    assert.equal(rows.length, 3);
    const parentRow = rows.find((row) => row.rawId === "parent-id")!;
    const childRow = rows.find((row) => row.rawId === "child-id")!;
    const unmatchedRow = rows.find((row) => row.rawId === "unmatched-child")!;
    assert.equal(parentRow.info.path, parent.layout.jsonlPath);
    assert.equal(childRow.relation, "fork");
    assert.equal(childRow.resolvedParentPath, parent.layout.jsonlPath);
    assert.equal(childRow.info.parentSessionPath, externalParent);
    assert.equal(unmatchedRow.relation, undefined);
    assert.equal(unmatchedRow.resolvedParentPath, null);
    assert.equal(unmatchedRow.info.parentSessionPath, unmatchedExternal);
  }));

test("remote invalidation refreshes cached empty and populated memberships for uploads to new slugs", () =>
  withFixture(async (fixture) => {
    const client = makeClient(fixture);
    const catalog = new SessionCatalog();
    assert.deepEqual(
      await catalog.load("all", CWD, {
        sources: ["archive"],
        archiveFilter: "archived",
        remoteClient: client,
      }),
      [],
    );
    const recordUpload = async (file: string): Promise<void> => {
      const uploaded = await archiveSessionToRemote(client, LOCATION, file);
      const mutation = beginMutation();
      for (const path of [
        uploaded.source,
        uploaded.uploaded.jsonl,
        uploaded.uploaded.summary,
        ...uploaded.uploaded.companions,
      ])
        mutation.recordTouched(path);
      invalidateCatalog(catalog, mutation.endMutation());
    };
    const newSlugSession = seedLive(
      "a_new_slug.jsonl",
      "new-slug-id",
      ["new slug"],
      OTHER_CWD,
    );
    await recordUpload(newSlugSession);
    const first = await catalog.load("all", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: client,
    });
    assert.ok(first.some((row) => row.rawId === "new-slug-id"));

    const sameSlugSession = seedLive("b_same_slug.jsonl", "same-slug-id");
    await recordUpload(sameSlugSession);
    const second = await catalog.load("all", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: client,
    });
    assert.ok(second.some((row) => row.rawId === "new-slug-id"));
    assert.ok(second.some((row) => row.rawId === "same-slug-id"));
  }));

test("empty current remote snapshots and restored live slug membership are invalidated", () =>
  withFixture(async (fixture) => {
    const client = makeClient(fixture);
    const catalog = new SessionCatalog();
    assert.deepEqual(
      await catalog.load("current", CWD, {
        sources: ["archive"],
        archiveFilter: "archived",
        remoteClient: client,
      }),
      [],
    );
    const currentRemote = seedRemoteSession(fixture, {
      filename: "a_current.jsonl",
      id: "current-after-empty",
      messages: ["current after empty"],
    });
    catalog.forgetRemote();
    const currentRows = await catalog.load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: client,
    });
    assert.ok(currentRows.some((row) => row.rawId === "current-after-empty"));
    assert.equal(currentRemote.layout.slug, slug);

    rmSync(currentRemote.bodyPath);
    const pathInvalidated = new SessionCatalog();
    assert.deepEqual(
      await pathInvalidated.load("current", CWD, {
        sources: ["archive"],
        archiveFilter: "archived",
        remoteClient: client,
      }),
      [],
    );
    const addedAfterEmpty = seedRemoteSession(fixture, {
      filename: "b_added_after_empty.jsonl",
      id: "added-after-empty",
      messages: ["added after empty"],
    });
    pathInvalidated.forget([addedAfterEmpty.layout.jsonlPath]);
    const afterPathInvalidation = await pathInvalidated.load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: client,
    });
    assert.ok(afterPathInvalidation.some((row) => row.rawId === "added-after-empty"));

    const liveCatalog = new SessionCatalog();
    assert.deepEqual(
      await liveCatalog.load("all", CWD, {
        sources: ["live"],
        archiveFilter: "active",
      }),
      [],
    );
    const restored = seedRemoteSession(fixture, {
      slug: otherSlug,
      filename: "b_restored.jsonl",
      id: "restored-new-slug",
      cwd: OTHER_CWD,
      messages: ["restored new slug"],
      summary: { modified: "2025-01-01T00:00:01.000Z" },
    });
    const outcome = await restoreRemoteSubtree(
      client,
      LOCATION,
      { slug: otherSlug, filename: "b_restored.jsonl" },
    );
    assert.equal(outcome.kind, "ok");
    if (outcome.kind !== "ok") throw new Error("Expected successful remote restore");
    const mutation = beginMutation();
    recordRemoteRestoreProgress(mutation, outcome);
    invalidateCatalog(liveCatalog, mutation.endMutation());
    const liveRows = await liveCatalog.load("all", CWD, {
      sources: ["live"],
      archiveFilter: "active",
    });
    assert.ok(liveRows.some((row) => row.rawId === "restored-new-slug"));
    assert.equal(existsSync(join(sessionsRoot(), otherSlug, "b_restored.jsonl")), true);
    assert.equal(existsSync(restored.bodyPath), false);
  }));

test("a missing managed live parent matches one exact remote candidate in mixed mode", () =>
  withFixture(async (fixture) => {
    const parent = seedRemoteSession(fixture, {
      filename: "a_remote_parent.jsonl",
      id: "remote-parent-exact",
      messages: ["remote parent"],
    });
    const missingLiveParent = join(sessionsRoot(), slug, "a_remote_parent.jsonl");
    const liveChild = seedLive("b_live_child.jsonl", "live-child", ["live child"]);
    writeFileSync(
      liveChild,
      sessionText("live-child", ["live child"], CWD, missingLiveParent),
    );
    const rows = await new SessionCatalog().load("current", CWD, {
      sources: ["live", "archive"],
      archiveFilter: "all",
      remoteClient: makeClient(fixture),
    });
    const child = rows.find((row) => row.rawId === "live-child")!;
    assert.equal(child.relation, "fork");
    assert.equal(child.resolvedParentPath, parent.layout.jsonlPath);
  }));

test("remote progress and final merges reuse bounded observations for an archived child and live-only parent", () =>
  withFixture(async (fixture) => {
    const parent = seedLive("a_live_parent.jsonl", "live-parent-id", ["live parent"]);
    const externalParent = join(
      fixture.dir,
      "other-agent",
      "sessions",
      slug,
      "a_live_parent.jsonl",
    );
    seedRemoteSession(fixture, {
      filename: "b_remote_child.jsonl",
      id: "remote-child-id",
      parentSessionPath: externalParent,
    });
    seedRemoteSession(fixture, {
      filename: "c_remote_child.jsonl",
      id: "remote-child-id-2",
      parentSessionPath: externalParent,
    });
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((event) => events.push(event));
    try {
      const progress: number[] = [];
      const rows = await new SessionCatalog().load("current", CWD, {
        sources: ["archive"],
        archiveFilter: "archived",
        remoteClient: makeClient(fixture),
        remoteBatchSize: 1,
        onProgress: (_rows, state) => progress.push(state.loaded),
      });
      assert.equal(rows.length, 2);
      assert.ok(progress.length >= 2);
      assert.equal(
        events.filter((event) => event.path === parent && event.kind === "firstEntry").length,
        1,
      );
      assert.ok(
        events.filter((event) => event.path === parent && event.kind === "header").length <= 1,
      );
    } finally {
      stop();
    }
  }));

test("archived parent and live twin share one header probe across progress and final merges", async () => {
  for (const sameId of [true, false]) {
    await withFixture(async (fixture) => {
      const remoteParentId = "remote-parent-id";
      const liveParentId = sameId ? remoteParentId : "different-live-parent-id";
      const liveParent = seedLive("a_remote_parent.jsonl", liveParentId, ["live parent"]);
      const remoteParent = seedRemoteSession(fixture, {
        filename: "a_remote_parent.jsonl",
        id: remoteParentId,
        messages: ["remote parent"],
      });
      const externalParent = join(
        fixture.dir,
        "other-agent",
        "sessions",
        slug,
        "a_remote_parent.jsonl",
      );
      seedRemoteSession(fixture, {
        filename: "b_remote_child.jsonl",
        id: "remote-child-id",
        parentSessionPath: externalParent,
      });
      const events: ProbeEvent[] = [];
      const stop = setReadProbe((event) => events.push(event));
      try {
        const progress: number[] = [];
        const rows = await new SessionCatalog().load("current", CWD, {
          sources: ["archive"],
          archiveFilter: "archived",
          remoteClient: makeClient(fixture),
          remoteBatchSize: 1,
          onProgress: (_records, state) => progress.push(state.loaded),
        });
        const child = rows.find((row) => row.rawId === "remote-child-id")!;
        assert.ok(progress.length >= 2);
        assert.equal(
          events.filter((event) => event.path === liveParent && event.kind === "header").length,
          1,
        );
        if (sameId) {
          assert.equal(child.resolvedParentPath, remoteParent.layout.jsonlPath);
          assert.equal(child.relation, "fork");
        } else {
          assert.equal(child.resolvedParentPath, null);
          assert.equal(child.relation, undefined);
        }
      } finally {
        stop();
      }
    });
  }
});

test("archived-only remote parent resolution works when the parent exists only in live sessions", () =>
  withFixture(async (fixture) => {
    const parent = seedLive("a_live_parent.jsonl", "live-parent-id", ["live parent"]);
    const externalParent = join(
      fixture.dir,
      "other-agent",
      "sessions",
      slug,
      "a_live_parent.jsonl",
    );
    seedRemoteSession(fixture, {
      filename: "b_remote_child.jsonl",
      id: "remote-child-id",
      parentSessionPath: externalParent,
    });
    const rows = await new SessionCatalog().load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: makeClient(fixture),
    });
    const child = rows.find((row) => row.rawId === "remote-child-id")!;
    assert.equal(child.relation, "fork");
    assert.equal(child.resolvedParentPath, parent);
  }));

test("one fresh restore listing resolves each child once without extra root probes", () =>
  withFixture(async (fixture) => {
    const root = seedRemoteSession(fixture, {
      filename: "a_root.jsonl",
      id: "root",
      companions: { "a_root/file.txt": "note" },
    });
    const child = seedRemoteSession(fixture, {
      filename: "b_child.jsonl",
      id: "child",
      parentSessionPath: root.layout.jsonlPath,
    });
    const leaf = seedRemoteSession(fixture, {
      filename: "c_leaf.jsonl",
      id: "leaf",
      parentSessionPath: child.layout.jsonlPath,
    });
    clearLog(fixture);
    const observed: string[] = [];
    const stop = setReadProbe((event) => {
      if (event.kind === "parentResolution") observed.push(event.path);
    });
    try {
      const plan = await planRemoteRestore(makeClient(fixture), LOCATION, {
        slug,
        filename: "a_root.jsonl",
      });
      assert.ok(plan.kind === "ok");
      assert.deepEqual(
        plan.paths,
        [root, child, leaf].map((item) => item.layout.jsonlPath),
      );
      assert.deepEqual(observed.sort(), [
        child.layout.jsonlPath,
        leaf.layout.jsonlPath,
      ]);
      const calls = readInvocations(fixture);
      assert.equal(calls.filter((c) => c.command === "lsjson").length, 1);
      assert.equal(
        calls.some((c) => c.argv.includes("--stat")),
        false,
      );
      assert.equal(
        calls.filter(
          (c) =>
            c.command === "cat" && c.argv.includes(root.layout.summaryPath),
        ).length,
        1,
      );
    } finally {
      stop();
    }
  }));

test("active ambiguity lists top-level files, checks only overlapping payloads and fails closed", (t) =>
  withFixture(async (fixture) => {
    const headers: string[] = [];
    t.after(
      setReadProbe((event) => {
        if (event.kind === "header") headers.push(event.path);
      }),
    );
    const local = seedLive("root.jsonl", "local");
    const unrelated = seedRemoteSession(fixture, {
      filename: "unrelated.jsonl",
    });
    const check = (command: string, match: string) =>
      ambiguousRemoteParentKeys(
        makeClient(fixture, {
          FAKE_RCLONE_FAIL_COMMAND: command,
          FAKE_RCLONE_FAIL_MATCH: match,
        }),
        LOCATION,
        local,
      );
    assert.deepEqual(
      await check("cat", unrelated.layout.summaryPath),
      new Set(),
    );
    assert.deepEqual(
      readInvocations(fixture).map((call) => call.command),
      ["lsjson"],
    );
    assert.deepEqual(headers, []);
    clearLog(fixture);
    const shared = seedRemoteSession(fixture, {
      filename: "root.jsonl",
      id: "other",
      companions: { "root/item.txt": "payload" },
    });
    assert.deepEqual(
      await check("cat", unrelated.layout.summaryPath),
      new Set([`${slug}/root.jsonl`]),
    );
    assert.deepEqual(headers, [local]);
    const calls = readInvocations(fixture);
    assert.deepEqual(
      calls.map((call) => call.command),
      ["lsjson", "cat", "lsjson"],
    );
    assert.ok(!calls[0]!.args.includes("--recursive"));
    assert.equal(calls[1]!.args.at(-1), shared.layout.summaryPath);
    assert.ok(calls[2]!.args.includes("--stat"));
    assert.equal(calls[2]!.args.at(-1), `${shared.layout.directory}/root/item.txt`);
    await assert.rejects(
      check("cat", shared.layout.summaryPath),
      /simulated cat failure/,
    );
    await assert.rejects(check("lsjson", slug), /simulated lsjson failure/);
    await assert.rejects(
      check("lsjson", "root/item.txt"),
      /Cannot verify .*simulated lsjson failure/,
    );
    const item = join(dirname(shared.bodyPath), "root/item.txt");
    writeFileSync(item, "wrong");
    await assert.rejects(
      check("cat", unrelated.layout.summaryPath),
      /Remote payload size mismatch/,
    );
    rmSync(item);
    await assert.rejects(
      check("cat", unrelated.layout.summaryPath),
      /Missing remote payload/,
    );
    rmSync(shared.summaryPath);
    await assert.rejects(
      check("cat", unrelated.layout.summaryPath),
      /Missing remote summary/,
    );
  }));

test("active ambiguity resolves only same-key groups including unknown identities", () =>
  withFixture(async (fixture) => {
    const root = seedLive("root.jsonl", "root");
    for (let i = 0; i < 20; i++) seedLive(`only-${i}.jsonl`, `only-${i}`);
    const headers: string[] = [];
    const groups: Array<[string, number]> = [];
    for (const name of ["same", "different", "unknown"]) {
      const filename = `${name}.jsonl`;
      seedLive(filename, name);
      seedRemoteSession(fixture, {
        filename,
        id: name === "same" ? name : "other",
        summary: name === "unknown" ? { id: null, idPresent: false } : {},
      });
    }
    const stop = setReadProbe((event) => {
      if (event.kind === "header") headers.push(event.path);
      if (event.kind === "ambiguityGroup")
        groups.push([event.path, event.count]);
    });
    try {
      const ambiguous = await ambiguousRemoteParentKeys(
        makeClient(fixture),
        LOCATION,
        root,
      );
      assert.deepEqual(
        headers.sort(),
        ["different", "same", "unknown"].map((name) =>
          join(dirname(root), `${name}.jsonl`),
        ),
      );
      assert.deepEqual(
        readInvocations(fixture).map((call) => call.command),
        ["lsjson", "cat", "cat", "cat"],
      );
      assert.deepEqual([...ambiguous].sort(), [
        `${slug}/different.jsonl`,
        `${slug}/unknown.jsonl`,
      ]);
      assert.deepEqual(
        groups.sort(),
        ["different", "same", "unknown"].map((name) => [
          `${slug}/${name}.jsonl`,
          2,
        ]),
      );
    } finally {
      stop();
    }
  }));

test("active ambiguity probes a shared physical file once across aliases", (t) =>
  withFixture(async (fixture) => {
    const root = seedLive("root.jsonl", "local");
    symlinkSync(root, join(dirname(root), "alias.jsonl"));
    linkSync(root, join(dirname(root), "hard.jsonl"));
    for (const filename of ["root.jsonl", "alias.jsonl", "hard.jsonl"]) {
      seedRemoteSession(fixture, {
        filename,
        id: filename === "alias.jsonl" ? "other" : "local",
      });
    }
    let headers = 0;
    t.after(
      setReadProbe((event) => {
        if (event.kind === "header") headers++;
      }),
    );
    const ambiguous = await ambiguousRemoteParentKeys(
      makeClient(fixture),
      LOCATION,
      root,
    );
    assert.deepEqual([...ambiguous], [`${slug}/alias.jsonl`]);
    assert.equal(headers, 1);
    assert.equal(
      readInvocations(fixture).filter((call) => call.command === "cat").length,
      3,
    );
  }));

test("a live session with a different id makes remote parent matching ambiguous for display and delete", () =>
  withFixture(async (fixture) => {
    const remoteParent = seedRemoteSession(fixture, {
      filename: "a_parent.jsonl",
      id: "remote-parent-id",
      messages: ["remote parent"],
    });
    const liveParent = seedLive("a_parent.jsonl", "live-parent-id");
    const externalParent = join(
      fixture.dir,
      "other-agent",
      "sessions",
      slug,
      "a_parent.jsonl",
    );
    seedRemoteSession(fixture, {
      filename: "b_child.jsonl",
      id: "remote-child-id",
      parentSessionPath: externalParent,
    });
    const rows = await new SessionCatalog().load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: makeClient(fixture),
    });
    const child = rows.find((row) => row.rawId === "remote-child-id")!;
    assert.equal(child.resolvedParentPath, null);
    assert.equal(child.relation, undefined);

    const plan = await planRemoteDelete(
      makeClient(fixture),
      LOCATION,
      { slug, filename: "a_parent.jsonl" },

    );
    assert.equal(plan.kind, "ok");
    if (plan.kind === "ok") assert.deepEqual(plan.paths, [remoteParent.layout.jsonlPath]);
    const restorePlan = await planRemoteRestore(
      makeClient(fixture),
      LOCATION,
      { slug, filename: "a_parent.jsonl" },
    );
    assert.deepEqual(restorePlan, { kind: "refused", reason: "live-exists" });
    assert.equal(existsSync(liveParent), true);
  }));

test("invalid archive configuration preserves live catalog rows in mixed scopes", () =>
  withFixture(async () => {
    process.env[ARCHIVE_DIR_ENV] = "relative/invalid";
    const live = seedLive("a_live.jsonl", "live-only-id");
    const catalog = new SessionCatalog();
    for (const sources of [["live"], ["live", "archive"]] as const) {
      const warnings: string[] = [];
      const rows = await catalog.load("current", CWD, {
        sources,
        archiveFilter: sources.length === 1 ? "active" : "all",
        onWarning: (message) => warnings.push(message),
      });
      assert.ok(rows.some((row) => row.info.path === live));
      if (sources.length === 2)
        assert.ok(warnings.some((message) => /Failed to load archive sessions/.test(message)));
    }
  }));

test("local active rows can match a remote parent through the relative key", () =>
  withFixture(async (fixture) => {
    const parent = seedRemoteSession(fixture, {
      filename: "a_parent.jsonl",
      id: "parent-id",
      messages: ["parent title"],
    });
    const externalParent = join(
      fixture.dir,
      "agent-a",
      "sessions",
      slug,
      "a_parent.jsonl",
    );
    const liveChild = join(sessionsRoot(), slug, "b_live_child.jsonl");
    mkdirSync(dirname(liveChild), { recursive: true });
    writeFileSync(
      liveChild,
      sessionText("live-child-id", ["live child title"], CWD, externalParent),
    );

    const rows = await new SessionCatalog().load("current", CWD, {
      sources: ["live", "archive"],
      archiveFilter: "all",
      remoteClient: makeClient(fixture),
    });
    assert.equal(rows.length, 2);
    const childRow = rows.find((row) => row.rawId === "live-child-id")!;
    assert.equal(childRow.relation, "fork");
    assert.equal(childRow.resolvedParentPath, parent.layout.jsonlPath);
    assert.equal(childRow.info.parentSessionPath, externalParent);
  }));

test("interactive snapshots publish top-level counts before cat without inspecting companions", async () => {
  await withFixture(async (fixture) => {
    const a = seedRemoteSession(fixture, {
      filename: "a.jsonl",
      companions: { "a/note": "ok" },
    });
    rmSync(join(dirname(a.bodyPath), "a/note"));
    seedRemoteSession(fixture, { filename: "b.jsonl", rawSummary: "!" });
    seedRemoteSession(fixture, {
      filename: "c.jsonl",
      summary: { jsonl: { path: "c.jsonl", size: 99999 } },
    });
    seedOrphanSummary(fixture, "d.jsonl", "orphan");
    const remoteClient = makeClient(fixture);
    const catalog = new SessionCatalog({ interactive: true });
    const options = { sources: ["archive"] as const, remoteClient };
    const events: string[] = [];
    let release!: () => void, ready!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const counted = new Promise<void>((r) => {
      ready = r;
    });
    const loading = catalog.load("current", CWD, {
      ...options,
      onProgress: async (_, p) => {
        events.push(`${p.loaded}/${p.total}`);
        if (!p.loaded && p.total) {
          ready();
          await gate;
        }
      },
    });
    await counted;
    const calls = readInvocations(fixture);
    assert.deepEqual(
      calls.map((c) => c.command),
      ["lsjson"],
    );
    assert.ok(!calls[0]!.args.includes("--recursive"));
    release();
    const rows = await loading;
    assert.deepEqual(events, ["0/0", "0/3", "3/3"]);
    assert.deepEqual(
      rows.filter((r) => r.actionable).map((r) => r.info.path),
      [a.layout.jsonlPath],
    );
    assert.equal(rows.length, 3);
    await catalog.load("current", CWD, options);
    const cats = readInvocations(fixture).slice(1);
    assert.equal(cats.length, 3);
    assert.ok(
      cats.every(
        (c) => c.command === "cat" && !c.args.at(-1)?.endsWith(".jsonl"),
      ),
    );
    const strict = await new SessionCatalog().load("current", CWD, options);
    assert.match(
      strict.find((r) => r.info.path === a.layout.jsonlPath)?.observation?.error ??
        "",
      /Missing remote payload/,
    );
    assert.deepEqual(await catalog.load("current", OTHER_CWD, options), []);
  });
});

test("companion check distinguishes missing, unknown, cancelled and retry", async () => {
  const { checkCompanions, CompanionFailure } = await import(
    "../../src/fork/storage/remote-companion-check.ts"
  );
  await withFixture(async (f) => {
    const a = seedRemoteSession(f, {
      filename: "a.jsonl",
      companions: { "a/n": "ok" },
    });
    const c = makeClient(f);
    let count = 0;
    c.stat = async (path) => {
      assert.equal(path, a.layout.directory + "/a/n");
      count++;
      return { Size: 2, Path: "n", Name: "n" };
    };
    await checkCompanions(c, {
      ...a,
      summary: { ...a.summary, companions: [] },
    });
    assert.equal(count, 0);
    await assert.rejects(checkCompanions(c, a, AbortSignal.abort()), {
      name: "AbortError",
    });
    const pass = c.stat;
    for (const [size, definite] of [
      [null, true],
      [3, true],
      [-1, false],
      [undefined, false],
      ["error", false],
    ] as const) {
      c.stat = async () => {
        if (size === "error") throw new Error("offline");
        return size === null
          ? undefined
          : {
              Path: "n",
              Name: "n",
              ...(size === undefined ? {} : { Size: size }),
            };
      };
      await assert.rejects(
        checkCompanions(c, a),
        (e) => e instanceof CompanionFailure && e.definite === definite,
      );
    }
    c.stat = pass;
    await checkCompanions(c, a);
    assert.equal(count, 1);
  });
});

test("a companion failure survives subsequent batches but not a new snapshot", () =>
  withFixture(async (fixture) => {
    const { CompanionFailure } = await import(
      "../../src/fork/storage/remote-companion-check.ts"
    );
    const first = seedRemoteSession(fixture, {
      filename: "a.jsonl",
      companions: { "a/file": "hello" },
    });
    seedRemoteSession(fixture, { filename: "b.jsonl" });
    const catalog = new SessionCatalog({ interactive: true });
    const options = {
      sources: ["archive"] as const,
      remoteClient: makeClient(fixture),
      remoteBatchSize: 1,
    };
    const final = await catalog.load("current", CWD, {
      ...options,
      onProgress(rows, progress) {
        if (progress.loaded === 1) {
          catalog.rejectCheck(new CompanionFailure(first, "missing"), rows);
          assert.equal(catalog.acceptCheck(rows[0]!.observation!), false);
        }
      },
    });
    for (const rows of [final, await catalog.load("current", CWD, options)]) {
      const row = rows.find((item) => item.info.path === first.layout.jsonlPath);
      assert.equal(row?.actionable, false);
      assert.equal(row?.observation?.error, "missing");
    }
    catalog.forgetRemote();
    const fresh = await catalog.load("current", CWD, options);
    assert.ok(fresh.every((row) => row.actionable));
  }));


function summaryCatCount(invocations: readonly Invocation[]): number {
  return invocations.filter(
    (entry) =>
      entry.command === "cat" &&
      typeof entry.args.at(-1) === "string" &&
      entry.args.at(-1)!.endsWith(".meta.json"),
  ).length;
}

function listingCount(invocations: readonly Invocation[]): number {
  return invocations.filter(
    (entry) =>
      entry.command === "lsjson" && !entry.args.includes("--stat"),
  ).length;
}

test("interactive browse cache reuses summaries within TTL without renewal and always relists", () =>
  withFixture(async (fixture) => {
    for (const [index, name] of ["a", "b"].entries())
      seedRemoteSession(fixture, {
        filename: `${name}.jsonl`,
        id: `cache-${index}`,
        messages: [`title ${name}`],
      });
    const client = makeClient(fixture);
    let now = 1_000;
    const cache = new BrowseSummaryCache({ now: () => now });
    const load = async () => {
      const catalog = new SessionCatalog({
        interactive: true,
        browseSummaryCache: cache,
      });
      return await catalog.load("current", CWD, {
        sources: ["archive"],
        archiveFilter: "archived",
        remoteClient: client,
      });
    };
    const first = await load();
    assert.equal(first.length, 2);
    assert.equal(summaryCatCount(readInvocations(fixture)), 2);
    assert.equal(listingCount(readInvocations(fixture)), 1);
    assert.ok(first.every((row) => row.observation && !isRemoteSummaryReused(row.observation)));
    assert.equal(cache.size, 2);

    clearLog(fixture);
    now = 1_000 + 299_999;
    const near = await load();
    assert.deepEqual(
      near.map((row) => [row.rawId, row.info.firstMessage]),
      first.map((row) => [row.rawId, row.info.firstMessage]),
    );
    assert.equal(summaryCatCount(readInvocations(fixture)), 0);
    assert.equal(listingCount(readInvocations(fixture)), 1);
    assert.ok(near.every((row) => row.observation && isRemoteSummaryReused(row.observation)));
    assert.equal(cache.size, 2);

    // Hitting at 299999ms must not renew the 1000ms fetch timestamp.
    clearLog(fixture);
    now = 1_000 + 300_000;
    const expired = await load();
    assert.equal(expired.length, 2);
    assert.equal(summaryCatCount(readInvocations(fixture)), 2);
    assert.equal(listingCount(readInvocations(fixture)), 1);
    assert.ok(expired.every((row) => row.observation && !isRemoteSummaryReused(row.observation)));

    // The fresh fetch at 301000ms establishes a new fixed window.
    clearLog(fixture);
    now = 1_000 + 300_000 + 299_999;
    const renewed = await load();
    assert.equal(renewed.length, 2);
    assert.equal(summaryCatCount(readInvocations(fixture)), 0);
    assert.ok(renewed.every((row) => row.observation && isRemoteSummaryReused(row.observation)));
  }));

test("interactive browse cache invalidates changed, missing, invalid and conflicting entries", () =>
  withFixture(async (fixture) => {
    const a = seedRemoteSession(fixture, {
      filename: "a.jsonl",
      id: "change-a",
      messages: ["title a"],
    });
    const b = seedRemoteSession(fixture, {
      filename: "b.jsonl",
      id: "change-b",
      messages: ["title b"],
    });
    const client = makeClient(fixture);
    let now = 1_000;
    const cache = new BrowseSummaryCache({ now: () => now });
    const load = async () => {
      const catalog = new SessionCatalog({
        interactive: true,
        browseSummaryCache: cache,
      });
      return await catalog.load("current", CWD, {
        sources: ["archive"],
        archiveFilter: "archived",
        remoteClient: client,
      });
    };
    await load();
    assert.equal(cache.size, 2);

    // Changed summary attributes invalidate only that summary.
    const originalMtime = new Date("2025-01-02T00:00:00.000Z");
    utimesSync(a.summaryPath, originalMtime, originalMtime);
    clearLog(fixture);
    now = 2_000;
    const afterMtime = await load();
    assert.equal(afterMtime.length, 2);
    assert.equal(summaryCatCount(readInvocations(fixture)), 1);
    assert.ok(
      readInvocations(fixture).some(
        (entry) =>
          entry.command === "cat" &&
          entry.args.at(-1) === a.layout.summaryPath,
      ),
    );
    const rowA = afterMtime.find((row) => row.rawId === "change-a")!;
    const rowB = afterMtime.find((row) => row.rawId === "change-b")!;
    assert.equal(isRemoteSummaryReused(rowA.observation!), false);
    assert.equal(isRemoteSummaryReused(rowB.observation!), true);

    // Missing summary attributes on the current listing must not reuse cache.
    const originalLsjson = client.lsjson.bind(client);
    client.lsjson = async (path, options) => {
      const rows = await originalLsjson(path, options);
      for (const row of rows)
        if (row.Path === "a.meta.json") delete row.Size;
      return rows;
    };
    clearLog(fixture);
    now = 3_000;
    await load();
    assert.equal(summaryCatCount(readInvocations(fixture)), 1);
    assert.equal(cache.size, 1);
    client.lsjson = originalLsjson;
    clearLog(fixture);
    now = 4_000;
    await load();
    assert.equal(summaryCatCount(readInvocations(fixture)), 1);
    assert.equal(cache.size, 2);

    // Current body attributes contradicting the cached summary drop the cache
    // and fall through to the existing fresh read/error path.
    const originalBody = readFileSync(b.bodyPath);
    writeFileSync(b.bodyPath, `${originalBody.toString()}extra`);
    clearLog(fixture);
    now = 5_000;
    const conflicted = await load();
    assert.equal(summaryCatCount(readInvocations(fixture)), 1);
    assert.ok(
      readInvocations(fixture).some(
        (entry) =>
          entry.command === "cat" &&
          entry.args.at(-1) === b.layout.summaryPath,
      ),
    );
    const abnormal = conflicted.find((row) => fileSnapshot(row?.observation)?.layout.filename === "b.jsonl")!;
    assert.equal(abnormal.actionable, false);
    assert.match(abnormal.observation?.error ?? "", /Remote body size/);
    assert.equal(cache.size, 1);
    writeFileSync(b.bodyPath, originalBody);
    clearLog(fixture);
    now = 6_000;
    const recovered = await load();
    assert.equal(summaryCatCount(readInvocations(fixture)), 1);
    assert.ok(recovered.some((row) => row.rawId === "change-b"));
    assert.equal(cache.size, 2);

    // Missing summary and orphan body both invalidate the cached entry.
    rmSync(a.summaryPath);
    clearLog(fixture);
    now = 7_000;
    const missingSummary = await load();
    assert.equal(summaryCatCount(readInvocations(fixture)), 0);
    const missingRow = missingSummary.find(
      (row) => fileSnapshot(row?.observation)?.layout.filename === "a.jsonl",
    )!;
    assert.equal(missingRow.actionable, false);
    assert.match(missingRow.observation?.error ?? "", /Missing remote summary/);
    assert.equal(cache.size, 1);
    rmSync(a.bodyPath);
    clearLog(fixture);
    now = 8_000;
    const orphan = await load();
    assert.equal(summaryCatCount(readInvocations(fixture)), 0);
    assert.equal(
      orphan.some((row) => fileSnapshot(row?.observation)?.layout.filename === "a.jsonl"),
      false,
    );
    assert.equal(cache.size, 1);

    // Invalid summary content is not cached and is re-read on the next open.
    const c = seedRemoteSession(fixture, {
      filename: "c.jsonl",
      id: "change-c",
      messages: ["title c"],
      rawSummary: "{not json\n",
    });
    clearLog(fixture);
    now = 9_000;
    const invalid = await load();
    assert.equal(summaryCatCount(readInvocations(fixture)), 1);
    assert.ok(
      invalid.some(
        (row) =>
          fileSnapshot(row?.observation)?.layout.filename === "c.jsonl" &&
          row.actionable === false &&
          /Invalid remote summary/.test(row.observation?.error ?? ""),
      ),
    );
    assert.equal(cache.size, 1);
    clearLog(fixture);
    now = 10_000;
    await load();
    assert.equal(summaryCatCount(readInvocations(fixture)), 1);
    assert.ok(existsSync(c.summaryPath));
  }));

test("non-interactive catalogs and strict preflight bypass browse cache", () =>
  withFixture(async (fixture) => {
    const seeded = seedRemoteSession(fixture, {
      filename: "strict.jsonl",
      id: "strict-id",
      messages: ["strict title"],
    });
    const client = makeClient(fixture);
    const cache = new BrowseSummaryCache({ now: () => 1_000 });
    await new SessionCatalog({
      interactive: true,
      browseSummaryCache: cache,
    }).load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: client,
    });
    assert.equal(cache.size, 1);

    clearLog(fixture);
    const nonInteractive = await new SessionCatalog({
      interactive: false,
      browseSummaryCache: cache,
    }).load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: client,
    });
    assert.equal(nonInteractive.length, 1);
    assert.equal(summaryCatCount(readInvocations(fixture)), 1);
    assert.equal(isRemoteSummaryReused(nonInteractive[0]!.observation!), false);

    clearLog(fixture);
    const plan = await planRemoteRestore(client, LOCATION, {
      slug,
      filename: "strict.jsonl",
    });
    assert.equal(plan.kind, "ok");
    assert.equal(summaryCatCount(readInvocations(fixture)), 1);
    assert.equal(cache.size, 1);
    assert.ok(existsSync(seeded.summaryPath));
  }));

test("browse cache does not refill after in-flight invalidation or cancellation", () =>
  withFixture(async (fixture) => {
    const seeded = seedRemoteSession(fixture, {
      filename: "late.jsonl",
      id: "late-id",
      messages: ["late title"],
    });
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    let firstCat = true;
    const client = makeClient(fixture);
    const originalCat = client.cat.bind(client);
    client.cat = async (path, options) => {
      const text = await originalCat(path, options);
      if (firstCat && path === seeded.layout.summaryPath) {
        firstCat = false;
        await gate;
      }
      return text;
    };
    const cache = new BrowseSummaryCache({ now: () => 1_000 });
    const catalog = new SessionCatalog({
      interactive: true,
      browseSummaryCache: cache,
    });
    const loading = catalog.load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: client,
    });
    while (
      !readInvocations(fixture).some((entry) => entry.command === "cat")
    )
      await new Promise<void>((resolveTick) => setTimeout(resolveTick, 5));
    cache.invalidateEntry(LOCATION, seeded.layout);
    release();
    const rows = await loading;
    assert.equal(rows.length, 1);
    assert.equal(cache.size, 0);
    clearLog(fixture);
    await new SessionCatalog({
      interactive: true,
      browseSummaryCache: cache,
    }).load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: client,
    });
    assert.equal(summaryCatCount(readInvocations(fixture)), 1);
    assert.equal(cache.size, 1);

    // Cancellation after the summary read begins must not store a late entry.
    clearLog(fixture);
    const cancelledCache = new BrowseSummaryCache({ now: () => 1_000 });
    let secondRelease!: () => void;
    const secondGate = new Promise<void>((resolveGate) => {
      secondRelease = resolveGate;
    });
    let holdSecond = true;
    const cancelClient = makeClient(fixture);
    const originalCancelCat = cancelClient.cat.bind(cancelClient);
    cancelClient.cat = async (path, options) => {
      const text = await originalCancelCat(path, options);
      if (holdSecond && path === seeded.layout.summaryPath) {
        holdSecond = false;
        await secondGate;
      }
      return text;
    };
    const controller = new AbortController();
    const cancelledLoad = new SessionCatalog({
      interactive: true,
      browseSummaryCache: cancelledCache,
    }).load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: cancelClient,
      signal: controller.signal,
    });
    while (
      !readInvocations(fixture).some((entry) => entry.command === "cat")
    )
      await new Promise<void>((resolveTick) => setTimeout(resolveTick, 5));
    controller.abort();
    secondRelease();
    await assert.rejects(cancelledLoad, { name: "AbortError" });
    assert.equal(cancelledCache.size, 0);
  }));

test("same-batch missing or invalid summaries do not block a healthy sibling from caching across reopens", () =>
  withFixture(async (fixture) => {
    const healthy = seedRemoteSession(fixture, {
      filename: "a_healthy.jsonl",
      id: "healthy-id",
      messages: ["healthy title"],
    });
    seedRemoteSession(fixture, {
      filename: "b_missing.jsonl",
      id: "missing-id",
      messages: ["missing title"],
      writeSummary: false,
    });
    const invalid = seedRemoteSession(fixture, {
      filename: "c_invalid.jsonl",
      id: "invalid-id",
      messages: ["invalid title"],
      rawSummary: "{broken\n",
    });
    const noAttrs = seedRemoteSession(fixture, {
      filename: "d_noattrs.jsonl",
      id: "noattrs-id",
      messages: ["noattrs title"],
    });
    const client = makeClient(fixture);
    const originalLsjson = client.lsjson.bind(client);
    client.lsjson = async (path, options) => {
      const rows = await originalLsjson(path, options);
      for (const row of rows)
        if (row.Path === noAttrs.layout.summaryRelative) delete row.Size;
      return rows;
    };
    const cache = new BrowseSummaryCache({ now: () => 1_000 });
    const load = async () => {
      const catalog = new SessionCatalog({
        interactive: true,
        browseSummaryCache: cache,
      });
      return await catalog.load("current", CWD, {
        sources: ["archive"],
        archiveFilter: "archived",
        remoteClient: client,
      });
    };
    const first = await load();
    assert.equal(first.length, 4);
    assert.ok(first.some((row) => row.rawId === "healthy-id" && row.actionable));
    assert.ok(
      first.some(
        (row) =>
          fileSnapshot(row?.observation)?.layout.filename === "b_missing.jsonl" &&
          row.actionable === false,
      ),
    );
    assert.ok(
      first.some(
        (row) =>
          fileSnapshot(row?.observation)?.layout.filename === "c_invalid.jsonl" &&
          row.actionable === false,
      ),
    );
    assert.equal(cache.size, 1);
    clearLog(fixture);
    const second = await load();
    assert.equal(second.length, 4);
    const secondCats = readInvocations(fixture)
      .filter((entry) => entry.command === "cat")
      .map((entry) => entry.args.at(-1)!);
    assert.equal(secondCats.includes(healthy.layout.summaryPath), false);
    assert.equal(secondCats.includes(invalid.layout.summaryPath), true);
    assert.equal(secondCats.includes(noAttrs.layout.summaryPath), true);
    const secondHealthy = second.find((row) => row.rawId === "healthy-id")!;
    assert.equal(isRemoteSummaryReused(secondHealthy.observation!), true);
    assert.equal(cache.size, 1);
  }));

test("browse cache enforces the five-minute maximum TTL and isolates targets", () =>
  withFixture(async (fixture) => {
    const seeded = seedRemoteSession(fixture, {
      filename: "ttl.jsonl",
      id: "ttl-id",
      messages: ["ttl title"],
    });
    const attrs = { size: 100, modTime: "2025-01-01T00:00:00.000Z" };
    let now = 1_000;
    const cache = new BrowseSummaryCache({
      now: () => now,
      ttlMs: 600_000,
    });
    assert.equal(
      cache.store(LOCATION, seeded.layout, seeded.summary, attrs),
      true,
    );
    now = 1_000 + 299_999;
    assert.equal(
      cache.lookup(LOCATION, seeded.layout, attrs)?.firstMessage,
      "ttl title",
    );
    now = 1_000 + 300_000;
    assert.equal(cache.lookup(LOCATION, seeded.layout, attrs), undefined);
    assert.equal(cache.size, 0);

    const otherLocation: RcloneArchiveLocation = {
      kind: "rclone",
      remote: "other",
      directory: "pi-sessions",
      target: "other:pi-sessions",
    };
    const otherLayout = remoteSessionLayout(otherLocation, {
      slug,
      filename: seeded.layout.filename,
    });
    const otherSummary: RemoteSummary = {
      ...seeded.summary,
      firstMessage: "other target title",
      jsonl: {
        ...seeded.summary.jsonl,
        path: otherLayout.jsonlRelative,
      },
    };
    now = 1_000;
    assert.equal(
      cache.store(LOCATION, seeded.layout, seeded.summary, attrs),
      true,
    );
    assert.equal(
      cache.store(otherLocation, otherLayout, otherSummary, attrs),
      true,
    );
    assert.equal(
      cache.lookup(LOCATION, seeded.layout, attrs)?.firstMessage,
      "ttl title",
    );
    assert.equal(
      cache.lookup(otherLocation, otherLayout, attrs)?.firstMessage,
      "other target title",
    );
    cache.invalidateEntry(LOCATION, seeded.layout);
    assert.equal(cache.lookup(LOCATION, seeded.layout, attrs), undefined);
    assert.equal(
      cache.lookup(otherLocation, otherLayout, attrs)?.firstMessage,
      "other target title",
    );
    assert.equal(cache.size, 1);
  }));

test("all-scope slug listing invalidates summaries for vanished directories before delete-recreate", () =>
  withFixture(async (fixture) => {
    const main = seedRemoteSession(fixture, {
      filename: "a_main.jsonl",
      id: "main-id",
      messages: ["main title"],
    });
    const other = seedRemoteSession(fixture, {
      slug: otherSlug,
      filename: "b_other.jsonl",
      id: "other-id",
      cwd: OTHER_CWD,
      messages: ["other old title"],
    });
    const client = makeClient(fixture);
    const cache = new BrowseSummaryCache({ now: () => 1_000 });
    const loadAll = async () =>
      await new SessionCatalog({
        interactive: true,
        browseSummaryCache: cache,
      }).load("all", CWD, {
        sources: ["archive"],
        archiveFilter: "archived",
        remoteClient: client,
      });
    const first = await loadAll();
    assert.equal(first.length, 2);
    assert.equal(cache.size, 2);

    // Delete the entire other slug directory. The next slug listing must
    // invalidate its cached summaries even before any per-slug listing runs.
    rmSync(join(fixture.fakeRoot, "pi-sessions", otherSlug), {
      recursive: true,
      force: true,
    });
    clearLog(fixture);
    const afterDelete = await loadAll();
    assert.deepEqual(
      afterDelete.map((row) => row.rawId),
      ["main-id"],
    );
    assert.equal(cache.size, 1);
    assert.equal(summaryCatCount(readInvocations(fixture)), 0);
    assert.ok(
      readInvocations(fixture).some(
        (entry) => entry.command === "lsjson" && entry.args.at(-1) === LOCATION.target,
      ),
    );

    // Recreate the same slug/filename with new content; it must be re-read
    // rather than reusing the vanished directory's cached summary.
    seedRemoteSession(fixture, {
      slug: otherSlug,
      filename: "b_other.jsonl",
      id: "other-id",
      cwd: OTHER_CWD,
      messages: ["other new title"],
    });
    clearLog(fixture);
    const recreated = await loadAll();
    assert.equal(recreated.length, 2);
    assert.ok(
      recreated.some((row) => row.info.firstMessage === "other new title"),
    );
    assert.equal(
      recreated.some((row) => row.info.firstMessage === "other old title"),
      false,
    );
    assert.equal(summaryCatCount(readInvocations(fixture)), 1);
    assert.equal(cache.size, 2);

    // If the whole archive target disappears, all cached target summaries are
    // invalidated and a later recreation is read fresh.
    rmSync(join(fixture.fakeRoot, "pi-sessions"), {
      recursive: true,
      force: true,
    });
    const empty = await loadAll();
    assert.deepEqual(empty, []);
    assert.equal(cache.size, 0);
    seedRemoteSession(fixture, {
      filename: "a_main.jsonl",
      id: "main-id",
      messages: ["main recreated title"],
    });
    seedRemoteSession(fixture, {
      slug: otherSlug,
      filename: "b_other.jsonl",
      id: "other-id",
      cwd: OTHER_CWD,
      messages: ["other recreated title"],
    });
    clearLog(fixture);
    const restored = await loadAll();
    assert.equal(restored.length, 2);
    assert.ok(
      restored.some((row) => row.info.firstMessage === "main recreated title"),
    );
    assert.ok(
      restored.some((row) => row.info.firstMessage === "other recreated title"),
    );
    assert.equal(summaryCatCount(readInvocations(fixture)), 2);
    assert.equal(main.layout.slug, slug);
    assert.equal(other.layout.slug, otherSlug);
  }));


function inFlightTokenCount(cache: BrowseSummaryCache): number {
  return (
    cache as unknown as {
      inFlight: Map<string, unknown>;
    }
  ).inFlight.size;
}

test("same-key overlapping reads keep the newer success and release in-flight tokens", () =>
  withFixture(async (fixture) => {
    const seeded = seedRemoteSession(fixture, {
      filename: "overlap.jsonl",
      id: "overlap-id",
      messages: ["old title"],
    });
    const summaryOld = seeded.summary;
    const summaryNew: RemoteSummary = {
      ...seeded.summary,
      firstMessage: "new title",
    };
    const client = makeClient(fixture);
    let catCalls = 0;
    let oldStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      oldStarted = resolve;
    });
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    client.cat = async (path: string) => {
      assert.equal(path, seeded.layout.summaryPath);
      const call = ++catCalls;
      if (call === 1) {
        oldStarted();
        await oldGate;
        return JSON.stringify(summaryOld);
      }
      return JSON.stringify(summaryNew);
    };
    const cache = new BrowseSummaryCache({ now: () => 1_000 });
    const oldLoad = listRemoteSessions(client, LOCATION, slug, {
      browseSummaryCache: cache,
    });
    await started;
    assert.equal(inFlightTokenCount(cache), 1);
    const newRows = await listRemoteSessions(client, LOCATION, slug, {
      browseSummaryCache: cache,
    });
    assert.equal(newRows.length, 1);
    assert.equal(newRows[0]!.summary?.firstMessage, "new title");
    assert.equal(inFlightTokenCount(cache), 0);

    releaseOld();
    const oldRows = await oldLoad;
    assert.equal(oldRows.length, 1);
    assert.equal(oldRows[0]!.summary?.firstMessage, "old title");
    assert.equal(inFlightTokenCount(cache), 0);

    const catCountBeforeCached = catCalls;
    const cachedRows = await listRemoteSessions(client, LOCATION, slug, {
      browseSummaryCache: cache,
    });
    assert.equal(catCalls, catCountBeforeCached);
    assert.equal(cachedRows[0]!.reusedSummary, true);
    assert.equal(cachedRows[0]!.summary?.firstMessage, "new title");
    assert.equal(inFlightTokenCount(cache), 0);
  }));

test("same-key older failure after newer success does not delete the newer entry", () =>
  withFixture(async (fixture) => {
    const seeded = seedRemoteSession(fixture, {
      filename: "overlap_fail.jsonl",
      id: "overlap-fail-id",
      messages: ["old fail title"],
    });
    const summaryNew: RemoteSummary = {
      ...seeded.summary,
      firstMessage: "new fail title",
    };
    const client = makeClient(fixture);
    let catCalls = 0;
    let oldStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      oldStarted = resolve;
    });
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    client.cat = async () => {
      const call = ++catCalls;
      if (call === 1) {
        oldStarted();
        await oldGate;
        return "{not json\n";
      }
      return JSON.stringify(summaryNew);
    };
    const cache = new BrowseSummaryCache({ now: () => 1_000 });
    const oldLoad = listRemoteSessions(client, LOCATION, slug, {
      browseSummaryCache: cache,
    });
    await started;
    assert.equal(inFlightTokenCount(cache), 1);
    const newRows = await listRemoteSessions(client, LOCATION, slug, {
      browseSummaryCache: cache,
    });
    assert.equal(newRows[0]!.summary?.firstMessage, "new fail title");
    assert.equal(inFlightTokenCount(cache), 0);

    releaseOld();
    const oldRows = await oldLoad;
    assert.equal(oldRows.length, 1);
    assert.match(oldRows[0]!.error ?? "", /Invalid remote summary/);
    assert.equal(oldRows[0]!.summary, undefined);
    assert.equal(inFlightTokenCount(cache), 0);

    const catCountBeforeCached = catCalls;
    const cachedRows = await listRemoteSessions(client, LOCATION, slug, {
      browseSummaryCache: cache,
    });
    assert.equal(catCalls, catCountBeforeCached);
    assert.equal(cachedRows[0]!.reusedSummary, true);
    assert.equal(cachedRows[0]!.summary?.firstMessage, "new fail title");
    assert.equal(inFlightTokenCount(cache), 0);
  }));

test("browse cache releases in-flight tokens on cancellation, release, invalidation and expiry", () =>
  withFixture(async (fixture) => {
    const seeded = seedRemoteSession(fixture, {
      filename: "tokens.jsonl",
      id: "tokens-id",
      messages: ["token title"],
    });
    const attrs = { size: 100, modTime: "2025-01-01T00:00:00.000Z" };
    let now = 1_000;
    const cache = new BrowseSummaryCache({ now: () => now });
    const token = cache.token(LOCATION, seeded.layout);
    assert.equal(inFlightTokenCount(cache), 1);
    assert.equal(
      cache.store(LOCATION, seeded.layout, seeded.summary, attrs, token),
      true,
    );
    cache.release(token);
    assert.equal(inFlightTokenCount(cache), 0);

    const invalidated = cache.token(LOCATION, seeded.layout);
    cache.invalidateEntry(LOCATION, seeded.layout);
    assert.equal(
      cache.store(LOCATION, seeded.layout, seeded.summary, attrs, invalidated),
      false,
    );
    assert.equal(inFlightTokenCount(cache), 0);
    assert.equal(cache.size, 0);

    const expiring = cache.token(LOCATION, seeded.layout);
    assert.equal(
      cache.store(LOCATION, seeded.layout, seeded.summary, attrs, expiring),
      true,
    );
    now += 300_000;
    cache.pruneExpired();
    assert.equal(inFlightTokenCount(cache), 0);
    assert.equal(
      cache.store(LOCATION, seeded.layout, seeded.summary, attrs, expiring),
      false,
    );
    assert.equal(cache.size, 0);

    // Cancellation during the async cat must release the token in finally.
    const client = makeClient(fixture);
    let abortStarted!: () => void;
    const abortStartedPromise = new Promise<void>((resolve) => {
      abortStarted = resolve;
    });
    client.cat = async (_path: string, options?: RcloneRunOptions) => {
      abortStarted();
      return await new Promise<string>((_resolve, reject) => {
        options?.signal?.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          { once: true },
        );
        if (options?.signal?.aborted) reject(new Error("aborted"));
      });
    };
    const controller = new AbortController();
    const cancelled = listRemoteSessions(client, LOCATION, slug, {
      browseSummaryCache: cache,
      signal: controller.signal,
    });
    await abortStartedPromise;
    assert.equal(inFlightTokenCount(cache), 1);
    controller.abort();
    await assert.rejects(cancelled, { name: "AbortError" });
    assert.equal(inFlightTokenCount(cache), 0);
  }));

test('M18: delayed previous library cannot publish or poison the warm catalog', () =>
  withFixture(async fixture => {
    seedRemoteSession(fixture, {filename:'a.jsonl',id:'alpha'});
    const client=makeClient(fixture);
    const list=client.lsjson.bind(client);
    let release!:()=>void, started!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve});
    const waiting=new Promise<void>(resolve=>{started=resolve});
    client.lsjson=async(path,options)=>{
      const entries=await list(path,options);
      if(path===LOCATION.target+'/'+slug){started();await gate;}
      return entries;
    };
    const catalog=new SessionCatalog();let stale=0;
    const load=(old=false)=>catalog.load('current',CWD,{sources:['archive'],remoteClient:client,onProgress:rows=>{if(old)stale+=rows.length}});
    const alpha=load(true);await waiting;
    process.env[ARCHIVE_DIR_ENV]='rclone://beta/pi-sessions';
    seedRemoteSession(fixture,{filename:'a.jsonl',id:'beta'});
    const first=await load();release();assert.deepEqual(await alpha,[]);assert.equal(stale,0);
    for(const rows of [first,await load()]){
      assert.equal(rows[0]?.info.id,'beta');assert.equal(rows[0]?.archiveRef?.backendId,'rclone:beta:pi-sessions');assert.match(rows[0]!.info.path,/^beta:/);
    }
  }));

for(const successor of ['live','invalid'])test(`M18: ${successor} successor retires delayed remote listing without probing`,()=>withFixture(async fixture=>{
  seedRemoteSession(fixture,{filename:'a.jsonl',id:'old'});
  const client=makeClient(fixture), list=client.lsjson.bind(client);
  let started!:()=>void, release!:()=>void, calls=0, published=0;
  const waiting=new Promise<void>(r=>{started=r}), gate=new Promise<void>(r=>{release=r});
  client.lsjson=async(path,options)=>{
    const result=await list(path,options);
    if(++calls===1){started();await gate;if(successor==='invalid')throw new Error('late failure');}
    return result;
  };
  const catalog=new SessionCatalog();const old=catalog.load('current',CWD,{sources:['archive'],remoteClient:client,onProgress:rows=>{published+=rows.length}});
  await waiting;process.env[ARCHIVE_DIR_ENV]=successor==='live'?'rclone://beta/pi-sessions':'invalid-relative';
  await catalog.load('current',CWD,{sources:successor==='live'?['live']:['live','archive'],remoteClient:client});assert.equal(calls,1);
  release();assert.deepEqual(await old,[]);assert.equal(published,0);
  process.env[ARCHIVE_DIR_ENV]='rclone://nas/pi-sessions';seedRemoteSession(fixture,{filename:'b.jsonl',id:'fresh'});
  const rows=await catalog.load('current',CWD,{sources:['archive'],remoteClient:client});assert.ok(rows.some(row=>row.rawId==='fresh'));assert.ok(calls>1);
}));

test('M18: superseded interactive all announcement cannot populate the next library slug index',()=>withFixture(async fixture=>{
  seedRemoteSession(fixture,{filename:'new.jsonl',slug:otherSlug,id:'new'});
  const client=makeClient(fixture), list=client.lsjson.bind(client);const calls:string[]=[];
  client.lsjson=async(path,options)=>{calls.push(path);return list(path,options)};
  const catalog=new SessionCatalog({interactive:true});const opts={sources:['archive'] as ['archive'],remoteClient:client};
  let release!:()=>void,started!:()=>void;const waiting=new Promise<void>(r=>{started=r}),gate=new Promise<void>(r=>{release=r});
  const old=catalog.load('all',CWD,{...opts,onProgress:()=>{started();return gate}});await waiting;
  process.env[ARCHIVE_DIR_ENV]='rclone://beta/pi-sessions';await catalog.load('current',CWD,opts);release();assert.deepEqual(await old,[]);
  const rows=await catalog.load('all',CWD,opts);assert.ok(rows.some(r=>r.rawId==='new'));assert.ok(calls.includes('beta:pi-sessions'));assert.ok(!calls.some(path=>path.startsWith('nas:')));
}));

for(const action of ['archive','delete'] as const)test(`M08: live ${action} remains bound to the remote library across confirmation`,()=>withFixture(async fixture=>{
  const {planLiveFile}=await import('../../src/fork/storage/file-interaction.ts');
  const {toggleArchive,deleteSession}=await import('../../src/commands.ts');
  const file=seedLive('a_abc.jsonl','abc');const twin=file.replace('/sessions/','/sessions-archive/');
  if(action==='delete'){mkdirSync(dirname(twin),{recursive:true});writeFileSync(twin,readFileSync(file));}
  const [row]=await new SessionCatalog().load('current',CWD,{sources:['live'],remoteClient:makeClient(fixture)});
  assert.equal((await planLiveFile(row!,action))?.kind,'ok');delete process.env[ARCHIVE_DIR_ENV];
  const {ctx,notices}=fakeCtx('tui');
  if(action==='delete'){
    await deleteSession(ctx,row!);assert.ok(existsSync(twin));
  }else{
    await toggleArchive({} as ExtensionAPI,ctx,row!);assert.ok(!existsSync(twin));assert.ok(existsSync(remoteLocal(fixture,remoteSessionLayout(LOCATION,{slug,filename:'a_abc.jsonl'}).jsonlPath)),notices.join(' '));
  }
  assert.ok(!existsSync(file),notices.join(' '));
}));
