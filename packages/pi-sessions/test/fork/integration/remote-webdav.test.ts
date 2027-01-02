import {fileSnapshot} from "../../../src/fork/storage/file-snapshot.ts";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";

import { deleteSessionFile } from "../../../src/delete.ts";
import { FullTextStore } from "../../../src/fork/full-text.ts";
import {
  createRcloneClient,
  type RcloneClient,
} from "../../../src/fork/rclone/client.ts";
import { SessionCatalog } from "../../../src/fork/session-catalog.ts";
import { deleteRemoteSubtree } from "../../../src/fork/storage/remote-actions.ts";
import {
  RemoteTransferError,
  archiveSessionToRemote,
  remotePathFor,
  remoteSessionLayout,
  restoreSessionFromRemote,
  type RemoteSessionLayout,
} from "../../../src/fork/storage/remote.ts";
import { cwdDirName, sessionsRoot } from "../../../src/paths.ts";
import { parseQuery } from "../../../src/search.ts";
import { filterRecords } from "../../../src/sessions.ts";

const CWD = "/webdav-project";
const SLUG = cwdDirName(CWD);
const ARCHIVE_ENV = "PI_SESSIONS_ARCHIVE_DIR";
const REMOTE_URI = "rclone://loopback/pi-sessions";
const LOCATION = {
  kind: "rclone" as const,
  remote: "loopback",
  directory: "pi-sessions",
  target: "loopback:pi-sessions",
};
const ID1 = "01a0dddd-0000-7000-8000-000000000031";
const ID2 = "01a0dddd-0000-7000-8000-000000000032";
const ID3 = "01a0dddd-0000-7000-8000-000000000033";

interface WebdavFixture {
  dir: string;
  rootDir: string;
  configPath: string;
  agentA: string;
  agentB: string;
  baseUrl: string;
  stop: () => Promise<void>;
}

interface ServerHandle {
  child: ChildProcess;
  baseUrl: string;
  logs: () => string;
  stop: () => Promise<void>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function serverExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (!serverExited(child)) {
    const exited = new Promise<void>((resolve) => {
      if (serverExited(child)) resolve();
      else child.once("exit", () => resolve());
    });
    child.kill("SIGTERM");
    await Promise.race([exited, delay(2_000)]);
  }
  if (!serverExited(child)) {
    const exited = new Promise<void>((resolve) => {
      if (serverExited(child)) resolve();
      else child.once("exit", () => resolve());
    });
    child.kill("SIGKILL");
    await Promise.race([exited, delay(2_000)]);
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function startWebdav(
  rootDir: string,
  serverConfig: string,
): Promise<ServerHandle> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.env.RCLONE_BIN ?? "rclone",
      [
        "serve",
        "webdav",
        rootDir,
        "--addr",
        "127.0.0.1:0",
        "--config",
        serverConfig,
        "--log-level",
        "INFO",
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, RCLONE_CONFIG: serverConfig },
      },
    );
    let logs = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectPromise(
        new Error(`WebDAV server did not start in time: ${logs}`),
      );
    }, 15_000);
    const onData = (chunk: Buffer): void => {
      logs += chunk.toString("utf8");
      const match = logs.match(
        /WebDav Server started on \[(http:\/\/127\.0\.0\.1:\d+\/?)\]/,
      );
      if (settled || !match) return;
      settled = true;
      clearTimeout(timer);
      const baseUrl = match[1]!.endsWith("/")
        ? match[1]!
        : `${match[1]}/`;
      resolvePromise({
        child,
        baseUrl,
        logs: () => logs,
        stop: () => stopServer(child),
      });
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(
        new Error(
          `WebDAV server exited before ready (${code}/${signal}): ${logs}`,
        ),
      );
    });
  });
}

