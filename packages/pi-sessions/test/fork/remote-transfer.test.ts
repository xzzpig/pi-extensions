import assert from "node:assert/strict";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";

import {
  createRcloneClient,
  type RcloneClient,
} from "../../src/fork/rclone/client.ts";
import {
  ARCHIVE_DIR_ENV,
  type RcloneArchiveLocation,
} from "../../src/fork/storage/config.ts";
import { SessionCatalog } from "../../src/fork/session-catalog.ts";
import {
  deleteRemoteSubtree,
  RemoteRestoreError,
  restoreRemoteSubtree,
} from "../../src/fork/storage/remote-actions.ts";
import {
  RemoteTransferError,
  archiveSessionToRemote,
  isAllowedCompanionRelativePath,
  matchesPlannedAttributes,
  remoteAttributes,
  isSafeRemoteRelativePath,
  localSessionLayout,
  parseRemoteSummary,
  remotePathFor,
  remoteSessionLayout,
  restoreSessionFromRemote,
  serializeRemoteSummary,
  type RemoteSummary,
} from "../../src/fork/storage/remote.ts";
import { cwdDirName, sessionsRoot } from "../../src/paths.ts";

const FIXTURE = resolve(
  import.meta.dirname,
  "fixtures",
  "fake-rclone.mjs",
);
const CWD = "/remote-project";
const slug = cwdDirName(CWD);
const ID = "01a0bbbb-0000-7000-8000-000000000021";
const ID2 = "01a0bbbb-0000-7000-8000-000000000022";
const ID3 = "01a0bbbb-0000-7000-8000-000000000023";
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

function saveEnv(): {
  agentDir?: string;
  archiveDir?: string;
} {
  return {
    agentDir: process.env.PI_CODING_AGENT_DIR,
    archiveDir: process.env[ARCHIVE_DIR_ENV],
  };
}

function restoreEnv(state: { agentDir?: string; archiveDir?: string }): void {
  if (state.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = state.agentDir;
  if (state.archiveDir === undefined) delete process.env[ARCHIVE_DIR_ENV];
  else process.env[ARCHIVE_DIR_ENV] = state.archiveDir;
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
  let state: ReturnType<typeof saveEnv> | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "remote-storage-"));
    state = saveEnv();
    const agentDir = join(dir, "agent");
    mkdirSync(join(agentDir, "sessions"), { recursive: true });
    process.env.PI_CODING_AGENT_DIR = agentDir;
    delete process.env[ARCHIVE_DIR_ENV];
    const fakeRoot = join(dir, "fake-remote");
    mkdirSync(fakeRoot, { recursive: true });
    const cli = join(dir, "fake-rclone");
    writeFileSync(cli, readFileSync(FIXTURE));
    chmodSync(cli, 0o755);
    const log = join(dir, "invocations.jsonl");
    await fn({
      dir,
      agentDir,
      fakeRoot,
      cli,
      log,
      baseEnv: { FAKE_RCLONE_ROOT: fakeRoot, FAKE_RCLONE_LOG: log },
    });
  } finally {
    if (state) restoreEnv(state);
    if (dir) rmSync(dir, { recursive: true, force: true });
    release();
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

function sessionText(
  id: string,
  messages: readonly string[],
  options: { cwd?: string; parent?: string } = {},
): string {
  const header = {
    type: "session",
    version: 3,
    id,
    cwd: options.cwd ?? CWD,
    timestamp: "2025-01-01T00:00:00.000Z",
    ...(options.parent === undefined
      ? {}
      : { parentSession: options.parent }),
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
        message: { role: "user", content: text },
      }),
    );
  });
  return `${lines.join("\n")}\n`;
}

function seedSession(
  file: string,
  id: string,
  messages: readonly string[] = ["hello"],
  options: { cwd?: string; parent?: string } = {},
): string {
  mkdirSync(dirname(file), { recursive: true });
  const text = sessionText(id, messages, options);
  writeFileSync(file, text);
  return text;
}

function liveFile(id: string): string {
  return join(sessionsRoot(), slug, `a_${id}.jsonl`);
}

function layoutFor(id: string) {
  return remoteSessionLayout(LOCATION, {
    slug,
    filename: `a_${id}.jsonl`,
  });
}

function remoteLocal(fixture: Fixture, remotePath: string): string {
  const index = remotePath.indexOf(":");
  assert.ok(index > 0, `not a remote path: ${remotePath}`);
  return join(fixture.fakeRoot, remotePath.slice(index + 1));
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

function assertRcloneSafety(invocations: readonly Invocation[]): void {
  for (const invocation of invocations) {
    assert.ok(
      ["lsjson", "copyto", "copy", "cat", "deletefile"].includes(
        invocation.command,
      ),
      `unexpected rclone command: ${invocation.command}`,
    );
    assert.notEqual(invocation.command, "sync");
    assert.notEqual(invocation.command, "purge");
    assert.equal(invocation.argv[1], "--ask-password=false");
    assert.equal(invocation.argv[2], "--interactive=false");
    for (const forbidden of [
      "--checksum",
      "--ignore-checksum",
      "--size-only",
      "--ignore-times",
    ])
      assert.equal(
        invocation.argv.some((arg) => arg.startsWith(forbidden)),
        false,
        `unexpected rclone flag: ${forbidden}`,
      );
  }
}

function assertNoStaging(): void {
  const root = sessionsRoot();
  if (!existsSync(root)) return;
  const leftovers: string[] = [];
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (name.startsWith(".pi-sessions-restore-")) {
        leftovers.push(path);
        continue;
      }
      if (fs.lstatSync(path).isDirectory()) visit(path);
    }
  };
  visit(root);
  assert.deepEqual(leftovers, []);
}

async function captureTransferError(
  action: () => Promise<unknown>,
): Promise<RemoteTransferError> {
  try {
    await action();
  } catch (error) {
    assert.ok(
      error instanceof RemoteTransferError,
      `expected RemoteTransferError, got ${String(error)}`,
    );
    return error;
  }
  assert.fail("expected RemoteTransferError");
}

function includesItem(
  items: readonly { side: string; path: string; role: string }[],
  side: string,
  path: string,
  role?: string,
): boolean {
  return items.some(
    (item) =>
      item.side === side &&
      item.path === path &&
      (role === undefined || item.role === role),
  );
}

test("remote layout maps exact paths and rejects unsafe keys and relative paths", () =>
  withFixture(() => {
    const layout = layoutFor(ID);
    const stem = basename(layout.filename, ".jsonl");
    assert.equal(layout.directory, `nas:pi-sessions/${slug}`);
    assert.equal(
      layout.jsonlPath,
      `nas:pi-sessions/${slug}/${layout.filename}`,
    );
    assert.equal(
      layout.summaryPath,
      `nas:pi-sessions/${slug}/${stem}.meta.json`,
    );
    assert.equal(layout.localDir, join(sessionsRoot(), slug));
    assert.equal(
      layout.localJsonlPath,
      join(sessionsRoot(), slug, layout.filename),
    );
    assert.equal(
      remotePathFor(layout, `${stem}/notes.txt`),
      `${layout.directory}/${stem}/notes.txt`,
    );

    for (const unsafe of [
      "",
      "/absolute",
      "../escape",
      "a/../b",
      "a//b",
      "a/./b",
      "a\\b",
      "a\u0000b",
    ])
      assert.equal(isSafeRemoteRelativePath(unsafe), false, unsafe);
    assert.equal(isSafeRemoteRelativePath(`${stem}/notes.txt`), true);
    assert.equal(
      isAllowedCompanionRelativePath(
        `${stem}/nested/notes.txt`,
        layout.filename,
      ),
      true,
    );
    assert.equal(
      isAllowedCompanionRelativePath(
        `.pi-agent-browser-artifacts/${ID}/shot.png`,
        layout.filename,
      ),
      true,
    );
    assert.equal(
      isAllowedCompanionRelativePath(
        "subagent-artifacts/run1_meta.json",
        layout.filename,
      ),
      true,
    );
    assert.equal(
      isAllowedCompanionRelativePath("notes.txt", layout.filename),
      false,
    );
    assert.equal(
      isAllowedCompanionRelativePath(
        "subagent-artifacts/other.txt",
        layout.filename,
      ),
      false,
    );

    assert.throws(
      () =>
        remoteSessionLayout(LOCATION, {
          slug: "../escape",
          filename: layout.filename,
        }),
      /Invalid remote session directory name/,
    );
    assert.throws(
      () =>
        remoteSessionLayout(LOCATION, {
          slug,
          filename: "notes.txt",
        }),
      /Invalid remote session filename/,
    );
    assert.throws(
      () => remotePathFor(layout, "../escape.txt"),
      /Unsafe remote relative path/,
    );

    const live = liveFile(ID);
    seedSession(live, ID);
    assert.deepEqual(localSessionLayout(LOCATION, live), layout);
  }));

