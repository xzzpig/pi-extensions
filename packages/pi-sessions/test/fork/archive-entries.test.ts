import assert from "node:assert/strict";
import { test } from "node:test";
import { FullTextStore } from "../../src/fork/full-text.ts";
import {
  SessionCatalog,
  projectArchive,
} from "../../src/fork/session-catalog.ts";
import { withLiveHandoff } from "../../src/fork/storage/handoff.ts";
import { MemoryStore } from "./memory-backend.ts";
import type { SessionMetadata } from "../../src/fork/storage/payload.ts";

function record(text: string, extra: Partial<SessionMetadata> = {}) {
  const timestamp = new Date("2025-01-01");
  const metadata: SessionMetadata = {
    id: "same",
    origin: "origin",
    cwd: "/work",
    created: timestamp,
    modified: timestamp,
    archivedAt: timestamp,
    messageCount: 1,
    firstMessage: "preview",
    ...extra,
  };
  const body = Buffer.from(
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id: metadata.id,
        cwd: metadata.cwd,
        timestamp,
      }),
      JSON.stringify({
        type: "message",
        id: "first",
        parentId: null,
        timestamp,
        message: { role: "user", content: text },
      }),
    ].join("\n") + "\n",
  );
  return { metadata, body, attachments: new Map<string, Uint8Array>() };
}

test("M01–M03: size-free browse, refresh, Full on demand and invalid rows", async () => {
  const store = new MemoryStore();
  const first = store.seed(record("hidden body"));
  const backend = withLiveHandoff(store);
  const catalog = new SessionCatalog({ backend });
  const load = () => catalog.load("current", "/work", { sources: ["archive"] });
  const [row] = await load();
  assert.equal(row?.titleText, "preview");
  assert.equal(store.opens, 0);
  assert.equal((await store.payload(first.ref)).content.size, undefined);
  const texts = new FullTextStore();
  assert.equal(await texts.scan(row!), "hidden body");
  assert.equal(store.opens, 1);
  assert.ok(texts.markVerified(row!, texts.verificationRound));
  assert.equal(
    texts.projectVerified([row!], true)[0]?.info.allMessagesText,
    "hidden body",
  );
  const second = store.seed(record("changed"), first.ref.key);
  catalog.forgetAll();
  const [fresh] = await load();
  assert.deepEqual(fresh?.archiveRef, second.ref);
  assert.equal(texts.has(fresh!), false);
  assert.equal(await texts.scan(fresh!), "changed");
  backend.listSessions = async function* () {
    yield { ref: second.ref, integrity: "invalid", error: "broken" };
  };
  const [invalid] = await load();
  assert.equal(invalid?.actionable, false);
  assert.equal(await texts.scan(invalid!), undefined);
  assert.equal(store.opens, 2);
});

test("M11/M18: visible dedup never merges copies, libraries or stale scan results", async () => {
  const store = new MemoryStore("library A");
  const backend = withLiveHandoff(store);
  const a = store.seed(record("first"), "a");
  const b = store.seed(record("second"), "b");
  const catalog = new SessionCatalog({ backend });
  const rows = await catalog.load("all", "/work", { sources: ["archive"] });
  assert.equal(rows.length, 1);
  assert.equal((await backend.findParentCandidates(["origin"])).length, 2);
  const texts = new FullTextStore();
  const first = projectArchive(a, backend),
    second = projectArchive(b, backend);
  assert.equal(await texts.scan(first), "first");
  assert.equal(texts.has(second), false);
  assert.equal(await texts.scan(second), "second");
  assert.equal(texts.project([first], true)[0]?.info.allMessagesText, "first");
  const other = new MemoryStore("library B");
  const switched = projectArchive(
    other.seed(record("other"), "a"),
    withLiveHandoff(other),
  );
  assert.equal(texts.has(switched), false);
  const pending = texts.scan(switched);
  texts.prune([second]);
  assert.equal(await pending, undefined);
  assert.equal(texts.has(switched), false);
  assert.equal(await texts.scan(switched), "other");
});

import { resolveArchiveParent } from "../../src/fork/archive-relations.ts";
import { planArchivedSelection } from "../../src/fork/subtree-plan.ts";

test("M04: original parent path, missing vs null, cross-cwd candidates and ambiguous copies", async () => {
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  const origin = "--parent--/a_abc.jsonl";
  const parentSession = `/another/agent/sessions/${origin}`;
  const a = store.seed(record("A", { origin, cwd: "/parent" }));
  const b = store.seed(
    record("B", { origin: "--work--/b_def.jsonl", parentSession }),
  );
  const c = store.seed(
    record("C", { origin: "--work--/c_ghi.jsonl", parentSession: null }),
  );
  assert.equal(Object.hasOwn(a.metadata!, "parentSession"), false);
  assert.equal(b.metadata?.parentSession, parentSession);
  assert.equal(c.metadata?.parentSession, null);
  assert.equal(
    (await resolveArchiveParent(backend, parentSession)).status,
    "matched",
  );
  store.seed(record("copy", { origin, cwd: "/parent" }));
  assert.equal((await backend.findParentCandidates([parentSession])).length, 2);
  assert.equal(
    (await resolveArchiveParent(backend, parentSession)).status,
    "matched",
  );
  store.seed(record("conflict", { id: "different", origin, cwd: "/parent" }));
  assert.equal(
    (await resolveArchiveParent(backend, parentSession)).status,
    "ambiguous",
  );
  assert.equal(store.opens, 0);
});