async function withWebdav(
  fn: (fixture: WebdavFixture) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pi-sessions-webdav-"));
  const savedEnv = { ...process.env };
  for (const key of Object.keys(process.env))
    if (key.startsWith("RCLONE_")) delete process.env[key];
  const rootDir = join(dir, "webdav-root");
  mkdirSync(rootDir, { recursive: true });
  const serverConfig = join(dir, "server.conf");
  writeFileSync(serverConfig, "");
  const configPath = join(dir, "rclone.conf");
  const agentA = join(dir, "agent-a");
  const agentB = join(dir, "agent-b");
  mkdirSync(join(agentA, "sessions"), { recursive: true });
  mkdirSync(agentB, { recursive: true });
  let server: ServerHandle | undefined;
  try {
    server = await startWebdav(rootDir, serverConfig);
    writeFileSync(
      configPath,
      `[loopback]\ntype = webdav\nurl = ${server.baseUrl}\nvendor = other\n`,
    );
    process.env.RCLONE_CONFIG = configPath;
    process.env[ARCHIVE_ENV] = REMOTE_URI;
    process.env.PI_CODING_AGENT_DIR = agentA;
    await fn({
      dir,
      rootDir,
      configPath,
      agentA,
      agentB,
      baseUrl: server.baseUrl,
      stop: () => server!.stop(),
    });
  } finally {
    if (server !== undefined) await server.stop();
    for (const key of Object.keys(process.env))
      if (!(key in savedEnv)) delete process.env[key];
    for (const [key, value] of Object.entries(savedEnv))
      process.env[key] = value;
    rmSync(dir, { recursive: true, force: true });
  }
}

function activateAgent(fixture: WebdavFixture, agentDir: string): void {
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env[ARCHIVE_ENV] = REMOTE_URI;
  process.env.RCLONE_CONFIG = fixture.configPath;
}

function makeClient(): RcloneClient {
  return createRcloneClient({ timeoutMs: 30_000 });
}

