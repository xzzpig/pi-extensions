import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { cwdDirName, sessionsRoot, archiveRoot } from "../../src/paths.ts";
import { LocalArchiveBackend } from "../../src/fork/storage/filesystem-backend.ts";
import { readSidecar, sidecarPath } from "../../src/fork/archive-sidecar.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-local-store-"));
  const previous = process.env;
  process.env = { ...previous, PI_CODING_AGENT_DIR: root };
  delete process.env.PI_SESSIONS_ARCHIVE_DIR;
  t.after(() => {
    process.env = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const backend = new LocalArchiveBackend({
    kind: "local",
    root: archiveRoot(),
  });
  const slug = cwdDirName("/project");
  const live = join(sessionsRoot(), slug, "a_abc.jsonl");
  const archived = join(archiveRoot(), slug, "a_abc.jsonl");
  mkdirSync(join(sessionsRoot(), slug), { recursive: true });
  const body = `{"type":"session","version":3,"id":"abc","cwd":"/project","timestamp":"2025-01-01T00:00:00.000Z","parentSession":null}\n`;
  writeFileSync(live, body);
  return { backend, live, archived, body };
}

test("local file backend uses native session moves and compatible sidecars", async (t) => {
  const { backend, live, archived, body } = fixture(t);
  const inode = statSync(live).ino;
  const archive = await backend.prepare({ action: "archive", sources: [live] });
  const [result] = await archive.execute();
  assert.equal(result?.status, "completed");
  assert.equal(statSync(archived).ino, inode);
  assert.ok(!existsSync(live));
  assert.equal(readSidecar(archived)?.id, "abc");
  const rows = [];
  for await (const entry of backend.listSessions({ cwd: "/project" }))
    rows.push(entry);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.metadata?.parentSession, null);
  const ref = result!.published!;
  assert.deepEqual(rows[0]?.ref, ref);
  assert.equal((await buffer(backend.readSession(ref))).toString(), body);
  const restore = await backend.prepare({ action: "restore", records: [ref] });
  assert.equal((await restore.execute())[0]?.installed, live);
  assert.equal(readFileSync(live, "utf8"), body);
  assert.equal(statSync(live).ino, inode);
  assert.ok(!existsSync(archived));
});

test("local backend rejects stale records and protected members", async (t) => {
  const { backend, live, archived, body } = fixture(t);
  await assert.rejects(
    backend.prepare({ action: "archive", sources: [live], protect: [live] }),
    /protected/,
  );
  const [result] = await (
    await backend.prepare({ action: "archive", sources: [live] })
  ).execute();
  const restore = await backend.prepare({
    action: "restore",
    records: [result!.published!],
  });
  const summary = sidecarPath(archived);
  const before = readFileSync(summary);
  writeFileSync(archived, body + "\n");
  await assert.rejects(restore.execute(), /identity changed/);
  assert.deepEqual(readFileSync(summary), before);
  rmSync(summary);
  await assert.rejects(
    backend.prepare({ action: "delete", records: [result!.published!] }),
    /identity changed/,
  );
  assert.ok(!existsSync(summary));
  for await (const row of backend.listSessions())
    assert.equal(row.integrity, "valid");
  assert.ok(existsSync(summary));
  assert.ok(!existsSync(live));
});

import { renameSync } from "node:fs";
test("M13: prepared native group refuses a replaced child before moving its parent", async (t) => {
  const { backend, live, archived, body } = fixture(t);
  const child = live.replace("a_abc", "b_def");
  const data =
    JSON.stringify({ ...JSON.parse(body), id: "def", parentSession: live }) +
    "\n";
  writeFileSync(child, data);
  const plan = await backend.prepare({
    action: "archive",
    sources: [live, child],
  });
  writeFileSync(child + ".replacement", data);
  renameSync(child + ".replacement", child);
  await assert.rejects(plan.execute(), /identity changed/);
  assert.ok(existsSync(live) && existsSync(child) && !existsSync(archived));
});

test("invalid session listed by the local backend cannot be deleted", async (t) => {
  const { backend, archived } = fixture(t);
  mkdirSync(join(archived, ".."), { recursive: true });
  writeFileSync(archived, "broken\n");
  const rows = [];
  for await (const row of backend.listSessions()) rows.push(row);
  assert.equal(rows[0]?.integrity, "invalid");
  await assert.rejects(
    backend.prepare({ action: "delete", records: [rows[0]!.ref] }),
    /Invalid session metadata/,
  );
  assert.equal(readFileSync(archived, "utf8"), "broken\n");
  assert.ok(!existsSync(sidecarPath(archived)));
});