test("bidirectional remote move preserves companions, summary, and no-overwrite checks", (t) =>
  withFixture(async (fixture) => {
    const layout = layoutFor(ID);
    const live = layout.localJsonlPath;
    const stem = basename(layout.filename, ".jsonl");
    const originalJsonl = seedSession(live, ID, ["first remote", "second"]);
    const companionContents = new Map<string, string>([
      [`${stem}/notes.txt`, "notes\n"],
      [`${stem}/nested/extra.bin`, "extra\n"],
      [`.pi-agent-browser-artifacts/${ID}/shot.png`, "png\n"],
      [
        "subagent-artifacts/run1_meta.json",
        JSON.stringify({ parentSessionId: ID }),
      ],
      ["subagent-artifacts/run1_input.md", "input\n"],
      ["subagent-artifacts/run1_output.md", "output\n"],
    ]);
    for (const [relativePath, content] of companionContents) {
      const path = join(layout.localDir, ...relativePath.split("/"));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
    const expectedCompanionPaths = [...companionContents.keys()].sort();

    const client = makeClient(fixture);
    const copy = t.mock.method(client, "copyto");
    const timeoutMs = 30_000;
    const archived = await archiveSessionToRemote(client, LOCATION, live, {
      timeoutMs,
      now: new Date("2025-02-01T03:04:05.000Z"),
    });
    assert.equal(archived.report.phase, "complete");
    assert.deepEqual(archived.report.retained, []);
    assert.deepEqual(archived.report.residual, []);
    assert.deepEqual(archived.report.unconfirmed, []);
    assert.equal(archived.report.message.includes("completed"), true);
    assert.ok(includesItem(archived.report.completed, "remote", layout.jsonlPath));
    assert.ok(includesItem(archived.report.completed, "remote", layout.summaryPath));
    assert.ok(includesItem(archived.report.completed, "local", live));

    assert.equal(existsSync(live), false);
    assert.equal(existsSync(join(layout.localDir, stem)), false);
    assert.equal(
      existsSync(
        join(layout.localDir, ".pi-agent-browser-artifacts", ID),
      ),
      false,
    );
    for (const relativePath of companionContents.keys())
      assert.equal(
        existsSync(join(layout.localDir, ...relativePath.split("/"))),
        false,
      );

    const remoteJsonl = remoteLocal(fixture, layout.jsonlPath);
    const remoteSummary = remoteLocal(fixture, layout.summaryPath);
    assert.equal(readFileSync(remoteJsonl, "utf8"), originalJsonl);
    const summaryText = readFileSync(remoteSummary, "utf8");
    const summary = parseRemoteSummary(summaryText, layout);
    assert.equal(summary.version, 1);
    assert.equal(summary.id, ID);
    assert.equal(summary.cwd, CWD);
    assert.equal(summary.messageCount, 2);
    assert.equal(summary.firstMessage, "first remote");
    assert.equal(summary.archivedAt, "2025-02-01T03:04:05.000Z");
    assert.deepEqual(summary.jsonl, {
      path: layout.filename,
      size: Buffer.byteLength(originalJsonl),
    });
    assert.equal("dev" in summary.jsonl, false);
    assert.equal("ino" in summary.jsonl, false);
    assert.deepEqual(
      summary.companions.map((entry) => entry.path).sort(),
      expectedCompanionPaths,
    );
    for (const entry of summary.companions) {
      assert.equal("dev" in entry, false);
      assert.equal("ino" in entry, false);
      assert.equal(
        entry.size,
        Buffer.byteLength(companionContents.get(entry.path)!),
      );
    }

    const archiveInvocations = readInvocations(fixture);
    assertRcloneSafety(archiveInvocations);
    assert.equal(
      archiveInvocations.filter((entry) => entry.command === "cat").length,
      0,
    );
    assert.equal(
      archiveInvocations.filter((entry) => entry.command === "copyto").length,
      2 + expectedCompanionPaths.length,
    );

    for (const { arguments: [, destination, options] } of copy.mock.calls) {
      assert.deepEqual(
        options,
        destination === layout.summaryPath
          ? { timeoutMs }
          : { timeoutMs, payload: true },
      );
    }
    copy.mock.resetCalls();
    clearLog(fixture);
    const restored = await restoreSessionFromRemote(
      client,
      LOCATION,
      { slug, filename: layout.filename },
      { timeoutMs: 0 },
    );
    for (const { arguments: [, , options] } of copy.mock.calls) {
      assert.deepEqual(options, { timeoutMs: 0, payload: true });
    }
    assert.equal(restored.report.phase, "complete");
    assert.deepEqual(restored.report.retained, []);
    assert.deepEqual(restored.report.residual, []);
    assert.deepEqual(restored.report.unconfirmed, []);
    assert.equal(restored.installed.jsonl, live);
    assert.equal(restored.removed.jsonl, layout.jsonlPath);
    assert.equal(restored.removed.summary, layout.summaryPath);
    assert.deepEqual(restored.summary, summary);

    assert.equal(readFileSync(live, "utf8"), originalJsonl);
    for (const [relativePath, content] of companionContents)
      assert.equal(
        readFileSync(
          join(layout.localDir, ...relativePath.split("/")),
          "utf8",
        ),
        content,
      );
    assertNoStaging();
    assert.equal(existsSync(remoteJsonl), false);
    assert.equal(existsSync(remoteSummary), false);
    for (const relativePath of companionContents.keys())
      assert.equal(
        existsSync(remoteLocal(fixture, remotePathFor(layout, relativePath))),
        false,
      );

    const restoreInvocations = readInvocations(fixture);
    assertRcloneSafety(restoreInvocations);
    const cats = restoreInvocations.filter(
      (entry) => entry.command === "cat",
    );
    assert.equal(cats.length, 2);
    assert.deepEqual(
      cats.map((entry) => entry.args.at(-1)).sort(),
      [
        layout.summaryPath,
        remotePathFor(layout, "subagent-artifacts/run1_meta.json"),
      ].sort(),
    );
    assert.equal(
      cats.some((entry) => entry.args.at(-1) === layout.jsonlPath),
      false,
    );
    assert.equal(
      restoreInvocations.filter((entry) => entry.command === "copyto").length,
      1 + expectedCompanionPaths.length,
    );
    assert.equal(
      restoreInvocations.filter(
        (entry) => entry.command === "deletefile",
      ).length,
      2 + expectedCompanionPaths.length,
    );
  }));

test("same-path targets are never overwritten on archive or restore", () =>
  withFixture(async (fixture) => {
    const client = makeClient(fixture);

    const layout1 = layoutFor(ID);
    const live1 = layout1.localJsonlPath;
    const localBytes1 = seedSession(live1, ID, ["local one"]);
    const remoteJsonl1 = remoteLocal(fixture, layout1.jsonlPath);
    mkdirSync(dirname(remoteJsonl1), { recursive: true });
    writeFileSync(remoteJsonl1, "existing remote body\n");
    const archiveError1 = await captureTransferError(() =>
      archiveSessionToRemote(client, LOCATION, live1),
    );
    assert.equal(archiveError1.phase, "conflict");
    assert.deepEqual(archiveError1.report.completed, []);
    assert.ok(
      includesItem(archiveError1.report.retained, "remote", layout1.jsonlPath),
    );
    assert.ok(includesItem(archiveError1.report.retained, "local", live1));
    assert.match(archiveError1.message, /already exists/);
    assert.match(archiveError1.message, /manually/i);
    assert.equal(readFileSync(live1, "utf8"), localBytes1);
    assert.equal(readFileSync(remoteJsonl1, "utf8"), "existing remote body\n");
    assert.equal(
      existsSync(remoteLocal(fixture, layout1.summaryPath)),
      false,
    );
    assert.deepEqual(
      new Set(readInvocations(fixture).map((entry) => entry.command)),
      new Set(["lsjson"]),
    );

    clearLog(fixture);
    const layout2 = layoutFor(ID2);
    const live2 = layout2.localJsonlPath;
    const stem2 = basename(layout2.filename, ".jsonl");
    const localBytes2 = seedSession(live2, ID2, ["local two"]);
    const localCompanion2 = join(layout2.localDir, stem2, "notes.txt");
    mkdirSync(dirname(localCompanion2), { recursive: true });
    writeFileSync(localCompanion2, "local companion\n");
    const remoteCompanion2 = remoteLocal(
      fixture,
      remotePathFor(layout2, `${stem2}/notes.txt`),
    );
    mkdirSync(dirname(remoteCompanion2), { recursive: true });
    writeFileSync(remoteCompanion2, "existing remote companion\n");
    const archiveError2 = await captureTransferError(() =>
      archiveSessionToRemote(client, LOCATION, live2),
    );
    assert.equal(archiveError2.phase, "conflict");
    assert.deepEqual(archiveError2.report.completed, []);
    assert.ok(
      includesItem(
        archiveError2.report.retained,
        "remote",
        remotePathFor(layout2, `${stem2}/notes.txt`),
      ),
    );
    assert.ok(includesItem(archiveError2.report.retained, "local", live2));
    assert.equal(readFileSync(live2, "utf8"), localBytes2);
    assert.equal(readFileSync(localCompanion2, "utf8"), "local companion\n");
    assert.equal(
      readFileSync(remoteCompanion2, "utf8"),
      "existing remote companion\n",
    );
    assert.equal(
      existsSync(remoteLocal(fixture, layout2.summaryPath)),
      false,
    );
    assert.deepEqual(
      new Set(readInvocations(fixture).map((entry) => entry.command)),
      new Set(["lsjson"]),
    );

    clearLog(fixture);
    const layout3 = layoutFor(ID3);
    const live3 = layout3.localJsonlPath;
    seedSession(live3, ID3, ["local three"]);
    await archiveSessionToRemote(client, LOCATION, live3);
    const remoteJsonl3 = remoteLocal(fixture, layout3.jsonlPath);
    const remoteSummary3 = remoteLocal(fixture, layout3.summaryPath);
    const remoteBytes3 = readFileSync(remoteJsonl3);
    const remoteSummaryBytes3 = readFileSync(remoteSummary3);
    mkdirSync(dirname(live3), { recursive: true });
    writeFileSync(live3, "existing local target\n");
    clearLog(fixture);
    const restoreError = await captureTransferError(() =>
      restoreSessionFromRemote(client, LOCATION, {
        slug,
        filename: layout3.filename,
      }),
    );
    assert.equal(restoreError.phase, "conflict");
    assert.deepEqual(restoreError.report.completed, []);
    assert.ok(includesItem(restoreError.report.retained, "local", live3));
    assert.ok(
      includesItem(restoreError.report.unconfirmed, "remote", layout3.jsonlPath),
    );
    assert.ok(
      includesItem(restoreError.report.retained, "remote", layout3.summaryPath),
    );
    assert.match(restoreError.message, /already exists/);
    assert.match(restoreError.message, /manually/i);
    assert.equal(readFileSync(live3, "utf8"), "existing local target\n");
    assert.deepEqual(readFileSync(remoteJsonl3), remoteBytes3);
    assert.deepEqual(readFileSync(remoteSummary3), remoteSummaryBytes3);
    const restoreCommands = readInvocations(fixture).map(
      (entry) => entry.command,
    );
    assert.deepEqual(
      new Set(restoreCommands),
      new Set(["cat", "lsjson"]),
    );
  }));

test("re-archiving after restore reuses empty companion directories but refuses nonempty or file roots", () =>
  withFixture(async (fixture) => {
    const client = makeClient(fixture);

    const layout = layoutFor(ID);
    const live = layout.localJsonlPath;
    const stem = basename(layout.filename, ".jsonl");
    const originalBody = seedSession(live, ID, ["restore then rearchive"]);
    const companionContents = new Map<string, string>([
      [`${stem}/notes.txt`, "restored notes\n"],
      [`${stem}/nested/deep.txt`, "nested notes\n"],
      [`.pi-agent-browser-artifacts/${ID}/shot.png`, "image\n"],
    ]);
    for (const [relativePath, content] of companionContents) {
      const path = join(layout.localDir, ...relativePath.split("/"));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }

    const archived = await archiveSessionToRemote(client, LOCATION, live, {
      now: new Date("2025-02-01T03:04:05.000Z"),
    });
    assert.equal(archived.report.phase, "complete");
    const remoteSummary = remoteLocal(fixture, layout.summaryPath);
    assert.equal(
      JSON.parse(readFileSync(remoteSummary, "utf8")).archivedAt,
      "2025-02-01T03:04:05.000Z",
    );

    clearLog(fixture);
    const restored = await restoreSessionFromRemote(client, LOCATION, {
      slug,
      filename: layout.filename,
    });
    assert.equal(restored.report.phase, "complete");
    assert.equal(readFileSync(live, "utf8"), originalBody);
    for (const [relativePath, content] of companionContents)
      assert.equal(
        readFileSync(
          join(layout.localDir, ...relativePath.split("/")),
          "utf8",
        ),
        content,
      );
    const stemRoot = remoteLocal(fixture, remotePathFor(layout, stem));
    const browserRoot = remoteLocal(
      fixture,
      remotePathFor(layout, `.pi-agent-browser-artifacts/${ID}`),
    );
    assert.equal(existsSync(stemRoot), true);
    assert.equal(existsSync(browserRoot), true);
    assert.deepEqual(readdirSync(stemRoot), ["nested"]);
    assert.deepEqual(readdirSync(join(stemRoot, "nested")), []);
    assert.deepEqual(readdirSync(browserRoot), []);

    clearLog(fixture);
    const rearchived = await archiveSessionToRemote(client, LOCATION, live, {
      now: new Date("2025-02-02T04:05:06.000Z"),
    });
    assert.equal(rearchived.report.phase, "complete");
    assert.deepEqual(rearchived.report.retained, []);
    assert.deepEqual(rearchived.report.residual, []);
    assert.deepEqual(rearchived.report.unconfirmed, []);
    assert.equal(existsSync(live), false);
    assert.equal(
      readFileSync(remoteLocal(fixture, layout.jsonlPath), "utf8"),
      originalBody,
    );
    const summaryText = readFileSync(remoteSummary, "utf8");
    const summary = parseRemoteSummary(summaryText, layout);
    assert.equal(summary.archivedAt, "2025-02-02T04:05:06.000Z");
    assert.deepEqual(
      summary.companions.map((entry) => entry.path).sort(),
      [...companionContents.keys()].sort(),
    );
    for (const [relativePath, content] of companionContents) {
      const path = remoteLocal(
        fixture,
        remotePathFor(layout, relativePath),
      );
      assert.equal(readFileSync(path, "utf8"), content);
    }
    const rearchiveInvocations = readInvocations(fixture);
    assertRcloneSafety(rearchiveInvocations);
    assert.equal(
      rearchiveInvocations.some((entry) => entry.command === "deletefile"),
      false,
    );
    assert.equal(
      rearchiveInvocations.some((entry) => entry.command === "copy"),
      false,
    );
    assert.equal(
      rearchiveInvocations.some((entry) => entry.command === "cat"),
      false,
    );
    for (const rootPath of [
      remotePathFor(layout, stem),
      remotePathFor(layout, `.pi-agent-browser-artifacts/${ID}`),
    ])
      assert.equal(
        rearchiveInvocations.some(
          (entry) =>
            entry.command === "lsjson" && entry.args.includes(rootPath),
        ),
        true,
      );

    const layout2 = layoutFor(ID2);
    const live2 = layout2.localJsonlPath;
    const stem2 = basename(layout2.filename, ".jsonl");
    const localBytes2 = seedSession(live2, ID2, ["nonempty root conflict"]);
    const localCompanion2 = join(layout2.localDir, stem2, "notes.txt");
    mkdirSync(dirname(localCompanion2), { recursive: true });
    writeFileSync(localCompanion2, "local notes\n");
    const remoteRoot2 = remoteLocal(
      fixture,
      remotePathFor(layout2, stem2),
    );
    mkdirSync(join(remoteRoot2, "nested"), { recursive: true });
    writeFileSync(
      join(remoteRoot2, "nested", "keep.txt"),
      "keep me\n",
    );
    clearLog(fixture);
    const nonemptyError = await captureTransferError(() =>
      archiveSessionToRemote(client, LOCATION, live2),
    );
    assert.equal(nonemptyError.phase, "conflict");
    assert.deepEqual(nonemptyError.report.completed, []);
    assert.match(nonemptyError.message, /already exists/);
    assert.match(
      nonemptyError.message,
      new RegExp(remotePathFor(layout2, stem2)),
    );
    assert.ok(
      includesItem(
        nonemptyError.report.retained,
        "remote",
        remotePathFor(layout2, stem2),
      ),
    );
    assert.ok(includesItem(nonemptyError.report.retained, "local", live2));
    assert.ok(
      includesItem(nonemptyError.report.retained, "local", localCompanion2),
    );
    assert.equal(readFileSync(live2, "utf8"), localBytes2);
    assert.equal(readFileSync(localCompanion2, "utf8"), "local notes\n");
    assert.equal(
      readFileSync(join(remoteRoot2, "nested", "keep.txt"), "utf8"),
      "keep me\n",
    );
    assert.equal(
      existsSync(remoteLocal(fixture, layout2.summaryPath)),
      false,
    );
    const nonemptyInvocations = readInvocations(fixture);
    assertRcloneSafety(nonemptyInvocations);
    assert.deepEqual(
      new Set(nonemptyInvocations.map((entry) => entry.command)),
      new Set(["lsjson"]),
    );

    const layout3 = layoutFor(ID3);
    const live3 = layout3.localJsonlPath;
    const stem3 = basename(layout3.filename, ".jsonl");
    const localBytes3 = seedSession(live3, ID3, ["file root conflict"]);
    const localCompanion3 = join(layout3.localDir, stem3, "notes.txt");
    mkdirSync(dirname(localCompanion3), { recursive: true });
    writeFileSync(localCompanion3, "local notes three\n");
    const remoteRoot3 = remoteLocal(
      fixture,
      remotePathFor(layout3, stem3),
    );
    mkdirSync(dirname(remoteRoot3), { recursive: true });
    writeFileSync(remoteRoot3, "root is a file\n");
    clearLog(fixture);
    const fileRootError = await captureTransferError(() =>
      archiveSessionToRemote(client, LOCATION, live3),
    );
    assert.equal(fileRootError.phase, "conflict");
    assert.deepEqual(fileRootError.report.completed, []);
    assert.match(fileRootError.message, /already exists/);
    assert.match(
      fileRootError.message,
      new RegExp(remotePathFor(layout3, stem3)),
    );
    assert.ok(
      includesItem(
        fileRootError.report.retained,
        "remote",
        remotePathFor(layout3, stem3),
      ),
    );
    assert.equal(readFileSync(live3, "utf8"), localBytes3);
    assert.equal(
      readFileSync(localCompanion3, "utf8"),
      "local notes three\n",
    );
    assert.equal(
      readFileSync(remoteRoot3, "utf8"),
      "root is a file\n",
    );
    assert.equal(
      existsSync(remoteLocal(fixture, layout3.summaryPath)),
      false,
    );
    const fileRootInvocations = readInvocations(fixture);
    assertRcloneSafety(fileRootInvocations);
    assert.deepEqual(
      new Set(fileRootInvocations.map((entry) => entry.command)),
      new Set(["lsjson"]),
    );
  }));

test("abnormal paths, summary mismatches, bad formats, and missing payloads fail with manual details", () =>
  withFixture(async (fixture) => {
    const client = makeClient(fixture);
    const layout = layoutFor(ID);
    const live = layout.localJsonlPath;
    const stem = basename(layout.filename, ".jsonl");
    const originalBody = seedSession(live, ID, ["format check"]);
    const localCompanion = join(layout.localDir, stem, "notes.txt");
    mkdirSync(dirname(localCompanion), { recursive: true });
    writeFileSync(localCompanion, "notes\n");
    await archiveSessionToRemote(client, LOCATION, live);
    const remoteJsonl = remoteLocal(fixture, layout.jsonlPath);
    const remoteSummary = remoteLocal(fixture, layout.summaryPath);
    const remoteCompanion = remoteLocal(
      fixture,
      remotePathFor(layout, `${stem}/notes.txt`),
    );
    const originalSummaryText = readFileSync(remoteSummary, "utf8");
    const originalSummary = JSON.parse(originalSummaryText) as RemoteSummary;
    const key = { slug, filename: layout.filename };

    const unsafeSummary: RemoteSummary = structuredClone(originalSummary);
    unsafeSummary.companions[0]!.path = "../escape.txt";
    writeFileSync(remoteSummary, `${JSON.stringify(unsafeSummary)}\n`);
    clearLog(fixture);
    const unsafeError = await captureTransferError(() =>
      restoreSessionFromRemote(client, LOCATION, key),
    );
    assert.equal(unsafeError.phase, "preflight");
    assert.deepEqual(unsafeError.report.completed, []);
    assert.match(unsafeError.message, /\.\.\/escape\.txt/);
    assert.match(unsafeError.message, /manually/i);
    assert.equal(existsSync(live), false);
    assert.equal(existsSync(join(sessionsRoot(), "escape.txt")), false);
    assert.deepEqual(readFileSync(remoteJsonl, "utf8"), originalBody);
    assert.equal(existsSync(remoteCompanion), true);
    assert.deepEqual(
      new Set(readInvocations(fixture).map((entry) => entry.command)),
      new Set(["cat", "lsjson"]),
    );

    writeFileSync(remoteSummary, originalSummaryText);
    const mismatchSummary: RemoteSummary = structuredClone(originalSummary);
    mismatchSummary.jsonl.size += 1;
    writeFileSync(remoteSummary, `${JSON.stringify(mismatchSummary)}\n`);
    clearLog(fixture);
    const mismatchError = await captureTransferError(() =>
      restoreSessionFromRemote(client, LOCATION, key),
    );
    assert.equal(mismatchError.phase, "preflight");
    assert.deepEqual(mismatchError.report.completed, []);
    assert.match(mismatchError.message, /does not match summary size/);
    assert.match(mismatchError.message, new RegExp(layout.jsonlPath));
    assert.match(mismatchError.message, /manually/i);
    assert.equal(existsSync(live), false);
    assert.equal(
      readInvocations(fixture).some(
        (entry) =>
          entry.command === "copyto" || entry.command === "deletefile",
      ),
      false,
    );
    assert.equal(existsSync(remoteCompanion), true);

    writeFileSync(remoteSummary, originalSummaryText);
    writeFileSync(remoteJsonl, "x".repeat(Buffer.byteLength(originalBody)));
    clearLog(fixture);
    const formatError = await captureTransferError(() =>
      restoreSessionFromRemote(client, LOCATION, key),
    );
    assert.equal(formatError.phase, "verify");
    assert.deepEqual(formatError.report.completed, []);
    assert.ok(
      includesItem(formatError.report.retained, "remote", layout.jsonlPath),
    );
    assert.ok(
      includesItem(formatError.report.missing, "local", layout.localJsonlPath),
    );
    assert.ok(
      includesItem(
        formatError.report.missing,
        "local",
        join(layout.localDir, stem, "notes.txt"),
      ),
    );
    assert.match(formatError.message, /confirmed missing \/ not installed/i);
    assert.equal(existsSync(remoteJsonl), true);
    assert.equal(existsSync(remoteCompanion), true);
    assert.match(formatError.message, /verification failed/i);
    assert.match(formatError.message, /Downloaded session format is invalid/);
    assert.match(formatError.message, /manually/i);
    assert.equal(existsSync(live), false);
    assertNoStaging();
    assert.equal(existsSync(remoteCompanion), true);
    assert.equal(
      readInvocations(fixture).some(
        (entry) => entry.command === "deletefile",
      ),
      false,
    );

    writeFileSync(remoteJsonl, originalBody);
    rmSync(remoteCompanion);
    clearLog(fixture);
    const missingError = await captureTransferError(() =>
      restoreSessionFromRemote(client, LOCATION, key),
    );
    assert.equal(missingError.phase, "preflight");
    assert.deepEqual(missingError.report.completed, []);
    assert.match(missingError.message, /Remote source is missing/);
    assert.match(
      missingError.message,
      new RegExp(remotePathFor(layout, `${stem}/notes.txt`)),
    );
    assert.match(missingError.message, /manually/i);
    assert.ok(
      includesItem(
        missingError.report.missing,
        "remote",
        remotePathFor(layout, `${stem}/notes.txt`),
      ),
    );
    assert.ok(
      includesItem(missingError.report.missing, "local", layout.localJsonlPath),
    );
    assert.ok(missingError.message.includes("confirmed missing / not installed"));
    assert.ok(
      missingError.message.includes(`local:${layout.localJsonlPath} (jsonl)`),
    );
    assert.equal(
      includesItem(
        missingError.report.retained,
        "remote",
        remotePathFor(layout, `${stem}/notes.txt`),
      ),
      false,
    );
    assert.equal(existsSync(live), false);
    assert.equal(
      readInvocations(fixture).some(
        (entry) =>
          entry.command === "copyto" || entry.command === "deletefile",
      ),
      false,
    );

    fs.unlinkSync(remoteSummary);
    clearLog(fixture);
    const missingSummaryError = await captureTransferError(() =>
      restoreSessionFromRemote(client, LOCATION, key),
    );
    assert.equal(missingSummaryError.phase, "preflight");
    assert.ok(
      includesItem(
        missingSummaryError.report.missing,
        "local",
        layout.localJsonlPath,
      ),
    );
    assert.ok(
      missingSummaryError.message.includes("confirmed missing / not installed"),
    );
    assert.ok(
      missingSummaryError.message.includes(`local:${layout.localJsonlPath} (jsonl)`),
    );
    assert.equal(existsSync(live), false);
    assert.equal(existsSync(remoteJsonl), true);
    assert.equal(
      readInvocations(fixture).some(
        (entry) => entry.command === "copyto" || entry.command === "deletefile",
      ),
      false,
    );
  }));

test("archive failures keep local sources and report completed, retained, and unconfirmed paths", () =>
  withFixture(async (fixture) => {
    const layout = layoutFor(ID);
    const live = layout.localJsonlPath;
    const stem = basename(layout.filename, ".jsonl");
    const originalBody = seedSession(live, ID, ["upload failure"]);
    const notes1 = join(layout.localDir, stem, "notes1.txt");
    const notes2 = join(layout.localDir, stem, "notes2.txt");
    mkdirSync(dirname(notes1), { recursive: true });
    writeFileSync(notes1, "one\n");
    writeFileSync(notes2, "two\n");
    const client = makeClient(fixture, {
      FAKE_RCLONE_FAIL_COMMAND: "copyto",
      FAKE_RCLONE_FAIL_MATCH: "notes2.txt",
      FAKE_RCLONE_FAIL_STDERR: "simulated upload failure",
    });
    const uploadError = await captureTransferError(() =>
      archiveSessionToRemote(client, LOCATION, live),
    );
    assert.equal(uploadError.phase, "upload");
    assert.ok(
      includesItem(uploadError.report.completed, "remote", layout.jsonlPath),
    );
    assert.ok(
      includesItem(
        uploadError.report.completed,
        "remote",
        remotePathFor(layout, `${stem}/notes1.txt`),
      ),
    );
    assert.ok(
      includesItem(
        uploadError.report.unconfirmed,
        "remote",
        remotePathFor(layout, `${stem}/notes2.txt`),
      ),
    );
    assert.ok(includesItem(uploadError.report.retained, "local", live));
    assert.ok(includesItem(uploadError.report.retained, "local", notes1));
    assert.ok(includesItem(uploadError.report.retained, "local", notes2));
    assert.match(uploadError.message, /resolve manually/);
    assert.match(uploadError.message, new RegExp(layout.jsonlPath));
    assert.match(uploadError.message, /notes2\.txt/);
    assert.equal(readFileSync(live, "utf8"), originalBody);
    assert.equal(readFileSync(notes1, "utf8"), "one\n");
    assert.equal(readFileSync(notes2, "utf8"), "two\n");
    assert.equal(existsSync(remoteLocal(fixture, layout.jsonlPath)), true);
    assert.equal(
      existsSync(remoteLocal(fixture, remotePathFor(layout, `${stem}/notes1.txt`))),
      true,
    );
    assert.equal(
      existsSync(remoteLocal(fixture, remotePathFor(layout, `${stem}/notes2.txt`))),
      false,
    );
    assert.equal(
      existsSync(remoteLocal(fixture, layout.summaryPath)),
      false,
    );

    clearLog(fixture);
    const layout2 = layoutFor(ID2);
    const live2 = layout2.localJsonlPath;
    const stem2 = basename(layout2.filename, ".jsonl");
    const originalBody2 = seedSession(live2, ID2, ["summary failure"]);
    const notes = join(layout2.localDir, stem2, "notes.txt");
    mkdirSync(dirname(notes), { recursive: true });
    writeFileSync(notes, "notes\n");
    const summaryFailClient = makeClient(fixture, {
      FAKE_RCLONE_FAIL_COMMAND: "copyto",
      FAKE_RCLONE_FAIL_MATCH: ".meta.json",
      FAKE_RCLONE_FAIL_STDERR: "simulated summary failure",
    });
    const summaryError = await captureTransferError(() =>
      archiveSessionToRemote(summaryFailClient, LOCATION, live2),
    );
    assert.equal(summaryError.phase, "summary");
    assert.ok(
      includesItem(summaryError.report.completed, "remote", layout2.jsonlPath),
    );
    assert.ok(
      includesItem(
        summaryError.report.completed,
        "remote",
        remotePathFor(layout2, `${stem2}/notes.txt`),
      ),
    );
    assert.ok(
      includesItem(
        summaryError.report.unconfirmed,
        "remote",
        layout2.summaryPath,
      ),
    );
    assert.ok(includesItem(summaryError.report.retained, "local", live2));
    assert.ok(includesItem(summaryError.report.retained, "local", notes));
    assert.match(summaryError.message, /resolve manually/);
    assert.match(summaryError.message, new RegExp(layout2.summaryPath));
    assert.equal(readFileSync(live2, "utf8"), originalBody2);
    assert.equal(readFileSync(notes, "utf8"), "notes\n");
    assert.equal(
      existsSync(remoteLocal(fixture, layout2.summaryPath)),
      false,
    );
  }));

test("archive failure observes only verified local sources and reports disappeared companions", () =>
  withFixture(async (fixture) => {
    const client = makeClient(fixture);
    const outside = join(fixture.dir, "outside.jsonl");
    writeFileSync(outside, sessionText(ID, ["outside source"]));
    const invalid = await captureTransferError(() =>
      archiveSessionToRemote(client, LOCATION, outside),
    );
    assert.equal(invalid.phase, "preflight");
    assert.equal(includesItem(invalid.report.retained, "local", outside), false);
    assert.equal(includesItem(invalid.report.missing, "local", outside), false);
    assert.equal(includesItem(invalid.report.unconfirmed, "local", outside), false);
    assert.doesNotMatch(invalid.message, new RegExp(`local:${outside}`));

    const layout = layoutFor(ID2);
    const live = layout.localJsonlPath;
    const stem = basename(layout.filename, ".jsonl");
    const body = seedSession(live, ID2, ["companion disappears during upload"]);
    const companion = join(layout.localDir, stem, "notes.txt");
    mkdirSync(dirname(companion), { recursive: true });
    writeFileSync(companion, "notes\n");
    const disappearingClient = makeClient(fixture, {
      FAKE_RCLONE_HOOK_COMMAND: "copyto",
      FAKE_RCLONE_HOOK_MATCH: layout.filename,
      FAKE_RCLONE_HOOK_ACTION: "delete",
      FAKE_RCLONE_HOOK_TARGET: companion,
    });
    const uploadError = await captureTransferError(() =>
      archiveSessionToRemote(disappearingClient, LOCATION, live),
    );
    assert.equal(uploadError.phase, "upload");
    assert.ok(includesItem(uploadError.report.retained, "local", live));
    assert.ok(includesItem(uploadError.report.missing, "local", companion));
    assert.equal(includesItem(uploadError.report.retained, "local", companion), false);
    assert.ok(uploadError.message.includes("confirmed missing / not installed"));
    assert.ok(uploadError.message.includes(`local:${companion} (companion)`));
    assert.equal(readFileSync(live, "utf8"), body);
    assert.equal(existsSync(companion), false);
    assert.equal(existsSync(remoteLocal(fixture, layout.jsonlPath)), true);
    assert.equal(
      existsSync(remoteLocal(fixture, remotePathFor(layout, `${stem}/notes.txt`))),
      false,
    );
  }));

test("archive cleanup failure and source recheck failure retain local source with report details", () =>
  withFixture(async (fixture) => {
    const client = makeClient(fixture);
    const layout = layoutFor(ID);
    const live = layout.localJsonlPath;
    const stem = basename(layout.filename, ".jsonl");
    const originalBody = seedSession(live, ID, ["cleanup failure"]);
    const companion = join(layout.localDir, stem, "notes.txt");
    mkdirSync(dirname(companion), { recursive: true });
    writeFileSync(companion, "notes\n");
    const mutableFs = fs as unknown as {
      unlinkSync: typeof fs.unlinkSync;
    };
    const originalUnlink = mutableFs.unlinkSync;
    mutableFs.unlinkSync = ((
      path: Parameters<typeof fs.unlinkSync>[0],
      ...args: unknown[]
    ) => {
      if (resolve(String(path)) === resolve(live)) {
        const error = new Error(
          "simulated local cleanup failure",
        ) as NodeJS.ErrnoException;
        error.code = "EIO";
        throw error;
      }
      return (originalUnlink as (...params: unknown[]) => void)(
        path,
        ...args,
      );
    }) as typeof fs.unlinkSync;
    syncBuiltinESMExports();
    try {
      const cleanupError = await captureTransferError(() =>
        archiveSessionToRemote(client, LOCATION, live),
      );
      assert.equal(cleanupError.phase, "cleanup");
      assert.ok(
        includesItem(
          cleanupError.report.retained,
          "local",
          live,
        ),
      );
      assert.ok(
        includesItem(
          cleanupError.report.completed,
          "remote",
          layout.summaryPath,
        ),
      );
      assert.ok(
        includesItem(
          cleanupError.report.completed,
          "remote",
          layout.jsonlPath,
        ),
      );
      assert.match(cleanupError.message, /Failed to remove local session/);
      assert.match(cleanupError.message, new RegExp(live));
      assert.match(cleanupError.message, /manually/i);
      assert.equal(readFileSync(live, "utf8"), originalBody);
      assert.equal(existsSync(companion), false);
      assert.equal(
        existsSync(remoteLocal(fixture, layout.jsonlPath)),
        true,
      );
      assert.equal(
        existsSync(remoteLocal(fixture, layout.summaryPath)),
        true,
      );
      assert.equal(
        existsSync(
          remoteLocal(
            fixture,
            remotePathFor(layout, `${stem}/notes.txt`),
          ),
        ),
        true,
      );
    } finally {
      mutableFs.unlinkSync = originalUnlink;
      syncBuiltinESMExports();
    }

    const layout2 = layoutFor(ID2);
    const live2 = layout2.localJsonlPath;
    const stem2 = basename(layout2.filename, ".jsonl");
    const originalBody2 = seedSession(live2, ID2, ["source change"]);
    const companion2 = join(layout2.localDir, stem2, "notes.txt");
    mkdirSync(dirname(companion2), { recursive: true });
    writeFileSync(companion2, "notes\n");
    const hookClient = makeClient(fixture, {
      FAKE_RCLONE_HOOK_COMMAND: "copyto",
      FAKE_RCLONE_HOOK_MATCH: layout2.filename,
      FAKE_RCLONE_HOOK_ACTION: "append",
      FAKE_RCLONE_HOOK_TARGET: live2,
      FAKE_RCLONE_HOOK_CONTENT: "\n# concurrent change\n",
    });
    const recheckError = await captureTransferError(() =>
      archiveSessionToRemote(hookClient, LOCATION, live2),
    );
    assert.equal(recheckError.phase, "recheck");
    assert.deepEqual(recheckError.report.unconfirmed, []);
    assert.ok(
      includesItem(
        recheckError.report.retained,
        "local",
        live2,
      ),
    );
    assert.ok(
      includesItem(recheckError.report.retained, "local", companion2),
    );
    assert.ok(
      includesItem(recheckError.report.completed, "remote", layout2.summaryPath),
    );
    assert.match(recheckError.message, /Local source changed before cleanup/);
    assert.match(recheckError.message, new RegExp(live2));
    assert.match(recheckError.message, /manually/i);
    assert.equal(
      readFileSync(live2, "utf8"),
      `${originalBody2}\n# concurrent change\n`,
    );
    assert.equal(readFileSync(companion2, "utf8"), "notes\n");
    assert.equal(
      existsSync(remoteLocal(fixture, layout2.summaryPath)),
      true,
    );

    const layout3 = layoutFor(ID3);
    const live3 = layout3.localJsonlPath;
    seedSession(live3, ID3, ["source disappears"]);
    const disappearedClient = makeClient(fixture, {
      FAKE_RCLONE_HOOK_COMMAND: "copyto",
      FAKE_RCLONE_HOOK_MATCH: layout3.filename,
      FAKE_RCLONE_HOOK_ACTION: "delete",
      FAKE_RCLONE_HOOK_TARGET: live3,
    });
    const disappearedError = await captureTransferError(() =>
      archiveSessionToRemote(disappearedClient, LOCATION, live3),
    );
    assert.equal(disappearedError.phase, "recheck");
    assert.equal(existsSync(live3), false);
    assert.ok(
      includesItem(disappearedError.report.missing, "local", live3),
    );
    assert.equal(
      includesItem(disappearedError.report.retained, "local", live3),
      false,
    );
  }));

test("archive companion replacement before cleanup keeps local source and remote archive", () =>
  withFixture(async (fixture) => {
    const layout = layoutFor(ID);
    const live = layout.localJsonlPath;
    const stem = basename(layout.filename, ".jsonl");
    const originalBody = seedSession(live, ID, ["companion replacement"]);
    const companion = join(layout.localDir, stem, "notes.txt");
    mkdirSync(dirname(companion), { recursive: true });
    writeFileSync(companion, "notes\n");
    const hookClient = makeClient(fixture, {
      FAKE_RCLONE_HOOK_COMMAND: "copyto",
      FAKE_RCLONE_HOOK_MATCH: "notes.txt",
      FAKE_RCLONE_HOOK_ACTION: "replace",
      FAKE_RCLONE_HOOK_TARGET: companion,
      FAKE_RCLONE_HOOK_CONTENT: "replaced companion\n",
    });
    const recheckError = await captureTransferError(() =>
      archiveSessionToRemote(hookClient, LOCATION, live),
    );
    assert.equal(recheckError.phase, "recheck");
    assert.deepEqual(recheckError.report.unconfirmed, []);
    assert.ok(includesItem(recheckError.report.retained, "local", live));
    assert.ok(
      includesItem(recheckError.report.retained, "local", companion),
    );
    assert.ok(
      includesItem(recheckError.report.completed, "remote", layout.summaryPath),
    );
    assert.ok(
      includesItem(
        recheckError.report.completed,
        "remote",
        remotePathFor(layout, `${stem}/notes.txt`),
      ),
    );
    assert.match(recheckError.message, /Local source changed before cleanup/);
    assert.match(recheckError.message, new RegExp(companion));
    assert.match(recheckError.message, /manually/i);
    assert.equal(readFileSync(live, "utf8"), originalBody);
    assert.equal(readFileSync(companion, "utf8"), "replaced companion\n");
    assert.equal(
      readFileSync(remoteLocal(fixture, layout.jsonlPath), "utf8"),
      originalBody,
    );
    assert.equal(
      readFileSync(
        remoteLocal(fixture, remotePathFor(layout, `${stem}/notes.txt`)),
        "utf8",
      ),
      "notes\n",
    );
    assert.equal(existsSync(remoteLocal(fixture, layout.summaryPath)), true);
  }));

test("archive revalidates a companion path immediately before upload", () =>
  withFixture(async (fixture) => {
    const layout = layoutFor(ID);
    const live = layout.localJsonlPath;
    const stem = basename(layout.filename, ".jsonl");
    const body = seedSession(live, ID, ["ancestor swap"]);
    const ancestor = join(layout.localDir, stem);
    const companion = join(ancestor, "notes.txt");
    mkdirSync(ancestor, { recursive: true });
    writeFileSync(companion, "inside bytes\n");
    const outside = join(fixture.dir, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "notes.txt"), "outside bytes\n");
    const hookClient = makeClient(fixture, {
      FAKE_RCLONE_HOOK_COMMAND: "copyto",
      FAKE_RCLONE_HOOK_MATCH: layout.filename,
      FAKE_RCLONE_HOOK_ACTION: "symlink",
      FAKE_RCLONE_HOOK_TARGET: ancestor,
      FAKE_RCLONE_HOOK_CONTENT: outside,
    });
    const error = await captureTransferError(() =>
      archiveSessionToRemote(hookClient, LOCATION, live),
    );
    assert.equal(error.phase, "upload");
    assert.equal(readFileSync(live, "utf8"), body);
    const remoteCompanion = remoteLocal(
      fixture,
      remotePathFor(layout, `${stem}/notes.txt`),
    );
    assert.equal(existsSync(remoteCompanion), false);
    assert.equal(readFileSync(join(outside, "notes.txt"), "utf8"), "outside bytes\n");
    assert.equal(existsSync(remoteLocal(fixture, layout.summaryPath)), false);
    assert.match(error.message, /unsafe ancestor|changed or escaped|escapes the session root/i);
  }));