test("M12: stale selected revision and protected child refuse the entire group", async () => {
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  const origin = "--parent--/a_abc.jsonl";
  const a = store.seed(record("A", { origin }));
  const b = store.seed(
    record("B", {
      origin: "--work--/b_child.jsonl",
      parentSession: `/another/agent/sessions/${origin}`,
    }),
  );
  const { sessionsRoot } = await import("../../src/paths.ts");
  await assert.rejects(
    planArchivedSelection(backend, a.ref, "delete", [
      `${sessionsRoot()}/${b.metadata!.origin}`,
    ]),
    /Protected/,
  );
  const { plan, members } = await planArchivedSelection(
    backend,
    a.ref,
    "delete",
  );
  assert.equal(members.length, 2);
  const next = store.seed(record("replacement", { origin }), a.ref.key);
  await assert.rejects(plan.execute(), /identity changed/);
  await backend.getSession(next.ref);
  await backend.getSession(b.ref);
});

import { existsSync } from "node:fs";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { fixture } from "./batch-fixture.ts";
import { toggleArchive } from "../../src/commands.ts";
import { resume } from "../../src/fork/resume.ts";
import {
  executeSelection,
  renameArchived,
} from "../../src/fork/archive-entry.ts";

test("M05/M07: active command archives to the selected library; Enter checks SDK identity and cwd", async (t) => {
  const { add, dir } = fixture(t);
  const file = add("abc", undefined, undefined, dir);
  const backend = withLiveHandoff(new MemoryStore());
  const catalog = new SessionCatalog({ backend });
  const [row] = await catalog.load("current", dir, { sources: ["live"] });
  const switched: string[] = [];
  const notices: string[] = [];
  const ctx = {
    cwd: dir,
    sessionManager: { getSessionFile: () => undefined },
    ui: { notify: (s: string) => notices.push(s) },
    switchSession: async (path: string) => {
      switched.push(path);
      return { cancelled: false };
    },
  } as unknown as ExtensionCommandContext;
  process.env.PI_SESSIONS_ARCHIVE_DIR = "unrelated-invalid-config";
  const mark = () =>
    setPending("abc", {
      path: file,
      cwd: dir,
      requestedAt: new Date().toISOString(),
    });
  mark();
  const moved = await toggleArchive({} as ExtensionAPI, ctx, row!);
  assert.equal(moved.moved.length, 1, notices.join(" "));
  assert.equal(existsSync(file), false);
  const [archived] = await catalog.load("current", dir, {
    sources: ["archive"],
  });
  assert.equal(readPending().abc, undefined);
  mark();
  await resume(ctx, archived!);
  assert.equal(readPending().abc, undefined);
  assert.deepEqual(switched, [file], notices.join(" "));
  assert.ok(existsSync(file));
  const other = add("other", undefined, undefined, dir + "/missing");
  const [published] = await (
    await backend.prepare({ action: "archive", sources: [other] })
  ).execute();
  const record = projectArchive(
    await backend.getSession(published!.published!),
    backend,
  );
  await resume(ctx, record);
  assert.ok(existsSync(other));
  assert.match(notices.at(-1)!, /working directory/);
  assert.deepEqual(switched, [file]);
});

test("M08–M10: selected-side delete and optional rename use the record revision", async () => {
  const store = new MemoryStore("renamable", true);
  const backend = withLiveHandoff(store);
  const a = store.seed(record("first"));
  const b = store.seed(record("other"));
  const renamed = await renameArchived(projectArchive(a, backend), "new name");
  assert.equal(renamed.metadata?.name, "new name");
  await assert.rejects(backend.getSession(a.ref));
  const results = await executeSelection(
    backend,
    projectArchive(renamed, backend),
    "delete",
  );
  assert.equal(results[0]?.status, "completed");
  await assert.rejects(backend.getSession(renamed.ref));
  await backend.getSession(b.ref);
  const fixed = new MemoryStore();
  await assert.rejects(
    renameArchived(
      projectArchive(fixed.seed(record("fixed")), withLiveHandoff(fixed)),
      "new name",
    ),
    /not support/,
  );
});