function sessionText(
  id: string,
  messages: readonly string[],
  cwd = CWD,
): string {
  const header = {
    type: "session",
    version: 3,
    id,
    cwd,
    timestamp: "2025-01-01T00:00:00.000Z",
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
  messages: readonly string[],
): { file: string; body: string } {
  const file = join(sessionsRoot(), SLUG, filename);
  mkdirSync(dirname(file), { recursive: true });
  const body = sessionText(id, messages);
  writeFileSync(file, body);
  return { file, body };
}

function seedCompanion(
  file: string,
  name: string,
  content: string,
): { path: string; relative: string } {
  const stem = basename(file, ".jsonl");
  const relative = `${stem}/${name}`;
  const path = join(dirname(file), ...relative.split("/"));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return { path, relative };
}

function layoutFor(filename: string): RemoteSessionLayout {
  return remoteSessionLayout(LOCATION, { slug: SLUG, filename });
}

function backendPath(fixture: WebdavFixture, remotePath: string): string {
  const index = remotePath.indexOf(":");
  assert.ok(index > 0, `not a remote path: ${remotePath}`);
  return join(fixture.rootDir, remotePath.slice(index + 1));
}

test("A archives over loopback WebDAV; B lists, searches Full text, and restores it", () =>
  withWebdav(async (fixture) => {
    activateAgent(fixture, fixture.agentA);
    const filename = `a_${ID1}.jsonl`;
    const seeded = seedLive(filename, ID1, [
      "WebDAV alpha intro",
      "second message carries hidden-webdav-needle",
    ]);
    const companion = seedCompanion(
      seeded.file,
      "notes.txt",
      "webdav companion\n",
    );
    const client = makeClient();
    const archived = await archiveSessionToRemote(
      client,
      LOCATION,
      seeded.file,
    );
    assert.equal(archived.operation, "archive");
    assert.equal(archived.source, seeded.file);
    assert.equal(existsSync(seeded.file), false);
    assert.equal(existsSync(companion.path), false);

    const layout = layoutFor(filename);
    const backendBody = backendPath(fixture, layout.jsonlPath);
    const backendSummary = backendPath(fixture, layout.summaryPath);
    const backendCompanion = backendPath(
      fixture,
      remotePathFor(layout, companion.relative),
    );
    assert.equal(existsSync(backendBody), true);
    assert.equal(readFileSync(backendBody, "utf8"), seeded.body);
    assert.equal(existsSync(backendSummary), true);
    const summary = JSON.parse(readFileSync(backendSummary, "utf8")) as {
      version?: number;
      id?: string;
      jsonl?: { path?: string; size?: number };
      companions?: Array<{ path?: string; size?: number }>;
    };
    assert.equal(summary.version, 1);
    assert.equal(summary.id, ID1);
    assert.equal(summary.jsonl?.path, layout.jsonlRelative);
    assert.equal(summary.jsonl?.size, Buffer.byteLength(seeded.body));
    assert.deepEqual(summary.companions, [
      {
        path: companion.relative,
        size: Buffer.byteLength("webdav companion\n"),
      },
    ]);
    assert.equal(
      readFileSync(backendCompanion, "utf8"),
      "webdav companion\n",
    );

    activateAgent(fixture, fixture.agentB);
    const clientB = makeClient();
    const rows = await new SessionCatalog().load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: clientB,
    });
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.equal(row.archived, true);
    assert.equal(row.actionable, true);
    assert.equal(row.rawId, ID1);
    assert.equal(row.info.path, layout.jsonlPath);
    assert.equal(row.info.cwd, CWD);
    assert.equal(row.info.firstMessage, "WebDAV alpha intro");
    assert.equal(fileSnapshot(row?.observation)?.location.target, LOCATION.target);
    assert.equal(fileSnapshot(row?.observation)?.summary?.id, ID1);

    const titleHits = filterRecords(rows, {
      archiveFilter: "archived",
      query: parseQuery("WebDAV alpha intro"),
    });
    assert.equal(titleHits.length, 1);

    const store = new FullTextStore({
      remoteClient: clientB,
    });
    const fullText = await store.scan(row);
    assert.ok(fullText);
    assert.match(fullText, /hidden-webdav-needle/);
    const projected = store.project(rows, true);
    assert.equal(
      filterRecords(projected, {
        archiveFilter: "archived",
        query: parseQuery("hidden-webdav-needle"),
      }).length,
      1,
    );
    assert.equal(
      filterRecords(projected, {
        archiveFilter: "archived",
        query: parseQuery("absent-webdav-token"),
      }).length,
      0,
    );

    assert.equal(existsSync(sessionsRoot()), false);
    const restored = await restoreSessionFromRemote(clientB, LOCATION, {
      slug: SLUG,
      filename,
    });
    const localFile = join(sessionsRoot(), SLUG, filename);
    const localCompanion = join(
      sessionsRoot(),
      SLUG,
      ...companion.relative.split("/"),
    );
    assert.equal(restored.installed.jsonl, localFile);
    assert.equal(readFileSync(localFile, "utf8"), seeded.body);
    assert.equal(readFileSync(localCompanion, "utf8"), "webdav companion\n");
    assert.equal(existsSync(backendBody), false);
    assert.equal(existsSync(backendSummary), false);
    assert.equal(existsSync(backendCompanion), false);

    const liveRows = await new SessionCatalog().load("current", CWD, {
      sources: ["live"],
      archiveFilter: "active",
      remoteClient: clientB,
    });
    assert.equal(liveRows.length, 1);
    assert.equal(liveRows[0]?.info.path, localFile);
  }));