test("restore download failure leaves remote source intact and cleans staging", () =>
  withFixture(async (fixture) => {
    const layout = layoutFor(ID);
    const live = layout.localJsonlPath;
    const stem = basename(layout.filename, ".jsonl");
    const originalBody = seedSession(live, ID, ["download failure"]);
    const companion = join(layout.localDir, stem, "notes.txt");
    mkdirSync(dirname(companion), { recursive: true });
    writeFileSync(companion, "notes\n");
    const client = makeClient(fixture);
    await archiveSessionToRemote(client, LOCATION, live);
    const remoteJsonl = remoteLocal(fixture, layout.jsonlPath);
    const remoteSummary = remoteLocal(fixture, layout.summaryPath);
    const remoteCompanion = remoteLocal(
      fixture,
      remotePathFor(layout, `${stem}/notes.txt`),
    );
    const remoteBodyBytes = readFileSync(remoteJsonl);
    const remoteSummaryBytes = readFileSync(remoteSummary);
    const remoteCompanionBytes = readFileSync(remoteCompanion);
    clearLog(fixture);
    const failingClient = makeClient(fixture, {
      FAKE_RCLONE_FAIL_COMMAND: "copyto",
      FAKE_RCLONE_FAIL_MATCH: "notes.txt",
      FAKE_RCLONE_FAIL_STDERR: "simulated download failure",
    });
    const downloadError = await captureTransferError(() =>
      restoreSessionFromRemote(failingClient, LOCATION, {
        slug,
        filename: layout.filename,
      }),
    );
    assert.equal(downloadError.phase, "download");
    assert.deepEqual(downloadError.report.completed, []);
    assert.deepEqual(downloadError.report.residual, []);
    assert.ok(
      includesItem(downloadError.report.missing, "local", layout.localJsonlPath),
    );
    assert.ok(
      includesItem(
        downloadError.report.missing,
        "local",
        join(layout.localDir, stem, "notes.txt"),
      ),
    );
    assert.ok(
      includesItem(downloadError.report.retained, "remote", layout.summaryPath),
    );
    assert.ok(
      includesItem(downloadError.report.retained, "remote", layout.jsonlPath),
    );
    assert.match(downloadError.message, /confirmed missing \/ not installed/i);
    assert.equal(existsSync(live), false);
    assert.equal(existsSync(join(layout.localDir, stem, "notes.txt")), false);
    assert.equal(existsSync(remoteJsonl), true);
    assert.equal(existsSync(remoteCompanion), true);
    assert.ok(
      includesItem(
        downloadError.report.retained,
        "remote",
        remotePathFor(layout, `${stem}/notes.txt`),
      ),
    );
    assert.match(downloadError.message, /Failed to download remote companion/);
    assert.match(
      downloadError.message,
      new RegExp(remotePathFor(layout, `${stem}/notes.txt`)),
    );
    assert.match(downloadError.message, /manually/i);
    assert.equal(existsSync(live), false);
    assertNoStaging();
    assert.deepEqual(readFileSync(remoteJsonl), remoteBodyBytes);
    assert.deepEqual(readFileSync(remoteSummary), remoteSummaryBytes);
    assert.deepEqual(readFileSync(remoteCompanion), remoteCompanionBytes);
    assert.equal(
      readInvocations(fixture).some(
        (entry) => entry.command === "deletefile",
      ),
      false,
    );
    assert.equal(readFileSync(remoteJsonl, "utf8"), originalBody);
  }));