import { descendantRecords } from "../../src/sessions.ts";
import { deleteSession } from "../../src/commands.ts";
import { planLiveFile } from "../../src/fork/storage/file-interaction.ts";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
test("M04: catalog relations match delete membership without a mounted archive", async (t) => {
  fixture(t);
  process.env.PI_SESSIONS_ARCHIVE_DIR = "rclone://nas/test";
  const store = new MemoryStore();
  const origin = "--work--/a_abc.jsonl";
  const parentSession = `/another/agent/sessions/${origin}`;
  const a = store.seed(
    record("parent", { origin, id: "abc", firstEntryId: "first" }),
  );
  store.seed(
    record("child", {
      origin: "--work--/b_def.jsonl",
      parentSession,
      id: "def",
      firstEntryId: "first",
    }),
  );
  const backend = withLiveHandoff(store);
  const catalog = new SessionCatalog({ backend });
  const load = () => catalog.load("all", "/work", { sources: ["archive"] });
  const rows = await load();
  const root = rows.find((r) => r.rawId === "abc")!;
  assert.equal(descendantRecords(rows, root)[0]?.relation, "fork");
  assert.equal(
    (await planArchivedSelection(backend, a.ref, "delete")).members.length,
    2,
  );
  store.seed(record("conflict", { origin, id: "other" }));
  const ambiguous = await load();
  assert.equal(
    ambiguous.find((r) => r.rawId === "def")?.resolvedParentPath,
    null,
  );
  assert.equal(store.opens, 0);
});
test("M08: selected-side live confirmation and command preserve an unrelated mounted twin", async (t) => {
  const { add, req } = fixture(t);
  const file = add("abc");
  const twin = file.replace("/sessions/", "/sessions-archive/");
  mkdirSync(dirname(twin), { recursive: true });
  copyFileSync(file, twin);
  const [row] = await new SessionCatalog({
    backend: withLiveHandoff(new MemoryStore()),
  }).load("current", req.cwd, { sources: ["live"] });
  const current = add("running");
  process.env.PI_SESSIONS_ARCHIVE_DIR = "invalid-relative";
  const plan = await planLiveFile(row!, "delete", current);
  assert.ok(plan?.kind === "ok" && plan.sessions === 1);
  const ctx = {
    sessionManager: { getSessionFile: () => current },
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext;
  await deleteSession(ctx, row!);
  assert.ok(!existsSync(file) && existsSync(twin));
});
test("M14: archive command reports completed, failed and unattempted members", async (t) => {
  const { add, req } = fixture(t);
  const parent = add("abc");
  const child = add("def", parent);
  const tail = add("ghi", child);
  for (const [id, path] of Object.entries({
    abc: parent,
    def: child,
    ghi: tail,
  }))
    setPending(id, {
      path,
      cwd: req.cwd,
      requestedAt: new Date().toISOString(),
    });
  const store = new MemoryStore();
  const publish = store.publish.bind(store);
  let calls = 0;
  store.publish = async (payload) => {
    if (++calls === 2) throw new Error("interrupted");
    return publish(payload);
  };
  const rows = await new SessionCatalog({
    backend: withLiveHandoff(store),
  }).load("current", req.cwd, { sources: ["live"] });
  const notices: string[] = [];
  const ctx = {
    sessionManager: { getSessionFile: () => undefined },
    ui: { notify: (s: string) => notices.push(s) },
  } as unknown as ExtensionCommandContext;
  const result = await toggleArchive(
    {} as ExtensionAPI,
    ctx,
    rows.find((r) => r.info.path === parent)!,
  );
  assert.equal(result.moved.length, 1, notices.join(" "));
  assert.match(
    notices.join(" "),
    /completed: .*abc.*failed: publish: .*def.*interrupted.*unattempted: .*ghi/,
  );
  assert.ok(!existsSync(parent) && existsSync(child) && existsSync(tail));
  assert.deepEqual(Object.keys(readPending()).sort(), ["def", "ghi"]);
});

import { renameSession } from "../../src/commands.ts";
test("M08/M09: command rename and delete dispatch through the selected archive backend", async (t) => {
  fixture(t);
  const store = new MemoryStore("commands", true);
  const backend = withLiveHandoff(store);
  const item = store.seed(record("first"));
  const catalog = new SessionCatalog({ backend });
  const load = async () =>
    (await catalog.load("all", "/work", { sources: ["archive"] }))[0]!;
  const notices: string[] = [];
  const ctx = {
    sessionManager: { getSessionFile: () => undefined },
    ui: { notify: (s: string) => notices.push(s) },
  } as unknown as ExtensionCommandContext;
  assert.equal(
    await renameSession({} as ExtensionAPI, ctx, await load(), "new title"),
    true,
    notices.join(" "),
  );
  await assert.rejects(backend.getSession(item.ref));
  const renamed = await load();
  assert.equal(renamed.info.name, "new title");
  const result = await deleteSession(ctx, renamed);
  assert.equal(result.deleted.length, 1);
  assert.equal(await load(), undefined);
});

test("M04: mixed catalog resolves a live parent and detects conflicting archive evidence", async (t) => {
  const { add, req } = fixture(t);
  const parent = add("abc");
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  store.seed(
    record("child", {
      origin: "--work--/b_def.jsonl",
      id: "def",
      parentSession: parent,
    }),
  );
  const load = () => new SessionCatalog({ backend }).load("all", req.cwd);
  const rows = await load();
  assert.equal(rows.find((r) => r.rawId === "def")?.resolvedParentPath, parent);
  assert.equal(
    descendantRecords(rows, rows.find((r) => r.rawId === "abc")!).length,
    1,
  );
  store.seed(
    record("different", {
      id: "different",
      origin: parent.split("/").slice(-2).join("/"),
    }),
  );
  assert.equal(
    (await load()).find((r) => r.rawId === "def")?.resolvedParentPath,
    null,
  );
});
for (const action of ["delete", "restore"] as const)
  test(`M12: ${action} rejects a newly invalid descendant before writes`, async (t) => {
    fixture(t);
    const store = new MemoryStore();
    const backend = withLiveHandoff(store);
    const root = store.seed(
      record("parent", { id: "abc", origin: "--work--/a_abc.jsonl" }),
    );
    const child = store.seed(
      record("child", {
        id: "def",
        origin: "--work--/b_def.jsonl",
        parentSession: "/agent/sessions/--work--/a_abc.jsonl",
      }),
    );
    const selected = projectArchive(root, backend);
    assert.equal(
      (await planArchivedSelection(backend, root.ref, action)).members.length,
      2,
    );
    backend.listSessions = async function* () {
      yield root;
      yield { ...child, integrity: "invalid", error: "missing companion" };
    };
    await assert.rejects(
      executeSelection(backend, selected, action),
      /missing companion/,
    );
    await backend.getSession(root.ref);
    await backend.getSession(child.ref);
  });
import { availableFileRecord } from "../../src/fork/storage/file-interaction.ts";
import { appendFileSync, renameSync } from "node:fs";
test("M12: picker action guard refuses a revised mounted record without throwing", async (t) => {
  const { add, req } = fixture(t);
  const file = add("abc");
  const archived = file.replace("/sessions/", "/sessions-archive/");
  mkdirSync(dirname(archived), { recursive: true });
  renameSync(file, archived);
  const [row] = await new SessionCatalog().load("all", req.cwd, {
    sources: ["archive"],
  });
  assert.ok(row?.archiveRef);
  assert.ok(availableFileRecord(row));
  appendFileSync(archived, "\n");
  assert.equal(availableFileRecord(row), false);
});

import { readPending, setPending } from "../../src/state.ts";
import { batchCommand } from "../../src/fork/batch-archive/command.ts";
import { linkSync, writeFileSync } from "node:fs";
test("M11: a hidden replica at another origin cannot donate children to the visible row", async (t) => {
  fixture(t);
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  const a = store.seed(record("A", { origin: "--work--/a_abc.jsonl" }), "a");
  store.seed(record("B", { origin: "--work--/b_def.jsonl" }), "b");
  store.seed(
    record("C", {
      id: "child",
      origin: "--work--/c_ghi.jsonl",
      parentSession: "/agent/sessions/--work--/b_def.jsonl",
    }),
    "c",
  );
  const rows = await new SessionCatalog({ backend }).load("all", "/work", {
    sources: ["archive"],
  });
  const parent = rows.find((r) => r.rawId === "same")!;
  assert.equal(parent.archiveRef?.key, a.ref.key);
  assert.deepEqual(descendantRecords(rows, parent), []);
  assert.equal(
    (await planArchivedSelection(backend, a.ref, "delete")).members.length,
    1,
  );
});
test("M04: unrelated mounted archive cannot make the selected parent ambiguous", async (t) => {
  const { dir } = fixture(t);
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  const origin = "--work--/a_abc.jsonl";
  const path = `${dir}/sessions-archive/${origin}`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, record("conflict", { id: "conflict" }).body);
  const root = store.seed(record("A", { origin, id: "parent" }));
  const parentSession = `/other/agent/sessions/${origin}`;
  store.seed(
    record("B", { id: "child", origin: "--work--/b_def.jsonl", parentSession }),
  );
  const lookup = backend.findParentCandidates;
  let seen = false;
  backend.findParentCandidates = async (hints) => {
    seen = hints.includes(parentSession);
    return lookup(hints);
  };
  assert.equal(
    (await planArchivedSelection(backend, root.ref, "delete")).members.length,
    2,
  );
  assert.ok(seen);
});
test("M16: picker batch uses its selected library and clears completed pending markers", async (t) => {
  const { add, req } = fixture(t);
  const file = add("abc");
  const current = add("running");
  const backend = withLiveHandoff(new MemoryStore("selected"));
  const notices: string[] = [];
  let prompt = "";
  setPending("abc", {
    path: file,
    cwd: req.cwd,
    requestedAt: new Date().toISOString(),
  });
  process.env.PI_SESSIONS_ARCHIVE_DIR = "bad-relative";
  const ctx = {
    cwd: req.cwd,
    hasUI: true,
    sessionManager: { getSessionFile: () => current },
    ui: {
      notify: (s: string) => notices.push(s),
      confirm: async (_: string, s: string) => {
        prompt = s;
        return true;
      },
    },
  } as unknown as ExtensionCommandContext;
  await batchCommand(ctx, "2025-01-01", false, () => backend);
  assert.match(prompt, /selected/, notices.join(" "));
  assert.equal(existsSync(file), false, notices.join(" "));
  assert.equal((await backend.findParentCandidates([file])).length, 1);
  assert.equal(readPending().abc, undefined);
});
test("M09: archived hard link of the running session is renamed by the host", async (t) => {
  const { add, req } = fixture(t);
  const file = add("abc");
  const archive = file.replace("/sessions/", "/sessions-archive/");
  mkdirSync(dirname(archive), { recursive: true });
  linkSync(file, archive);
  const [row] = await new SessionCatalog().load("all", req.cwd, {
    sources: ["archive"],
  });
  assert.ok(row?.archiveRef);
  row.info.path = "archive:display-only";
  assert.ok(row.archiveBackend!.canActSync!(row.archiveRef));
  assert.deepEqual(
    row.archiveBackend!.planSync!(row.archiveRef, "delete", file),
    { kind: "refused", reason: "current" },
  );
  let name = "";
  const notices: string[] = [];
  const ctx = {
    sessionManager: { getSessionFile: () => file },
    ui: { notify: (s: string) => notices.push(s) },
  } as unknown as ExtensionCommandContext;
  assert.equal(
    await renameSession(
      {
        setSessionName: (s: string) => {
          name = s;
        },
      } as ExtensionAPI,
      ctx,
      row,
      "new title",
    ),
    true,
    notices.join(" "),
  );
  assert.equal(name, "new title");
});