for (const drift of ["library", "child"])
  test(`M13: native beforeWrite plan refuses ${drift} drift with zero moves`, async (t) => {
    const { backend, live, archived, body } = fixture(t);
    const plan = await backend.prepare(
      { action: "archive", sources: [live] },
      { beforeWrite: () => {} },
    );
    const child = live.replace("a_abc", "b_def");
    const alternate = archiveRoot() + "-alternate";
    if (drift === "library") process.env.PI_SESSIONS_ARCHIVE_DIR = alternate;
    else
      writeFileSync(
        child,
        JSON.stringify({
          ...JSON.parse(body),
          id: "def",
          parentSession: live,
        }) + "\n",
      );
    await assert.rejects(plan.execute(), /library changed|group changed/);
    assert.equal(readFileSync(live, "utf8"), body);
    assert.ok(!existsSync(archived) && !existsSync(alternate));
    if (drift === "child") assert.ok(existsSync(child));
  });

for (const phase of ["before", "during"])
  test(`M18: local library drift ${phase} listing cannot relabel a foreign file`, async (t) => {
    const { backend, archived, body } = fixture(t);
    const { SessionCatalog } = await import(
      "../../src/fork/session-catalog.ts"
    );
    const catalog = new SessionCatalog({ backend });
    const other = archiveRoot() + "-other";
    const foreign = archived.replace(archiveRoot(), other);
    mkdirSync(join(foreign, ".."), { recursive: true });
    writeFileSync(foreign, body);
    if (phase === "before") process.env.PI_SESSIONS_ARCHIVE_DIR = other;
    let published = 0;
    await assert.rejects(
      catalog.load("current", "/project", {
        onProgress(rows) {
          published += rows.filter((r) => r.archived).length;
          process.env.PI_SESSIONS_ARCHIVE_DIR = other;
        },
      }),
      /library changed/,
    );
    assert.equal(published, 0);
    assert.ok(!existsSync(sidecarPath(foreign)));
  });

import { symlinkSync, utimesSync, unlinkSync } from "node:fs";
import { SessionCatalog } from "../../src/fork/session-catalog.ts";
import { FullTextStore } from "../../src/fork/full-text.ts";
import { deleteSession, toggleArchive } from "../../src/commands.ts";
const ctx = {
  sessionManager: { getSessionFile: () => undefined },
  ui: { notify: () => {} },
} as unknown as import("@earendil-works/pi-coding-agent").ExtensionCommandContext;

test("M12: equal-size same-inode rewrite with restored mtime cannot authorize Full or deletion", async (t) => {
  const { backend, archived, live, body } = fixture(t);
  rmSync(live);
  mkdirSync(join(archived, ".."), { recursive: true });
  writeFileSync(archived, body);
  utimesSync(archived, 1700000000, 1700000000);
  const [row] = await new SessionCatalog().load("current", "/project", {
    sources: ["archive"],
  });
  const full = new FullTextStore();
  await full.scan(row!);
  assert.ok(full.has(row!));
  const plan = await backend.prepare({
    action: "delete",
    records: [row!.archiveRef!],
  });
  const before = statSync(archived);
  const summary = readFileSync(sidecarPath(archived));
  await new Promise((r) => setTimeout(r, 10));
  const replacement = body.replace("abc", "xyz");
  writeFileSync(archived, replacement);
  utimesSync(archived, 1700000000, 1700000000);
  const after = statSync(archived);
  assert.equal(before.ino, after.ino);
  assert.equal(before.size, after.size);
  assert.equal(before.mtimeMs, after.mtimeMs);
  assert.ok(!full.has(row!));
  await assert.rejects(plan.execute(), /identity changed/);
  await deleteSession(ctx, row!);
  assert.equal(readFileSync(archived, "utf8"), replacement);
  assert.deepEqual(readFileSync(sidecarPath(archived)), summary);
});
for (const action of ["archive", "delete"])
  test(`M08: retargeting a local archive symlink cannot redirect live ${action}`, async (t) => {
    const { live, body } = fixture(t);
    const link = archiveRoot(),
      a = link + "-a",
      b = link + "-b";
    mkdirSync(a);
    mkdirSync(b);
    symlinkSync(a, link);
    const twin = join(b, cwdDirName("/project"), "a_abc.jsonl");
    if (action === "delete") {
      mkdirSync(join(twin, ".."), { recursive: true });
      writeFileSync(twin, body);
    }
    const catalog = new SessionCatalog();
    const load = () =>
      catalog.load("current", "/project", { sources: ["live"] });
    const [row] = await load();
    unlinkSync(link);
    symlinkSync(b, link);
    if (action === "delete") await deleteSession(ctx, row!);
    else await toggleArchive({} as never, ctx, row!);
    assert.equal(readFileSync(live, "utf8"), body);
    if (action === "delete") assert.equal(readFileSync(twin, "utf8"), body);
    else assert.ok(!existsSync(twin));
    assert.notEqual(
      (await load())[0]!.archiveTarget!.descriptor.id,
      row!.archiveTarget!.descriptor.id,
    );
  });