test("restore accepts timestamp-less sessions using the summary mtime fallback", () =>
  withFixture(async (fixture) => {
    const layout = layoutFor(ID);
    const live = layout.localJsonlPath;
    mkdirSync(dirname(live), { recursive: true });
    const body = [
      JSON.stringify({ type: "session", version: 3, id: ID, cwd: CWD }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        message: { role: "user", content: "timestamp-less accepted session" },
      }),
      "",
    ].join("\n");
    writeFileSync(live, body);
    const originalMtime = new Date("2024-02-03T04:05:06.000Z");
    fs.utimesSync(live, originalMtime, originalMtime);
    const client = makeClient(fixture);
    await archiveSessionToRemote(client, LOCATION, live);
    const summary = parseRemoteSummary(
      readFileSync(remoteLocal(fixture, layout.summaryPath), "utf8"),
      layout,
    );
    assert.equal(summary.modified, originalMtime.toISOString());
    assert.notEqual(
      fs.statSync(remoteLocal(fixture, layout.jsonlPath)).mtime.toISOString(),
      summary.modified,
    );

    const restored = await restoreSessionFromRemote(client, LOCATION, {
      slug,
      filename: layout.filename,
    });
    assert.equal(restored.report.phase, "complete");
    assert.equal(readFileSync(live, "utf8"), body);
    assertNoStaging();
  }));

test("restore still verifies content-derived modified timestamps", () =>
  withFixture(async (fixture) => {
    const layout = layoutFor(ID);
    const live = layout.localJsonlPath;
    seedSession(live, ID, ["content timestamp must still match"]);
    const client = makeClient(fixture);
    await archiveSessionToRemote(client, LOCATION, live);
    const remoteJsonl = remoteLocal(fixture, layout.jsonlPath);
    const remoteSummary = remoteLocal(fixture, layout.summaryPath);
    const summary = JSON.parse(readFileSync(remoteSummary, "utf8")) as RemoteSummary;
    summary.modified = "2035-02-03T04:05:06.000Z";
    writeFileSync(remoteSummary, `${JSON.stringify(summary)}\n`);

    const error = await captureTransferError(() =>
      restoreSessionFromRemote(client, LOCATION, {
        slug,
        filename: layout.filename,
      }),
    );
    assert.equal(error.phase, "verify");
    assert.match(error.message, /Downloaded session does not match the remote summary/);
    assert.equal(existsSync(live), false);
    assert.equal(existsSync(remoteJsonl), true);
    assert.equal(existsSync(remoteSummary), true);
    assert.equal(
      readInvocations(fixture).some((entry) => entry.command === "deletefile"),
      false,
    );
    assertNoStaging();
  }));

test("restore preflight reports missing and uninspectable companion states", () =>
  withFixture(async (fixture) => {
    const createRemote = async (id: string) => {
      const layout = layoutFor(id);
      const stem = basename(layout.filename, ".jsonl");
      seedSession(layout.localJsonlPath, id, [`preflight ${id}`]);
      for (const name of ["a.txt", "b.txt", "c.txt"]) {
        const path = join(layout.localDir, stem, name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, name);
      }
      await archiveSessionToRemote(
        makeClient(fixture),
        LOCATION,
        layout.localJsonlPath,
      );
      return {
        layout,
        paths: ["a.txt", "b.txt", "c.txt"].map((name) =>
          remotePathFor(layout, `${stem}/${name}`),
        ),
      };
    };

    const missing = await createRemote(ID);
    fs.unlinkSync(remoteLocal(fixture, missing.paths[1]!));
    const missingError = await captureTransferError(() =>
      restoreSessionFromRemote(makeClient(fixture), LOCATION, {
        slug,
        filename: missing.layout.filename,
      }),
    );
    const interactiveError = await captureTransferError(() =>
      restoreSessionFromRemote(makeClient(fixture), LOCATION, {
        slug,
        filename: missing.layout.filename,
      }, { interactive: {} }),
    );
    assert.ok(includesItem(interactiveError.report.unconfirmed, "remote", missing.paths[2]!));
    assert.ok(includesItem(interactiveError.report.missing, "remote", missing.paths[1]!));
    assert.equal(missingError.phase, "preflight");
    assert.ok(includesItem(missingError.report.retained, "remote", missing.layout.summaryPath));
    assert.ok(includesItem(missingError.report.retained, "remote", missing.layout.jsonlPath));
    assert.ok(includesItem(missingError.report.retained, "remote", missing.paths[0]!));
    assert.ok(includesItem(missingError.report.missing, "remote", missing.paths[1]!));
    assert.ok(includesItem(missingError.report.unconfirmed, "remote", missing.paths[2]!));
    assert.equal(includesItem(missingError.report.retained, "remote", missing.paths[1]!), false);
    assert.equal(includesItem(missingError.report.retained, "remote", missing.paths[2]!), false);
    assert.equal(existsSync(missing.layout.localJsonlPath), false);
    assertNoStaging();

    writeFileSync(remoteLocal(fixture, missing.paths[1]!), "wrong length");
    const mismatch = await captureTransferError(() =>
      restoreSessionFromRemote(makeClient(fixture), LOCATION, {
        slug,
        filename: missing.layout.filename,
      }),
    );
    assert.equal(mismatch.phase, "preflight");
    assert.match(mismatch.message, /Remote companion size/);
    assert.ok(mismatch.message.includes(missing.paths[1]!));
    assert.ok(
      includesItem(mismatch.report.retained, "remote", missing.paths[2]!),
    );
    assert.equal(existsSync(missing.layout.localJsonlPath), false);

    const failedStat = await createRemote(ID2);
    const statError = await captureTransferError(() =>
      restoreSessionFromRemote(
        makeClient(fixture, {
          FAKE_RCLONE_FAIL_COMMAND: "lsjson",
          FAKE_RCLONE_FAIL_MATCH: failedStat.paths[1],
          FAKE_RCLONE_FAIL_STDERR: "simulated companion stat failure",
        }),
        LOCATION,
        { slug, filename: failedStat.layout.filename },
      ),
    );
    assert.equal(statError.phase, "preflight");
    assert.ok(includesItem(statError.report.retained, "remote", failedStat.layout.summaryPath));
    assert.ok(includesItem(statError.report.retained, "remote", failedStat.layout.jsonlPath));
    assert.ok(includesItem(statError.report.unconfirmed, "remote", failedStat.paths[1]!));
    assert.ok(includesItem(statError.report.unconfirmed, "remote", failedStat.paths[2]!));
    assert.equal(includesItem(statError.report.retained, "remote", failedStat.paths[1]!), false);
    assert.equal(includesItem(statError.report.residual, "remote", failedStat.paths[1]!), false);
    assert.equal(existsSync(failedStat.layout.localJsonlPath), false);
    assertNoStaging();
  }));