test("M03/M17: explicit library leaves live Full and deferral independent of an invalid file config", async (t) => {
  const { add, req } = fixture(t);
  const file = add("abc");
  const backend = withLiveHandoff(new MemoryStore());
  process.env.PI_SESSIONS_ARCHIVE_DIR = "bad-relative";
  const [row] = await new SessionCatalog({ backend }).load("all", req.cwd);
  assert.equal(row?.archiveTarget, backend);
  assert.equal(await new FullTextStore().scan(row!), "");
  const notices: string[] = [];
  const ctx = {
    cwd: req.cwd,
    sessionManager: { getSessionFile: () => file, getSessionId: () => "abc" },
    ui: { notify: (s: string) => notices.push(s) },
  } as unknown as ExtensionCommandContext;
  const result = await toggleArchive({} as ExtensionAPI, ctx, row!);
  assert.equal(result.deferred, true, notices.join(" "));
  assert.equal(readPending().abc?.path, file);
});

for (const action of ["delete", "restore"] as const)
  test(`M04: failed parent evidence blocks ${action} before handoff`, async (t) => {
    fixture(t);
    const store = new MemoryStore();
    const backend = withLiveHandoff(store);
    const root = store.seed(
      record("parent", { origin: "--work--/a_abc.jsonl", id: "abc" }),
    );
    const child = store.seed(
      record("child", {
        id: "def",
        origin: "--work--/b_def.jsonl",
        parentSession: "/sessions/--work--/a_abc.jsonl",
      }),
    );
    backend.findParentCandidates = async () => [
      root,
      {
        integrity: "invalid",
        error: "parent lookup failed",
        ref: { ...root.ref, key: "error" },
      },
    ];
    let writes = 0;
    store.remove = async () => {
      writes++;
    };
    await assert.rejects(
      executeSelection(backend, projectArchive(root, backend), action),
      /parent lookup failed/,
    );
    assert.equal(writes, 0);
    assert.equal(store.opens, 0);
    await backend.getSession(child.ref);
  });