test("restoring and re-archiving with companions reuses empty WebDAV directories without conflict", () =>
  withWebdav(async (fixture) => {
    activateAgent(fixture, fixture.agentA);
    const filename = `a_${ID2}.jsonl`;
    const seeded = seedLive(filename, ID2, [
      "WebDAV companion restore regression",
      "body survives restore and re-archive",
    ]);
    const companion = seedCompanion(
      seeded.file,
      "notes.txt",
      "webdav companion retained\n",
    );
    const nestedCompanion = seedCompanion(
      seeded.file,
      "nested/deep.txt",
      "webdav nested companion retained\n",
    );
    const clientA = makeClient();
    const firstArchive = await archiveSessionToRemote(
      clientA,
      LOCATION,
      seeded.file,
    );
    assert.equal(firstArchive.operation, "archive");
    const layout = layoutFor(filename);
    const remoteRoot = backendPath(
      fixture,
      remotePathFor(layout, layout.stem),
    );
    const remoteCompanion = backendPath(
      fixture,
      remotePathFor(layout, companion.relative),
    );
    const remoteNestedCompanion = backendPath(
      fixture,
      remotePathFor(layout, nestedCompanion.relative),
    );
    assert.equal(existsSync(remoteRoot), true);
    assert.deepEqual(readdirSync(remoteRoot).sort(), ["nested", "notes.txt"]);
    assert.equal(
      readFileSync(remoteNestedCompanion, "utf8"),
      "webdav nested companion retained\n",
    );

    activateAgent(fixture, fixture.agentB);
    const clientB = makeClient();
    const restored = await restoreSessionFromRemote(clientB, LOCATION, {
      slug: SLUG,
      filename,
    });
    const localFile = join(sessionsRoot(), SLUG, filename);
    const localCompanion = join(
      sessionsRoot(),
      SLUG,
      ...companion.relative.split("/"),
    );
    const localNestedCompanion = join(
      sessionsRoot(),
      SLUG,
      ...nestedCompanion.relative.split("/"),
    );
    assert.equal(restored.installed.jsonl, localFile);
    assert.equal(readFileSync(localFile, "utf8"), seeded.body);
    assert.equal(
      readFileSync(localCompanion, "utf8"),
      "webdav companion retained\n",
    );
    assert.equal(
      readFileSync(localNestedCompanion, "utf8"),
      "webdav nested companion retained\n",
    );
    assert.equal(existsSync(backendPath(fixture, layout.jsonlPath)), false);
    assert.equal(existsSync(backendPath(fixture, layout.summaryPath)), false);
    assert.equal(existsSync(remoteCompanion), false);
    assert.equal(existsSync(remoteNestedCompanion), false);
    assert.equal(existsSync(remoteRoot), true);
    assert.deepEqual(readdirSync(remoteRoot), ["nested"]);
    assert.deepEqual(readdirSync(join(remoteRoot, "nested")), []);

    const rearchived = await archiveSessionToRemote(
      clientB,
      LOCATION,
      localFile,
    );
    assert.equal(rearchived.operation, "archive");
    assert.equal(rearchived.source, localFile);
    assert.equal(existsSync(localFile), false);
    assert.equal(existsSync(localCompanion), false);
    assert.equal(existsSync(localNestedCompanion), false);
    assert.equal(readFileSync(backendPath(fixture, layout.jsonlPath), "utf8"), seeded.body);
    assert.equal(
      readFileSync(remoteCompanion, "utf8"),
      "webdav companion retained\n",
    );
    assert.equal(
      readFileSync(remoteNestedCompanion, "utf8"),
      "webdav nested companion retained\n",
    );
    assert.equal(existsSync(backendPath(fixture, layout.summaryPath)), true);
    assert.deepEqual(readdirSync(remoteRoot).sort(), ["nested", "notes.txt"]);
  }));

test("abnormal remote summaries stay non-actionable and orphan summaries produce no rows", () =>
  withWebdav(async (fixture) => {
    const client = makeClient();
    activateAgent(fixture, fixture.agentA);
    const missing = seedLive(`a_${ID1}.jsonl`, ID1, [
      "missing summary title",
    ]);
    await archiveSessionToRemote(client, LOCATION, missing.file);
    const missingLayout = layoutFor(`a_${ID1}.jsonl`);
    await client.deletefile(missingLayout.summaryPath);

    const invalid = seedLive(`b_${ID2}.jsonl`, ID2, [
      "invalid summary title",
    ]);
    await archiveSessionToRemote(client, LOCATION, invalid.file);
    const invalidLayout = layoutFor(`b_${ID2}.jsonl`);
    const invalidTemp = join(fixture.dir, "invalid-summary.json");
    writeFileSync(invalidTemp, "{not valid json");
    await client.copyto(invalidTemp, invalidLayout.summaryPath);

    const orphan = seedLive(`c_${ID3}.jsonl`, ID3, ["orphan title"]);
    await archiveSessionToRemote(client, LOCATION, orphan.file);
    const orphanLayout = layoutFor(`c_${ID3}.jsonl`);
    await client.deletefile(orphanLayout.jsonlPath);

    activateAgent(fixture, fixture.agentB);
    const clientB = makeClient();
    const rows = await new SessionCatalog().load("current", CWD, {
      sources: ["archive"],
      archiveFilter: "archived",
      remoteClient: clientB,
    });
    assert.equal(rows.length, 2);
    assert.equal(
      rows.some((row) => row.info.path === orphanLayout.jsonlPath),
      false,
    );
    const missingRow = rows.find(
      (row) => row.info.path === missingLayout.jsonlPath,
    );
    const invalidRow = rows.find(
      (row) => row.info.path === invalidLayout.jsonlPath,
    );
    assert.ok(missingRow);
    assert.ok(invalidRow);
    assert.equal(missingRow.actionable, false);
    assert.equal(fileSnapshot(missingRow?.observation)?.summary, undefined);
    assert.equal(missingRow.info.messageCount, 0);
    assert.match(missingRow.info.name ?? "", /Missing remote summary metadata/);
    assert.equal(invalidRow.actionable, false);
    assert.equal(fileSnapshot(invalidRow?.observation)?.summary, undefined);
    assert.match(invalidRow.observation?.error ?? "", /summary/i);

    const store = new FullTextStore({ remoteClient: clientB });
    for (const row of [missingRow, invalidRow]) {
      assert.equal(await store.scan(row), undefined);
      assert.equal(store.has(row), false);
    }
    const missingFilename = `a_${ID1}.jsonl`;
    await assert.rejects(
      () =>
        restoreSessionFromRemote(clientB, LOCATION, {
          slug: SLUG,
          filename: missingFilename,
        }),
      (error: unknown) => error instanceof RemoteTransferError,
    );
    assert.equal(
      existsSync(join(sessionsRoot(), SLUG, missingFilename)),
      false,
    );
    assert.equal(
      existsSync(backendPath(fixture, missingLayout.jsonlPath)),
      true,
    );
  }));

