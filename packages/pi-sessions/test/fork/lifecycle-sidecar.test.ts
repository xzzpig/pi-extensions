import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { archiveSessionFile, restoreSessionFile } from "../../src/archive.ts";
import { sessionIdFromFile } from "../../src/paths.ts";
import { setPending, readPending } from "../../src/state.ts";
import { deleteSessionFile } from "../../src/delete.ts";
import {
  readSidecar,
  rebuildSidecarSync,
  sidecarPath,
} from "../../src/fork/archive-sidecar.ts";
import { clearLiteCache } from "../../src/fork/lite-session-info.ts";
import { beginMutation } from "../../src/fork/mutation-log.ts";
function env(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "sidecar-lifecycle-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    fn(dir);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
}
function seed(file: string, id: string, name: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "session_info", id: "name-entry", name })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: `hello ${id}` } })}\n`,
  );
}

test("synchronous archive writes sidecars and restore removes them without modifying index", () =>
  env((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archived = join(dir, "sessions-archive", "A", "x.jsonl"),
      index = join(dir, "sessions-archive", "index.json");
    seed(live, "id", "real-name");
    mkdirSync(dirname(index), { recursive: true });
    writeFileSync(index, '{"unrelated":{"id":"keep"}}');
    const baseline = readFileSync(index, "utf8");
    assert.deepEqual(
      archiveSessionFile(live, { now: new Date("2025-02-01T00:00:00Z") }),
      [archived],
    );
    const meta = readSidecar(archived);
    assert.equal(meta?.name, "real-name");
    assert.equal(meta?.archivedAt, "2025-02-01T00:00:00.000Z");
    assert.equal(meta?.messageCount, 1);
    assert.equal(readFileSync(index, "utf8"), baseline);
    const side = sidecarPath(archived);
    assert.deepEqual(restoreSessionFile(archived), [live]);
    assert.equal(existsSync(side), false);
    assert.equal(readFileSync(index, "utf8"), baseline);
  }));

test("delete archive removes its sidecar and leaves legacy index untouched", () =>
  env((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archived = join(dir, "sessions-archive", "A", "x.jsonl"),
      index = join(dir, "sessions-archive", "index.json");
    seed(live, "id", "name");
    mkdirSync(dirname(index), { recursive: true });
    writeFileSync(
      index,
      '{"A/x.jsonl":{"id":"id","archivedAt":"2030-01-01T00:00:00.000Z"}}',
    );
    const baseline = readFileSync(index, "utf8");
    archiveSessionFile(live);
    const side = sidecarPath(archived);
    assert.ok(existsSync(side));
    const result = deleteSessionFile(archived, {
      ops: {
        trash: () => false,
        remove: (path) => rmSync(path, { recursive: true, force: true }),
      },
    });
    assert.deepEqual(result.deleted, [archived]);
    assert.equal(existsSync(side), false);
    assert.equal(readFileSync(index, "utf8"), baseline);
  }));

test("conflicting archive slot clears old sidecar before replacing same-fingerprint file", () =>
  env((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "old", "Old");
    archiveSessionFile(live, { now: new Date("2025-01-01") });
    const old = readSidecar(archive)!;
    seed(live, "new", "New");
    const fixed = new Date(old.jsonl.mtimeMs);
    utimesSync(live, fixed, fixed);
    assert.equal(statSync(live).size, old.jsonl.size);
    assert.deepEqual(
      archiveSessionFile(live, { now: new Date("2026-01-01") }),
      [archive],
    );
    const next = readSidecar(archive);
    assert.equal(next?.id, "new");
    assert.equal(next?.name, "New");
    assert.equal(next?.archivedAt, "2026-01-01T00:00:00.000Z");
  }));

test("continuation failure preserves sidecar; successful merge refreshes its date and count", () =>
  env((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "id", "name");
    archiveSessionFile(live, { now: new Date("2025-02-01") });
    const side = sidecarPath(archive),
      before = readFileSync(side, "utf8");
    mkdirSync(dirname(live), { recursive: true });
    writeFileSync(
      live,
      `${JSON.stringify({ type: "message", id: "m2", parentId: "m", message: { role: "user", content: "tail" } })}\n`,
    );
    const mutation = beginMutation();
    assert.throws(
      () =>
        archiveSessionFile(live, {
          mutation,
          continuationOps: {
            append: () => {
              throw Error("no bytes");
            },
            unlink: () => {
              throw Error("not reached");
            },
          },
        }),
      /Continuation/,
    );
    const result = mutation.endMutation();
    assert.equal(result.performed, false);
    assert.equal(result.partial, true);
    assert.equal(readFileSync(side, "utf8"), before);
    assert.equal(existsSync(live), true);
    assert.deepEqual(archiveSessionFile(live), [archive]);
    const meta = readSidecar(archive);
    assert.equal(meta?.archivedAt, "2025-02-01T00:00:00.000Z");
    assert.equal(meta?.messageCount, 2);
    assert.equal(existsSync(live), false);
  }));

test("hard-linked archive sidecars are revoked and rebuilt around continuation writes", () =>
  env((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      a = join(dir, "sessions-archive", "A", "x.jsonl"),
      b = join(dir, "sessions-archive", "B", "y.jsonl");
    seed(live, "id", "name");
    archiveSessionFile(live, { now: new Date("2025-01-01") });
    mkdirSync(dirname(b), { recursive: true });
    linkSync(a, b);
    assert.equal(
      rebuildSidecarSync(b, { archivedAt: "2025-03-01T00:00:00.000Z" }).status,
      "written",
    );
    mkdirSync(dirname(live), { recursive: true });
    writeFileSync(
      live,
      `${JSON.stringify({ type: "message", id: "m2", parentId: "m", message: { role: "user", content: "tail" } })}\n`,
    );
    const mutation = beginMutation();
    assert.deepEqual(archiveSessionFile(live, { mutation }), [a]);
    const log = mutation.endMutation();
    assert.equal(readSidecar(a)?.messageCount, 2);
    assert.equal(readSidecar(b)?.messageCount, 2);
    assert.equal(readSidecar(a)?.archivedAt, "2025-01-01T00:00:00.000Z");
    assert.equal(readSidecar(b)?.archivedAt, "2025-03-01T00:00:00.000Z");
    assert.ok(log.touched.includes(sidecarPath(a)));
    assert.ok(log.touched.includes(sidecarPath(b)));
  }));

test("failed destination-sidecar removal blocks archive conflict before any JSONL move", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    unlink = fs.unlinkSync;
  const dir = mkdtempSync(join(tmpdir(), "sidecar-preclear-failure-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "old", "Old");
    archiveSessionFile(live);
    const archivedBefore = readFileSync(archive, "utf8"),
      side = sidecarPath(archive),
      meta = readFileSync(side, "utf8");
    seed(live, "new", "New");
    const liveBefore = readFileSync(live, "utf8");
    const mutation = beginMutation();
    fs.unlinkSync = ((path: import("node:fs").PathLike) => {
      if (
        String(path).includes("/proc/self/fd/") &&
        String(path).endsWith("x.meta.json")
      )
        throw Error("denied");
      return unlink(path);
    }) as typeof fs.unlinkSync;
    syncBuiltinESMExports();
    try {
      assert.throws(() => archiveSessionFile(live, { mutation }), /denied/);
    } finally {
      fs.unlinkSync = unlink;
      syncBuiltinESMExports();
    }
    const result = mutation.endMutation();
    assert.equal(result.performed, false);
    assert.equal(readFileSync(live, "utf8"), liveBefore);
    assert.equal(readFileSync(archive, "utf8"), archivedBefore);
    assert.equal(readFileSync(side, "utf8"), meta);
  } finally {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hard-link zero-byte continuation restores each sidecar but records revocation", () =>
  env((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      a = join(dir, "sessions-archive", "A", "x.jsonl"),
      b = join(dir, "sessions-archive", "B", "y.jsonl");
    seed(live, "id", "name");
    archiveSessionFile(live, { now: new Date("2025-01-01") });
    mkdirSync(dirname(b), { recursive: true });
    linkSync(a, b);
    assert.equal(
      rebuildSidecarSync(b, { archivedAt: "2025-03-01T00:00:00.000Z" }).status,
      "written",
    );
    const beforeA = readFileSync(sidecarPath(a), "utf8"),
      beforeB = readFileSync(sidecarPath(b), "utf8");
    mkdirSync(dirname(live), { recursive: true });
    writeFileSync(
      live,
      `${JSON.stringify({ type: "message", id: "m2", parentId: "m", message: { role: "user", content: "tail" } })}\n`,
    );
    const mutation = beginMutation();
    assert.throws(
      () =>
        archiveSessionFile(live, {
          mutation,
          continuationOps: {
            append: () => {
              throw Error("zero");
            },
            unlink: () => {
              throw Error("unreachable");
            },
          },
        }),
      /Continuation/,
    );
    const result = mutation.endMutation();
    assert.equal(result.performed, true);
    assert.equal(result.partial, true);
    assert.equal(readFileSync(sidecarPath(a), "utf8"), beforeA);
    assert.equal(readFileSync(sidecarPath(b), "utf8"), beforeB);
    assert.equal(existsSync(live), true);
  }));

test("restore cleanup failure leaves orphan that cannot certify a later rearchive", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    unlink = fs.unlinkSync;
  const dir = mkdtempSync(join(tmpdir(), "sidecar-orphan-rearchive-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "old", "Old");
    archiveSessionFile(live, { now: new Date("2025-01-01") });
    const side = sidecarPath(archive);
    const mutation = beginMutation();
    fs.unlinkSync = ((path: import("node:fs").PathLike) => {
      if (
        String(path).includes("/proc/self/fd/") &&
        String(path).endsWith("x.meta.json")
      )
        throw Error("denied");
      return unlink(path);
    }) as typeof fs.unlinkSync;
    syncBuiltinESMExports();
    try {
      assert.deepEqual(restoreSessionFile(archive, { mutation }), [live]);
    } finally {
      fs.unlinkSync = unlink;
      syncBuiltinESMExports();
    }
    assert.equal(mutation.endMutation().partial, true);
    assert.equal(existsSync(side), true);
    seed(live, "new", "New");
    assert.deepEqual(
      archiveSessionFile(live, { now: new Date("2026-01-01") }),
      [archive],
    );
    assert.equal(readSidecar(archive)?.id, "new");
    assert.equal(readSidecar(archive)?.name, "New");
    assert.equal(readSidecar(archive)?.archivedAt, "2026-01-01T00:00:00.000Z");
  } finally {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("production conflict and restore invalidate both prewarmed alias catalog keys", async () => {
  const { symlinkSync } = await import("node:fs"),
    { cwdDirName } = await import("../../src/paths.ts"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { FullTextStore } = await import("../../src/fork/full-text.ts"),
    { invalidateCatalog } = await import(
      "../../src/fork/catalog-invalidation.ts"
    );
  const dir = mkdtempSync(join(tmpdir(), "sidecar-alias-conflict-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const realSlug = cwdDirName("/real"),
      aliasSlug = cwdDirName("/alias"),
      source = join(dir, "sessions", realSlug, "x.jsonl"),
      alias = join(dir, "sessions", aliasSlug, "x.jsonl"),
      target = join(dir, "sessions-archive", realSlug, "x.jsonl");
    seed(source, "old", "Old");
    const fixedTimestamp = new Date("2024-01-01T00:00:00.000Z");
    utimesSync(source, fixedTimestamp, fixedTimestamp);
    symlinkSync(dirname(source), dirname(alias));
    const originalStat = statSync(source);
    const catalog = new SessionCatalog();
    assert.equal(
      (await catalog.load("current", "/real", { sources: ["live"] }))[0]?.rawId,
      "old",
    );
    assert.equal(
      (await catalog.load("current", "/alias", { sources: ["live"] }))[0]
        ?.rawId,
      "old",
    );
    let m = beginMutation();
    archiveSessionFile(source, { mutation: m });
    invalidateCatalog(catalog, m.endMutation());
    const store = new FullTextStore();
    const oldRecord = (
      await catalog.load("current", "/real", { sources: ["archive"] })
    )[0]!;
    assert.match((await store.scan(oldRecord))!, /hello old/);
    seed(source, "new", "New");
    utimesSync(source, fixedTimestamp, fixedTimestamp);
    assert.equal(statSync(source).size, originalStat.size);
    assert.equal(statSync(source).mtimeMs, originalStat.mtimeMs);
    m = beginMutation();
    archiveSessionFile(source, { mutation: m, now: new Date("2026-01-01") });
    const replacement = m.endMutation();
    invalidateCatalog(catalog, replacement);
    store.applyMutation(replacement);
    const archived = await catalog.load("current", "/real", {
      sources: ["archive"],
    });
    assert.equal(archived[0]?.rawId, "new");
    assert.equal(archived[0]?.info.name, "New");
    assert.equal(readSidecar(target)?.id, "new");
    assert.equal(store.has(archived[0]!), false);
    const body = await store.scan(archived[0]!);
    assert.match(body!, /hello new/);
    assert.doesNotMatch(body!, /hello old/);
    m = beginMutation();
    restoreSessionFile(target, { mutation: m });
    invalidateCatalog(catalog, m.endMutation());
    assert.equal(
      (await catalog.load("current", "/real", { sources: ["live"] }))[0]?.rawId,
      "new",
    );
    assert.equal(
      (await catalog.load("current", "/alias", { sources: ["live"] }))[0]
        ?.rawId,
      "new",
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registered shutdown reports continuation conflicts and preserves pending until retry", async () => {
  const { default: plugin } = await import("../../src/index.ts"),
    { setPending, readPending } = await import("../../src/state.ts");
  const dir = mkdtempSync(join(tmpdir(), "shutdown-conflict-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const id = "sdk-id",
      file = join(
        dir,
        "sessions",
        "A",
        "prefix_01a0aaaa-0000-7000-8000-000000000001.jsonl",
      ),
      archive = join(dir, "sessions-archive", "A", file.split("/").pop()!);
    seed(file, "id", "name");
    archiveSessionFile(file, { now: new Date("2025-01-01") });
    mkdirSync(dirname(file), { recursive: true });
    const bad = `${JSON.stringify({ type: "message", parentId: "m", message: { role: "user", content: "broken" } })}\n`;
    writeFileSync(file, bad);
    const archiveBefore = readFileSync(archive, "utf8");
    setPending(id, { path: file, cwd: "/project", requestedAt: "2025-01-01" });
    setPending("01a0aaaa-0000-7000-8000-000000000001", {
      path: "/unrelated",
      cwd: "/other",
      requestedAt: "2025-01-01",
    });
    const handlers = new Map<string, Function>(),
      notices: string[] = [];
    const pi = {
      registerCommand() {},
      registerTool() {},
      on: (name: string, fn: Function) => handlers.set(name, fn),
      getSessionName: () => "name",
    };
    const ctx = {
      sessionManager: { getSessionId: () => id, getSessionFile: () => file },
      ui: { notify: (m: string) => notices.push(m) },
    };
    plugin(pi as never);
    handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    assert.ok(notices.some((m) => m.includes("conflict")));
    assert.equal(readPending()[id]?.path, file);
    assert.equal(readFileSync(file, "utf8"), bad);
    assert.equal(readFileSync(archive, "utf8"), archiveBefore);
    writeFileSync(
      file,
      `${JSON.stringify({ type: "message", id: "m2", parentId: "m", message: { role: "user", content: "tail" } })}\n`,
    );
    handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    assert.equal(existsSync(file), false);
    assert.equal(readPending()[id], undefined);
    assert.ok(readPending()["01a0aaaa-0000-7000-8000-000000000001"]);
    assert.equal(readSidecar(archive)?.messageCount, 2);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("independent processes safely write sidecars for separate sessions", async () => {
  const { execFile } = await import("node:child_process"),
    { promisify } = await import("node:util"),
    { pathToFileURL } = await import("node:url"),
    { resolve } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "sidecar-parallel-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const a = join(dir, "sessions-archive", "A", "a.jsonl"),
      b = join(dir, "sessions-archive", "A", "b.jsonl");
    seed(a, "a", "A");
    seed(b, "b", "B");
    const module = pathToFileURL(
        resolve(import.meta.dirname, "../../src/fork/archive-sidecar.ts"),
      ).href,
      code = `import {rebuildSidecarSync} from ${JSON.stringify(module)}; const r=rebuildSidecarSync(process.argv[1]); if(r.status!=="written") process.exit(2);`;
    const exec = promisify(execFile);
    await Promise.all(
      [a, b].map((file) =>
        exec(process.execPath, ["--input-type=module", "-e", code, file], {
          env: { ...process.env, PI_CODING_AGENT_DIR: dir },
        }),
      ),
    );
    assert.equal(readSidecar(a)?.id, "a");
    assert.equal(readSidecar(b)?.id, "b");
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("partial hard-link sidecar revocation blocks continuation without touching JSONL", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    unlink = fs.unlinkSync;
  const dir = mkdtempSync(join(tmpdir(), "hardlink-partial-revoke-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      a = join(dir, "sessions-archive", "A", "x.jsonl"),
      b = join(dir, "sessions-archive", "B", "y.jsonl");
    seed(live, "id", "name");
    archiveSessionFile(live);
    mkdirSync(dirname(b), { recursive: true });
    linkSync(a, b);
    assert.equal(rebuildSidecarSync(b).status, "written");
    const aSide = sidecarPath(a),
      bSide = sidecarPath(b),
      before = readFileSync(a, "utf8");
    mkdirSync(dirname(live), { recursive: true });
    writeFileSync(
      live,
      `${JSON.stringify({ type: "message", id: "m2", parentId: "m", message: { role: "user", content: "tail" } })}\n`,
    );
    const tail = readFileSync(live, "utf8"),
      mutation = beginMutation();
    fs.unlinkSync = ((p: import("node:fs").PathLike) => {
      if (
        String(p).includes("/proc/self/fd/") &&
        String(p).endsWith("y.meta.json")
      )
        throw Error("second denied");
      return unlink(p);
    }) as typeof fs.unlinkSync;
    syncBuiltinESMExports();
    try {
      assert.throws(() => archiveSessionFile(live, { mutation }), /denied/);
    } finally {
      fs.unlinkSync = unlink;
      syncBuiltinESMExports();
    }
    const result = mutation.endMutation();
    assert.equal(result.performed, true);
    assert.equal(result.partial, true);
    assert.equal(existsSync(aSide), false);
    assert.equal(existsSync(bSide), true);
    assert.equal(readFileSync(a, "utf8"), before);
    assert.equal(readFileSync(live, "utf8"), tail);
  } finally {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pending bookkeeping failure happens after sidecar write and keeps move successful", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    write = fs.writeFileSync;
  const dir = mkdtempSync(join(tmpdir(), "pending-write-failure-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "id", "name");
    const mutation = beginMutation();
    fs.writeFileSync = ((
      p: import("node:fs").PathOrFileDescriptor,
      ...args: unknown[]
    ) => {
      if (String(p).endsWith("pi-sessions-state.json.tmp"))
        throw Error("pending failed");
      return (write as Function)(p, ...args);
    }) as typeof fs.writeFileSync;
    syncBuiltinESMExports();
    try {
      assert.deepEqual(
        archiveSessionFile(live, { mutation, pendingKey: "id" }),
        [archive],
      );
    } finally {
      fs.writeFileSync = write;
      syncBuiltinESMExports();
    }
    assert.equal(mutation.endMutation().partial, true);
    assert.equal(existsSync(live), false);
    assert.equal(readSidecar(archive)?.id, "id");
  } finally {
    fs.writeFileSync = write;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("direct archive writes real child names and each metadata fingerprint", () =>
  env((dir) => {
    const root = join(dir, "sessions", "A"),
      parent = join(root, "p.jsonl"),
      child = join(root, "c.jsonl");
    seed(parent, "parent", "Parent");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      child,
      `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: "/project", timestamp: "2025-01-01", parentSession: parent })}\n${JSON.stringify({ type: "session_info", id: "name", name: "Child" })}\n`,
    );
    const moved = archiveSessionFile(parent);
    assert.equal(moved.length, 2);
    const byId = new Map(
      moved.map((file) => [readSidecar(file)?.id, readSidecar(file)]),
    );
    assert.equal(byId.get("parent")?.name, "Parent");
    assert.equal(byId.get("child")?.name, "Child");
    for (const file of moved) {
      const meta = readSidecar(file)!;
      const st = statSync(file);
      assert.equal(meta.jsonl.size, st.size);
      assert.equal(meta.jsonl.dev, st.dev);
      assert.equal(meta.jsonl.ino, st.ino);
    }
  }));

test("shutdown detects same-ID different integer bytes beyond the bounded probe window", async () => {
  const { default: plugin } = await import("../../src/index.ts"),
    { setPending, readPending } = await import("../../src/state.ts");
  const dir = mkdtempSync(join(tmpdir(), "shutdown-lossless-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    const header = JSON.stringify({
        type: "session",
        version: 3,
        id: "id",
        cwd: "/project",
        timestamp: "2025-01-01",
      }),
      first = JSON.stringify({
        type: "message",
        id: "m",
        message: { role: "user", content: "x".repeat(4 * 1024 * 1024 + 1) },
      }),
      entry =
        '{"type":"message","id":"m2","parentId":"m","message":{"role":"user","content":"a","value":9007199254740992}}';
    writeFileSync(file, `${header}\n${first}\n${entry}\n`);
    archiveSessionFile(file);
    mkdirSync(dirname(file), { recursive: true });
    const tail = entry.replace("9007199254740992", "9007199254740993") + "\n";
    writeFileSync(file, tail);
    const before = readFileSync(archive, "utf8");
    setPending("sdk", {
      path: file,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const handlers = new Map<string, Function>(),
      notices: string[] = [];
    const pi = {
        registerCommand() {},
        registerTool() {},
        on: (n: string, f: Function) => handlers.set(n, f),
        getSessionName: () => "name",
      },
      ctx = {
        sessionManager: {
          getSessionId: () => "sdk",
          getSessionFile: () => file,
        },
        ui: { notify: (m: string) => notices.push(m) },
      };
    plugin(pi as never);
    handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    assert.ok(notices.some((m) => m.includes("conflict")));
    assert.equal(readFileSync(archive, "utf8"), before);
    assert.equal(readFileSync(file, "utf8"), tail);
    assert.ok(readPending().sdk);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("torn continuation stays visible without certified sidecar until repaired", async () => {
  const { appendFileSync } = await import("node:fs"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { cwdDirName } = await import("../../src/paths.ts");
  const dir = mkdtempSync(join(tmpdir(), "torn-continuation-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "x.jsonl"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl");
    seed(live, "id", "name");
    archiveSessionFile(live);
    mkdirSync(dirname(live), { recursive: true });
    const m2 = JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m",
        message: { role: "user", content: "two" },
      }),
      m3 = JSON.stringify({
        type: "message",
        id: "m3",
        parentId: "m2",
        message: { role: "user", content: "three" },
      });
    writeFileSync(live, `${m2}\n${m3}\n`);
    const mutation = beginMutation();
    assert.throws(
      () =>
        archiveSessionFile(live, {
          mutation,
          continuationOps: {
            append: (file) => {
              appendFileSync(file, `${m2}\n${m3.slice(0, 20)}`);
              throw Error("torn");
            },
            unlink: () => {
              throw Error("not reached");
            },
          },
        }),
      /Continuation/,
    );
    assert.equal(mutation.endMutation().partial, true);
    assert.equal(readSidecar(archive), undefined);
    clearLiteCache();
    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    assert.equal(rows.length, 1);
    assert.equal(readSidecar(archive), undefined);
    const torn = readFileSync(archive, "utf8"),
      tail = readFileSync(live, "utf8");
    assert.throws(() => archiveSessionFile(live), /Continuation/);
    assert.equal(readFileSync(archive, "utf8"), torn);
    assert.equal(readFileSync(live, "utf8"), tail);
    writeFileSync(archive, torn.slice(0, torn.lastIndexOf("\n") + 1));
    assert.deepEqual(archiveSessionFile(live), [archive]);
    const text = readFileSync(archive, "utf8");
    assert.equal(text.split('"id":"m2"').length - 1, 1);
    assert.equal(text.split('"id":"m3"').length - 1, 1);
    assert.equal(readSidecar(archive)?.messageCount, 3);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repeated unlink failures do not rewrite a valid continuation sidecar", () =>
  env((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "id", "name");
    archiveSessionFile(live, { now: new Date("2025-01-01") });
    mkdirSync(dirname(live), { recursive: true });
    const tail = `${JSON.stringify({ type: "message", id: "m2", parentId: "m", message: { role: "user", content: "tail" } })}\n`;
    writeFileSync(live, tail);
    const append = (file: string, text: string) => {
        appendFileSync(file, text);
      },
      noUnlink = () => {
        throw Error("unlink denied");
      };
    let m = beginMutation();
    assert.throws(
      () =>
        archiveSessionFile(live, {
          mutation: m,
          continuationOps: { append, unlink: noUnlink },
        }),
      /Continuation/,
    );
    assert.equal(m.endMutation().performed, true);
    const side = sidecarPath(archive),
      metadata = readFileSync(side, "utf8");
    m = beginMutation();
    assert.throws(
      () =>
        archiveSessionFile(live, {
          mutation: m,
          continuationOps: { append, unlink: noUnlink },
        }),
      /Continuation/,
    );
    const second = m.endMutation();
    assert.equal(second.performed, false);
    assert.equal(second.partial, true);
    assert.equal(readFileSync(side, "utf8"), metadata);
    assert.ok(existsSync(live));
    m = beginMutation();
    assert.deepEqual(archiveSessionFile(live, { mutation: m }), [archive]);
    const third = m.endMutation();
    assert.equal(third.performed, true);
    assert.equal(readFileSync(side, "utf8"), metadata);
    assert.equal(
      readFileSync(archive, "utf8").split('"id":"m2"').length - 1,
      1,
    );
  }));

test("sidecar install failure never undoes a successful archive move", async () => {
  const { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { cwdDirName } = await import("../../src/paths.ts");
  const dir = mkdtempSync(join(tmpdir(), "archive-install-fail-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "x.jsonl"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl");
    seed(live, "id", "name");
    const stop = setGuardProbe((e) => {
      if (e.kind === "sidecar-before-install" && e.path === archive)
        throw Error("install denied");
    });
    try {
      assert.deepEqual(archiveSessionFile(live), [archive]);
      assert.equal(existsSync(live), false);
      assert.equal(readSidecar(archive), undefined);
    } finally {
      stop();
    }
    clearLiteCache();
    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    assert.equal(rows[0]?.rawId, "id");
    assert.equal(readSidecar(archive)?.name, "name");
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed replacement sidecar write cannot revive an old index timestamp after new writes", async () => {
  const { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { cwdDirName } = await import("../../src/paths.ts");
  const dir = mkdtempSync(join(tmpdir(), "legacy-rearchive-write-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "x.jsonl"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl"),
      index = join(dir, "sessions-archive", "index.json");
    seed(live, "id", "Old");
    archiveSessionFile(live, { now: new Date("2025-01-01") });
    assert.deepEqual(restoreSessionFile(archive), [live]);
    writeFileSync(
      index,
      JSON.stringify({
        [`${slug}/x.jsonl`]: {
          id: "id",
          archivedAt: "2025-02-01T00:00:00.000Z",
        },
      }),
    );
    seed(live, "id", "New");
    const later = new Date("2026-01-01T00:00:00Z");
    utimesSync(live, later, later);
    const before = readFileSync(index, "utf8");
    const stop = setGuardProbe((e) => {
      if (e.kind === "sidecar-before-install" && e.path === archive)
        throw Error("denied");
    });
    try {
      assert.deepEqual(
        archiveSessionFile(live, { now: new Date("2027-01-01") }),
        [archive],
      );
      assert.equal(readSidecar(archive), undefined);
    } finally {
      stop();
    }
    clearLiteCache();
    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    assert.equal(rows[0]?.info.name, "New");
    assert.notEqual(
      rows[0]?.archiveDate.toISOString(),
      "2025-02-01T00:00:00.000Z",
    );
    assert.equal(readFileSync(index, "utf8"), before);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sidecar cleared before failed conflict rename is logged and cannot survive cold rebuild", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    rename = fs.renameSync,
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { cwdDirName } = await import("../../src/paths.ts");
  const dir = mkdtempSync(join(tmpdir(), "sidecar-cleared-rename-fail-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "x.jsonl"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl");
    seed(live, "old", "Old");
    archiveSessionFile(live, { now: new Date("2030-01-01") });
    const side = sidecarPath(archive);
    seed(live, "new", "New");
    const liveBefore = readFileSync(live, "utf8"),
      archiveBefore = readFileSync(archive, "utf8"),
      mutation = beginMutation();
    fs.renameSync = ((
      from: import("node:fs").PathLike,
      to: import("node:fs").PathLike,
    ) => {
      if (String(from) === archive && String(to).includes(".superseded-"))
        throw Error("rename denied");
      return rename(from, to);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    try {
      assert.throws(() => archiveSessionFile(live, { mutation }), /denied/);
    } finally {
      fs.renameSync = rename;
      syncBuiltinESMExports();
    }
    const result = mutation.endMutation();
    assert.equal(result.performed, true);
    assert.equal(result.partial, true);
    assert.ok(result.touched.includes(side));
    assert.equal(existsSync(side), false);
    assert.equal(readFileSync(live, "utf8"), liveBefore);
    assert.equal(readFileSync(archive, "utf8"), archiveBefore);
    clearLiteCache();
    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    assert.equal(rows[0]?.rawId, "old");
    assert.notEqual(
      rows[0]?.archiveDate.toISOString(),
      "2030-01-01T00:00:00.000Z",
    );
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deleting a non-twin archive keeps the live session and its pending request", async () => {
  const { setPending, readPending } = await import("../../src/state.ts");
  const dir = mkdtempSync(join(tmpdir(), "pending-nontwin-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "L", "Live");
    seed(archive, "A", "Archive");
    setPending("live-key", {
      path: live,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const options = {
      ops: {
        trash: () => false,
        remove: (path: string) =>
          rmSync(path, { recursive: true, force: true }),
      },
    };
    deleteSessionFile(archive, options);
    assert.equal(existsSync(live), true);
    assert.ok(readPending()["live-key"]);
    deleteSessionFile(live, options);
    assert.equal(existsSync(live), false);
    assert.equal(readPending()["live-key"], undefined);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restore and rearchive without writes uses fresh date or trusted legacy date on failure", async () => {
  const { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { cwdDirName } = await import("../../src/paths.ts");
  const dir = mkdtempSync(join(tmpdir(), "rearchive-date-fallback-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "x.jsonl"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl"),
      index = join(dir, "sessions-archive", "index.json");
    seed(live, "id", "name");
    const fixed = new Date("2024-01-01");
    utimesSync(live, fixed, fixed);
    archiveSessionFile(live, { now: new Date("2025-01-01") });
    restoreSessionFile(archive);
    writeFileSync(
      index,
      JSON.stringify({
        [`${slug}/x.jsonl`]: {
          id: "id",
          archivedAt: "2025-01-01T00:00:00.000Z",
        },
      }),
    );
    archiveSessionFile(live, { now: new Date("2026-01-01") });
    assert.equal(readSidecar(archive)?.archivedAt, "2026-01-01T00:00:00.000Z");
    restoreSessionFile(archive);
    const stop = setGuardProbe((e) => {
      if (e.kind === "sidecar-before-install" && e.path === archive)
        throw Error("failed");
    });
    try {
      archiveSessionFile(live, { now: new Date("2027-01-01") });
      assert.equal(readSidecar(archive), undefined);
    } finally {
      stop();
    }
    clearLiteCache();
    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    assert.equal(
      rows[0]?.archiveDate.toISOString(),
      "2025-01-01T00:00:00.000Z",
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one complete entry written before append throws is idempotent on retry", () =>
  env((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "id", "name");
    archiveSessionFile(live, { now: new Date("2025-01-01") });
    mkdirSync(dirname(live), { recursive: true });
    const m2 = JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m",
        message: { role: "user", content: "two" },
      }),
      m3 = JSON.stringify({
        type: "message",
        id: "m3",
        parentId: "m2",
        message: { role: "user", content: "three" },
      });
    writeFileSync(live, `${m2}\n${m3}\n`);
    const m = beginMutation();
    assert.throws(
      () =>
        archiveSessionFile(live, {
          mutation: m,
          continuationOps: {
            append: (file) => {
              appendFileSync(file, `${m2}\n`);
              throw Error("write failure");
            },
            unlink: () => {
              throw Error("unreachable");
            },
          },
        }),
      /Continuation/,
    );
    const result = m.endMutation();
    assert.equal(result.performed, true);
    assert.equal(result.partial, true);
    assert.equal(existsSync(live), true);
    assert.equal(readSidecar(archive)?.messageCount, 2);
    assert.equal(readSidecar(archive)?.archivedAt, "2025-01-01T00:00:00.000Z");
    assert.deepEqual(archiveSessionFile(live), [archive]);
    const text = readFileSync(archive, "utf8");
    assert.equal(text.split('"id":"m2"').length - 1, 1);
    assert.equal(text.split('"id":"m3"').length - 1, 1);
    assert.equal(readSidecar(archive)?.messageCount, 3);
  }));

test("valid unterminated entry from a partial write is terminated on retry before SDK reopen", () =>
  env((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "id", "name");
    archiveSessionFile(live);
    mkdirSync(dirname(live), { recursive: true });
    const m2 = JSON.stringify({
      type: "message",
      id: "m2",
      parentId: "m",
      message: { role: "user", content: "two" },
    });
    writeFileSync(live, `${m2}\n`);
    const mutation = beginMutation();
    assert.throws(
      () =>
        archiveSessionFile(live, {
          mutation,
          continuationOps: {
            append: (file) => {
              appendFileSync(file, m2);
              throw Error("partial");
            },
            unlink: () => {
              throw Error("unreachable");
            },
          },
        }),
      /Continuation/,
    );
    assert.equal(mutation.endMutation().partial, true);
    assert.equal(readFileSync(archive, "utf8").endsWith("\n"), false);
    assert.deepEqual(archiveSessionFile(live), [archive]);
    const text = readFileSync(archive, "utf8");
    assert.equal(text.endsWith("\n"), true);
    assert.equal(text.split('"id":"m2"').length - 1, 1);
    assert.equal(existsSync(live), false);
  }));

test("restore legacy tag rewrite never follows a planted fixed temp symlink", () =>
  env((dir) => {
    const archive = join(dir, "sessions-archive", "A", "x.jsonl"),
      live = join(dir, "sessions", "A", "x.jsonl"),
      outside = join(dir, "outside.txt");
    seed(archive, "id", "[ARCHIVE] name");
    writeFileSync(outside, "outside stays unchanged");
    mkdirSync(dirname(live), { recursive: true });
    symlinkSync(outside, `${live}.pi-sessions-tmp`);
    assert.deepEqual(restoreSessionFile(archive), [live]);
    assert.equal(readFileSync(outside, "utf8"), "outside stays unchanged");
    assert.match(readFileSync(live, "utf8"), /"name":"name"/);
    assert.equal(statSync(live).isFile(), true);
  }));

test("a moved root plus failed descendant conflict invalidates all warmed source aliases", async () => {
  const { cwdDirName } = await import("../../src/paths.ts"),
    { FullTextStore } = await import("../../src/fork/full-text.ts"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { invalidateCatalog } = await import(
      "../../src/fork/catalog-invalidation.ts"
    ),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { setReadProbe } = await import("../../src/fork/io-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "partial-child-alias-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const realSlug = cwdDirName("/real"),
      aliasSlug = cwdDirName("/alias"),
      parent = join(dir, "sessions", realSlug, "p.jsonl"),
      child = join(dir, "sessions", realSlug, "c.jsonl"),
      aliasDir = join(dir, "sessions", aliasSlug),
      target = join(dir, "sessions-archive", realSlug, "c.jsonl");
    seed(parent, "parent", "Parent");
    writeFileSync(
      child,
      `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: "/project", timestamp: "2025-01-01", parentSession: parent })}\n`,
    );
    symlinkSync(dirname(parent), aliasDir);
    seed(target, "old", "Old");
    assert.equal(rebuildSidecarSync(target).status, "written");
    const catalog = new SessionCatalog();
    const realRows = await catalog.load("current", "/real");
    const aliasRows = await catalog.load("current", "/alias");
    const store = new FullTextStore();
    for (const row of [...realRows, ...aliasRows]) await store.scan(row);
    assert.ok(store.size >= 4);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((r) => (release = r)),
      started = new Promise<void>((r) => (entered = r));
    const aliasChild = aliasRows.find(
      (row) => row.info.path === join(aliasDir, "c.jsonl"),
    )!;
    const inFlight = store.scan(aliasChild, {
      readBlock: async (read) => {
        const n = await read();
        entered();
        await gate;
        return n;
      },
    });
    await started;
    const mutation = beginMutation();
    const stop = setGuardProbe((e) => {
      if (e.kind === "before-move" && e.path === child && e.target === target)
        throw Error("injected descendant failure");
    });
    let moved: string[];
    try {
      moved = archiveSessionFile(parent, { mutation });
    } finally {
      stop();
    }
    const result = mutation.endMutation();
    assert.equal(moved.length, 1);
    assert.equal(result.performed, true);
    assert.equal(result.partial, true);
    assert.ok(existsSync(child));
    invalidateCatalog(catalog, result, [parent]);
    store.applyMutation(result);
    release();
    assert.equal(await inFlight, undefined);
    assert.equal(store.size, 0);
    const events: import("../../src/fork/io-probe.ts").ProbeEvent[] = [];
    const stopRead = setReadProbe((e) => events.push(e));
    try {
      await catalog.load("current", "/real", { sources: ["live"] });
      await catalog.load("current", "/alias", { sources: ["live"] });
      assert.ok(
        events.some((e) => e.kind === "readdir" && e.path === dirname(parent)),
      );
      assert.ok(
        events.some((e) => e.kind === "readdir" && e.path === aliasDir),
      );
    } finally {
      stopRead();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mixed live/archive hard links revoke archive sidecars before continuation append", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    unlink = fs.unlinkSync;
  const dir = mkdtempSync(join(tmpdir(), "mixed-hardlink-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const tail = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl"),
      other = join(dir, "sessions", "B", "y.jsonl");
    seed(tail, "id", "name");
    archiveSessionFile(tail);
    mkdirSync(dirname(other), { recursive: true });
    linkSync(archive, other);
    const side = sidecarPath(archive),
      before = readFileSync(archive, "utf8"),
      metadata = readFileSync(side, "utf8");
    mkdirSync(dirname(tail), { recursive: true });
    writeFileSync(
      tail,
      `${JSON.stringify({ type: "message", id: "m2", parentId: "m", message: { role: "user", content: "tail" } })}\n`,
    );
    const fragment = readFileSync(tail, "utf8"),
      mutation = beginMutation();
    fs.unlinkSync = ((p: import("node:fs").PathLike) => {
      if (
        String(p).includes("/proc/self/fd/") &&
        String(p).endsWith("x.meta.json")
      )
        throw Error("revoke denied");
      return unlink(p);
    }) as typeof fs.unlinkSync;
    syncBuiltinESMExports();
    try {
      assert.throws(() => archiveSessionFile(tail, { mutation }), /denied/);
    } finally {
      fs.unlinkSync = unlink;
      syncBuiltinESMExports();
    }
    mutation.endMutation();
    assert.equal(readFileSync(archive, "utf8"), before);
    assert.equal(readFileSync(other, "utf8"), before);
    assert.equal(readFileSync(tail, "utf8"), fragment);
    assert.equal(readFileSync(side, "utf8"), metadata);
    assert.deepEqual(archiveSessionFile(tail), [archive]);
    assert.equal(readSidecar(archive)?.messageCount, 2);
    assert.equal(readFileSync(other, "utf8"), readFileSync(archive, "utf8"));
  } finally {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delete sidecar cleanup failure preserves deletion and records partial", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    unlink = fs.unlinkSync;
  const dir = mkdtempSync(join(tmpdir(), "delete-sidecar-fail-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "id", "name");
    archiveSessionFile(live);
    const side = sidecarPath(archive),
      mutation = beginMutation();
    fs.unlinkSync = ((p: import("node:fs").PathLike) => {
      if (
        String(p).includes("/proc/self/fd/") &&
        String(p).endsWith("x.meta.json")
      )
        throw Error("denied");
      return unlink(p);
    }) as typeof fs.unlinkSync;
    syncBuiltinESMExports();
    try {
      const result = deleteSessionFile(archive, {
        mutation,
        ops: {
          trash: () => false,
          remove: (p) => rmSync(p, { force: true, recursive: true }),
        },
      });
      assert.deepEqual(result.deleted, [archive]);
    } finally {
      fs.unlinkSync = unlink;
      syncBuiltinESMExports();
    }
    assert.equal(mutation.endMutation().partial, true);
    assert.equal(existsSync(archive), false);
    assert.equal(existsSync(side), true);
  } finally {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stray live-tree sidecar is ignored after restore", async () => {
  const { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { cwdDirName } = await import("../../src/paths.ts");
  const dir = mkdtempSync(join(tmpdir(), "live-stray-meta-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "x.jsonl"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl"),
      stray = join(dir, "sessions", slug, "x.meta.json");
    seed(live, "id", "name");
    archiveSessionFile(live);
    writeFileSync(stray, '{"id":"wrong","name":"wrong"}');
    restoreSessionFile(archive);
    clearLiteCache();
    const catalog = new SessionCatalog(),
      rows = await catalog.load("current", "/project", { sources: ["live"] });
    assert.equal(rows[0]?.rawId, "id");
    assert.equal(rows[0]?.info.name, "name");
    assert.equal(readFileSync(stray, "utf8"), '{"id":"wrong","name":"wrong"}');
    assert.deepEqual(
      await catalog.load("current", "/project", { sources: ["archive"] }),
      [],
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("direct restore invalidates the module scan cache for a replaced live path", async () => {
  const { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { cwdDirName } = await import("../../src/paths.ts"),
    { unlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "direct-restore-cache-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "x.jsonl"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl");
    seed(live, "old", "Old");
    const fixed = new Date("2024-01-01");
    utimesSync(live, fixed, fixed);
    assert.equal(
      (
        await new SessionCatalog().load("current", "/project", {
          sources: ["live"],
        })
      )[0]?.rawId,
      "old",
    );
    unlinkSync(live);
    seed(archive, "new", "New");
    utimesSync(archive, fixed, fixed);
    restoreSessionFile(archive);
    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["live"],
    });
    assert.equal(rows[0]?.rawId, "new");
    assert.equal(rows[0]?.info.name, "New");
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shutdown reports duplicate tail IDs as a reachable continuation conflict", async () => {
  const { default: plugin } = await import("../../src/index.ts"),
    { setPending, readPending } = await import("../../src/state.ts");
  const dir = mkdtempSync(join(tmpdir(), "shutdown-duplicate-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(file, "id", "name");
    archiveSessionFile(file);
    mkdirSync(dirname(file), { recursive: true });
    const entry = JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m",
        message: { role: "user", content: "tail" },
      }),
      tail = `${entry}\n${entry}\n`;
    writeFileSync(file, tail);
    const before = readFileSync(archive, "utf8");
    setPending("sdk", {
      path: file,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const handlers = new Map<string, Function>(),
      notices: string[] = [];
    plugin({
      registerCommand() {},
      registerTool() {},
      on: (name: string, fn: Function) => handlers.set(name, fn),
      getSessionName: () => "name",
    } as never);
    handlers.get("session_shutdown")!(
      { reason: "quit" },
      {
        sessionManager: {
          getSessionId: () => "sdk",
          getSessionFile: () => file,
        },
        ui: { notify: (m: string) => notices.push(m) },
      },
    );
    assert.ok(notices.some((m) => m.includes("conflict")));
    assert.equal(readFileSync(archive, "utf8"), before);
    assert.equal(readFileSync(file, "utf8"), tail);
    assert.ok(readPending().sdk);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shutdown reports torn-tail conflicts without changing either file", async () => {
  const { default: plugin } = await import("../../src/index.ts"),
    { setPending, readPending } = await import("../../src/state.ts");
  const dir = mkdtempSync(join(tmpdir(), "shutdown-torn-tail-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(file, "id", "name");
    archiveSessionFile(file);
    mkdirSync(dirname(file), { recursive: true });
    const entry = JSON.stringify({
      type: "message",
      id: "m2",
      parentId: "m",
      message: { role: "user", content: "tail" },
    });
    writeFileSync(file, `${entry}\n`);
    appendFileSync(archive, '{"type":');
    const before = readFileSync(archive, "utf8"),
      tail = readFileSync(file, "utf8");
    setPending("sdk", {
      path: file,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const handlers = new Map<string, Function>(),
      notices: string[] = [];
    plugin({
      registerCommand() {},
      registerTool() {},
      on: (name: string, fn: Function) => handlers.set(name, fn),
      getSessionName: () => "name",
    } as never);
    handlers.get("session_shutdown")!(
      { reason: "quit" },
      {
        sessionManager: {
          getSessionId: () => "sdk",
          getSessionFile: () => file,
        },
        ui: { notify: (m: string) => notices.push(m) },
      },
    );
    assert.ok(notices.some((m) => m.includes("conflict")));
    assert.equal(readFileSync(archive, "utf8"), before);
    assert.equal(readFileSync(file, "utf8"), tail);
    assert.ok(readPending().sdk);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed restore after creating a live slug invalidates the live root membership", async () => {
  const { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { invalidateCatalog } = await import(
      "../../src/fork/catalog-invalidation.ts"
    ),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { setReadProbe } = await import("../../src/fork/io-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "restore-new-slug-failure-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const liveRoot = join(dir, "sessions"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    mkdirSync(liveRoot, { recursive: true });
    seed(archive, "id", "name");
    const catalog = new SessionCatalog();
    await catalog.load("all", "/project");
    const mutation = beginMutation(),
      stop = setGuardProbe((e) => {
        if (e.kind === "before-move" && e.path === archive)
          throw Error("rename denied");
      });
    try {
      assert.throws(() => restoreSessionFile(archive, { mutation }), /denied/);
    } finally {
      stop();
    }
    const result = mutation.endMutation();
    assert.equal(result.performed, true);
    assert.equal(result.partial, true);
    invalidateCatalog(catalog, result);
    const events: import("../../src/fork/io-probe.ts").ProbeEvent[] = [];
    const probe = setReadProbe((e) => events.push(e));
    try {
      await catalog.load("all", "/project");
      assert.equal(
        events.filter((e) => e.kind === "readdir" && e.path === liveRoot)
          .length,
        1,
      );
    } finally {
      probe();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("production archive creating a slug refreshes only affected roots and directories", async () => {
  const { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { invalidateCatalog } = await import(
      "../../src/fork/catalog-invalidation.ts"
    ),
    { setReadProbe } = await import("../../src/fork/io-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "production-new-archive-slug-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const liveRoot = join(dir, "sessions"),
      archiveRoot = join(dir, "sessions-archive"),
      source = join(liveRoot, "A", "x.jsonl"),
      neighbor = join(liveRoot, "B", "y.jsonl"),
      existing = join(archiveRoot, "B", "z.jsonl"),
      target = join(archiveRoot, "A", "x.jsonl");
    seed(source, "x", "x");
    seed(neighbor, "y", "y");
    seed(existing, "z", "z");
    const catalog = new SessionCatalog();
    await catalog.load("all", "/project");
    const mutation = beginMutation();
    assert.deepEqual(archiveSessionFile(source, { mutation }), [target]);
    invalidateCatalog(catalog, mutation.endMutation());
    const events: import("../../src/fork/io-probe.ts").ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      await catalog.load("all", "/project");
      assert.deepEqual(
        events
          .filter((e) => e.kind === "readdir")
          .map((e) => e.path)
          .sort(),
        [archiveRoot, dirname(source), dirname(target)].sort(),
      );
      assert.equal(
        events.filter(
          (e) =>
            e.kind === "scan" && (e.path === neighbor || e.path === existing),
        ).length,
        0,
      );
    } finally {
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restore into an empty physical slug refreshes its previously empty alias cache", async () => {
  const { cwdDirName } = await import("../../src/paths.ts"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { invalidateCatalog } = await import(
      "../../src/fork/catalog-invalidation.ts"
    ),
    { setReadProbe } = await import("../../src/fork/io-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "restore-empty-alias-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const real = cwdDirName("/real"),
      alias = cwdDirName("/alias"),
      liveDir = join(dir, "sessions", real),
      aliasDir = join(dir, "sessions", alias),
      archive = join(dir, "sessions-archive", real, "x.jsonl"),
      unrelated = join(dir, "sessions", "other", "y.jsonl");
    mkdirSync(liveDir, { recursive: true });
    symlinkSync(liveDir, aliasDir);
    seed(archive, "id", "name");
    seed(unrelated, "other", "other");
    const catalog = new SessionCatalog();
    assert.equal(
      (await catalog.load("current", "/real", { sources: ["live"] })).length,
      0,
    );
    assert.equal(
      (await catalog.load("current", "/alias", { sources: ["live"] })).length,
      0,
    );
    await catalog.load("all", "/project", { sources: ["live"] });
    const mutation = beginMutation();
    restoreSessionFile(archive, { mutation });
    invalidateCatalog(catalog, mutation.endMutation());
    const events: import("../../src/fork/io-probe.ts").ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await catalog.load("current", "/alias", {
        sources: ["live"],
      });
      assert.equal(rows[0]?.rawId, "id");
      assert.equal(
        events.filter(
          (e) => e.kind === "readdir" && e.path === dirname(unrelated),
        ).length,
        0,
      );
    } finally {
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restore refreshes empty alias snapshot under a symlinked live root", async () => {
  const { cwdDirName } = await import("../../src/paths.ts"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { invalidateCatalog } = await import(
      "../../src/fork/catalog-invalidation.ts"
    ),
    { setReadProbe } = await import("../../src/fork/io-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "restore-empty-alias-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const real = cwdDirName("/real"),
      alias = cwdDirName("/alias"),
      liveDir = join(dir, "sessions", real),
      aliasDir = join(dir, "sessions", alias),
      archive = join(dir, "sessions-archive", real, "x.jsonl"),
      unrelated = join(dir, "sessions", "other", "y.jsonl");
    const physicalRoot = join(dir, "physical-live");
    mkdirSync(physicalRoot);
    symlinkSync(physicalRoot, join(dir, "sessions"));
    mkdirSync(liveDir, { recursive: true });
    symlinkSync(liveDir, aliasDir);
    seed(archive, "id", "name");
    seed(unrelated, "other", "other");
    const catalog = new SessionCatalog();
    assert.equal(
      (await catalog.load("current", "/real", { sources: ["live"] })).length,
      0,
    );
    assert.equal(
      (await catalog.load("current", "/alias", { sources: ["live"] })).length,
      0,
    );
    await catalog.load("all", "/project", { sources: ["live"] });
    const mutation = beginMutation();
    restoreSessionFile(archive, { mutation });
    invalidateCatalog(catalog, mutation.endMutation());
    const events: import("../../src/fork/io-probe.ts").ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await catalog.load("current", "/alias", {
        sources: ["live"],
      });
      assert.equal(rows[0]?.rawId, "id");
      assert.equal(
        events.filter(
          (e) => e.kind === "readdir" && e.path === dirname(unrelated),
        ).length,
        0,
      );
    } finally {
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed mkdir before any mutation keeps both warmed root caches", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    mkdir = fs.mkdirSync,
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { invalidateCatalog } = await import(
      "../../src/fork/catalog-invalidation.ts"
    ),
    { setReadProbe } = await import("../../src/fork/io-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "mkdir-nochange-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const source = join(dir, "sessions", "A", "x.jsonl"),
      targetDir = join(dir, "sessions-archive", "A");
    seed(source, "id", "name");
    mkdirSync(join(dir, "sessions-archive"), { recursive: true });
    const catalog = new SessionCatalog();
    await catalog.load("all", "/project");
    const mutation = beginMutation();
    fs.mkdirSync = ((path: import("node:fs").PathLike, ...args: unknown[]) => {
      if (String(path) === targetDir) throw Error("mkdir denied");
      return (mkdir as Function)(path, ...args);
    }) as typeof fs.mkdirSync;
    syncBuiltinESMExports();
    try {
      assert.throws(() => archiveSessionFile(source, { mutation }), /denied/);
    } finally {
      fs.mkdirSync = mkdir;
      syncBuiltinESMExports();
    }
    const result = mutation.endMutation();
    assert.equal(result.performed, false);
    invalidateCatalog(catalog, result);
    const events: import("../../src/fork/io-probe.ts").ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      await catalog.load("all", "/project");
      assert.equal(
        events.filter((e) => e.kind === "readdir" || e.kind === "scan").length,
        0,
      );
    } finally {
      stop();
    }
  } finally {
    fs.mkdirSync = mkdir;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("renaming archive rebuilds its sidecar with preserved archive date and no cold JSONL scan", async () => {
  const { renameSessionFile } = await import("../../src/rename.ts"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { cwdDirName } = await import("../../src/paths.ts"),
    { setReadProbe } = await import("../../src/fork/io-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "archive-rename-sidecar-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "x.jsonl"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl");
    seed(live, "id", "Old");
    archiveSessionFile(live, { now: new Date("2025-02-01") });
    assert.equal(renameSessionFile(archive, "New"), true);
    const meta = readSidecar(archive);
    assert.equal(meta?.name, "New");
    assert.equal(meta?.archivedAt, "2025-02-01T00:00:00.000Z");
    clearLiteCache();
    const events: import("../../src/fork/io-probe.ts").ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows[0]?.info.name, "New");
      assert.equal(
        events.filter((e) => e.path === archive && e.kind === "scan").length,
        0,
      );
    } finally {
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archive rename refuses before SDK open when sidecar removal fails", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { renameSessionFile } = await import("../../src/rename.ts"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    unlink = fs.unlinkSync;
  const dir = mkdtempSync(join(tmpdir(), "rename-preclear-fail-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "id", "Old");
    archiveSessionFile(live);
    const before = readFileSync(archive, "utf8"),
      metadata = readFileSync(sidecarPath(archive), "utf8"),
      mutation = beginMutation();
    let opened = false;
    const stop = setGuardProbe((e) => {
      if (e.kind === "rename-before-sdk-open") opened = true;
    });
    fs.unlinkSync = ((p: import("node:fs").PathLike) => {
      if (
        String(p).includes("/proc/self/fd/") &&
        String(p).endsWith("x.meta.json")
      )
        throw Error("denied");
      return unlink(p);
    }) as typeof fs.unlinkSync;
    syncBuiltinESMExports();
    try {
      assert.throws(
        () => renameSessionFile(archive, "New", mutation),
        /denied/,
      );
    } finally {
      stop();
      fs.unlinkSync = unlink;
      syncBuiltinESMExports();
    }
    assert.equal(mutation.endMutation().performed, false);
    assert.equal(opened, false);
    assert.equal(readFileSync(archive, "utf8"), before);
    assert.equal(readFileSync(sidecarPath(archive), "utf8"), metadata);
  } finally {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed sidecar rewrite after successful archived rename cannot return stale name", async () => {
  const { renameSessionFile } = await import("../../src/rename.ts"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { cwdDirName } = await import("../../src/paths.ts");
  const dir = mkdtempSync(join(tmpdir(), "rename-rewrite-fail-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "x.jsonl"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl");
    seed(live, "id", "Old");
    archiveSessionFile(live, { now: new Date("2025-03-01") });
    const side = sidecarPath(archive),
      stop = setGuardProbe((e) => {
        if (e.kind === "sidecar-before-install" && e.path === archive)
          throw Error("denied");
      });
    try {
      assert.equal(renameSessionFile(archive, "New"), true);
      assert.equal(existsSync(side), false);
    } finally {
      stop();
    }
    clearLiteCache();
    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    assert.equal(rows[0]?.info.name, "New");
    assert.equal(readSidecar(archive)?.name, "New");
    assert.notEqual(
      rows[0]?.archiveDate.toISOString(),
      "2025-03-01T00:00:00.000Z",
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("direct archived rename invalidates and rebuilds all hard-linked archive sidecars", async () => {
  const { renameSessionFile } = await import("../../src/rename.ts"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts");
  const dir = mkdtempSync(join(tmpdir(), "rename-hardlink-sidecars-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      a = join(dir, "sessions-archive", "A", "x.jsonl"),
      b = join(dir, "sessions-archive", "B", "y.jsonl");
    seed(live, "id", "Old");
    archiveSessionFile(live, { now: new Date("2025-01-01") });
    mkdirSync(dirname(b), { recursive: true });
    linkSync(a, b);
    assert.equal(
      rebuildSidecarSync(b, { archivedAt: "2025-02-01T00:00:00.000Z" }).status,
      "written",
    );
    const mutation = beginMutation();
    assert.equal(renameSessionFile(a, "New", mutation), true);
    const result = mutation.endMutation();
    assert.ok(result.touched.includes(sidecarPath(a)));
    assert.ok(result.touched.includes(sidecarPath(b)));
    assert.equal(readSidecar(a)?.name, "New");
    assert.equal(readSidecar(b)?.name, "New");
    assert.equal(readSidecar(a)?.archivedAt, "2025-01-01T00:00:00.000Z");
    assert.equal(readSidecar(b)?.archivedAt, "2025-02-01T00:00:00.000Z");
    clearLiteCache();
    assert.ok(
      (
        await new SessionCatalog().load("all", "/project", {
          sources: ["archive"],
        })
      ).every((r) => r.info.name === "New"),
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("current-session same-fingerprint SDK write refreshes live and archive hard links", async () => {
  const { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { renameSession } = await import("../../src/commands.ts"),
    { cwdDirName } = await import("../../src/paths.ts"),
    { invalidateCatalog } = await import(
      "../../src/fork/catalog-invalidation.ts"
    );
  const dir = mkdtempSync(join(tmpdir(), "current-hardlink-same-fingerprint-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "x.jsonl"),
      a = join(dir, "sessions-archive", "A", "x.jsonl"),
      b = join(dir, "sessions-archive", "B", "y.jsonl");
    seed(live, "id", "Old");
    const fixed = new Date("2024-01-01T00:00:00Z");
    utimesSync(live, fixed, fixed);
    mkdirSync(dirname(a), { recursive: true });
    mkdirSync(dirname(b), { recursive: true });
    linkSync(live, a);
    linkSync(live, b);
    assert.equal(rebuildSidecarSync(a).status, "written");
    assert.equal(rebuildSidecarSync(b).status, "written");
    const catalog = new SessionCatalog(),
      record = (
        await catalog.load("current", "/project", { sources: ["live"] })
      )[0]!;
    const prior = statSync(live);
    let result:
      | import("../../src/fork/mutation-log.ts").MutationResult
      | undefined;
    const pi = {
        setSessionName() {
          const text = readFileSync(live, "utf8").replace(
            '"name":"Old"',
            '"name":"New"',
          );
          writeFileSync(live, text);
          utimesSync(live, prior.atime, prior.mtime);
        },
      },
      ctx = {
        sessionManager: { getSessionFile: () => live },
        ui: { notify() {} },
      };
    assert.equal(
      renameSession(pi as never, ctx as never, record, "New", (r) => {
        result = r;
        invalidateCatalog(catalog, r);
      }),
      true,
    );
    assert.ok(result?.touched.includes(live));
    assert.equal(statSync(live).size, prior.size);
    assert.equal(statSync(live).mtimeMs, prior.mtimeMs);
    assert.equal(readSidecar(a)?.name, "New");
    assert.equal(readSidecar(b)?.name, "New");
    assert.equal(
      (await catalog.load("current", "/project", { sources: ["live"] }))[0]
        ?.info.name,
      "New",
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resume and nested shutdown drain independently and notify through the replacement context", async () => {
  const { default: plugin } = await import("../../src/index.ts"),
    { runSessions } = await import("../../src/commands.ts"),
    { setPending } = await import("../../src/state.ts"),
    { subscribeMutations } = await import("../../src/fork/mutation-events.ts"),
    { cwdDirName } = await import("../../src/paths.ts");
  const dir = mkdtempSync(join(tmpdir(), "nested-resume-shutdown-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      current = join(dir, "sessions", slug, "current.jsonl"),
      selected = join(dir, "sessions-archive", slug, "selected.jsonl"),
      liveTarget = join(dir, "sessions", slug, "selected.jsonl");
    seed(current, "current", "Current");
    seed(selected, "selected", "Selected");
    setPending("current-sdk", {
      path: current,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const handlers = new Map<string, Function>(),
      events: import("../../src/fork/mutation-log.ts").MutationResult[] = [],
      notices: string[] = [];
    const unsub = subscribeMutations((r) => events.push(r));
    let oldValid = true;
    const pi = {
      registerCommand() {},
      registerTool() {},
      on: (n: string, fn: Function) => handlers.set(n, fn),
      getSessionName: () => "Current",
    };
    plugin(pi as never);
    const oldCtx = {
      mode: "print",
      cwd: "/project",
      sessionManager: {
        getSessionId: () => "current-sdk",
        getSessionFile: () => current,
      },
      ui: {
        notify: (m: string) => {
          if (!oldValid) throw Error("old context stale");
          notices.push(`old:${m}`);
        },
        select: async (_title: string, items: string[]) => items[0],
      },
      switchSession: async (
        path: string,
        opts: { withSession?: (next: unknown) => Promise<void> },
      ) => {
        assert.equal(path, liveTarget);
        handlers.get("session_shutdown")!(
          { reason: "resume", targetSessionFile: path },
          oldCtx,
        );
        oldValid = false;
        await opts.withSession?.({
          ui: { notify: (m: string) => notices.push(`next:${m}`) },
        });
        return { cancelled: false };
      },
    };
    try {
      await runSessions(pi as never, oldCtx as never, "archived");
    } finally {
      unsub();
    }
    assert.equal(events.length, 2);
    assert.notEqual(events[0]?.operationId, events[1]?.operationId);
    assert.ok(events[0]?.touched.includes(current));
    assert.ok(events[1]?.touched.includes(selected));
    assert.ok(notices.some((m) => m.startsWith("next:Restored")));
    assert.equal(notices.filter((m) => m.startsWith("next:")).length, 1);
    assert.equal(existsSync(current), false);
    assert.equal(existsSync(liveTarget), true);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nested shutdown conflict stays isolated from the already-restored resume result", async () => {
  const { default: plugin } = await import("../../src/index.ts"),
    { runSessions } = await import("../../src/commands.ts"),
    { setPending } = await import("../../src/state.ts"),
    { subscribeMutations } = await import("../../src/fork/mutation-events.ts"),
    { cwdDirName } = await import("../../src/paths.ts");
  const dir = mkdtempSync(join(tmpdir(), "nested-conflict-resume-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      current = join(dir, "sessions", slug, "current.jsonl"),
      currentArchive = join(dir, "sessions-archive", slug, "current.jsonl"),
      selected = join(dir, "sessions-archive", slug, "selected.jsonl"),
      liveTarget = join(dir, "sessions", slug, "selected.jsonl");
    seed(current, "current", "Current");
    archiveSessionFile(current);
    mkdirSync(dirname(current), { recursive: true });
    const tail = `${JSON.stringify({ type: "message", parentId: "m", message: { role: "user", content: "invalid" } })}\n`;
    writeFileSync(current, tail);
    seed(selected, "selected", "Selected");
    setPending("sdk", {
      path: current,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const before = readFileSync(currentArchive, "utf8"),
      handlers = new Map<string, Function>(),
      events: import("../../src/fork/mutation-log.ts").MutationResult[] = [],
      notices: string[] = [];
    const unsub = subscribeMutations((r) => events.push(r));
    const pi = {
      registerCommand() {},
      registerTool() {},
      on: (n: string, fn: Function) => handlers.set(n, fn),
      getSessionName: () => "Current",
    };
    plugin(pi as never);
    const ctx = {
      mode: "print",
      cwd: "/project",
      sessionManager: {
        getSessionId: () => "sdk",
        getSessionFile: () => current,
      },
      ui: {
        notify: (m: string) => notices.push(m),
        select: async (_t: string, items: string[]) =>
          items.find((s) => s.includes("Selected")),
      },
      switchSession: async (
        path: string,
        opts: { withSession?: (next: unknown) => Promise<void> },
      ) => {
        handlers.get("session_shutdown")!(
          { reason: "resume", targetSessionFile: path },
          ctx,
        );
        await opts.withSession?.({
          ui: { notify: (m: string) => notices.push(m) },
        });
        return { cancelled: false };
      },
    };
    try {
      await runSessions(pi as never, ctx as never, "archived");
    } finally {
      unsub();
    }
    assert.equal(events.length, 2);
    assert.notEqual(events[0]?.operationId, events[1]?.operationId);
    assert.deepEqual(events[0]?.conflicts, [current]);
    assert.deepEqual(events[1]?.conflicts, []);
    assert.ok(events[1]?.touched.includes(selected));
    assert.equal(readFileSync(currentArchive, "utf8"), before);
    assert.equal(readFileSync(current, "utf8"), tail);
    assert.equal(existsSync(liveTarget), true);
    assert.equal(notices.filter((m) => m.includes("conflict")).length, 1);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resume hands the SDK the captured canonical path even if alias retargets during switch", async () => {
  const { runSessions } = await import("../../src/commands.ts"),
    { cwdDirName } = await import("../../src/paths.ts"),
    { unlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "resume-alias-retarget-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      root = join(dir, "sessions"),
      aliasDir = join(root, slug),
      a = join(root, "A", "x.jsonl"),
      b = join(root, "B", "x.jsonl");
    seed(a, "a", "Alpha");
    seed(b, "b", "Bravo");
    symlinkSync(dirname(a), aliasDir);
    const before = readFileSync(b, "utf8");
    let target = "";
    const ctx = {
      mode: "print",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify() {},
        select: async (_t: string, items: string[]) => items[0],
      },
      switchSession: async (path: string) => {
        unlinkSync(aliasDir);
        symlinkSync(dirname(b), aliasDir);
        target = path;
        return { cancelled: true };
      },
    };
    await runSessions({} as never, ctx as never, "active");
    assert.equal(target, a);
    assert.equal(readFileSync(b, "utf8"), before);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("header-only archived rename rebuilds first entry and parent relation", async () => {
  const { renameSessionFile } = await import("../../src/rename.ts"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { cwdDirName } = await import("../../src/paths.ts");
  const dir = mkdtempSync(join(tmpdir(), "header-only-rename-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      parent = join(dir, "sessions-archive", slug, "p.jsonl"),
      child = join(dir, "sessions-archive", slug, "c.jsonl");
    mkdirSync(dirname(parent), { recursive: true });
    writeFileSync(
      parent,
      `${JSON.stringify({ type: "session", version: 3, id: "p", cwd: "/project", timestamp: "2025-01-01" })}\n`,
    );
    assert.equal(rebuildSidecarSync(parent).status, "written");
    assert.equal(readSidecar(parent)?.firstEntryId, null);
    assert.equal(renameSessionFile(parent, "new"), true);
    const first = readSidecar(parent)?.firstEntryId;
    assert.ok(first);
    writeFileSync(
      child,
      `${JSON.stringify({ type: "session", version: 3, id: "c", cwd: "/project", timestamp: "2025-01-01", parentSession: parent })}\n${JSON.stringify({ type: "message", id: first, message: { role: "user", content: "child" } })}\n`,
    );
    clearLiteCache();
    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    assert.equal(rows.find((r) => r.rawId === "p")?.info.name, "new");
    assert.equal(rows.find((r) => r.rawId === "c")?.relation, "fork");
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed SDK append after archived sidecar revocation logs deletion and keeps metadata absent", async () => {
  const { renameSessionFile } = await import("../../src/rename.ts"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "archive-rename-sdk-fail-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(file, "id", "Old");
    assert.equal(rebuildSidecarSync(file).status, "written");
    const side = sidecarPath(file),
      mutation = beginMutation(),
      stop = setGuardProbe((e) => {
        if (e.kind === "rename-before-sdk-append") throw Error("append failed");
      });
    try {
      assert.throws(
        () => renameSessionFile(file, "New", mutation),
        /append failed/,
      );
    } finally {
      stop();
    }
    const result = mutation.endMutation();
    assert.equal(result.performed, true);
    assert.equal(result.mutationUncertain, true);
    assert.ok(result.touched.includes(side));
    assert.equal(existsSync(side), false);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const late of [true, false])
test(late ? "resume refuses a changed archive revision when a live hard link appears" : "resume refuses before SDK switch when an existing live hard link cannot revoke its sidecar", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { runSessions } = await import("../../src/commands.ts"),
    { cwdDirName } = await import("../../src/paths.ts"),
    unlink = fs.unlinkSync;
  const dir = mkdtempSync(join(tmpdir(), "resume-live-hardlink-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      archive = join(dir, "sessions-archive", slug, "x.jsonl"),
      live = join(dir, "sessions", slug, "x.jsonl");
    seed(archive, "id", "name");
    assert.equal(rebuildSidecarSync(archive).status, "written");
    const side = sidecarPath(archive),
      before = readFileSync(archive, "utf8"),
      metadata = readFileSync(side, "utf8"),
      notices: string[] = [];
    const link = () => {
      mkdirSync(dirname(live), { recursive: true });
      linkSync(archive, live);
    };
    if (!late) link();
    let switched = false;
    const ctx = {
      mode: "print",
      cwd: "/project",
      sessionManager: { getSessionFile: () => undefined },
      ui: {
        notify: (m: string) => notices.push(m),
        select: async (_t: string, items: string[]) => {
          if (late) link();
          fs.unlinkSync = ((p: import("node:fs").PathLike) => {
            if (
              String(p).includes("/proc/self/fd/") &&
              String(p).endsWith("x.meta.json")
            )
              throw Error("revoke denied");
            return unlink(p);
          }) as typeof fs.unlinkSync;
          syncBuiltinESMExports();
          return items[0];
        },
      },
      switchSession: async () => {
        switched = true;
        return { cancelled: false };
      },
    };
    try {
      await runSessions({} as never, ctx as never, late ? "archived" : "active");
    } finally {
      fs.unlinkSync = unlink;
      syncBuiltinESMExports();
    }
    assert.equal(switched, false);
    assert.match(notices.join(" "), late ? /Archive identity changed/ : /revoke denied/);
    assert.equal(readFileSync(archive, "utf8"), before);
    assert.equal(readFileSync(live, "utf8"), before);
    assert.equal(readFileSync(side, "utf8"), metadata);
  } finally {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("continuation retry then rename retains exactly one copy of each entry and final sidecar count", async () => {
  const { renameSessionFile } = await import("../../src/rename.ts");
  env((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "id", "Old");
    archiveSessionFile(live);
    mkdirSync(dirname(live), { recursive: true });
    const m2 = JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m",
        message: { role: "user", content: "two" },
      }),
      m3 = JSON.stringify({
        type: "message",
        id: "m3",
        parentId: "m2",
        message: { role: "user", content: "three" },
      });
    writeFileSync(live, `${m2}\n${m3}\n`);
    const mutation = beginMutation();
    assert.throws(
      () =>
        archiveSessionFile(live, {
          mutation,
          continuationOps: {
            append: (file) => {
              appendFileSync(file, `${m2}\n`);
              throw Error("partial");
            },
            unlink: () => {
              throw Error("unreachable");
            },
          },
        }),
      /Continuation/,
    );
    mutation.endMutation();
    archiveSessionFile(live);
    assert.equal(renameSessionFile(archive, "New"), true);
    const text = readFileSync(archive, "utf8");
    assert.equal(text.split('"id":"m2"').length - 1, 1);
    assert.equal(text.split('"id":"m3"').length - 1, 1);
    assert.equal(readSidecar(archive)?.messageCount, 3);
    assert.equal(readSidecar(archive)?.name, "New");
  });
});

test("archive file alias cold reopen follows replacement's physical sidecar", async () => {
  const { cwdDirName } = await import("../../src/paths.ts"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts");
  const dir = mkdtempSync(join(tmpdir(), "archive-alias-replacement-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", "B", "x.jsonl"),
      physical = join(dir, "sessions-archive", "B", "x.jsonl"),
      alias = join(dir, "sessions-archive", slug, "y.jsonl");
    seed(live, "old", "Old");
    archiveSessionFile(live);
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(physical, alias);
    const before = statSync(physical);
    const cached = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    assert.equal(cached[0]?.rawId, "old");
    seed(live, "new", "New");
    utimesSync(live, before.atime, before.mtime);
    assert.equal(statSync(live).size, before.size);
    archiveSessionFile(live);
    clearLiteCache();
    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    assert.equal(rows[0]?.rawId, "new");
    assert.equal(rows[0]?.info.name, "New");
    assert.equal(readSidecar(physical)?.id, "new");
    assert.equal(existsSync(join(dirname(alias), "y.meta.json")), false);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy same-fingerprint SDK rewrite plus sidecar failure never exposes the old name", async () => {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent"),
    { renameSessionFile } = await import("../../src/rename.ts"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { cwdDirName } = await import("../../src/paths.ts");
  const dir = mkdtempSync(join(tmpdir(), "legacy-rename-same-fingerprint-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const sdkOpen = SessionManager.open;
  try {
    const file = join(
      dir,
      "sessions-archive",
      cwdDirName("/project"),
      "x.jsonl",
    );
    seed(file, "id", "Old");
    const legacy = readFileSync(file, "utf8").replace(
      '"version":3',
      '"version":1',
    );
    writeFileSync(file, legacy);
    const fixed = new Date("2024-01-01");
    utimesSync(file, fixed, fixed);
    assert.equal(rebuildSidecarSync(file).status, "written");
    const prior = statSync(file),
      side = sidecarPath(file);
    SessionManager.open = (() => {
      writeFileSync(file, legacy.replace('"name":"Old"', '"name":"New"'));
      utimesSync(file, fixed, fixed);
      return { appendSessionInfo() {} } as unknown as ReturnType<
        typeof SessionManager.open
      >;
    }) as typeof SessionManager.open;
    const stop = setGuardProbe((e) => {
      if (e.kind === "sidecar-before-install" && e.path === file)
        throw Error("sidecar failure");
    });
    try {
      assert.equal(renameSessionFile(file, "New"), true);
    } finally {
      stop();
      SessionManager.open = sdkOpen;
    }
    assert.equal(statSync(file).size, prior.size);
    assert.equal(statSync(file).mtimeMs, prior.mtimeMs);
    assert.equal(existsSync(side), false);
    clearLiteCache();
    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    assert.equal(rows[0]?.info.name, "New");
  } finally {
    SessionManager.open = sdkOpen;
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SDK header-read failure is uncertain without claiming a disk change", async () => {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent"),
    { renameSessionFile } = await import("../../src/rename.ts");
  const dir = mkdtempSync(join(tmpdir(), "sdk-header-failure-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const open = SessionManager.open;
  try {
    const file = join(dir, "sessions", "A", "x.jsonl");
    seed(file, "id", "name");
    const before = readFileSync(file, "utf8"),
      mutation = beginMutation();
    SessionManager.open = (() => {
      throw Error("header read failed");
    }) as typeof SessionManager.open;
    try {
      assert.throws(
        () => renameSessionFile(file, "new", mutation),
        /header read/,
      );
    } finally {
      SessionManager.open = open;
    }
    const result = mutation.endMutation();
    assert.equal(result.performed, false);
    assert.equal(result.mutationUncertain, true);
    assert.equal(readFileSync(file, "utf8"), before);
  } finally {
    SessionManager.open = open;
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archive rename restore delete chain maintains sidecar fingerprints and leaves index unchanged", async () => {
  const { renameSessionFile } = await import("../../src/rename.ts");
  const dir = mkdtempSync(join(tmpdir(), "complete-sidecar-chain-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archived = join(dir, "sessions-archive", "A", "x.jsonl"),
      index = join(dir, "sessions-archive", "index.json");
    seed(live, "id", "Old");
    mkdirSync(dirname(index), { recursive: true });
    writeFileSync(index, '{"unrelated":{"id":"untouched"}}');
    const before = readFileSync(index, "utf8");
    assert.deepEqual(
      archiveSessionFile(live, { now: new Date("2025-02-01") }),
      [archived],
    );
    const side = sidecarPath(archived),
      first = readSidecar(archived)!;
    assert.equal(first.name, "Old");
    assert.equal(first.jsonl.ino, statSync(archived).ino);
    assert.equal(first.jsonl.size, statSync(archived).size);
    assert.equal(readFileSync(index, "utf8"), before);
    assert.equal(renameSessionFile(archived, "New"), true);
    const renamed = readSidecar(archived)!;
    assert.equal(renamed.name, "New");
    assert.equal(renamed.archivedAt, first.archivedAt);
    assert.equal(renamed.jsonl.size, statSync(archived).size);
    assert.equal(renamed.jsonl.ino, statSync(archived).ino);
    assert.equal(readFileSync(index, "utf8"), before);
    assert.deepEqual(restoreSessionFile(archived), [live]);
    assert.equal(existsSync(side), false);
    assert.equal(readFileSync(index, "utf8"), before);
    const deleted = deleteSessionFile(live, {
      ops: {
        trash: () => false,
        remove: (p) => rmSync(p, { recursive: true, force: true }),
      },
    });
    assert.deepEqual(deleted.deleted, [live]);
    assert.equal(existsSync(live), false);
    assert.equal(existsSync(side), false);
    assert.equal(readFileSync(index, "utf8"), before);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("direct archive leaves an unrelated basename-derived pending key intact", () => {
  const dir = mkdtempSync(join(tmpdir(), "archive-pending-key-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions", "A", "x.jsonl");
    seed(file, "actual", "name");
    const key = sessionIdFromFile(file);
    setPending(key, {
      path: join(dir, "unrelated.jsonl"),
      cwd: "/other",
      requestedAt: "2025-01-01",
    });
    assert.equal(archiveSessionFile(file).length, 1);
    assert.equal(readPending()[key]?.cwd, "/other");
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("direct continuation wrapper refuses an append when shared sidecar revocation fails", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    unlink = fs.unlinkSync,
    { appendIfContinuation } = await import("../../src/archive.ts");
  const dir = mkdtempSync(join(tmpdir(), "direct-cont-guard-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      a = join(dir, "sessions-archive", "A", "x.jsonl"),
      b = join(dir, "sessions-archive", "B", "y.jsonl");
    seed(live, "id", "name");
    archiveSessionFile(live);
    mkdirSync(dirname(b), { recursive: true });
    linkSync(a, b);
    assert.equal(rebuildSidecarSync(b).status, "written");
    writeFileSync(
      live,
      `${JSON.stringify({ type: "message", id: "m2", parentId: "m", message: { role: "user", content: "tail" } })}\n`,
    );
    const before = readFileSync(a, "utf8"),
      tail = readFileSync(live, "utf8");
    fs.unlinkSync = ((p: import("node:fs").PathLike) => {
      if (
        String(p).includes("/proc/self/fd/") &&
        String(p).endsWith("y.meta.json")
      )
        throw Error("denied");
      return unlink(p);
    }) as typeof fs.unlinkSync;
    syncBuiltinESMExports();
    try {
      assert.throws(() => appendIfContinuation(live, a), /denied/);
    } finally {
      fs.unlinkSync = unlink;
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(a, "utf8"), before);
    assert.equal(readFileSync(live, "utf8"), tail);
    assert.equal(existsSync(b), true);
  } finally {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("observed partial continuation invalidates only affected slugs and preserves unrelated Full body", async () => {
  const { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { FullTextStore } = await import("../../src/fork/full-text.ts"),
    { invalidateCatalog } = await import(
      "../../src/fork/catalog-invalidation.ts"
    ),
    { appendSafeSessionFile } = await import("../../src/fork/safe-read.ts"),
    { setReadProbe } = await import("../../src/fork/io-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "partial-cont-granularity-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const source = join(dir, "sessions", "A", "x.jsonl"),
      target = join(dir, "sessions-archive", "A", "x.jsonl"),
      other = join(dir, "sessions", "B", "y.jsonl");
    seed(target, "id", "name");
    seed(other, "other", "Other");
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(
      source,
      `${JSON.stringify({ type: "message", id: "m2", parentId: "m", message: { role: "user", content: "tail" } })}\n`,
    );
    const catalog = new SessionCatalog(),
      rows = await catalog.load("all", "/project"),
      otherRow = rows.find((r) => r.info.path === other)!,
      store = new FullTextStore();
    await store.scan(otherRow);
    assert.ok(store.has(otherRow));
    const mutation = beginMutation();
    assert.throws(
      () =>
        archiveSessionFile(source, {
          mutation,
          continuationOps: {
            append: (p, text, identity) => {
              appendSafeSessionFile(p, text, identity);
              throw Error("after write");
            },
            unlink: () => {
              throw Error("unexpected");
            },
          },
        }),
      /Continuation could not/,
    );
    const result = mutation.endMutation();
    assert.equal(result.performed, true);
    assert.equal(result.partial, true);
    assert.equal(result.mutationUncertain, false);
    invalidateCatalog(catalog, result);
    store.applyMutation(result);
    assert.ok(store.has(otherRow));
    const seen: string[] = [];
    const stop = setReadProbe((e) => {
      if (e.kind === "readdir" || e.kind === "scan") seen.push(e.path);
    });
    try {
      await catalog.load("all", "/project");
      assert.ok(!seen.includes(dirname(other)));
      assert.ok(!seen.includes(other));
      assert.ok(store.has(otherRow));
    } finally {
      stop();
    }
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("direct continuation into a live hard link revokes archived inode metadata before append", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    unlink = fs.unlinkSync,
    { appendIfContinuation } = await import("../../src/archive.ts");
  const dir = mkdtempSync(join(tmpdir(), "direct-live-cont-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const target = join(dir, "sessions", "A", "target.jsonl"),
      archived = join(dir, "sessions-archive", "B", "copy.jsonl"),
      fragment = join(dir, "sessions", "C", "tail.jsonl");
    seed(target, "id", "name");
    mkdirSync(dirname(archived), { recursive: true });
    linkSync(target, archived);
    assert.equal(rebuildSidecarSync(archived).status, "written");
    mkdirSync(dirname(fragment), { recursive: true });
    writeFileSync(
      fragment,
      `${JSON.stringify({ type: "message", id: "m2", parentId: "m", message: { role: "user", content: "tail" } })}\n`,
    );
    const targetBefore = readFileSync(target, "utf8"),
      fragmentBefore = readFileSync(fragment, "utf8"),
      side = sidecarPath(archived),
      sideBefore = readFileSync(side, "utf8");
    fs.unlinkSync = ((p: import("node:fs").PathLike) => {
      if (
        String(p).includes("/proc/self/fd/") &&
        String(p).endsWith("copy.meta.json")
      )
        throw Error("denied");
      return unlink(p);
    }) as typeof fs.unlinkSync;
    syncBuiltinESMExports();
    try {
      assert.throws(() => appendIfContinuation(fragment, target), /denied/);
    } finally {
      fs.unlinkSync = unlink;
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(target, "utf8"), targetBefore);
    assert.equal(readFileSync(fragment, "utf8"), fragmentBefore);
    assert.equal(readFileSync(side, "utf8"), sideBefore);
  } finally {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shutdown refuses unequal malformed UTF-8 continuation bytes and preserves both files", async () => {
  const { default: plugin } = await import("../../src/index.ts");
  const dir = mkdtempSync(join(tmpdir(), "invalid-utf8-conflict-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions", "A", "x.jsonl"),
      archived = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(file, "id", "name");
    archiveSessionFile(file);
    const prefix = Buffer.from(
        '{"type":"message","id":"m2","parentId":"m","message":{"role":"user","content":"',
      ),
      suffix = Buffer.from('"}}\n');
    appendFileSync(
      archived,
      Buffer.concat([prefix, Buffer.from([0xff]), suffix]),
    );
    writeFileSync(file, Buffer.concat([prefix, Buffer.from([0xfe]), suffix]));
    const beforeA = readFileSync(archived),
      beforeF = readFileSync(file),
      id = "sdk-id";
    setPending(id, { path: file, cwd: "/project", requestedAt: "2025-01-01" });
    const handlers = new Map<string, Function>(),
      notices: string[] = [];
    plugin({
      registerCommand() {},
      registerTool() {},
      on: (name: string, fn: Function) => handlers.set(name, fn),
      getSessionName: () => "name",
    } as never);
    handlers.get("session_shutdown")!(
      { reason: "quit" },
      {
        sessionManager: { getSessionId: () => id, getSessionFile: () => file },
        ui: { notify: (m: string) => notices.push(m) },
      },
    );
    assert.ok(notices.some((m) => /conflict/i.test(m)));
    assert.deepEqual(readFileSync(archived), beforeA);
    assert.deepEqual(readFileSync(file), beforeF);
    assert.ok(readPending()[id]);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("direct continuation never writes or removes JSONL file symlinks", async () => {
  const { appendIfContinuation } = await import("../../src/archive.ts");
  for (const variant of ["source", "target"] as const) {
    const dir = mkdtempSync(join(tmpdir(), `continuation-link-${variant}-`)),
      old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const live = join(dir, "sessions", "A", "x.jsonl"),
        archived = join(dir, "sessions-archive", "A", "x.jsonl");
      seed(live, "id", "name");
      archiveSessionFile(live);
      const fragment = join(dir, "sessions", "B", "tail.jsonl"),
        alias = join(dir, "sessions", "B", "alias.jsonl");
      mkdirSync(dirname(fragment), { recursive: true });
      writeFileSync(
        fragment,
        `${JSON.stringify({ type: "message", id: "m2", parentId: "m", message: { role: "user", content: "tail" } })}\n`,
      );
      const targetAlias = join(dir, "sessions-archive", "A", "alias.jsonl");
      if (variant === "source") symlinkSync(fragment, alias);
      else symlinkSync(archived, targetAlias);
      const before = readFileSync(archived),
        tail = readFileSync(fragment),
        side = readFileSync(sidecarPath(archived));
      assert.throws(
        () =>
          appendIfContinuation(
            variant === "source" ? alias : fragment,
            variant === "target" ? targetAlias : archived,
          ),
        /Unsafe continuation/,
      );
      assert.deepEqual(readFileSync(archived), before);
      assert.deepEqual(readFileSync(fragment), tail);
      assert.deepEqual(readFileSync(sidecarPath(archived)), side);
      assert.ok(existsSync(variant === "source" ? alias : targetAlias));
    } finally {
      clearLiteCache();
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("direct non-current archive clears only pending requests for the actual file", () => {
  const dir = mkdtempSync(join(tmpdir(), "matching-pending-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions", "A", "x.jsonl"),
      other = join(dir, "sessions", "B", "other.jsonl");
    seed(file, "id", "name");
    seed(other, "other", "Other");
    setPending("matching", {
      path: file,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    setPending("x", { path: other, cwd: "/other", requestedAt: "2025-01-01" });
    const result = archiveSessionFile(file);
    assert.equal(result.length, 1);
    assert.ok(readSidecar(result[0]!));
    assert.equal(readPending().matching, undefined);
    assert.equal(readPending().x?.path, other);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("companion moves refuse redirected source or destination directories at mutation boundary", async () => {
  const { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
    fs = (await import("node:fs")).default;
  for (const operation of ["archive", "restore"] as const)
    for (const attack of ["source", "destination"] as const) {
      const dir = mkdtempSync(
          join(tmpdir(), `companion-${operation}-${attack}-`),
        ),
        old = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = dir;
      try {
        const live = join(dir, "sessions", "A", "x.jsonl");
        seed(live, "id", "name");
        let root = live;
        if (operation === "restore") root = archiveSessionFile(live)[0]!;
        const artifacts = join(dirname(root), "subagent-artifacts");
        mkdirSync(artifacts, { recursive: true });
        writeFileSync(
          join(artifacts, "r_meta.json"),
          JSON.stringify({ parentSessionId: "x" }),
        );
        writeFileSync(join(artifacts, "r_input.md"), "inside");
        const external = join(dir, "outside");
        mkdirSync(external);
        writeFileSync(join(external, "r_meta.json"), "external-meta");
        writeFileSync(join(external, "r_input.md"), "external-data");
        const destination = join(
            dir,
            operation === "archive" ? "sessions-archive" : "sessions",
            "A",
            "subagent-artifacts",
          ),
          beforeMeta = readFileSync(join(external, "r_meta.json")),
          beforeData = readFileSync(join(external, "r_input.md"));
        let redirected = false;
        const stop = setGuardProbe((e) => {
          if (!redirected && e.kind === "companion-before-move") {
            redirected = true;
            if (attack === "source") {
              fs.renameSync(artifacts, `${artifacts}.saved`);
              fs.symlinkSync(external, artifacts);
            } else fs.symlinkSync(external, destination);
          }
        });
        const mutation = beginMutation();
        try {
          const result =
            operation === "archive"
              ? archiveSessionFile(root, { mutation })
              : restoreSessionFile(root, { mutation });
          assert.equal(result.length, 1);
        } finally {
          stop();
        }
        const detail = mutation.endMutation();
        assert.equal(redirected, true);
        assert.equal(detail.partial, true);
        assert.deepEqual(
          readFileSync(join(external, "r_meta.json")),
          beforeMeta,
        );
        assert.deepEqual(
          readFileSync(join(external, "r_input.md")),
          beforeData,
        );
      } finally {
        clearLiteCache();
        if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = old;
        rmSync(dir, { recursive: true, force: true });
      }
    }
});

test("occupied archive slot accepts a complete new session with malformed interior JSON", () =>
  env((dir) => {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(archive, "old", "Old");
    const before = readFileSync(archive);
    seed(live, "new", "New");
    const text = readFileSync(live, "utf8"),
      pos = text.indexOf("\n");
    writeFileSync(
      live,
      `${text.slice(0, pos + 1)}{broken\n${text.slice(pos + 1)}`,
    );
    assert.deepEqual(
      archiveSessionFile(live, { now: new Date("2025-03-01") }),
      [archive],
    );
    assert.equal(readSidecar(archive)?.id, "new");
    const superseded = join(
      dirname(archive),
      "x.jsonl.superseded-2025-03-01T00-00-00-000Z",
    );
    assert.deepEqual(readFileSync(superseded), before);
  }));

test("occupied continuation and archived rename preserve sidecars through symlinked roots", async () => {
  const { renameSessionFile } = await import("../../src/rename.ts");
  for (const scenario of ["continuation", "rename"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "roots-alias-lifecycle-")),
      old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const realLive = join(dir, "physical-live"),
        realArchive = join(dir, "physical-archive"),
        liveRoot = join(dir, "sessions"),
        archiveRoot = join(dir, "sessions-archive");
      mkdirSync(realLive);
      mkdirSync(realArchive);
      symlinkSync(realLive, liveRoot);
      symlinkSync(realArchive, archiveRoot);
      const live = join(liveRoot, "A", "x.jsonl"),
        archive = join(archiveRoot, "A", "x.jsonl");
      if (scenario === "rename") {
        seed(live, "id", "Old");
        assert.deepEqual(
          archiveSessionFile(live, { now: new Date("2025-02-01") }),
          [archive],
        );
        const before = readSidecar(archive)!.archivedAt;
        assert.equal(renameSessionFile(archive, "New"), true);
        assert.equal(readSidecar(archive)?.name, "New");
        assert.equal(readSidecar(archive)?.archivedAt, before);
      } else {
        seed(archive, "id", "Old");
        writeFileSync(
          archive,
          readFileSync(archive, "utf8") +
            `${JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: "first" } })}\n`,
        );
        mkdirSync(dirname(live), { recursive: true });
        writeFileSync(
          live,
          `${JSON.stringify({ type: "message", id: "m2", parentId: "m1", message: { role: "user", content: "tail" } })}\n`,
        );
        assert.equal(rebuildSidecarSync(archive).status, "written");
        assert.deepEqual(archiveSessionFile(live), [archive]);
        assert.equal(existsSync(live), false);
        assert.match(readFileSync(archive, "utf8"), /tail/);
        assert.ok(readSidecar(archive));
      }
    } finally {
      clearLiteCache();
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("restore through a symlinked archive root moves the session directory companion", () =>
  env((dir) => {
    const physical = join(dir, "physical-archive"),
      archiveRoot = join(dir, "sessions-archive");
    mkdirSync(physical);
    symlinkSync(physical, archiveRoot);
    const archive = join(archiveRoot, "A", "x.jsonl"),
      live = join(dir, "sessions", "A", "x.jsonl"),
      marker = join(archiveRoot, "A", "x", "marker");
    seed(archive, "id", "Name");
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, "companion");
    assert.deepEqual(restoreSessionFile(archive), [live]);
    assert.equal(
      readFileSync(join(dirname(live), "x", "marker"), "utf8"),
      "companion",
    );
    assert.equal(existsSync(marker), false);
  }));

test("archive deletion removes physical sidecar through a symlinked archive root", async () => {
  const { deleteSessionFile } = await import("../../src/delete.ts");
  for (const viaTwin of [false, true])
    env((dir) => {
      const physical = join(dir, "physical-archive"),
        root = join(dir, "sessions-archive"),
        archived = join(root, "A", "x.jsonl"),
        live = join(dir, "sessions", "A", "x.jsonl");
      mkdirSync(physical);
      symlinkSync(physical, root);
      seed(archived, "id", "Name");
      assert.equal(rebuildSidecarSync(archived).status, "written");
      const sidecar = sidecarPath(archived);
      assert.equal(existsSync(sidecar), true);
      if (viaTwin) seed(live, "id", "Name");
      const mutation = beginMutation(),
        result = deleteSessionFile(viaTwin ? live : archived, {
          mutation,
          ops: {
            trash: () => false,
            remove: (p) => rmSync(p, { recursive: true, force: true }),
          },
        }),
        detail = mutation.endMutation();
      assert.equal(result.refused, false);
      assert.equal(detail.partial, false);
      assert.equal(existsSync(sidecar), false);
      assert.equal(existsSync(archived), false);
      if (viaTwin) assert.equal(existsSync(live), false);
    });
});

test("registered shutdown retries a valid no-byte continuation without rearming pending", async () => {
  const { default: plugin } = await import("../../src/index.ts"),
    { setPending, readPending } = await import("../../src/state.ts"),
    { setContinuationOpsOverride } = await import(
      "../../src/fork/continuation.ts"
    );
  env((dir) => {
    const archive = join(dir, "sessions-archive", "A", "x.jsonl"),
      fragment = join(dir, "sessions", "A", "x.jsonl");
    seed(archive, "id", "Name");
    assert.equal(rebuildSidecarSync(archive).status, "written");
    mkdirSync(dirname(fragment), { recursive: true });
    const entry = JSON.stringify({
      type: "message",
      id: "tail",
      parentId: "m",
      message: { role: "assistant", content: "tail content" },
    });
    writeFileSync(fragment, `${entry}\n`);
    const before = readFileSync(archive);
    setPending("sdk-key", {
      path: fragment,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const handlers = new Map<string, Function>(),
      notices: string[] = [];
    plugin({
      registerCommand() {},
      registerTool() {},
      on: (n: string, f: Function) => handlers.set(n, f),
      getSessionName: () => undefined,
    } as never);
    const ctx = {
      sessionManager: {
        getSessionFile: () => fragment,
        getSessionId: () => "sdk-key",
      },
      ui: { notify: (m: string) => notices.push(m) },
    };
    const restore = setContinuationOpsOverride({
      append: () => {
        throw Error("temporary append failure");
      },
    });
    try {
      handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    } finally {
      restore();
    }
    assert.ok(notices.some((m) => /archive failed/i.test(m)));
    assert.ok(readPending()["sdk-key"]);
    assert.equal(existsSync(fragment), true);
    assert.deepEqual(readFileSync(archive), before);
    handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    assert.equal(readPending()["sdk-key"], undefined);
    assert.equal(existsSync(fragment), false);
    assert.equal(
      readFileSync(archive, "utf8").split('"id":"tail"').length - 1,
      1,
    );
    assert.equal(readSidecar(archive)?.messageCount, 2);
  });
});

test("malformed leading line before SDK-valid header supersedes occupied archive slot", async () => {
  const { planSubtree } = await import("../../src/fork/subtree-plan.ts");
  for (const prefix of ["", "\uFEFF"])
    env((dir) => {
      const live = join(dir, "sessions", "A", "x.jsonl"),
        archive = join(dir, "sessions-archive", "A", "x.jsonl");
      seed(archive, "old", "Old");
      const old = readFileSync(archive);
      seed(live, "new", "New");
      writeFileSync(live, `${prefix}{broken}\n${readFileSync(live, "utf8")}`);
      const plan = planSubtree(live, "archive");
      assert.equal(plan.kind, "ok");
      assert.deepEqual(
        archiveSessionFile(live, { now: new Date("2025-03-01") }),
        [archive],
      );
      assert.deepEqual(
        readFileSync(`${archive}.superseded-2025-03-01T00-00-00-000Z`),
        old,
      );
      assert.equal(readSidecar(archive)?.id, "new");
    });
});

test("ambiguous ID-less and duplicate tails conflict on repeated attempts without data loss", () => {
  for (const kind of ["missing", "duplicate"] as const)
    env((dir) => {
      const archive = join(dir, "sessions-archive", "A", "x.jsonl"),
        fragment = join(dir, "sessions", "A", "x.jsonl");
      mkdirSync(dirname(archive), { recursive: true });
      mkdirSync(dirname(fragment), { recursive: true });
      const h = JSON.stringify({
          type: "session",
          version: 3,
          id: "id",
          cwd: "/project",
          timestamp: "2025-01-01",
        }),
        m1 = JSON.stringify({
          type: "message",
          id: "m1",
          parentId: null,
          message: { role: "user", content: "first" },
        }),
        bad = JSON.stringify({
          type: "message",
          parentId: "m1",
          message: { role: "assistant", content: "unique missing" },
        }),
        dup = JSON.stringify({
          type: "message",
          id: "dup",
          parentId: "m1",
          message: { role: "assistant", content: "duplicate" },
        });
      writeFileSync(
        archive,
        `${h}\n${kind === "missing" ? `${bad}\n` : ""}${m1}\n`,
      );
      writeFileSync(
        fragment,
        kind === "missing"
          ? `${JSON.stringify({ type: "message", parentId: "m1", message: { role: "assistant", content: "distinct missing" } })}\n`
          : `${dup}\n${dup}\n`,
      );
      const beforeArchive = readFileSync(archive),
        beforeFragment = readFileSync(fragment);
      for (let attempt = 0; attempt < 2; attempt++) {
        const mutation = beginMutation();
        assert.throws(
          () => archiveSessionFile(fragment, { mutation }),
          /Continuation could not be completed/,
        );
        const result = mutation.endMutation();
        assert.ok(result.conflicts.length > 0);
        assert.deepEqual(readFileSync(archive), beforeArchive);
        assert.deepEqual(readFileSync(fragment), beforeFragment);
        assert.equal(
          readdirSync(dirname(archive)).some((name) =>
            name.includes(".superseded-"),
          ),
          false,
        );
      }
    });
});

test("shutdown rejects BOM-prefixed replay but consumes exact replay", async () => {
  const { default: plugin } = await import("../../src/index.ts"),
    { setPending, readPending } = await import("../../src/state.ts");
  for (const bom of [true, false])
    env((dir) => {
      const archive = join(dir, "sessions-archive", "A", "x.jsonl"),
        fragment = join(dir, "sessions", "A", "x.jsonl");
      seed(archive, "id", "Name");
      const entry = JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m",
        message: { role: "assistant", content: "replay" },
      });
      appendFileSync(archive, `${entry}\n`);
      assert.equal(rebuildSidecarSync(archive).status, "written");
      const meta = sidecarPath(archive),
        beforeArchive = readFileSync(archive),
        beforeSidecar = readFileSync(meta);
      mkdirSync(dirname(fragment), { recursive: true });
      writeFileSync(fragment, `${bom ? "\uFEFF" : ""}${entry}\n`);
      const beforeFragment = readFileSync(fragment);
      setPending("sdk", {
        path: fragment,
        cwd: "/project",
        requestedAt: "2025-01-01",
      });
      const handlers = new Map<string, Function>(),
        notices: string[] = [];
      plugin({
        registerCommand() {},
        registerTool() {},
        on: (n: string, f: Function) => handlers.set(n, f),
        getSessionName: () => undefined,
      } as never);
      const ctx = {
        sessionManager: {
          getSessionFile: () => fragment,
          getSessionId: () => "sdk",
        },
        ui: { notify: (m: string) => notices.push(m) },
      };
      handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
      assert.deepEqual(readFileSync(archive), beforeArchive);
      assert.deepEqual(readFileSync(meta), beforeSidecar);
      if (bom) {
        assert.ok(notices.some((m) => /conflict/i.test(m)));
        assert.ok(readPending().sdk);
        assert.deepEqual(readFileSync(fragment), beforeFragment);
      } else {
        assert.equal(existsSync(fragment), false);
        assert.equal(readPending().sdk, undefined);
      }
    });
});

test("command and shutdown notify partial changes when sidecar removal precedes failed conflict rename", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { toggleArchive } = await import("../../src/commands.ts"),
    { default: plugin } = await import("../../src/index.ts"),
    { setPending } = await import("../../src/state.ts");
  for (const mode of ["command", "shutdown"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "partial-warning-")),
      old = process.env.PI_CODING_AGENT_DIR,
      rename = fs.renameSync;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const live = join(dir, "sessions", "A", "x.jsonl"),
        archive = join(dir, "sessions-archive", "A", "x.jsonl");
      seed(live, "old", "Old");
      archiveSessionFile(live);
      const meta = sidecarPath(archive);
      seed(live, "new", "New");
      const a = readFileSync(archive),
        l = readFileSync(live),
        notices: string[] = [];
      const ctx = {
        cwd: "/project",
        sessionManager: {
          getSessionFile: () => (mode === "shutdown" ? live : undefined),
          getSessionId: () => "sdk",
        },
        ui: { notify: (m: string) => notices.push(m) },
      };
      if (mode === "shutdown")
        setPending("sdk", {
          path: live,
          cwd: "/project",
          requestedAt: "2025-01-01",
        });
      fs.renameSync = ((from: any, to: any) => {
        if (String(from) === archive && String(to).includes(".superseded-"))
          throw Error("rename denied");
        return rename(from, to);
      }) as typeof fs.renameSync;
      syncBuiltinESMExports();
      try {
        if (mode === "command") {
          const record = {
            info: {
              path: live,
              id: "new",
              cwd: "/project",
              created: new Date(),
              modified: new Date(),
              messageCount: 0,
              firstMessage: "",
              allMessagesText: "",
            },
            archived: false,
            archiveDate: new Date(),
          };
          await toggleArchive({} as never, ctx as never, record);
        } else {
          const handlers = new Map<string, Function>();
          plugin({
            registerCommand() {},
            registerTool() {},
            on: (n: string, f: Function) => handlers.set(n, f),
            getSessionName: () => undefined,
          } as never);
          handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
        }
      } finally {
        fs.renameSync = rename;
        syncBuiltinESMExports();
      }
      assert.ok(
        notices.some((m) => /partial changes.*rename denied/i.test(m)),
        JSON.stringify(notices),
      );
      assert.equal(existsSync(meta), false);
      assert.deepEqual(readFileSync(archive), a);
      assert.deepEqual(readFileSync(live), l);
    } finally {
      fs.renameSync = rename;
      syncBuiltinESMExports();
      clearLiteCache();
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("shutdown preserves unlinked conflicting shared ID even without a parent link", async () => {
  const { default: plugin } = await import("../../src/index.ts"),
    { setPending, readPending, statePath } = await import("../../src/state.ts"),
    { rebuildSidecarSync } = await import("../../src/fork/archive-sidecar.ts");
  const dir = mkdtempSync(join(tmpdir(), "no-parent-conflict-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "id", "Name");
    archiveSessionFile(live);
    appendFileSync(
      archive,
      `${JSON.stringify({ type: "message", id: "m2", parentId: "m", message: { role: "assistant", content: "original" } })}\n`,
    );
    assert.equal(rebuildSidecarSync(archive).status, "written");
    mkdirSync(dirname(live), { recursive: true });
    writeFileSync(
      live,
      `${JSON.stringify({ type: "message", id: "m2", parentId: null, message: { role: "assistant", content: "different" } })}\n`,
    );
    setPending("sdk", {
      path: live,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    const before = [
        readFileSync(live),
        readFileSync(archive),
        readFileSync(sidecarPath(archive)),
        readFileSync(statePath()),
      ],
      handlers = new Map<string, Function>(),
      notices: string[] = [];
    plugin({
      registerCommand() {},
      registerTool() {},
      on: (n: string, f: Function) => handlers.set(n, f),
      getSessionName: () => undefined,
    } as never);
    handlers.get("session_shutdown")!(
      { reason: "quit" },
      {
        sessionManager: {
          getSessionId: () => "sdk",
          getSessionFile: () => live,
        },
        ui: { notify: (s: string) => notices.push(s) },
      },
    );
    assert.ok(notices.some((n) => /conflict/i.test(n)));
    assert.ok(readPending().sdk);
    assert.deepEqual(
      [
        readFileSync(live),
        readFileSync(archive),
        readFileSync(sidecarPath(archive)),
        readFileSync(statePath()),
      ],
      before,
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session start retains pending on overlapping roots and clears normally archived requests", async () => {
  const { default: plugin } = await import("../../src/index.ts"),
    { setPending, readPending, statePath } = await import("../../src/state.ts"),
    { symlinkSync, unlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "startup-overlap-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archRoot = join(dir, "sessions-archive");
    seed(live, "id", "Name");
    setPending("sdk", {
      path: live,
      cwd: "/project",
      requestedAt: "2025-01-01",
    });
    symlinkSync(join(dir, "sessions"), archRoot);
    const before = readFileSync(statePath()),
      handlers = new Map<string, Function>(),
      notices: string[] = [];
    plugin({
      registerCommand() {},
      registerTool() {},
      on: (n: string, f: Function) => handlers.set(n, f),
    } as never);
    let file = live;
    const ctx = {
      sessionManager: { getSessionId: () => "sdk", getSessionFile: () => file },
      ui: { notify: (s: string) => notices.push(s) },
    };
    handlers.get("session_start")!({}, ctx);
    assert.deepEqual(readFileSync(statePath()), before);
    assert.ok(readPending().sdk);
    assert.ok(notices.some((n) => /overlap/i.test(n)));
    unlinkSync(archRoot);
    file = join(archRoot, "A", "x.jsonl");
    seed(file, "id", "Name");
    handlers.get("session_start")!({}, ctx);
    assert.equal(readPending().sdk, undefined);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("catalog-supported numeric session with malformed interior supersedes occupied slot", async () => {
  const { planSubtree } = await import("../../src/fork/subtree-plan.ts");
  const dir = mkdtempSync(join(tmpdir(), "numeric-replacement-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "old", "Old");
    archiveSessionFile(live);
    const before = readFileSync(archive);
    mkdirSync(dirname(live), { recursive: true });
    writeFileSync(
      live,
      `${JSON.stringify({ type: "session", version: 3, id: 7, cwd: "/project", timestamp: "2025-01-01" })}\n{broken}\n${JSON.stringify({ type: "message", id: "new", message: { role: "user", content: "new" } })}\n`,
    );
    assert.equal(planSubtree(live, "archive").kind, "ok");
    assert.deepEqual(
      archiveSessionFile(live, { now: new Date("2025-03-01") }),
      [archive],
    );
    assert.deepEqual(
      readFileSync(`${archive}.superseded-2025-03-01T00-00-00-000Z`),
      before,
    );
    assert.equal(readSidecar(archive)?.id, 7);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("headerless archive target conflicts without data loss across primitive and shutdown retries", async () => {
  const { default: plugin } = await import("../../src/index.ts"),
    { setPending, readPending, statePath } = await import("../../src/state.ts"),
    { beginMutation } = await import("../../src/fork/mutation-log.ts");
  for (const kind of ["duplicate", "idless"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "headerless-base-")),
      old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const live = join(dir, "sessions", "A", "x.jsonl"),
        archive = join(dir, "sessions-archive", "A", "x.jsonl"),
        meta = join(dir, "sessions-archive", "A", "x.meta.json");
      mkdirSync(dirname(live), { recursive: true });
      mkdirSync(dirname(archive), { recursive: true });
      const item = (
        id: string | undefined,
        parent: string | null,
        content: string,
      ) =>
        JSON.stringify({
          type: "message",
          ...(id ? { id } : {}),
          parentId: parent,
          message: { role: "user", content },
        });
      writeFileSync(
        archive,
        `${item(kind === "duplicate" ? "m2" : undefined, null, "original")}\n${item("m1", null, "base")}\n`,
      );
      writeFileSync(live, `${item("m2", "m1", "replacement")}\n`);
      writeFileSync(meta, "existing metadata");
      setPending("sdk", {
        path: live,
        cwd: "/project",
        requestedAt: "2025-01-01",
      });
      const before = [
        readFileSync(live),
        readFileSync(archive),
        readFileSync(meta),
        readFileSync(statePath()),
      ];
      const scope = beginMutation();
      assert.throws(
        () => archiveSessionFile(live, { mutation: scope, pendingKey: "sdk" }),
        /Continuation could not be completed/,
      );
      assert.ok(scope.endMutation().conflicts.length);
      assert.deepEqual(
        [
          readFileSync(live),
          readFileSync(archive),
          readFileSync(meta),
          readFileSync(statePath()),
        ],
        before,
      );
      const handlers = new Map<string, Function>(),
        notices: string[] = [];
      plugin({
        registerCommand() {},
        registerTool() {},
        on: (n: string, f: Function) => handlers.set(n, f),
        getSessionName: () => undefined,
      } as never);
      for (let i = 0; i < 2; i++) {
        handlers.get("session_shutdown")!(
          { reason: "quit" },
          {
            sessionManager: {
              getSessionId: () => "sdk",
              getSessionFile: () => live,
            },
            ui: { notify: (s: string) => notices.push(s) },
          },
        );
        assert.ok(readPending().sdk);
        assert.deepEqual(
          [
            readFileSync(live),
            readFileSync(archive),
            readFileSync(meta),
            readFileSync(statePath()),
          ],
          before,
        );
      }
      assert.equal(notices.filter((n) => /conflict/i.test(n)).length, 2);
    } finally {
      clearLiteCache();
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("nested physical alias sidecars are revoked before current-session hard-link rename", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { SessionCatalog } = await import("../../src/fork/session-catalog.ts"),
    { renameSession } = await import("../../src/commands.ts"),
    { cwdDirName } = await import("../../src/paths.ts");
  for (const denied of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), "nested-shared-sidecar-")),
      old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const live = join(dir, "sessions", cwdDirName("/project"), "x.jsonl"),
        target = join(dir, "sessions-archive", "B", "nested", "x.jsonl"),
        alias = join(dir, "sessions-archive", "A", "y.jsonl");
      seed(live, "id", "Old");
      mkdirSync(dirname(target), { recursive: true });
      mkdirSync(dirname(alias), { recursive: true });
      fs.linkSync(live, target);
      fs.symlinkSync(target, alias);
      const fixed = new Date("2024-01-01T00:00:00Z");
      utimesSync(live, fixed, fixed);
      const catalog = new SessionCatalog();
      let archived = await catalog.load("all", "/project", {
        sources: ["archive"],
      });
      assert.equal(archived[0]?.info.name, "Old");
      const meta = sidecarPath(alias),
        beforeMeta = readFileSync(meta),
        before = readFileSync(live),
        prior = statSync(live),
        record = (
          await catalog.load("current", "/project", { sources: ["live"] })
        )[0]!,
        unlink = fs.unlinkSync;
      let calls = 0;
      if (denied) {
        fs.unlinkSync = ((p: any) => {
          if (String(p).endsWith("/x.meta.json")) throw Error("denied");
          return unlink(p);
        }) as typeof fs.unlinkSync;
        syncBuiltinESMExports();
      }
      try {
        const ok = renameSession(
          {
            setSessionName() {
              calls++;
              writeFileSync(
                live,
                readFileSync(live, "utf8").replace(
                  '"name":"Old"',
                  '"name":"New"',
                ),
              );
              utimesSync(live, fixed, fixed);
            },
          } as never,
          {
            sessionManager: { getSessionFile: () => live },
            ui: { notify() {} },
          } as never,
          record,
          "New",
        );
        assert.equal(ok, !denied);
      } finally {
        fs.unlinkSync = unlink;
        syncBuiltinESMExports();
      }
      assert.equal(calls, denied ? 0 : 1);
      if (denied) {
        assert.deepEqual(readFileSync(live), before);
        assert.deepEqual(readFileSync(meta), beforeMeta);
      } else {
        assert.equal(statSync(live).size, prior.size);
        assert.equal(statSync(live).mtimeMs, prior.mtimeMs);
        clearLiteCache();
        archived = await new SessionCatalog().load("all", "/project", {
          sources: ["archive"],
        });
        assert.equal(archived[0]?.info.name, "New");
        assert.equal(readSidecar(alias)?.name, "New");
      }
    } finally {
      clearLiteCache();
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("deferred shutdown reports nonthrowing unsafe-destination refusal once and retains pending", async () => {
  const fs = (await import("node:fs")).default,
    { spawnSync } = await import("node:child_process"),
    { default: plugin } = await import("../../src/index.ts"),
    { setPending, statePath } = await import("../../src/state.ts");
  for (const kind of ["symlink", "fifo"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "shutdown-destination-refusal-")),
      old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const live = join(dir, "sessions", "A", "x.jsonl"),
        target = join(dir, "sessions-archive", "A", "x.jsonl"),
        outside = join(dir, "outside");
      seed(live, "id", "Name");
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(outside, "untouched");
      if (kind === "symlink") fs.symlinkSync(outside, target);
      else assert.equal(spawnSync("mkfifo", [target]).status, 0);
      setPending("sdk", {
        path: live,
        cwd: "/project",
        requestedAt: "2025-01-01",
      });
      const before = readFileSync(live),
        pending = readFileSync(statePath()),
        handlers = new Map<string, Function>(),
        notices: string[] = [];
      plugin({
        registerCommand() {},
        registerTool() {},
        on: (n: string, f: Function) => handlers.set(n, f),
        getSessionName: () => undefined,
      } as never);
      handlers.get("session_shutdown")!(
        { reason: "quit" },
        {
          sessionManager: {
            getSessionId: () => "sdk",
            getSessionFile: () => live,
          },
          ui: { notify: (s: string) => notices.push(s) },
        },
      );
      assert.equal(notices.length, 1, JSON.stringify(notices));
      assert.match(notices[0]!, /invalid session destination/i);
      assert.deepEqual(readFileSync(live), before);
      assert.deepEqual(readFileSync(statePath()), pending);
      assert.equal(readFileSync(outside, "utf8"), "untouched");
    } finally {
      clearLiteCache();
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