test("M11: archived-only projections hide confirmed live twins and prioritize original slug before modified time", async (t) => {
  const { add } = fixture(t);
  const live = add("abc");
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  const origin = live.split("/").slice(-2).join("/");
  store.seed(record("twin", { origin, id: "abc" }));
  store.seed(record("different", { origin, id: "def" }));
  store.seed(
    record("earlier slug", {
      origin: "--a--/x_abc.jsonl",
      modified: new Date("2020-01-01"),
    }),
    "z",
  );
  store.seed(
    record("later slug", {
      origin: "--z--/y_abc.jsonl",
      modified: new Date("2024-01-01"),
    }),
    "a",
  );
  const rows = await new SessionCatalog({ backend }).load("all", "/work", {
    sources: ["archive"],
    archiveFilter: "archived",
    onProgress: (rows) => {
      assert.ok(!rows.some((r) => r.rawId === "abc"));
    },
  });
  assert.deepEqual(
    rows.map((row) => row.rawId),
    ["def", "same"],
  );
  assert.equal(rows[1]?.archiveRef?.key, "z");
  assert.equal(store.opens, 0);
});

test("M07: same-ID replacement during logical cleanup never becomes the Enter target", async (t) => {
  const { add, dir } = fixture(t);
  const file = add("abc", undefined, undefined, dir);
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  const [archived] = await (
    await backend.prepare({ action: "archive", sources: [file] })
  ).execute();
  const row = projectArchive(
    await backend.getSession(archived!.published!),
    backend,
  );
  const remove = store.remove.bind(store);
  store.remove = async (ref) => {
    copyFileSync(file, file + ".swap");
    renameSync(file + ".swap", file);
    await remove(ref);
  };
  const notices: string[] = [];
  let switches = 0;
  const ctx = {
    sessionManager: { getSessionFile: () => undefined },
    ui: { notify: (s: string) => notices.push(s) },
    switchSession: async () => {
      switches++;
      return { cancelled: false };
    },
  } as unknown as ExtensionCommandContext;
  await resume(ctx, row);
  assert.equal(switches, 0);
  assert.match(notices.join(" "), /target identity changed/);
});
test("M12: error with unchecked integrity disables the row and blocks the entire group", async (t) => {
  fixture(t);
  const store = new MemoryStore();
  const root = store.seed(
    record("parent", { id: "abc", origin: "--work--/a_abc.jsonl" }),
  );
  const child = store.seed(
    record("child", {
      id: "def",
      origin: "--work--/b_def.jsonl",
      parentSession: "/agent/sessions/--work--/a_abc.jsonl",
    }),
  );
  const failed = {
    ...child,
    integrity: "unchecked" as const,
    error: "verification failed",
  };
  store.listSessions = async function* () {
    yield root;
    yield failed;
  };
  store.getSession = async (ref) => (ref.key === child.ref.key ? failed : root);
  let removed = 0;
  store.remove = async () => {
    removed++;
  };
  const backend = withLiveHandoff(store);
  assert.equal(projectArchive(failed, backend).actionable, false);
  await assert.rejects(
    planArchivedSelection(backend, root.ref, "delete"),
    /verification failed/,
  );
  await assert.rejects(
    backend.prepare({ action: "delete", records: [root.ref, child.ref] }),
    /verification failed/,
  );
  assert.equal(removed, 0);
});
import { ambiguousArchiveParentKeys } from "../../src/fork/remote-parent-safety.ts";
test("M04: invalid live-side parent evidence without an error cannot authorize a tree", async (t) => {
  const { add } = fixture(t);
  const file = add("abc");
  const store = new MemoryStore();
  const item = store.seed(
    record("p", { origin: file.split("/").slice(-2).join("/") }),
  );
  const backend = withLiveHandoff(store);
  backend.findParentCandidates = async () => [
    { ...item, integrity: "invalid" },
  ];
  await assert.rejects(
    ambiguousArchiveParentKeys(backend, file),
    /summary|invalid/i,
  );
});
test("M03: mounted Full delegates body and cache verification to the selected backend", async (t) => {
  const { add, req } = fixture(t);
  const file = add("abc");
  const archive = file.replace("/sessions/", "/sessions-archive/");
  mkdirSync(dirname(archive), { recursive: true });
  renameSync(file, archive);
  const [row] = await new SessionCatalog().load("all", req.cwd, {
    sources: ["archive"],
  });
  const backend = row!.archiveBackend!;
  let opens = 0;
  const read = backend.readSession.bind(backend);
  backend.readSession = async function* (ref, options) {
    opens++;
    yield* read(ref, options);
  };
  const texts = new FullTextStore();
  assert.equal(await texts.scan(row!), "");
  assert.equal(opens, 1);
  assert.ok(texts.has(row!));
  appendFileSync(archive, "\n");
  assert.equal(texts.verifyCached(row!), false);
});