test("remote and local deletes stay isolated to the selected side in both directions", () =>
  withWebdav(async (fixture) => {
    const client = makeClient();
    activateAgent(fixture, fixture.agentA);
    const remoteDeleteFile = `a_${ID1}.jsonl`;
    const remoteSeed = seedLive(remoteDeleteFile, ID1, [
      "remote delete side title",
    ]);
    const remoteCompanion = seedCompanion(
      remoteSeed.file,
      "notes.txt",
      "remote delete companion\n",
    );
    await archiveSessionToRemote(client, LOCATION, remoteSeed.file);
    const remoteLayout = layoutFor(remoteDeleteFile);
    const remoteBodyPath = backendPath(fixture, remoteLayout.jsonlPath);
    const remoteSummaryPath = backendPath(fixture, remoteLayout.summaryPath);
    const remoteCompanionPath = backendPath(
      fixture,
      remotePathFor(remoteLayout, remoteCompanion.relative),
    );
    assert.equal(existsSync(remoteBodyPath), true);

    activateAgent(fixture, fixture.agentB);
    const localPeer = seedLive(remoteDeleteFile, "local-peer-id", [
      "local peer title",
    ]);
    const localPeerCompanion = seedCompanion(
      localPeer.file,
      "notes.txt",
      "local peer companion\n",
    );
    const localPeerBytes = readFileSync(localPeer.file);
    const localPeerCompanionBytes = readFileSync(localPeerCompanion.path);
    const remoteDeleted = await deleteRemoteSubtree(client, LOCATION, {
      slug: SLUG,
      filename: remoteDeleteFile,
    });
    assert.equal(remoteDeleted.kind, "ok");
    if (remoteDeleted.kind === "ok") assert.equal(remoteDeleted.sessions, 1);
    assert.equal(existsSync(remoteBodyPath), false);
    assert.equal(existsSync(remoteSummaryPath), false);
    assert.equal(existsSync(remoteCompanionPath), false);
    assert.equal(existsSync(localPeer.file), true);
    assert.equal(existsSync(localPeerCompanion.path), true);
    assert.deepEqual(readFileSync(localPeer.file), localPeerBytes);
    assert.deepEqual(
      readFileSync(localPeerCompanion.path),
      localPeerCompanionBytes,
    );

    activateAgent(fixture, fixture.agentA);
    const localDeleteFile = `b_${ID2}.jsonl`;
    const localDeleteSeed = seedLive(localDeleteFile, ID2, [
      "local delete side title",
    ]);
    const localDeleteCompanion = seedCompanion(
      localDeleteSeed.file,
      "notes.txt",
      "remote retained companion\n",
    );
    await archiveSessionToRemote(client, LOCATION, localDeleteSeed.file);
    const localDeleteLayout = layoutFor(localDeleteFile);
    const retainedBodyPath = backendPath(fixture, localDeleteLayout.jsonlPath);
    const retainedSummaryPath = backendPath(
      fixture,
      localDeleteLayout.summaryPath,
    );
    const retainedCompanionPath = backendPath(
      fixture,
      remotePathFor(localDeleteLayout, localDeleteCompanion.relative),
    );
    const retainedBody = readFileSync(retainedBodyPath);
    const retainedSummary = readFileSync(retainedSummaryPath);
    const retainedCompanion = readFileSync(retainedCompanionPath);

    activateAgent(fixture, fixture.agentB);
    const localSeed = seedLive(localDeleteFile, "local-delete-id", [
      "local delete title",
    ]);
    const localCompanion = seedCompanion(
      localSeed.file,
      "notes.txt",
      "local delete companion\n",
    );
    const deleted = deleteSessionFile(localSeed.file, {
      ops: {
        trash: () => false,
        remove: (path) => rmSync(path, { recursive: true, force: true }),
      },
    });
    assert.equal(deleted.refused, false);
    assert.equal(existsSync(localSeed.file), false);
    assert.equal(existsSync(localCompanion.path), false);
    assert.equal(existsSync(retainedBodyPath), true);
    assert.equal(existsSync(retainedSummaryPath), true);
    assert.equal(existsSync(retainedCompanionPath), true);
    assert.deepEqual(readFileSync(retainedBodyPath), retainedBody);
    assert.deepEqual(readFileSync(retainedSummaryPath), retainedSummary);
    assert.deepEqual(
      readFileSync(retainedCompanionPath),
      retainedCompanion,
    );
  }));