test("direct browse accepts stable root and contained file aliases but refuses escape and alias mutation", async (t) => {
  const { archived, live, body } = fixture(t);
  const root = archiveRoot(),
    physical = root + "-target";
  mkdirSync(physical);
  symlinkSync(physical, root);
  const target = join(physical, "B", "x.jsonl");
  mkdirSync(join(target, ".."));
  writeFileSync(target, body);
  mkdirSync(join(archived, ".."));
  symlinkSync(target, archived);
  symlinkSync(live, archived.replace("a_abc", "b_escape"));
  const backend = new LocalArchiveBackend({ kind: "local", root });
  const rows = [];
  for await (const row of backend.listSessions({
    cwd: "/project",
    readOnly: true,
  }))
    rows.push(row);
  assert.equal(rows.length, 1);
  const ref = rows[0]!.ref;
  assert.equal((await backend.getSession(ref)).metadata?.id, "abc");
  assert.equal(
    (await backend.findParentCandidates([archived]))[0]?.ref.key,
    ref.key,
  );
  assert.equal((await buffer(backend.readSession(ref))).toString(), body);
  assert.ok(!existsSync(sidecarPath(archived)));
  await assert.rejects(backend.prepare({ action: "delete", records: [ref] }));
  assert.equal(readFileSync(target, "utf8"), body);
  unlinkSync(archived);
  symlinkSync(live, archived);
  await assert.rejects(backend.getSession(ref));
  await assert.rejects(buffer(backend.readSession(ref)));
});

test("direct native delete under a stable root symlink matches physical deletion results", async (t) => {
  const { live, archived, body } = fixture(t);
  rmSync(live);
  const root = archiveRoot(),
    physical = root + "-physical";
  mkdirSync(physical);
  symlinkSync(physical, root);
  mkdirSync(join(archived, ".."));
  writeFileSync(archived, body);
  const backend = new LocalArchiveBackend({ kind: "local", root });
  const rows = [];
  for await (const entry of backend.listSessions()) rows.push(entry);
  const ref = rows[0]!.ref;
  const plan = await backend.prepare({ action: "delete", records: [ref] });
  const [result] = await plan.execute();
  assert.equal(result?.status, "completed");
  assert.deepEqual(result?.source, ref);
  assert.ok(!existsSync(archived));
});

async function archivePair(t: TestContext) {
  const f = fixture(t);
  const child = f.live.replace("a_abc", "b_def");
  writeFileSync(
    child,
    JSON.stringify({
      ...JSON.parse(f.body),
      id: "def",
      parentSession: f.live,
    }) + "\n",
  );
  const results = await (
    await f.backend.prepare({ action: "archive", sources: [f.live, child] })
  ).execute();
  return { ...f, records: results.map((r) => r.published!) };
}
for (const action of ["restore", "delete"] as const)
  test(`M12: ${action} rechecks root revision after awaiting child`, async (t) => {
    const { backend, records, archived, body, live } = await archivePair(t);
    const plan = await backend.prepare({ action, records });
    const get = backend.getSession.bind(backend);
    backend.getSession = async (ref, ctx) => {
      const entry = await get(ref, ctx);
      if (ref === records[1]) writeFileSync(archived, body + "\n");
      return entry;
    };
    await assert.rejects(plan.execute(), /identity changed/i);
    assert.equal(readFileSync(archived, "utf8"), body + "\n");
    assert.ok(!existsSync(live));
  });

test("native deletion attributes a failed companion only to its owner", async (t) => {
  const { backend, records, archived } = await archivePair(t);
  const companion = archived.slice(0, -6);
  mkdirSync(companion);
  writeFileSync(join(companion, "note.txt"), "kept");
  const { setDeleteOpsOverride } = await import("../../src/fork/delete-ops.ts");
  t.after(
    setDeleteOpsOverride({
      trash: () => false,
      remove(path) {
        if (path === companion) throw new Error("denied");
        rmSync(path, { recursive: true });
      },
    }),
  );
  const plan = await backend.prepare({ action: "delete", records });
  const results = await plan.execute({
    progress: (done) => assert.equal(done, 1),
  });
  assert.deepEqual(
    results.map((r) => r.status),
    ["partial", "completed"],
  );
  assert.deepEqual(results[0]?.residuals, [companion]);
  assert.ok(!existsSync(archived) && existsSync(companion));
});