test("M04: hidden live replica still conflicts with an archive parent", async (t) => {
  const { add, req } = fixture(t);
  add("abc", undefined, undefined, "/a");
  const hidden = add("abc", undefined, undefined, "/z");
  const store = new MemoryStore();
  const root = store.seed(
    record("other", {
      id: "other",
      origin: hidden.split("/").slice(-2).join("/"),
    }),
  );
  store.seed(
    record("child", {
      id: "child",
      origin: "--work--/c_child.jsonl",
      parentSession: `/foreign/sessions/${hidden.split("/").slice(-2).join("/")}`,
    }),
  );
  const backend = withLiveHandoff(store);
  const rows = await new SessionCatalog({ backend }).load("all", req.cwd);
  assert.equal(rows.filter((r) => r.rawId === "abc").length, 1);
  assert.equal(rows.find((r) => r.rawId === "child")?.resolvedParentPath, null);
  const archived = await new SessionCatalog({ backend }).load("all", req.cwd, {
    sources: ["archive"],
    archiveFilter: "archived",
    onProgress(items) {
      const child = items.find((r) => r.rawId === "child");
      if (child) assert.equal(child.resolvedParentPath, null);
    },
  });
  assert.equal(archived.length, 2);
  assert.equal(
    archived.find((r) => r.rawId === "child")?.resolvedParentPath,
    null,
  );
  assert.equal(
    (await planArchivedSelection(backend, root.ref, "delete")).members.length,
    1,
  );
  assert.equal(store.opens, 0);
});
test("M11: valid modified date wins over invalid date in same slug", async () => {
  const store = new MemoryStore();
  store.seed(
    record("invalid", { origin: "--work--/a.jsonl", modified: new Date(NaN) }),
    "invalid",
  );
  store.seed(record("valid", { origin: "--work--/z.jsonl" }), "valid");
  const rows = await new SessionCatalog({
    backend: withLiveHandoff(store),
  }).load("all", "/work", { sources: ["archive"] });
  assert.equal(rows[0]?.archiveRef?.key, "valid");
});
test("M07: mounted Enter uses the selected native restore guard", async (t) => {
  const { add, req } = fixture(t);
  const file = add("abc");
  const archive = file.replace("/sessions/", "/sessions-archive/");
  mkdirSync(dirname(archive), { recursive: true });
  renameSync(file, archive);
  const [row] = await new SessionCatalog().load("all", req.cwd, {
    sources: ["archive"],
  });
  const notices: string[] = [];
  row!.archiveBackend!.prepareNativeResume = () => {
    throw new Error("native refusal");
  };
  await resume(
    {
      sessionManager: { getSessionFile: () => undefined },
      ui: { notify: (s: string) => notices.push(s) },
    } as unknown as ExtensionCommandContext,
    row!,
  );
  assert.match(notices.join(" "), /native refusal/);
  assert.ok(existsSync(archive) && !existsSync(file));
});

for (const field of ["cwd", "id"])
  test(`M07: native Enter rejects installed ${field} drift`, async (t) => {
    const { add, req } = fixture(t);
    const file = add("abc");
    const archive = file.replace("/sessions/", "/sessions-archive/");
    mkdirSync(dirname(archive), { recursive: true });
    renameSync(file, archive);
    const [row] = await new SessionCatalog().load("all", req.cwd, {
      sources: ["archive"],
    });
    const backend = row!.archiveBackend!;
    const prepare = backend.prepareNativeResume!.bind(backend);
    const fs = await import("node:fs");
    backend.prepareNativeResume = (...args) => {
      const result = prepare(...args)!;
      const header = JSON.parse(fs.readFileSync(result.canonical, "utf8"));
      header[field] = "other";
      fs.writeFileSync(result.canonical, JSON.stringify(header) + "\n");
      return result;
    };
    const notices: string[] = [];
    let switches = 0;
    await resume(
      {
        sessionManager: { getSessionFile: () => undefined },
        ui: { notify: (s: string) => notices.push(s) },
        switchSession: async () => {
          switches++;
          return { cancelled: false };
        },
      } as unknown as ExtensionCommandContext,
      row!,
    );
    assert.equal(switches, 0);
    assert.match(notices.join(" "), /target identity changed/);
    assert.ok(existsSync(file));
  });