test("offline WebDAV archive reports an error and retains the local source", () =>
  withWebdav(async (fixture) => {
    activateAgent(fixture, fixture.agentA);
    const filename = `a_${ID1}.jsonl`;
    const source = seedLive(filename, ID1, ["offline source title"]);
    const companion = seedCompanion(
      source.file,
      "notes.txt",
      "offline companion\n",
    );
    const sourceBytes = readFileSync(source.file);
    const companionBytes = readFileSync(companion.path);
    const layout = layoutFor(filename);
    const backendBody = backendPath(fixture, layout.jsonlPath);

    activateAgent(fixture, fixture.agentB);
    const liveB = seedLive(`b_${ID2}.jsonl`, ID2, ["offline live title"]);
    const liveBBytes = readFileSync(liveB.file);

    const client = createRcloneClient({ timeoutMs: 5_000 });
    await fixture.stop();
    // The source belongs to agent A; restore that active root before archiving.
    activateAgent(fixture, fixture.agentA);

    await assert.rejects(
      () => archiveSessionToRemote(client, LOCATION, source.file),
      (error: unknown) => {
        assert.ok(error instanceof RemoteTransferError);
        assert.equal(error.phase, "conflict");
        assert.match(
          error.message,
          /Failed to inspect remote target|connection refused|dial tcp|connect:/i,
        );
        assert.doesNotMatch(
          error.message,
          /Not a live regular session file|Session identity changed/i,
        );
        return true;
      },
    );
    assert.equal(existsSync(source.file), true);
    assert.equal(existsSync(companion.path), true);
    assert.deepEqual(readFileSync(source.file), sourceBytes);
    assert.deepEqual(readFileSync(companion.path), companionBytes);
    assert.equal(existsSync(backendBody), false);

    // Active browsing must remain usable on B while the remote is offline.
    activateAgent(fixture, fixture.agentB);
    const activeRows = await new SessionCatalog().load("current", CWD, {
      sources: ["live"],
      archiveFilter: "active",
      remoteClient: client,
    });
    assert.equal(activeRows.length, 1);
    assert.equal(activeRows[0]?.info.path, liveB.file);
    assert.deepEqual(readFileSync(liveB.file), liveBBytes);

    await assert.rejects(
      () =>
        new SessionCatalog().load("current", CWD, {
          sources: ["archive"],
          archiveFilter: "archived",
          remoteClient: client,
        }),
      /webdav|connection|dial|connect|failed/i,
    );
  }));