test("restore recheck reports a missing companion and leaves unverified paths unconfirmed", () =>
  withFixture(async (fixture) => {
    const layout = layoutFor(ID3);
    const live = layout.localJsonlPath;
    const stem = basename(layout.filename, ".jsonl");
    const body = seedSession(live, ID3, ["remote companion recheck"]);
    const localCompanions = ["a.txt", "b.txt", "c.txt"].map((name) =>
      join(layout.localDir, stem, name),
    );
    for (const path of localCompanions) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, basename(path));
    }
    await archiveSessionToRemote(makeClient(fixture), LOCATION, live);
    const paths = ["a.txt", "b.txt", "c.txt"].map((name) =>
      remotePathFor(layout, `${stem}/${name}`),
    );
    const missingPath = remoteLocal(fixture, paths[1]!);
    const hookClient = makeClient(fixture, {
      FAKE_RCLONE_HOOK_COMMAND: "copyto",
      FAKE_RCLONE_HOOK_MATCH: "b.txt",
      FAKE_RCLONE_HOOK_ACTION: "delete",
      FAKE_RCLONE_HOOK_TARGET: missingPath,
    });
    const error = await captureTransferError(() =>
      restoreSessionFromRemote(hookClient, LOCATION, {
        slug,
        filename: layout.filename,
      }),
    );
    assert.equal(error.phase, "recheck");
    assert.ok(includesItem(error.report.completed, "local", live));
    for (const path of localCompanions)
      assert.ok(includesItem(error.report.completed, "local", path));
    assert.ok(includesItem(error.report.retained, "remote", layout.summaryPath));
    assert.ok(includesItem(error.report.retained, "remote", layout.jsonlPath));
    assert.ok(includesItem(error.report.retained, "remote", paths[0]!));
    assert.ok(includesItem(error.report.missing, "remote", paths[1]!));
    assert.ok(includesItem(error.report.unconfirmed, "remote", paths[2]!));
    assert.equal(includesItem(error.report.retained, "remote", paths[1]!), false);
    assert.equal(includesItem(error.report.retained, "remote", paths[2]!), false);
    assert.match(error.message, /remote source is missing/);
    assert.doesNotMatch(error.message, /remote source was retained/);
    assert.equal(readFileSync(live, "utf8"), body);
    assert.equal(existsSync(remoteLocal(fixture, paths[1]!)), false);
    assert.equal(existsSync(remoteLocal(fixture, paths[2]!)), true);
    assertNoStaging();
    assert.equal(
      readInvocations(fixture).some((entry) => entry.command === "deletefile"),
      false,
    );
  }));

test("restore remote recheck failure keeps local install and remote source", () =>
  withFixture(async (fixture) => {
    const layout = layoutFor(ID);
    const live = layout.localJsonlPath;
    const stem = basename(layout.filename, ".jsonl");
    const originalBody = seedSession(live, ID, ["remote recheck"]);
    const companion = join(layout.localDir, stem, "notes.txt");
    mkdirSync(dirname(companion), { recursive: true });
    writeFileSync(companion, "notes\n");
    const client = makeClient(fixture);
    await archiveSessionToRemote(client, LOCATION, live);
    const remoteJsonl = remoteLocal(fixture, layout.jsonlPath);
    const remoteSummary = remoteLocal(fixture, layout.summaryPath);
    const remoteCompanion = remoteLocal(
      fixture,
      remotePathFor(layout, `${stem}/notes.txt`),
    );
    const remoteIno = fs.statSync(remoteJsonl).ino;
    const hookClient = makeClient(fixture, {
      FAKE_RCLONE_HOOK_COMMAND: "copyto",
      FAKE_RCLONE_HOOK_MATCH: layout.filename,
      FAKE_RCLONE_HOOK_ACTION: "replace",
      FAKE_RCLONE_HOOK_TARGET: remoteJsonl,
      FAKE_RCLONE_HOOK_CONTENT: originalBody,
    });
    clearLog(fixture);
    const recheckError = await captureTransferError(() =>
      restoreSessionFromRemote(hookClient, LOCATION, {
        slug,
        filename: layout.filename,
      }),
    );
    assert.equal(recheckError.phase, "recheck");
    assert.ok(
      includesItem(
        recheckError.report.unconfirmed,
        "remote",
        remotePathFor(layout, `${stem}/notes.txt`),
      ),
    );
    assert.ok(
      includesItem(recheckError.report.completed, "local", live),
    );
    assert.ok(
      includesItem(recheckError.report.completed, "local", companion),
    );
    assert.ok(
      includesItem(recheckError.report.retained, "remote", layout.summaryPath),
    );
    assert.ok(
      includesItem(recheckError.report.retained, "remote", layout.jsonlPath),
    );
    assert.ok(
      includesItem(
        recheckError.report.unconfirmed,
        "remote",
        remotePathFor(layout, `${stem}/notes.txt`),
      ),
    );
    assert.match(
      recheckError.message,
      /Remote source changed or could not be rechecked/,
    );
    assert.match(recheckError.message, new RegExp(layout.jsonlPath));
    assert.match(recheckError.message, /manually/i);
    assert.equal(readFileSync(live, "utf8"), originalBody);
    assert.equal(readFileSync(companion, "utf8"), "notes\n");
    assert.equal(readFileSync(remoteJsonl, "utf8"), originalBody);
    assert.notEqual(fs.statSync(remoteJsonl).ino, remoteIno);
    assert.equal(existsSync(remoteSummary), true);
    assert.equal(readFileSync(remoteCompanion, "utf8"), "notes\n");
    assertNoStaging();
    assert.equal(
      readInvocations(fixture).some(
        (entry) => entry.command === "deletefile",
      ),
      false,
    );
  }));

test("restore cleanup failure reports remote retained paths while local install stays complete", () =>
  withFixture(async (fixture) => {
    const layout = layoutFor(ID);
    const live = layout.localJsonlPath;
    const stem = basename(layout.filename, ".jsonl");
    const originalBody = seedSession(live, ID, ["cleanup restore"]);
    const companion = join(layout.localDir, stem, "notes.txt");
    mkdirSync(dirname(companion), { recursive: true });
    writeFileSync(companion, "notes\n");
    const client = makeClient(fixture);
    await archiveSessionToRemote(client, LOCATION, live);
    const remoteJsonl = remoteLocal(fixture, layout.jsonlPath);
    const remoteSummary = remoteLocal(fixture, layout.summaryPath);
    const remoteCompanion = remoteLocal(
      fixture,
      remotePathFor(layout, `${stem}/notes.txt`),
    );
    const remoteBodyBytes = readFileSync(remoteJsonl);
    const remoteSummaryBytes = readFileSync(remoteSummary);
    clearLog(fixture);
    const failingClient = makeClient(fixture, {
      FAKE_RCLONE_FAIL_COMMAND: "deletefile",
      FAKE_RCLONE_FAIL_MATCH: layout.jsonlPath,
      FAKE_RCLONE_FAIL_STDERR: "simulated remote delete failure",
    });
    const cleanupError = await captureTransferError(() =>
      restoreSessionFromRemote(failingClient, LOCATION, {
        slug,
        filename: layout.filename,
      }),
    );
    assert.equal(cleanupError.phase, "cleanup");
    assert.ok(includesItem(cleanupError.report.completed, "local", live));
    assert.ok(
      includesItem(cleanupError.report.completed, "local", companion),
    );
    assert.ok(
      includesItem(cleanupError.report.retained, "remote", layout.jsonlPath),
    );
    assert.ok(
      includesItem(cleanupError.report.retained, "remote", layout.summaryPath),
    );
    assert.match(cleanupError.message, /Failed to remove remote source/);
    assert.match(cleanupError.message, /confirmed retained/i);
    assert.match(cleanupError.message, new RegExp(layout.jsonlPath));
    assert.match(cleanupError.message, /manually/i);
    assert.equal(readFileSync(live, "utf8"), originalBody);
    assert.equal(readFileSync(companion, "utf8"), "notes\n");
    assert.deepEqual(readFileSync(remoteJsonl), remoteBodyBytes);
    assert.deepEqual(readFileSync(remoteSummary), remoteSummaryBytes);
    assert.equal(existsSync(remoteCompanion), false);
    assertNoStaging();
  }));

test("restore stops after deletefile errors even when stat confirms that target was removed", () =>
  withFixture(async (fixture) => {
    const layout = layoutFor(ID);
    const live = layout.localJsonlPath;
    const stem = basename(layout.filename, ".jsonl");
    const originalBody = seedSession(live, ID, ["removed then error"]);
    const companion = join(layout.localDir, stem, "notes.txt");
    mkdirSync(dirname(companion), { recursive: true });
    writeFileSync(companion, "notes\n");
    await archiveSessionToRemote(makeClient(fixture), LOCATION, live);
    const remoteJsonl = remoteLocal(fixture, layout.jsonlPath);
    const remoteSummary = remoteLocal(fixture, layout.summaryPath);
    const remoteCompanionPath = remotePathFor(layout, `${stem}/notes.txt`);
    const remoteCompanion = remoteLocal(fixture, remoteCompanionPath);
    clearLog(fixture);

    const cleanupError = await captureTransferError(() =>
      restoreSessionFromRemote(
        makeClient(fixture, {
          FAKE_RCLONE_DELETE_THEN_FAIL_MATCH: remoteCompanionPath,
          FAKE_RCLONE_DELETE_THEN_FAIL_STDERR: "delete reported failure after removal",
        }),
        LOCATION,
        { slug, filename: layout.filename },
      ),
    );

    assert.equal(cleanupError.phase, "cleanup");
    assert.ok(includesItem(cleanupError.report.completed, "local", live));
    assert.ok(includesItem(cleanupError.report.completed, "local", companion));
    assert.ok(includesItem(cleanupError.report.completed, "remote", remoteCompanionPath));
    assert.ok(includesItem(cleanupError.report.retained, "remote", layout.jsonlPath));
    assert.ok(includesItem(cleanupError.report.retained, "remote", layout.summaryPath));
    assert.match(cleanupError.message, /local installation is complete/i);
    assert.match(cleanupError.message, new RegExp(layout.jsonlPath));
    assert.match(cleanupError.message, new RegExp(layout.summaryPath));
    assert.match(cleanupError.message, /confirmed removed/i);
    assert.equal(existsSync(live), true);
    assert.equal(readFileSync(live, "utf8"), originalBody);
    assert.equal(readFileSync(companion, "utf8"), "notes\n");
    assert.equal(existsSync(remoteCompanion), false);
    assert.equal(existsSync(remoteJsonl), true);
    assert.equal(existsSync(remoteSummary), true);
    const invocations = readInvocations(fixture);
    const deleteCalls = invocations.filter((entry) => entry.command === "deletefile");
    assert.equal(deleteCalls.length, 1);
    const failedDeleteIndex = invocations.indexOf(deleteCalls[0]!);
    assert.equal(
      invocations.slice(failedDeleteIndex + 1).some((entry) =>
        ["copy", "copyto", "deletefile"].includes(entry.command),
      ),
      false,
    );
    assertNoStaging();
  }));

test("restore subtree pins every planned remote identity and reports completed and remaining files", () =>
  withFixture(async (fixture) => {
    const parent = liveFile(ID);
    const child = join(sessionsRoot(), slug, `b_${ID2}.jsonl`);
    seedSession(parent, ID, ["restore parent"]);
    seedSession(child, ID2, ["restore child"], { parent });
    await archiveSessionToRemote(makeClient(fixture), LOCATION, parent);
    await archiveSessionToRemote(makeClient(fixture), LOCATION, child);
    const parentLayout = layoutFor(ID);
    const childLayout = remoteSessionLayout(LOCATION, {
      slug,
      filename: basename(child),
    });
    const remoteChild = remoteLocal(fixture, childLayout.jsonlPath);
    const originalChild = readFileSync(remoteChild, "utf8");
    const client = makeClient(fixture, {
      FAKE_RCLONE_HOOK_COMMAND: "copyto",
      FAKE_RCLONE_HOOK_MATCH: parentLayout.filename,
      FAKE_RCLONE_HOOK_ACTION: "append",
      FAKE_RCLONE_HOOK_TARGET: remoteChild,
      FAKE_RCLONE_HOOK_CONTENT: "\n# changed during parent restore\n",
    });

    let failure: unknown;
    try {
      await restoreRemoteSubtree(client, LOCATION, {
        slug,
        filename: parentLayout.filename,
      });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof RemoteRestoreError, String(failure));
    const restoreError = failure as RemoteRestoreError;
    assert.equal(restoreError.partial.installedJsonl.length, 1);
    assert.deepEqual(restoreError.partial.installedJsonl, [parent]);
    assert.equal(restoreError.failedPath, childLayout.jsonlPath);
    assert.deepEqual(restoreError.remainingPaths, []);
    assert.match(restoreError.message, /completed 1 session/);
    assert.match(restoreError.message, new RegExp(childLayout.jsonlPath));
    assert.equal(existsSync(parent), true);
    assert.equal(existsSync(child), false);
    assert.equal(existsSync(remoteLocal(fixture, parentLayout.jsonlPath)), false);
    assert.equal(existsSync(remoteLocal(fixture, parentLayout.summaryPath)), false);
    assert.equal(readFileSync(remoteChild, "utf8"), `${originalChild}\n# changed during parent restore\n`);
    assert.equal(existsSync(remoteLocal(fixture, childLayout.summaryPath)), true);
  }));