test("M02: restore into a new live slug updates the same warm all catalog", async (t) => {
  const { add, req } = fixture(t);
  add("old");
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  const entry = store.seed(
    record("new", { id: "abc", origin: "--work--/a_abc.jsonl" }),
  );
  const catalog = new SessionCatalog({ backend });
  const load = () => catalog.load("all", req.cwd);
  const before = await load();
  assert.ok(before.some((r) => r.archived && r.rawId === "abc"));
  const { beginMutation } = await import("../../src/fork/mutation-log.ts");
  const { invalidateCatalog } = await import(
    "../../src/fork/catalog-invalidation.ts"
  );
  const mutation = beginMutation();
  const [result] = await executeSelection(
    backend,
    projectArchive(entry, backend),
    "restore",
    undefined,
    mutation,
  );
  assert.equal(result?.status, "completed");
  invalidateCatalog(catalog, mutation.endMutation());
  const rows = await load();
  assert.ok(
    rows.some(
      (r) =>
        !r.archived && r.rawId === "abc" && r.info.path === result?.installed,
    ),
  );
});

for (const mixed of [true, false])
  test(`M18: obsolete logical error is silent (mixed=${mixed})`, async (t) => {
    const { req } = fixture(t);
    const store = new MemoryStore();
    const entry = store.seed(record("fresh"));
    const backend = withLiveHandoff(store);
    const catalog = new SessionCatalog({ backend });
    let started!: () => void, release!: () => void;
    const waiting = new Promise<void>((r) => {
        started = r;
      }),
      gate = new Promise<void>((r) => {
        release = r;
      });
    let n = 0;
    backend.listSessions = async function* () {
      if (++n === 1) {
        started();
        await gate;
        throw new Error("late");
      }
      if (n > 2) throw new Error("current");
      yield entry;
    };
    const warnings: string[] = [];
    const load = () =>
      catalog.load("all", req.cwd, {
        sources: mixed ? ["live", "archive"] : ["archive"],
        onWarning: (m) => warnings.push(m),
      });
    const old = load();
    await waiting;
    assert.equal((await load()).length, 1);
    release();
    assert.deepEqual(await old, []);
    assert.deepEqual(warnings, []);
    if (mixed) {
      await load();
      assert.match(warnings.join(" "), /current/);
    } else await assert.rejects(load(), /current/);
  });

test("M04: current cwd cannot hide a conflicting parent with the same encoded slug", async (t) => {
  fixture(t);
  const { cwdDirName } = await import("../../src/paths.ts");
  const cwd = "/a/b",
    other = "/a-b";
  assert.equal(cwdDirName(cwd), cwdDirName(other));
  const origin = `${cwdDirName(cwd)}/a_abc.jsonl`;
  const parentSession = `/foreign/sessions/${origin}`;
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  const parent = store.seed(record("parent", { id: "abc", cwd, origin }));
  store.seed(record("conflict", { id: "other", cwd: other, origin }));
  store.seed(
    record("child", {
      id: "child",
      cwd,
      origin: `${cwdDirName(cwd)}/b_child.jsonl`,
      parentSession,
    }),
  );
  const catalog = new SessionCatalog({ backend });
  for (const scope of ["current", "all"] as const) {
    const rows = await catalog.load(scope, cwd, {
      sources: ["archive"],
      archiveFilter: "archived",
      onProgress(items) {
        const child = items.find((row) => row.rawId === "child");
        if (child) assert.equal(child.resolvedParentPath, null);
      },
    });
    assert.equal(
      rows.some((row) => row.rawId === "other"),
      scope === "all",
    );
    assert.equal(
      rows.find((row) => row.rawId === "child")?.resolvedParentPath,
      null,
    );
  }
  assert.equal(
    (await planArchivedSelection(backend, parent.ref, "delete")).members.length,
    1,
  );
  assert.equal(store.opens, 0);
});

for (const fail of [false, true])
  test(`M04/M08: direct live delete checks foreign evidence, query failure=${fail}`, async (t) => {
    const { add, req } = fixture(t);
    const parent = add("abc");
    const origin = parent.split("/").slice(-2).join("/");
    const child = add("def", `/other/sessions/${origin}`);
    const store = new MemoryStore();
    const backend = withLiveHandoff(store);
    const rows = await new SessionCatalog({ backend }).load("all", req.cwd, {
      sources: ["live"],
    });
    const selected = rows.find((r) => r.rawId === "abc")!;
    store.seed(record("conflict", { id: "other", origin }));
    if (fail)
      backend.findParentCandidates = async () => {
        throw new Error("lookup failed");
      };
    const ctx = {
      sessionManager: { getSessionFile: () => undefined },
      ui: { notify: () => {} },
    } as unknown as ExtensionCommandContext;
    const result = await deleteSession(ctx, selected);
    assert.equal(result.refused, fail);
    assert.equal(existsSync(parent), fail);
    assert.ok(existsSync(child));
    assert.equal(store.opens, 0);
  });