test("restore preflight refuses descendant companion collisions before moving any subtree item", () =>
  withFixture(async (fixture) => {
    const parent = liveFile(ID);
    const child = join(sessionsRoot(), slug, `b_${ID2}.jsonl`);
    seedSession(parent, ID, ["restore parent"]);
    seedSession(child, ID2, ["restore child"], { parent });
    const childStem = basename(child, ".jsonl");
    const childLayout = remoteSessionLayout(LOCATION, { slug, filename: basename(child) });
    const childNote = join(sessionsRoot(), slug, childStem, "note.txt");
    mkdirSync(dirname(childNote), { recursive: true });
    writeFileSync(childNote, "remote note\n");
    const client = makeClient(fixture);
    await archiveSessionToRemote(client, LOCATION, parent);
    await archiveSessionToRemote(client, LOCATION, child);
    mkdirSync(dirname(childNote), { recursive: true });
    writeFileSync(childNote, "local collision\n");
    clearLog(fixture);

    const outcome = await restoreRemoteSubtree(client, LOCATION, {
      slug,
      filename: basename(parent),
    });
    assert.deepEqual(outcome, { kind: "refused", reason: "live-exists" });
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(child), false);
    assert.equal(readFileSync(childNote, "utf8"), "local collision\n");
    assert.equal(
      readInvocations(fixture).some((entry) =>
        ["copyto", "deletefile"].includes(entry.command),
      ),
      false,
    );
    assert.equal(existsSync(remoteLocal(fixture, layoutFor(ID).jsonlPath)), true);
    assert.equal(existsSync(remoteLocal(fixture, childLayout.jsonlPath)), true);
  }));

test("restore preflight refuses unsafe descendant companion ancestors before moving the parent", () =>
  withFixture(async (fixture) => {
    const parent = liveFile(ID);
    const child = join(sessionsRoot(), slug, `c_${ID3}.jsonl`);
    seedSession(parent, ID, ["restore parent"]);
    seedSession(child, ID3, ["restore child"], { parent });
    const childLayout = remoteSessionLayout(LOCATION, { slug, filename: basename(child) });
    const childStem = basename(child, ".jsonl");
    const childNote = join(sessionsRoot(), slug, childStem, "note.txt");
    mkdirSync(dirname(childNote), { recursive: true });
    writeFileSync(childNote, "remote note\n");
    const client = makeClient(fixture);
    await archiveSessionToRemote(client, LOCATION, parent);
    await archiveSessionToRemote(client, LOCATION, child);
    rmSync(dirname(childNote), { recursive: true, force: true });
    const outside = join(fixture.dir, "outside-child");
    mkdirSync(outside);
    symlinkSync(outside, dirname(childNote));
    clearLog(fixture);

    const outcome = await restoreRemoteSubtree(client, LOCATION, {
      slug,
      filename: basename(parent),
    });
    assert.deepEqual(outcome, { kind: "refused", reason: "invalid-destination" });
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(child), false);
    assert.equal(existsSync(remoteLocal(fixture, layoutFor(ID).jsonlPath)), true);
    assert.equal(existsSync(remoteLocal(fixture, childLayout.jsonlPath)), true);
    assert.equal(
      readInvocations(fixture).some((entry) =>
        ["copyto", "deletefile"].includes(entry.command),
      ),
      false,
    );
    assert.deepEqual(readdirSync(outside), []);
  }));

test("remote summary parsing validates format and unsafe payload paths", () => {
  const layout = layoutFor(ID);
  const stem = basename(layout.filename, ".jsonl");
  const valid: RemoteSummary = {
    version: 1,
    id: ID,
    idPresent: true,
    idNegativeZero: false,
    name: null,
    cwd: CWD,
    parentSessionPath: null,
    parentPresent: false,
    firstEntryId: "m1",
    firstMessage: "hello",
    created: "2025-01-01T00:00:00.000Z",
    modified: "2025-01-01T00:00:01.000Z",
    archivedAt: "2025-02-01T03:04:05.000Z",
    messageCount: 1,
    jsonl: { path: layout.filename, size: 10 },
    companions: [{ path: `${stem}/notes.txt`, size: 4 }],
  };
  assert.deepEqual(
    parseRemoteSummary(`${JSON.stringify(valid)}\n`, layout),
    valid,
  );
  assert.throws(
    () => parseRemoteSummary("not json", layout),
    /Remote summary is not valid JSON/,
  );
  const badVersion = { ...valid, version: 2 };
  assert.throws(
    () => parseRemoteSummary(JSON.stringify(badVersion), layout),
    /unsupported version 2/,
  );
  const unsafeCompanion: RemoteSummary = structuredClone(valid);
  unsafeCompanion.companions[0]!.path = "../escape.txt";
  assert.throws(
    () => parseRemoteSummary(JSON.stringify(unsafeCompanion), layout),
    /\.\.\/escape\.txt/,
  );
  const disallowedCompanion: RemoteSummary = structuredClone(valid);
  disallowedCompanion.companions[0]!.path = "other/notes.txt";
  assert.throws(
    () => parseRemoteSummary(JSON.stringify(disallowedCompanion), layout),
    /outside the allowed companion layout/,
  );
  const duplicateCompanion: RemoteSummary = structuredClone(valid);
  duplicateCompanion.companions.push({ ...valid.companions[0]! });
  assert.throws(
    () => parseRemoteSummary(JSON.stringify(duplicateCompanion), layout),
    /duplicate payload path/,
  );
});


test("unsafe filename IDs reject remote subagent manifests before restore or delete", () =>
  withFixture(async (fixture) => {
    const client = makeClient(fixture);
    const invalidIds = ["", ".", ".."];
    for (const [index, id] of invalidIds.entries()) {
      const filename = `a_${id}.jsonl`;
      const layout = remoteSessionLayout(LOCATION, { slug, filename });
      const body = Buffer.from(sessionText(id, [`unsafe filename ID ${index}`]));
      const metaPath = "subagent-artifacts/run_meta.json";
      const inputPath = "subagent-artifacts/run_input.md";
      const metadata = JSON.stringify({ parentSessionId: id });
      const input = `run for ${JSON.stringify(id)}\n`;
      const summary: RemoteSummary = {
        version: 1,
        id,
        idPresent: true,
        idNegativeZero: false,
        name: null,
        cwd: CWD,
        parentSessionPath: null,
        parentPresent: false,
        firstEntryId: "m1",
        firstMessage: `unsafe filename ID ${index}`,
        created: "2025-01-01T00:00:00.000Z",
        modified: "2025-01-01T00:00:01.000Z",
        archivedAt: "2025-02-01T03:04:05.000Z",
        messageCount: 1,
        jsonl: { path: filename, size: body.length },
        companions: [
          { path: metaPath, size: Buffer.byteLength(metadata) },
          { path: inputPath, size: Buffer.byteLength(input) },
        ],
      };
      const files = new Map<string, Buffer>([
        [layout.jsonlPath, body],
        [layout.summaryPath, Buffer.from(serializeRemoteSummary(summary))],
        [remotePathFor(layout, metaPath), Buffer.from(metadata)],
        [remotePathFor(layout, inputPath), Buffer.from(input)],
      ]);
      for (const [remotePath, bytes] of files) {
        const target = remoteLocal(fixture, remotePath);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, bytes);
      }

      clearLog(fixture);
      const restoreError = await captureTransferError(() =>
        restoreSessionFromRemote(client, LOCATION, { slug, filename }),
      );
      assert.equal(restoreError.phase, "preflight");
      assert.match(restoreError.message, /outside the allowed companion layout/i);
      assert.equal(existsSync(layout.localJsonlPath), false);
      assert.equal(
        readInvocations(fixture).some(
          (entry) => entry.command === "copyto" || entry.command === "deletefile",
        ),
        false,
      );

      clearLog(fixture);
      await assert.rejects(
        () => deleteRemoteSubtree(client, LOCATION, { slug, filename }),
        /outside the allowed companion layout/i,
      );
      assert.equal(
        readInvocations(fixture).some((entry) => entry.command === "deletefile"),
        false,
      );
      for (const [remotePath, bytes] of files)
        assert.deepEqual(readFileSync(remoteLocal(fixture, remotePath)), bytes);
    }
  }));

test("remote restore and delete enforce subagent metadata ownership before mutations", () =>
  withFixture(async (fixture) => {
    const client = makeClient(fixture);
    const seedRunArchive = async (
      id: string,
      run: string,
    ): Promise<{ layout: ReturnType<typeof layoutFor>; metaRemote: string; inputRemote: string }> => {
      const live = liveFile(id);
      seedSession(live, id, [`subagent ownership ${run}`]);
      const layout = layoutFor(id);
      const metaRelative = `subagent-artifacts/${run}_meta.json`;
      const inputRelative = `subagent-artifacts/${run}_input.md`;
      const metaLocal = join(layout.localDir, ...metaRelative.split("/"));
      const inputLocal = join(layout.localDir, ...inputRelative.split("/"));
      mkdirSync(dirname(metaLocal), { recursive: true });
      writeFileSync(metaLocal, JSON.stringify({ parentSessionId: id }));
      writeFileSync(inputLocal, `${run} input\n`);
      await archiveSessionToRemote(client, LOCATION, live);
      return {
        layout,
        metaRemote: remotePathFor(layout, metaRelative),
        inputRemote: remotePathFor(layout, inputRelative),
      };
    };
    const summaryPathFor = (layout: ReturnType<typeof layoutFor>) =>
      remoteLocal(fixture, layout.summaryPath);
    const rewriteSummary = (
      layout: ReturnType<typeof layoutFor>,
      update: (summary: RemoteSummary) => void,
    ): void => {
      const path = summaryPathFor(layout);
      const summary = JSON.parse(readFileSync(path, "utf8")) as RemoteSummary;
      update(summary);
      writeFileSync(path, serializeRemoteSummary(summary));
    };
    const snapshotRemote = (
      layout: ReturnType<typeof layoutFor>,
    ): Map<string, Buffer> => {
      const summary = JSON.parse(
        readFileSync(summaryPathFor(layout), "utf8"),
      ) as RemoteSummary;
      const paths = [
        layout.jsonlPath,
        layout.summaryPath,
        ...summary.companions.map((entry) => remotePathFor(layout, entry.path)),
      ];
      return new Map(
        paths.map((path) => [
          path,
          readFileSync(remoteLocal(fixture, path)),
        ]),
      );
    };

    const forged = await seedRunArchive(ID, "forgedrun");
    const forgedMeta = `${JSON.stringify({ parentSessionId: "unrelated-run-owner" })}\n`;
    writeFileSync(remoteLocal(fixture, forged.metaRemote), forgedMeta);
    rewriteSummary(forged.layout, (summary) => {
      const entry = summary.companions.find(
        (item) => item.path === "subagent-artifacts/forgedrun_meta.json",
      );
      assert.ok(entry);
      entry.size = Buffer.byteLength(forgedMeta);
    });
    const forgedBefore = snapshotRemote(forged.layout);
    clearLog(fixture);
    const restoreError = await captureTransferError(() =>
      restoreSessionFromRemote(client, LOCATION, {
        slug,
        filename: forged.layout.filename,
      }),
    );
    assert.equal(restoreError.phase, "preflight");
    assert.match(restoreError.message, /unverified/i);
    assert.match(restoreError.message, /parentSessionId/i);
    assert.equal(existsSync(forged.layout.localJsonlPath), false);
    for (const [path, bytes] of forgedBefore)
      assert.deepEqual(
        readFileSync(remoteLocal(fixture, path)),
        bytes,
        path,
      );
    const restoreCommands = readInvocations(fixture).map(
      (entry) => entry.command,
    );
    assert.deepEqual(
      new Set(restoreCommands),
      new Set(["cat", "lsjson"]),
    );
    assert.equal(
      readInvocations(fixture).some(
        (entry) => entry.args.at(-1) === forged.layout.jsonlPath,
      ),
      false,
    );

    clearLog(fixture);
    await assert.rejects(
      () =>
        deleteRemoteSubtree(client, LOCATION, {
          slug,
          filename: forged.layout.filename,
        }),
      /unverified|subagent|metadata|parentSessionId/i,
    );
    for (const [path, bytes] of forgedBefore)
      assert.deepEqual(
        readFileSync(remoteLocal(fixture, path)),
        bytes,
        path,
      );
    assert.equal(
      readInvocations(fixture).some(
        (entry) => entry.command === "deletefile",
      ),
      false,
    );

    const missingMeta = await seedRunArchive(ID2, "missingrun");
    rmSync(remoteLocal(fixture, missingMeta.metaRemote));
    rewriteSummary(missingMeta.layout, (summary) => {
      summary.companions = summary.companions.filter(
        (item) => item.path !== "subagent-artifacts/missingrun_meta.json",
      );
    });
    const missingBefore = snapshotRemote(missingMeta.layout);
    clearLog(fixture);
    const missingError = await captureTransferError(() =>
      restoreSessionFromRemote(client, LOCATION, {
        slug,
        filename: missingMeta.layout.filename,
      }),
    );
    assert.equal(missingError.phase, "preflight");
    assert.match(missingError.message, /unverified/i);
    assert.match(missingError.message, /without subagent-artifacts\/missingrun_meta\.json/i);
    assert.equal(existsSync(missingMeta.layout.localJsonlPath), false);
    for (const [path, bytes] of missingBefore)
      assert.deepEqual(
        readFileSync(remoteLocal(fixture, path)),
        bytes,
        path,
      );
    assert.equal(
      readInvocations(fixture).some(
        (entry) =>
          entry.command === "copyto" || entry.command === "deletefile",
      ),
      false,
    );

    const valid = await seedRunArchive(ID3, "validrun");
    const validBefore = snapshotRemote(valid.layout);
    clearLog(fixture);
    const deleted = await deleteRemoteSubtree(client, LOCATION, {
      slug,
      filename: valid.layout.filename,
    });
    assert.equal(deleted.kind, "ok");
    if (deleted.kind === "ok") {
      assert.equal(deleted.sessions, 1);
      assert.deepEqual(deleted.deletedPaths, [
        valid.inputRemote,
        valid.metaRemote,
        valid.layout.jsonlPath,
        valid.layout.summaryPath,
      ]);
    }
    for (const path of validBefore.keys())
      assert.equal(existsSync(remoteLocal(fixture, path)), false, path);
    const validCats = readInvocations(fixture).filter(
      (entry) => entry.command === "cat",
    );
    assert.equal(
      validCats.some((entry) => entry.args.at(-1) === valid.metaRemote),
      true,
    );
    assert.equal(
      readInvocations(fixture).some(
        (entry) => entry.args.at(-1) === valid.layout.jsonlPath && entry.command === "cat",
      ),
      false,
    );
  }));

test("restore staging stays hidden from All catalog and install refuses direct-copy fallback", () =>
  withFixture(async (fixture) => {
    const client = makeClient(fixture);
    const layout = layoutFor(ID);
    const body = seedSession(layout.localJsonlPath, ID, [
      "private staging catalog title",
    ]);
    await archiveSessionToRemote(client, LOCATION, layout.localJsonlPath);
    clearLog(fixture);
    const slowClient = makeClient(fixture, {
      FAKE_RCLONE_SLEEP_COMMAND: "copyto",
      FAKE_RCLONE_SLEEP_MATCH: layout.jsonlPath,
      FAKE_RCLONE_SLEEP_MS: "900",
    });
    const pending = restoreSessionFromRemote(
      slowClient,
      LOCATION,
      { slug, filename: layout.filename },
    );
    const deadline = Date.now() + 5_000;
    while (
      !readInvocations(fixture).some(
        (entry) =>
          entry.command === "copyto" &&
          entry.args.includes(layout.jsonlPath),
      )
    ) {
      assert.ok(Date.now() < deadline, "restore copy did not start");
      await new Promise((done) => setTimeout(done, 10));
    }
    assert.equal(
      readdirSync(sessionsRoot()).some((name) =>
        name.startsWith(".pi-sessions-restore-"),
      ),
      false,
    );
    assert.equal(
      readdirSync(layout.localDir).some((name) =>
        name.startsWith(".pi-sessions-restore-"),
      ),
      true,
    );
    const visible = await new SessionCatalog().load("all", "/unrelated-cwd", {
      sources: ["live"],
      archiveFilter: "active",
    });
    assert.deepEqual(visible, []);
    const restored = await pending;
    assert.equal(restored.report.phase, "complete");
    assert.equal(readFileSync(layout.localJsonlPath, "utf8"), body);
    assertNoStaging();

    const layout2 = layoutFor(ID2);
    const body2 = seedSession(layout2.localJsonlPath, ID2, [
      "cross device install title",
    ]);
    await archiveSessionToRemote(client, LOCATION, layout2.localJsonlPath);
    const remoteJsonl = remoteLocal(fixture, layout2.jsonlPath);
    const remoteSummary = remoteLocal(fixture, layout2.summaryPath);
    const remoteBody = readFileSync(remoteJsonl);
    const remoteSummaryBytes = readFileSync(remoteSummary);
    const mutableFs = fs as unknown as {
      linkSync: typeof fs.linkSync;
      copyFileSync: typeof fs.copyFileSync;
    };
    const originalLink = mutableFs.linkSync;
    const originalCopy = mutableFs.copyFileSync;
    let copiedIntoFinal = false;
    mutableFs.linkSync = (() => {
      const error = new Error("simulated EXDEV") as NodeJS.ErrnoException;
      error.code = "EXDEV";
      throw error;
    }) as typeof fs.linkSync;
    mutableFs.copyFileSync = ((
      source: Parameters<typeof fs.copyFileSync>[0],
      target: Parameters<typeof fs.copyFileSync>[1],
      mode?: Parameters<typeof fs.copyFileSync>[2],
    ) => {
      copiedIntoFinal = true;
      return originalCopy(source, target, mode);
    }) as typeof fs.copyFileSync;
    syncBuiltinESMExports();
    try {
      const installError = await captureTransferError(() =>
        restoreSessionFromRemote(client, LOCATION, {
          slug,
          filename: layout2.filename,
        }),
      );
      assert.equal(installError.phase, "install");
      assert.match(
        installError.message,
        /not on the destination filesystem|EXDEV/i,
      );
    assert.equal(copiedIntoFinal, false);
    assert.equal(existsSync(layout2.localJsonlPath), false);
    assert.ok(
      includesItem(installError.report.missing, "local", layout2.localJsonlPath),
    );
    assert.match(installError.message, /confirmed missing \/ not installed/i);
    assert.equal(existsSync(remoteJsonl), true);
    assert.equal(existsSync(remoteSummary), true);
    assert.equal(
      includesItem(installError.report.retained, "local", layout2.localJsonlPath),
      false,
    );
    assertNoStaging();
      assert.deepEqual(readFileSync(remoteJsonl), remoteBody);
      assert.deepEqual(readFileSync(remoteSummary), remoteSummaryBytes);
    } finally {
      mutableFs.linkSync = originalLink;
      mutableFs.copyFileSync = originalCopy;
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(remoteJsonl, "utf8"), body2);
  }));

test("planning compares only observed fields but requires each known attribute", () => {
  const observed = remoteAttributes({ Size: 0, ID: "", ModTime: "" });
  assert.deepEqual(observed, { size: 0 });
  assert.ok(matchesPlannedAttributes(observed, { size: 0, version: "new" }));
  assert.equal(matchesPlannedAttributes(observed, {}), false);
  assert.equal(matchesPlannedAttributes({ version: "old" }, observed), false);
  assert.equal(matchesPlannedAttributes({ modTime: "old" }, observed), false);
});

test("summary reads bind observable attributes and planned identity is checked before restore", () =>
  withFixture(async (fixture) => {
    const client = makeClient(fixture);
    const layout = layoutFor(ID);
    seedSession(layout.localJsonlPath, ID, [
      "summary attribute title",
    ]);
    await archiveSessionToRemote(client, LOCATION, layout.localJsonlPath);
    const remoteSummary = remoteLocal(fixture, layout.summaryPath);
    const remoteJsonl = remoteLocal(fixture, layout.jsonlPath);
    const summaryText = readFileSync(remoteSummary, "utf8");
    const summaryIno = fs.statSync(remoteSummary).ino;
    const replacementClient = makeClient(fixture, {
      FAKE_RCLONE_HOOK_COMMAND: "cat",
      FAKE_RCLONE_HOOK_MATCH: layout.summaryPath,
      FAKE_RCLONE_HOOK_ACTION: "replace",
      FAKE_RCLONE_HOOK_TARGET: remoteSummary,
      FAKE_RCLONE_HOOK_CONTENT: summaryText,
    });
    clearLog(fixture);
    const summaryError = await captureTransferError(() =>
      restoreSessionFromRemote(replacementClient, LOCATION, {
        slug,
        filename: layout.filename,
      }),
    );
    assert.equal(summaryError.phase, "preflight");
    assert.match(summaryError.message, /summary changed while being read/i);
    assert.notEqual(fs.statSync(remoteSummary).ino, summaryIno);
    assert.equal(readFileSync(remoteSummary, "utf8"), summaryText);
    assert.equal(existsSync(layout.localJsonlPath), false);
    assert.equal(existsSync(remoteJsonl), true);
    assert.equal(
      readInvocations(fixture).some(
        (entry) =>
          entry.command === "copyto" || entry.command === "deletefile",
      ),
      false,
    );
    assertNoStaging();

    const layout2 = layoutFor(ID2);
    const body2 = seedSession(layout2.localJsonlPath, ID2, [
      "planned identity title",
    ]);
    await archiveSessionToRemote(client, LOCATION, layout2.localJsonlPath);
    const remoteJsonl2 = remoteLocal(fixture, layout2.jsonlPath);
    const remoteSummary2 = remoteLocal(fixture, layout2.summaryPath);
    const summaryText2 = readFileSync(remoteSummary2, "utf8");
    const jsonlEntry = await client.stat(layout2.jsonlPath);
    const summaryEntry = await client.stat(layout2.summaryPath);
    assert.ok(jsonlEntry);
    assert.ok(summaryEntry);
    const expected = {
      location: LOCATION,
      layout: layout2,
      summary: parseRemoteSummary(summaryText2, layout2),
      jsonl: {
        size: jsonlEntry.Size,
        modTime: jsonlEntry.ModTime,
        version: jsonlEntry.ID,
      },
      summaryFile: {
        size: summaryEntry.Size,
        modTime: summaryEntry.ModTime,
        version: summaryEntry.ID,
      },
    };
    const replacement = join(dirname(remoteJsonl2), "body-replacement.tmp");
    writeFileSync(replacement, body2);
    const bodyIno = fs.statSync(remoteJsonl2).ino;
    fs.renameSync(replacement, remoteJsonl2);
    assert.notEqual(fs.statSync(remoteJsonl2).ino, bodyIno);
    clearLog(fixture);
    const identityError = await captureTransferError(() =>
      restoreSessionFromRemote(
        client,
        LOCATION,
        { slug, filename: layout2.filename },
        { expected },
      ),
    );
    assert.equal(identityError.phase, "preflight");
    assert.match(identityError.message, /body changed since planning/i);
    assert.equal(existsSync(layout2.localJsonlPath), false);
    assert.equal(existsSync(remoteJsonl2), true);
    assert.equal(existsSync(remoteSummary2), true);
    assert.equal(
      readInvocations(fixture).some(
        (entry) =>
          entry.command === "copyto" || entry.command === "deletefile",
      ),
      false,
    );
    assertNoStaging();

    const layout3 = layoutFor(ID3);
    const body3 = seedSession(layout3.localJsonlPath, ID3, [
      "planned identity success title",
    ]);
    await archiveSessionToRemote(client, LOCATION, layout3.localJsonlPath);
    const summaryText3 = readFileSync(
      remoteLocal(fixture, layout3.summaryPath),
      "utf8",
    );
    const jsonlEntry3 = await client.stat(layout3.jsonlPath);
    const summaryEntry3 = await client.stat(layout3.summaryPath);
    assert.ok(jsonlEntry3);
    assert.ok(summaryEntry3);
    const expected3 = {
      location: LOCATION,
      layout: layout3,
      summary: parseRemoteSummary(summaryText3, layout3),
      jsonl: {
        size: jsonlEntry3.Size,
        modTime: jsonlEntry3.ModTime,
        version: jsonlEntry3.ID,
      },
      summaryFile: {
        size: summaryEntry3.Size,
        modTime: summaryEntry3.ModTime,
        version: summaryEntry3.ID,
      },
    };
    const restored = await restoreSessionFromRemote(
      client,
      LOCATION,
      { slug, filename: layout3.filename },
      { expected: expected3 },
    );
    assert.equal(restored.report.phase, "complete");
    assert.equal(readFileSync(layout3.localJsonlPath, "utf8"), body3);
    assert.equal(
      existsSync(remoteLocal(fixture, layout3.jsonlPath)),
      false,
    );
    assert.equal(
      existsSync(remoteLocal(fixture, layout3.summaryPath)),
      false,
    );
    assert.equal(body2.length > 0, true);
  }));