test("M05/M07: archive through a cwd alias and restore-and-enter at its physical slug", async (t) => {
  const { add, dir } = fixture(t);
  const fs = await import("node:fs");
  const { join, basename } = await import("node:path");
  const file = add("abc", undefined, undefined, dir);
  const logical = dirname(file),
    physical = join(dirname(logical), "physical");
  fs.renameSync(logical, physical);
  fs.symlinkSync(physical, logical);
  const logicalChild = add("def", file, undefined, dir);
  const physicalChild = add("ghi", fs.realpathSync(file), undefined, dir);
  const childBytes = fs.readFileSync(logicalChild);
  const companion = join(logical, basename(file, ".jsonl"), "data");
  fs.mkdirSync(dirname(companion));
  fs.writeFileSync(companion, "retained");
  const original = fs.readFileSync(file);
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  const catalog = new SessionCatalog({ backend });
  const live = (await catalog.load("current", dir, { sources: ["live"] })).find(
    (row) => row.rawId === "abc",
  );
  const switched: string[] = [],
    notices: string[] = [];
  const ctx = {
    cwd: dir,
    sessionManager: { getSessionFile: () => undefined },
    ui: { notify: (s: string) => notices.push(s) },
    switchSession: async (path: string) => {
      switched.push(path);
      return { cancelled: false };
    },
  } as unknown as ExtensionCommandContext;
  await toggleArchive({} as ExtensionAPI, ctx, live!);
  assert.ok(!existsSync(file) && !existsSync(companion), notices.join(" "));
  assert.ok(!existsSync(logicalChild) && !existsSync(physicalChild));
  const rows = await catalog.load("current", dir, { sources: ["archive"] });
  const row = rows.find((r) => r.rawId === "abc")!;
  assert.equal(descendantRecords(rows, row).length, 2);
  assert.equal((await backend.findParentCandidates([file])).length, 1);
  assert.equal(
    (await planArchivedSelection(backend, row.archiveRef!, "delete")).members
      .length,
    3,
  );
  await assert.rejects(
    planArchivedSelection(backend, row.archiveRef!, "delete", [logicalChild]),
    /Protected session/,
  );
  await resume(ctx, row!);
  assert.deepEqual(
    switched,
    [join(physical, basename(file))],
    notices.join(" "),
  );
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(fs.readFileSync(logicalChild), childBytes);
  assert.ok(existsSync(physicalChild));
  assert.equal(fs.readFileSync(companion, "utf8"), "retained");
  assert.ok(fs.lstatSync(logical).isSymbolicLink());
});

test("M04/M11: opaque keys remain distinct through display path normalization", async (t) => {
  fixture(t);
  const store = new MemoryStore();
  const backend = withLiveHandoff(store);
  const a = store.seed(
    record("parent", { id: "a", origin: "--work--/a.jsonl" }),
    "tenant/a",
  );
  const b = store.seed(
    record("other", { id: "b", origin: "--work--/b.jsonl" }),
    "tenant//a",
  );
  assert.equal(a.ref.revision, b.ref.revision);
  store.seed(
    record("child", {
      id: "c",
      origin: "--work--/c.jsonl",
      parentSession: "/foreign/sessions/--work--/a.jsonl",
    }),
  );
  const rows = await new SessionCatalog({ backend }).load("all", "/work", {
    sources: ["archive"],
  });
  for (const id of ["a", "b"]) {
    const root = rows.find((r) => r.rawId === id)!;
    const children = descendantRecords(rows, root).map((r) => r.rawId);
    assert.deepEqual(children, id === "a" ? ["c"] : []);
    const { members } = await planArchivedSelection(
      backend,
      root.archiveRef!,
      "delete",
    );
    assert.deepEqual(
      members.slice(1).map((r) => r.metadata?.id),
      children,
    );
  }
});
test("M06/M14: size-free stream ending after the header cannot install, remove or switch", async (t) => {
  const { dir } = fixture(t);
  const store = new MemoryStore();
  const data = record("complete", {
    id: "abc",
    cwd: dir,
    origin: "--work--/a_abc.jsonl",
  });
  const item = store.seed(data);
  const backend = withLiveHandoff(store);
  const original = store.payload.bind(store);
  store.payload = async (ref) => ({
    ...(await original(ref)),
    content: {
      async *open() {
        yield data.body.subarray(0, data.body.indexOf(10) + 1);
      },
    },
  });
  let switches = 0;
  const notices: string[] = [];
  const ctx = {
    sessionManager: { getSessionFile: () => undefined },
    ui: { notify: (m: string) => notices.push(m) },
    switchSession: async () => {
      switches++;
      return { cancelled: false };
    },
  } as unknown as ExtensionCommandContext;
  await resume(ctx, projectArchive(item, backend));
  assert.equal(switches, 0);
  assert.match(notices.join(" "), /mismatch/);
  assert.ok(!existsSync(`${dir}/sessions/--work--/a_abc.jsonl`));
  assert.deepEqual((await store.getSession(item.ref)).ref, item.ref);
});