test("restore cleanup reports unconfirmed removal when a failed delete cannot be rechecked", () =>
  withFixture(async (fixture) => {
    const layout = layoutFor(ID);
    const body = seedSession(layout.localJsonlPath, ID, [
      "unconfirmed remote cleanup title",
    ]);
    const baseClient = makeClient(fixture);
    await archiveSessionToRemote(baseClient, LOCATION, layout.localJsonlPath);
    let deleteFailed = false;
    const client = new Proxy(baseClient, {
      get(target, property, receiver) {
        if (property === "deletefile") {
          return async (
            path: string,
            options?: Parameters<RcloneClient["deletefile"]>[1],
          ) => {
            if (path === layout.jsonlPath) {
              deleteFailed = true;
              throw new Error("simulated ambiguous remote delete");
            }
            return target.deletefile(path, options);
          };
        }
        if (property === "stat") {
          return async (
            path: string,
            options?: Parameters<RcloneClient["stat"]>[1],
          ) => {
            if (deleteFailed && path === layout.jsonlPath)
              throw new Error("simulated remote recheck outage");
            return target.stat(path, options);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as RcloneClient;
    const cleanupError = await captureTransferError(() =>
      restoreSessionFromRemote(client, LOCATION, {
        slug,
        filename: layout.filename,
      }),
    );
    assert.equal(cleanupError.phase, "cleanup");
    assert.ok(
      includesItem(
        cleanupError.report.unconfirmed,
        "remote",
        layout.jsonlPath,
      ),
    );
    assert.equal(
      includesItem(
        cleanupError.report.retained,
        "remote",
        layout.jsonlPath,
      ),
      false,
    );
    assert.ok(
      includesItem(
        cleanupError.report.retained,
        "remote",
        layout.summaryPath,
      ),
    );
    assert.ok(
      includesItem(
        cleanupError.report.completed,
        "local",
        layout.localJsonlPath,
      ),
    );
    assert.match(cleanupError.message, /Failed to confirm remote source removal/i);
    assert.equal(readFileSync(layout.localJsonlPath, "utf8"), body);
    assert.equal(existsSync(remoteLocal(fixture, layout.jsonlPath)), true);
    assert.equal(existsSync(remoteLocal(fixture, layout.summaryPath)), true);
    assertNoStaging();
  }));

test("interactive plans supplement unknown child sizes before restore or deletion, including new descendants", () =>
  withFixture(async (f) => {
    const { planRemoteDelete, planRemoteRestore } = await import(
      "../../src/fork/storage/remote-actions.ts"
    );
    const parent = liveFile(ID),
      child = liveFile(ID2),
      key = { slug, filename: basename(parent) };
    const c = makeClient(f);
    seedSession(parent, ID);
    await archiveSessionToRemote(c, LOCATION, parent);
    const before = await planRemoteDelete(c, LOCATION, key, {
      interactive: {},
    });
    assert.equal(before.sessions, 1);
    seedSession(child, ID2, ["child"], { parent });
    const note = join(dirname(child), basename(child, ".jsonl"), "note");
    mkdirSync(dirname(note), { recursive: true });
    writeFileSync(note, "ok");
    await archiveSessionToRemote(c, LOCATION, child);
    const list = c.lsjson.bind(c),
      stat = c.stat.bind(c);
    c.lsjson = async (...args) => {
      const rows = await list(...args);
      for (const row of rows) if (row.Path?.endsWith("/note")) delete row.Size;
      return rows;
    };
    let unknown = true;
    c.stat = async (...args) => {
      const entry = await stat(...args);
      if (entry && unknown && args[0].endsWith("/note")) delete entry.Size;
      return entry;
    };
    const start = readInvocations(f).length;
    for (const action of [restoreRemoteSubtree, deleteRemoteSubtree]) {
      const interactive = {
        confirmed: before.targets.map((target) => ({
          ...target,
          location: LOCATION,
        })),
      };
      await assert.rejects(
        action(c, LOCATION, key, { interactive }),
        /Cannot verify size/,
      );
    }
    assert.ok(
      readInvocations(f)
        .slice(start)
        .every((call) => ["cat", "lsjson"].includes(call.command)),
    );
    assert.ok(!existsSync(parent) && !existsSync(child));
    unknown = false;
    for (const plan of [planRemoteDelete, planRemoteRestore]) {
      const valid = await plan(c, LOCATION, key, { interactive: {} });
      assert.ok(valid.kind === "ok" && valid.sessions === 2);
    }
  }));

test("strict restore and delete plans previews reject same-fingerprint summary overwrites before writes", () =>
  withFixture(async (fixture) => {
    const { planRemoteDelete, planRemoteRestore } = await import(
      "../../src/fork/storage/remote-actions.ts"
    );
    const client = makeClient(fixture);
    const layout = layoutFor(ID);
    const body = seedSession(layout.localJsonlPath, ID, [
      "strict expected title",
    ]);
    await archiveSessionToRemote(client, LOCATION, layout.localJsonlPath);
    const remoteSummaryPath = remoteLocal(fixture, layout.summaryPath);
    const remoteBodyPath = remoteLocal(fixture, layout.jsonlPath);
    const originalSummaryText = readFileSync(remoteSummaryPath, "utf8");
    const originalSummary = parseRemoteSummary(
      originalSummaryText,
      layout,
    );
    const jsonlStat = await client.stat(layout.jsonlPath);
    const summaryStat = await client.stat(layout.summaryPath);
    assert.ok(jsonlStat && summaryStat);
    const expected = {
      location: LOCATION,
      layout,
      summary: originalSummary,
      jsonl: {
        size: jsonlStat.Size,
        modTime: jsonlStat.ModTime,
        version: jsonlStat.ID,
      },
      summaryFile: {
        size: summaryStat.Size,
        modTime: summaryStat.ModTime,
        version: summaryStat.ID,
      },
    };
    const originalFile = fs.statSync(remoteSummaryPath);
    const changed = {
      ...originalSummary,
      cwd: "/remote-projecX",
    };
    const changedText = serializeRemoteSummary(changed);
    assert.equal(
      Buffer.byteLength(changedText),
      Buffer.byteLength(serializeRemoteSummary(originalSummary)),
    );
    writeFileSync(remoteSummaryPath, changedText);
    fs.utimesSync(remoteSummaryPath, originalFile.atime, originalFile.mtime);
    assert.equal(fs.statSync(remoteSummaryPath).size, summaryStat.Size);
    clearLog(fixture);
    const key = { slug, filename: layout.filename };
    await assert.rejects(
      planRemoteRestore(client, LOCATION, key, { expected }),
      /changed/i,
    );
    await assert.rejects(
      planRemoteDelete(client, LOCATION, key, { expected }),
      /changed/i,
    );
    for (const action of [restoreRemoteSubtree, deleteRemoteSubtree]) {
      await assert.rejects(
        action(client, LOCATION, key, { expected }),
        /changed/i,
      );
    }
    assert.equal(
      readInvocations(fixture).some(
        (entry) =>
          entry.command === "copyto" || entry.command === "deletefile",
      ),
      false,
    );
    assert.equal(existsSync(layout.localJsonlPath), false);
    assert.equal(existsSync(remoteBodyPath), true);
    assert.equal(existsSync(remoteSummaryPath), true);

    const freshPlan = await planRemoteRestore(client, LOCATION, key);
    assert.equal(freshPlan.kind, "ok");
    if (freshPlan.kind !== "ok") return;
    assert.equal(freshPlan.sessions, 1);
    assert.equal(freshPlan.targets[0]!.summary.cwd, "/remote-projecX");

    // Restoring the original summary allows a fresh strict plan/execution
    // without relying on any browse cache.
    writeFileSync(remoteSummaryPath, originalSummaryText);
    fs.utimesSync(remoteSummaryPath, originalFile.atime, originalFile.mtime);
    const restoredPlan = await planRemoteRestore(client, LOCATION, key);
    assert.equal(restoredPlan.kind, "ok");
    if (restoredPlan.kind !== "ok") return;
    assert.equal(restoredPlan.targets[0]!.summary.cwd, "/remote-project");
    const restored = await restoreRemoteSubtree(client, LOCATION, key, {
      expected: {
        location: LOCATION,
        layout,
        summary: restoredPlan.targets[0]!.summary,
        jsonl: restoredPlan.targets[0]!.jsonl,
        summaryFile: restoredPlan.targets[0]!.summaryFile,
      },
    });
    assert.equal(restored.kind, "ok");
    if (restored.kind !== "ok") return;
    assert.equal(restored.sessions, 1);
    assert.deepEqual(restored.installedJsonl, [layout.localJsonlPath]);
    assert.equal(readFileSync(layout.localJsonlPath, "utf8"), body);
    assert.equal(existsSync(remoteBodyPath), false);
    assert.equal(existsSync(remoteSummaryPath), false);
  }));

test("file backend: shallow browse, targeted lookup, streaming and restore", () =>
  withFixture(async fixture => {
    const { RcloneArchiveBackend } = await import("../../src/fork/storage/rclone-backend.ts");
    const { RcloneFileSystem } = await import("../../src/fork/storage/rclone-filesystem.ts");
    const backend = new RcloneArchiveBackend(LOCATION, new RcloneFileSystem(makeClient(fixture)));
    const file = liveFile(ID);
    const body = seedSession(file, ID);
    const plan = await backend.prepare({ action: "archive", sources: [file] });
    assert.equal((await plan.execute())[0]?.status, "completed");
    clearLog(fixture);
    const rows = [];
    for await (const entry of backend.listSessions({ cwd: CWD })) rows.push(entry);
    assert.equal(rows.length, 1);
    assert.ok(!readInvocations(fixture).some(i => i.args.includes("--recursive") || (i.command === "cat" && i.args.at(-1)?.endsWith(".jsonl"))));
    const ref = rows[0]!.ref;
    assert.deepEqual((await backend.findParentCandidates([file]))[0]?.ref, ref);
    const chunks = [];
    for await (const chunk of backend.readSession(ref)) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), body);
    const restore = await backend.prepare({ action: "restore", records: [ref] });
    assert.equal((await restore.execute())[0]?.installed, file);
    assert.equal(readFileSync(file, "utf8"), body);
  }));

test('file backend binds requested group at preparation and before delete',()=>withFixture(async fixture=>{
 const {RcloneArchiveBackend}=await import('../../src/fork/storage/rclone-backend.ts');const {RcloneFileSystem}=await import('../../src/fork/storage/rclone-filesystem.ts');
 const backend=new RcloneArchiveBackend(LOCATION,new RcloneFileSystem(makeClient(fixture)));
 const parent=liveFile(ID);seedSession(parent,ID);await (await backend.prepare({action:'archive',sources:[parent]})).execute();
 const root=(await backend.findParentCandidates([parent]))[0]!.ref;
 const plan=await backend.prepare({action:'delete',records:[root]});
 const child=liveFile('child');seedSession(child,'child',['child'],{parent});await (await backend.prepare({action:'archive',sources:[child]})).execute();clearLog(fixture);
 await assert.rejects(plan.execute(),/group changed/);await assert.rejects(backend.prepare({action:'restore',records:[root]}),/group changed/);
 assert.ok(!readInvocations(fixture).some(i=>i.command==='deletefile'||i.command==='copyto'));
}));

for(const changed of ['source','target'])test(`M13: rclone group rechecks second ${changed} before the first upload`,()=>withFixture(async fixture=>{
 const {RcloneArchiveBackend}=await import('../../src/fork/storage/rclone-backend.ts');const {RcloneFileSystem}=await import('../../src/fork/storage/rclone-filesystem.ts');
 const backend=new RcloneArchiveBackend(LOCATION,new RcloneFileSystem(makeClient(fixture)));
 const parent=liveFile(ID);seedSession(parent,ID);const child=liveFile('child');seedSession(child,'child',['child'],{parent});
 const plan=await backend.prepare({action:'archive',sources:[parent,child]});
 if(changed==='source'){fs.copyFileSync(child,child+'.replacement');fs.renameSync(child+'.replacement',child);}else{
 const {localSessionLayout}=await import('../../src/fork/storage/remote.ts');const target=remoteLocal(fixture,localSessionLayout(LOCATION,child).jsonlPath);mkdirSync(dirname(target),{recursive:true});writeFileSync(target,'occupied');}
 clearLog(fixture);await assert.rejects(plan.execute(),/changed|already exists/);assert.ok(existsSync(parent)&&existsSync(child));assert.ok(!readInvocations(fixture).some(i=>i.command==='copyto'||i.command==='deletefile'));
}));

test('M13: restore refuses overlapping exclusive companion roots before transfer',()=>withFixture(async fixture=>{
 const client=makeClient(fixture);const parent=liveFile(ID);const child=join(dirname(parent),`b_${ID}.jsonl`);
 for(const file of [parent,child]){
 seedSession(file,ID,['message'],file===child?{parent}:{});await archiveSessionToRemote(client,LOCATION,file);
 }
 for(const file of [parent,child]){
 const layout=remoteSessionLayout(LOCATION,{slug,filename:basename(file)});const path=`.pi-agent-browser-artifacts/${ID}/${basename(file)}.png`;const target=remoteLocal(fixture,remotePathFor(layout,path));mkdirSync(dirname(target),{recursive:true});writeFileSync(target,'x');const summaryPath=remoteLocal(fixture,layout.summaryPath);const summary=parseRemoteSummary(readFileSync(summaryPath,'utf8'),layout);writeFileSync(summaryPath,serializeRemoteSummary({...summary,companions:[{path,size:1}]}));
 }
 clearLog(fixture);const result=await restoreRemoteSubtree(client,LOCATION,{slug,filename:basename(parent)});assert.equal(result.kind,'refused');assert.ok(!readInvocations(fixture).some(i=>['copyto','deletefile','copy'].includes(i.command)));assert.ok(!existsSync(parent)&&!existsSync(child));
}));
test('cancel during final archive preflight reaches the in-flight stat',()=>withFixture(async fixture=>{
 const {RcloneArchiveBackend}=await import('../../src/fork/storage/rclone-backend.ts');const {RcloneFileSystem}=await import('../../src/fork/storage/rclone-filesystem.ts');const client=makeClient(fixture);const backend=new RcloneArchiveBackend(LOCATION,new RcloneFileSystem(client));const file=liveFile(ID);seedSession(file,ID);
 const controller=new AbortController();let observed:AbortSignal|undefined;
 client.stat=async(_,options)=>{observed=options?.signal;controller.abort();observed?.throwIfAborted();return undefined};
 await assert.rejects(backend.prepare({action:'archive',sources:[file]},{signal:controller.signal}),{name:'AbortError'});assert.equal(observed,controller.signal);assert.ok(existsSync(file));
}));

for (const mode of ['batch','pending']) test(`M13: ${mode} transfer observes progress and explicit cancellation between items`,()=>withFixture(async fixture=>{
 const {RcloneArchiveBackend}=await import('../../src/fork/storage/rclone-backend.ts');const {RcloneFileSystem}=await import('../../src/fork/storage/rclone-filesystem.ts');const client=makeClient(fixture);const backend=new RcloneArchiveBackend(LOCATION,new RcloneFileSystem(client));
 const sources=[ID,ID2,'last'].map(liveFile);for(const [i,file] of sources.entries())seedSession(file,[ID,ID2,'last'][i]!);
 const controller=new AbortController();const plan=await backend.prepare({action:'archive',sources},mode==='batch'?{beforeWrite:()=>{}}:{pendingId:ID,signal:controller.signal});
 const counts:number[]=[];const results=await plan.execute({signal:mode==='batch'?controller.signal:undefined,progress(n){counts.push(n);controller.abort()}});
 assert.deepEqual(counts,[1]);assert.deepEqual(results.map(item=>item.status),['completed','failed','unattempted']);assert.deepEqual(sources.map(file=>existsSync(file)),[false,true,true]);
}));

test('pending transfer cancellation during copy reaches the client and retains source',()=>withFixture(async fixture=>{
 const {RcloneArchiveBackend}=await import('../../src/fork/storage/rclone-backend.ts');const {RcloneFileSystem}=await import('../../src/fork/storage/rclone-filesystem.ts');const client=makeClient(fixture);const backend=new RcloneArchiveBackend(LOCATION,new RcloneFileSystem(client));
 const file=liveFile(ID);seedSession(file,ID);const controller=new AbortController();const plan=await backend.prepare({action:'archive',sources:[file]},{pendingId:ID});let observed:AbortSignal|undefined;
 client.copyto=async(_source,_destination,options)=>{observed=options?.signal;controller.abort();observed?.throwIfAborted()};
 const [result]=await plan.execute({signal:controller.signal});assert.equal(observed,controller.signal);assert.equal(result?.status,'failed');assert.ok(existsSync(file));
}));

for (const action of ['restore', 'delete'] as const)
  test(`backend ${action} reports completed parent, interrupted child and unattempted grandchild`, () =>
    withFixture(async fixture => {
      const { RcloneArchiveBackend } = await import('../../src/fork/storage/rclone-backend.ts');
      const { RcloneFileSystem } = await import('../../src/fork/storage/rclone-filesystem.ts');
      const layout = layoutFor('child');
      const client = makeClient(fixture, {
        FAKE_RCLONE_FAIL_COMMAND: 'deletefile',
        FAKE_RCLONE_FAIL_MATCH: layout.summaryPath,
        FAKE_RCLONE_FAIL_STDERR: 'child cleanup failed',
      });
      const backend = new RcloneArchiveBackend(LOCATION, new RcloneFileSystem(client));
      const parent = liveFile(ID);
      const child = liveFile('child');
      const later = liveFile('later');
      seedSession(parent, ID);
      seedSession(child, 'child', ['child'], {parent});
      seedSession(later, 'later', ['later'], {parent:child});
      const sources = [parent,child,later];
      await (await backend.prepare({action:'archive',sources})).execute();
      const records = [];
      for (const path of sources) records.push((await backend.findParentCandidates([path]))[0]!.ref);
      const plan = await backend.prepare({action,records});
      const progress: number[][] = [];
      const results = await plan.execute({progress:(n,total)=>progress.push([n,total])});
      assert.deepEqual(progress, [[1,3]]);
      assert.deepEqual(results.map(item=>item.status), ['completed','partial','unattempted']);
      assert.deepEqual(results.map(item=>item.source), records);
      assert.equal(results[1]?.stage, action==='restore'?'cleanup':'delete');
      assert.ok(results[1]?.residuals?.includes(layout.summaryPath));
      if(action==='restore') {
        assert.equal(results[0]?.installed,parent);
        assert.equal(results[1]?.installed,child);
        assert.ok(existsSync(child));
      }
      assert.ok(!existsSync(later));
      assert.ok(existsSync(remoteLocal(fixture,layoutFor('later').jsonlPath)));
    }));
