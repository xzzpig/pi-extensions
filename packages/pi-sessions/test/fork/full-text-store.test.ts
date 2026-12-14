import assert from "node:assert/strict";
import {
  readFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  FullTextStore,
  FullTextCapabilityError,
} from "../../src/fork/full-text.ts";
import { SessionCatalog } from "../../src/fork/session-catalog.ts";
import { clearLiteCache } from "../../src/fork/lite-session-info.ts";
import { setReadProbe, type ProbeEvent } from "../../src/fork/io-probe.ts";
import { setHostCapabilities } from "../../src/fork/host-capabilities.ts";
import { cwdDirName } from "../../src/paths.ts";
function env(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "full-text-store-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  return fn(dir).finally(() => {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
}
function seed(file: string, id: string, body: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: body } })}\n`,
  );
}

test("Full matches SDK corpus and projects fresh objects without mutating records", async () =>
  env(async (dir) => {
    const { SessionManager } = await import("@earendil-works/pi-coding-agent"),
      file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    const lines = [
      {
        type: "session",
        version: 3,
        id: "id",
        cwd: "/project",
        timestamp: "2025-01-01",
      },
      {
        type: "message",
        id: "m1",
        message: {
          role: "user",
          content: [
            { type: "text", text: "first" },
            { type: "image", data: "x" },
            { type: "text", text: "second" },
          ],
        },
      },
      {
        type: "message",
        id: "m2",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hidden" },
            { type: "text", text: "answer" },
          ],
        },
      },
      {
        type: "message",
        id: "m3",
        message: { role: "toolResult", content: "excluded" },
      },
      { type: "message", id: "m4", message: { role: "user", content: "" } },
      { type: "message", id: "m5", message: { role: "user", content: "last" } },
    ];
    writeFileSync(file, `${lines.map((x) => JSON.stringify(x)).join("\n")}\n`);
    const record = (
        await new SessionCatalog().load("current", "/project", {
          sources: ["live"],
        })
      )[0]!,
      oracle = (await SessionManager.listAll(dirname(file)))[0]!,
      store = new FullTextStore();
    assert.equal(await store.scan(record), oracle.allMessagesText);
    assert.equal(oracle.allMessagesText, "first second answer last");
    const full = store.project([record], true)[0]!;
    assert.notEqual(full.info, record.info);
    assert.equal(full.info.allMessagesText, oracle.allMessagesText);
    assert.equal(record.info.allMessagesText, record.titleText);
    store.clear();
    const title = store.project([full], false)[0]!;
    assert.notEqual(title.info, full.info);
    assert.equal(title.info.allMessagesText, record.titleText);
    assert.equal(store.size, 0);
  }));

test("cancellation and mutation epoch discard in-flight body results", async () =>
  env(async (dir) => {
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "x".repeat(150000));
    const record = (
        await new SessionCatalog().load("current", "/project", {
          sources: ["live"],
        })
      )[0]!,
      store = new FullTextStore(),
      events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>((r) => (release = r)),
        started = new Promise<void>((r) => (entered = r)),
        controller = new AbortController();
      const scan = store.scan(record, {
        signal: controller.signal,
        readBlock: async (read) => {
          const n = await read();
          entered();
          await gate;
          return n;
        },
      });
      await started;
      controller.abort();
      release();
      await assert.rejects(scan, { name: "AbortError" });
      assert.equal(events.filter((e) => e.kind === "readStart").length, 1);
      assert.equal(store.size, 0);
      let release2!: () => void, entered2!: () => void;
      const gate2 = new Promise<void>((r) => (release2 = r)),
        started2 = new Promise<void>((r) => (entered2 = r));
      const pending = store.scan(record, {
        readBlock: async (read) => {
          const n = await read();
          entered2();
          await gate2;
          return n;
        },
      });
      await started2;
      store.forgetText([file]);
      release2();
      assert.equal(await pending, undefined);
      assert.equal(store.size, 0);
    } finally {
      stop();
    }
  }));

test("same-fingerprint alias retarget cannot attach old or new body to an old row", async () =>
  env(async (dir) => {
    const root = join(dir, "sessions"),
      alias = join(root, cwdDirName("/project")),
      a = join(root, "A", "x.jsonl"),
      b = join(root, "B", "x.jsonl");
    seed(a, "id", "old");
    seed(b, "id", "new");
    const fixed = new Date("2024-01-01");
    utimesSync(a, fixed, fixed);
    utimesSync(b, fixed, fixed);
    symlinkSync(dirname(a), alias);
    const row = (
        await new SessionCatalog().load("current", "/project", {
          sources: ["live"],
        })
      )[0]!,
      store = new FullTextStore();
    assert.equal(await store.scan(row), "old");
    unlinkSync(alias);
    symlinkSync(dirname(b), alias);
    assert.equal(store.has(row), false);
    assert.equal(await store.scan(row), undefined);
    assert.equal(
      store.project([row], true)[0]?.info.allMessagesText,
      row.titleText,
    );
  }));

test("unsupported hosts explicitly reject Full", async () =>
  env(async (dir) => {
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "text");
    const row = (
        await new SessionCatalog().load("current", "/project", {
          sources: ["live"],
        })
      )[0]!,
      restore = setHostCapabilities({ jsonl: false });
    try {
      await assert.rejects(
        new FullTextStore().scan(row),
        FullTextCapabilityError,
      );
    } finally {
      restore();
    }
  }));

test("no-op and directory-only mutation retain bodies; partial file mutation evicts affected slug", async () =>
  env(async (dir) => {
    const { beginMutation } = await import("../../src/fork/mutation-log.ts"),
      a = join(dir, "sessions", "A", "a.jsonl"),
      b = join(dir, "sessions", "B", "b.jsonl");
    seed(a, "a", "alpha");
    seed(b, "b", "bravo");
    const rows = await new SessionCatalog().load("all", "/project", {
        sources: ["live"],
      }),
      store = new FullTextStore();
    for (const row of rows) await store.scan(row);
    assert.equal(store.size, 2);
    const original = store.epoch;
    let mutation = beginMutation();
    mutation.noteWriteIntent(a);
    mutation.markPartial();
    store.applyMutation(mutation.endMutation());
    assert.equal(store.epoch, original);
    assert.equal(store.size, 2);
    const newDir = join(dir, "sessions-archive", "A");
    mkdirSync(newDir, { recursive: true });
    mutation = beginMutation();
    mutation.recordTouched(newDir);
    mutation.markPartial();
    store.applyMutation(mutation.endMutation());
    assert.equal(store.epoch, original);
    assert.equal(store.size, 2);
    mutation = beginMutation();
    mutation.noteWriteIntent(a);
    mutation.recordTouched(a);
    mutation.markPartial();
    store.applyMutation(mutation.endMutation());
    assert.equal(store.epoch, original + 1);
    assert.equal(store.has(rows.find((r) => r.info.path === a)!), false);
    assert.equal(store.has(rows.find((r) => r.info.path === b)!), true);
  }));

test("precise mutation evicts every hard-linked Full body even at the same fingerprint", async () =>
  env(async (dir) => {
    const { linkSync, statSync } = await import("node:fs"),
      { beginMutation } = await import("../../src/fork/mutation-log.ts"),
      live = join(dir, "sessions", "A", "x.jsonl"),
      archive = join(dir, "sessions-archive", "B", "y.jsonl");
    seed(live, "id", "old");
    mkdirSync(dirname(archive), { recursive: true });
    linkSync(live, archive);
    const fixed = new Date("2024-01-01");
    utimesSync(live, fixed, fixed);
    const rows = await new SessionCatalog().load("all", "/project"),
      liveRow = rows.find((r) => r.info.path === live)!; // IDs normally deduplicate across trees
    const archiveRow = (
      await new SessionCatalog().load("all", "/project", {
        sources: ["archive"],
      })
    ).find((r) => r.info.path === archive)!;
    const store = new FullTextStore();
    await store.scan(liveRow);
    await store.scan(archiveRow);
    assert.equal(store.size, 2);
    const before = statSync(live);
    writeFileSync(live, readFileSync(live, "utf8").replace("old", "new"));
    utimesSync(live, fixed, fixed);
    assert.equal(statSync(live).size, before.size);
    assert.equal(statSync(live).mtimeMs, before.mtimeMs);
    const m = beginMutation();
    m.recordTouched(live);
    store.applyMutation(m.endMutation());
    assert.equal(store.size, 0);
  }));

test("deleting through a directory alias evicts every cached lexical Full alias", async () =>
  env(async (dir) => {
    const { deleteSessionFile } = await import("../../src/delete.ts"),
      { beginMutation } = await import("../../src/fork/mutation-log.ts"),
      root = join(dir, "sessions"),
      real = join(root, "real", "x.jsonl"),
      a = join(root, "A"),
      b = join(root, "B");
    mkdirSync(dirname(real), { recursive: true });
    writeFileSync(
      real,
      '{"type":"session","version":3,"cwd":"/project","timestamp":"2025-01-01"}\n{"type":"message","id":"m","message":{"role":"user","content":"body"}}\n',
    );
    symlinkSync(dirname(real), a);
    symlinkSync(dirname(real), b);
    const rows = await new SessionCatalog().load("all", "/project", {
        sources: ["live"],
      }),
      aliases = rows.filter(
        (r) =>
          r.info.path === join(a, "x.jsonl") ||
          r.info.path === join(b, "x.jsonl"),
      );
    assert.equal(aliases.length, 2);
    const store = new FullTextStore();
    for (const row of aliases) await store.scan(row);
    assert.equal(store.size, 2);
    const mutation = beginMutation();
    deleteSessionFile(join(a, "x.jsonl"), {
      mutation,
      ops: {
        trash: () => false,
        remove: (p) => rmSync(p, { force: true, recursive: true }),
      },
    });
    store.applyMutation(mutation.endMutation());
    assert.equal(store.size, 0);
  }));

test("partial publication retains absent cached bodies until completion is explicit", async () =>
  env(async (dir) => {
    const a = join(dir, "sessions", "A", "a.jsonl"),
      b = join(dir, "sessions", "A", "b.jsonl");
    seed(a, "a", "alpha");
    seed(b, "b", "bravo");
    const rows = await new SessionCatalog().load("all", "/project", {
        sources: ["live"],
      }),
      store = new FullTextStore();
    for (const row of rows) await store.scan(row);
    const one = rows.find((r) => r.info.path === a)!,
      late = rows.find((r) => r.info.path === b)!;
    assert.equal(store.project([one], true)[0]?.info.allMessagesText, "alpha");
    assert.equal(store.has(late), true);
    assert.equal(
      store.project(rows, true).find((r) => r.info.path === b)?.info
        .allMessagesText,
      "bravo",
    );
    store.prune([one]);
    assert.equal(store.has(late), false);
    assert.equal(store.has(one), true);
  }));

test("empty preview and literal no-messages remain distinct through Full and exit", async () =>
  env(async (dir) => {
    const root = join(dir, "sessions-archive", cwdDirName("/project")),
      empty = join(root, "a.jsonl"),
      literal = join(root, "b.jsonl");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      empty,
      '{"type":"session","version":3,"id":"empty","cwd":"/project","timestamp":"2025-01-01"}\n',
    );
    seed(literal, "literal", "(no messages)");
    let rows = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    clearLiteCache();
    rows = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    const store = new FullTextStore();
    for (const row of rows) await store.scan(row);
    const full = store.project(rows, true),
      title = store.project(full, false);
    const { matchScore, parseQuery } = await import("../../src/search.ts");
    const query = parseQuery(String.raw`re:^\(no messages\)$`);
    for (const view of [store.project(rows, false), full, title]) {
      assert.deepEqual(
        view
          .filter((row) => matchScore(row.info, query) !== undefined)
          .map((row) => row.rawId),
        ["literal"],
      );
    }
    assert.equal(
      full.find((r) => r.rawId === "empty")?.info.allMessagesText,
      "",
    );
    assert.equal(
      full.find((r) => r.rawId === "literal")?.info.allMessagesText,
      "(no messages)",
    );
    assert.equal(
      title.find((r) => r.rawId === "empty")?.info.allMessagesText,
      "",
    );
    assert.equal(
      title.find((r) => r.rawId === "literal")?.info.allMessagesText,
      "(no messages)",
    );
  }));

test("precise same-slug mutation keeps unchanged sibling Full body", async () =>
  env(async (dir) => {
    const { beginMutation } = await import("../../src/fork/mutation-log.ts"),
      a = join(dir, "sessions", "A", "a.jsonl"),
      b = join(dir, "sessions", "A", "b.jsonl");
    seed(a, "a", "alpha");
    seed(b, "b", "bravo");
    const rows = await new SessionCatalog().load("all", "/project", {
        sources: ["live"],
      }),
      store = new FullTextStore();
    for (const row of rows) await store.scan(row);
    const m = beginMutation();
    m.recordTouched(a);
    store.applyMutation(m.endMutation());
    assert.equal(store.has(rows.find((r) => r.info.path === a)!), false);
    assert.equal(store.has(rows.find((r) => r.info.path === b)!), true);
  }));

test("SDK uncertainty clears bodies and increments epoch even without proven writes", async () =>
  env(async (dir) => {
    const { beginMutation } = await import("../../src/fork/mutation-log.ts"),
      file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "body");
    const row = (
        await new SessionCatalog().load("current", "/project", {
          sources: ["live"],
        })
      )[0]!,
      store = new FullTextStore();
    await store.scan(row);
    const epoch = store.epoch;
    let m = beginMutation();
    m.refuse("invalid-destination");
    store.applyMutation(m.endMutation());
    assert.equal(store.epoch, epoch);
    assert.equal(store.has(row), true);
    m = beginMutation();
    m.noteWriteIntent(file);
    m.markUncertain();
    store.applyMutation(m.endMutation());
    assert.equal(store.epoch, epoch + 1);
    assert.equal(store.size, 0);
  }));

test("partial alias archive failure evicts both trees and rejects in-flight text", async () =>
  env(async (dir) => {
    const { archiveSessionFile } = await import("../../src/archive.ts"),
      { beginMutation } = await import("../../src/fork/mutation-log.ts"),
      { setGuardProbe } = await import("../../src/fork/guard-probe.ts"),
      { rebuildSidecarSync } = await import(
        "../../src/fork/archive-sidecar.ts"
      );
    const root = join(dir, "sessions"),
      real = join(root, "real", "x.jsonl"),
      alias = join(root, "alias", "x.jsonl"),
      target = join(dir, "sessions-archive", "real", "x.jsonl");
    mkdirSync(dirname(real), { recursive: true });
    writeFileSync(
      real,
      '{"type":"session","version":3,"cwd":"/project","timestamp":"2025-01-01"}\n{"type":"message","id":"m","message":{"role":"user","content":"live body"}}\n',
    );
    symlinkSync(dirname(real), dirname(alias));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(
      target,
      '{"type":"session","version":3,"cwd":"/project","timestamp":"2025-01-01"}\n{"type":"message","id":"m","message":{"role":"user","content":"old archive"}}\n',
    );
    assert.equal(rebuildSidecarSync(target).status, "written");
    const rows = await new SessionCatalog().load("all", "/project"),
      store = new FullTextStore();
    for (const row of rows) await store.scan(row);
    assert.equal(store.size, 3);
    const aliasRow = rows.find((r) => r.info.path === alias)!;
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((r) => (release = r)),
      started = new Promise<void>((r) => (entered = r));
    const pending = store.scan(aliasRow, {
      readBlock: async (read) => {
        const n = await read();
        entered();
        await gate;
        return n;
      },
    });
    await started;
    const mutation = beginMutation(),
      stop = setGuardProbe((e) => {
        if (e.kind === "before-move" && e.path === real)
          throw Error("final move failed");
      });
    try {
      assert.throws(
        () => archiveSessionFile(alias, { mutation }),
        /final move failed/,
      );
    } finally {
      stop();
    }
    const result = mutation.endMutation();
    assert.equal(result.performed, true);
    assert.equal(result.partial, true);
    store.applyMutation(result);
    release();
    assert.equal(await pending, undefined);
    assert.equal(store.size, 0);
  }));

test("deleting a hard link evicts surviving inode aliases but not unrelated Full text", async () =>
  env(async (dir) => {
    const { linkSync } = await import("node:fs"),
      { deleteSessionFile } = await import("../../src/delete.ts"),
      { beginMutation } = await import("../../src/fork/mutation-log.ts");
    const a = join(dir, "sessions", "A", "x.jsonl"),
      b = join(dir, "sessions", "B", "x.jsonl"),
      c = join(dir, "sessions", "C", "other.jsonl");
    seed(a, "", "shared body");
    mkdirSync(dirname(b), { recursive: true });
    linkSync(a, b);
    seed(c, "other", "unrelated body");
    const records = await new SessionCatalog().load("all", "/project", {
        sources: ["live"],
      }),
      first = records.find((r) => r.info.path === a)!,
      alias = records.find((r) => r.info.path === b)!,
      other = records.find((r) => r.info.path === c)!;
    assert.ok(first && alias && other);
    const store = new FullTextStore();
    await Promise.all([first, alias, other].map((r) => store.scan(r)));
    assert.ok(store.has(first) && store.has(alias) && store.has(other));
    const mutation = beginMutation();
    deleteSessionFile(a, {
      mutation,
      ops: {
        trash: () => false,
        remove: (p) => rmSync(p, { recursive: true, force: true }),
      },
    });
    const result = mutation.endMutation();
    assert.equal(result.successfulSessions.length, 1);
    store.applyMutation(result);
    assert.equal(store.has(first), false);
    assert.equal(store.has(alias), false);
    assert.equal(store.has(other), true);
  }));

test("Full and destructive twins work through a symlinked live root", async () =>
  env(async (dir) => {
    const { deleteSessionFile } = await import("../../src/delete.ts");
    const physical = join(dir, "physical-sessions"),
      liveRoot = join(dir, "sessions");
    mkdirSync(physical);
    symlinkSync(physical, liveRoot);
    const live = join(liveRoot, "A", "x.jsonl"),
      archived = join(dir, "sessions-archive", "A", "x.jsonl");
    seed(live, "same", "preview");
    const { appendFileSync } = await import("node:fs");
    appendFileSync(
      live,
      `${JSON.stringify({ type: "message", id: "m2", message: { role: "assistant", content: "body-only-needle" } })}\n`,
    );
    seed(archived, "same", "archived body");
    const records = await new SessionCatalog().load("all", "/project", {
      sources: ["live"],
    });
    const record = records.find((r) => r.info.path === live)!;
    assert.ok(record);
    const store = new FullTextStore();
    const { matchScore, parseQuery } = await import("../../src/search.ts");
    const query = parseQuery('"body-only-needle"');
    assert.equal(matchScore(record.info, query), undefined);
    assert.match((await store.scan(record))!, /body-only-needle/);
    assert.notEqual(
      matchScore(store.project([record], true)[0]!.info, query),
      undefined,
    );
    const result = deleteSessionFile(live, {
      ops: {
        trash: () => false,
        remove: (p) => rmSync(p, { recursive: true, force: true }),
      },
    });
    assert.equal(result.deleted.length, 2);
    assert.equal(result.refused, false);
  }));

test("same-fingerprint archive replacement followed by descendant failure evicts old Full body", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      { archiveSessionFile } = await import("../../src/archive.ts"),
      { beginMutation } = await import("../../src/fork/mutation-log.ts"),
      { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
    const slug = cwdDirName("/project"),
      source = join(dir, "sessions", slug, "x.jsonl"),
      child = join(dir, "sessions", slug, "child.jsonl"),
      target = join(dir, "sessions-archive", slug, "x.jsonl");
    seed(source, "new", "newtoken");
    seed(target, "old", "oldtoken");
    mkdirSync(dirname(child), { recursive: true });
    writeFileSync(
      child,
      `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: "/project", timestamp: "2025-01-01", parentSession: source })}\n`,
    );
    const fixed = new Date("2024-01-01T00:00:00.000Z");
    fs.utimesSync(source, fixed, fixed);
    fs.utimesSync(target, fixed, fixed);
    const a = fs.statSync(source),
      b = fs.statSync(target);
    assert.equal(a.size, b.size);
    assert.equal(a.mtimeMs, b.mtimeMs);
    const catalog = new SessionCatalog(),
      rows = await catalog.load("current", "/project", {
        sources: ["live", "archive"],
        archiveFilter: "all",
      }),
      old = rows.find((r) => r.info.path === target)!;
    assert.ok(old);
    const store = new FullTextStore();
    assert.match((await store.scan(old))!, /oldtoken/);
    const epoch = store.epoch,
      mutation = beginMutation(),
      stop = setGuardProbe((e) => {
        if (e.kind === "before-move" && e.path === child)
          throw Error("child failed after replacement");
      });
    try {
      assert.deepEqual(archiveSessionFile(source, { mutation }), [target]);
    } finally {
      stop();
    }
    const result = mutation.endMutation();
    assert.equal(result.performed, true);
    assert.equal(result.partial, true);
    assert.equal(fs.statSync(target).size, b.size);
    assert.equal(fs.statSync(target).mtimeMs, b.mtimeMs);
    store.applyMutation(result);
    assert.ok(store.epoch > epoch);
    assert.equal(store.has(old), false);
    const fresh = (
      await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
        archiveFilter: "archived",
      })
    ).find((r) => r.info.path === target)!;
    assert.ok(fresh);
    assert.match((await store.scan(fresh))!, /newtoken/);
    assert.doesNotMatch(
      store.project([fresh], true)[0]!.info.allMessagesText,
      /oldtoken/,
    );
    assert.equal(fs.existsSync(child), true);
  }));

test("partial SDK rename evicts same-fingerprint hard-link Full bodies across slugs", async () =>
  env(async (dir) => {
    const { linkSync, statSync } = await import("node:fs"),
      { fileIdentity } = await import("../../src/fork/file-identity.ts"),
      { renameSession } = await import("../../src/fork/command-operations.ts"),
      { rebuildSidecarSync } = await import(
        "../../src/fork/archive-sidecar.ts"
      ),
      { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
    const a = join(dir, "sessions", "A", "x.jsonl"),
      b = join(dir, "sessions", "B", "y.jsonl"),
      c = join(dir, "sessions-archive", "C", "z.jsonl"),
      other = join(dir, "sessions", "D", "q.jsonl");
    seed(a, "same", "oldtoken");
    mkdirSync(dirname(b), { recursive: true });
    mkdirSync(dirname(c), { recursive: true });
    linkSync(a, b);
    linkSync(a, c);
    seed(other, "other", "unrelated");
    const fixed = new Date("2024-01-01T00:00:00Z");
    utimesSync(a, fixed, fixed);
    assert.equal(rebuildSidecarSync(c).status, "written");
    const rows = await new SessionCatalog().load("all", "/project", {
        sources: ["live"],
      }),
      base = rows.find((r) => r.rawId === "same")!,
      unrelated = rows.find((r) => r.rawId === "other")!,
      selected = {
        ...base,
        info: { ...base.info, path: b },
        physicalIdentity: {
          ...fileIdentity(b)!,
          size: statSync(b).size,
          mtimeMs: statSync(b).mtimeMs,
        },
      },
      store = new FullTextStore();
    assert.match((await store.scan(selected))!, /oldtoken/);
    await store.scan(unrelated);
    const before = statSync(a);
    let result: any;
    const stop = setGuardProbe((e) => {
      if (e.kind === "sidecar-before-install" && e.path === c)
        throw Error("denied");
    });
    try {
      const pi = {
          setSessionName() {
            writeFileSync(
              a,
              readFileSync(a, "utf8").replace("oldtoken", "newtoken"),
            );
            utimesSync(a, fixed, fixed);
          },
        },
        ctx = {
          sessionManager: { getSessionFile: () => a },
          ui: { notify() {} },
        };
      assert.equal(
        renameSession(pi as never, ctx as never, selected, "new", (r) => {
          result = r;
          store.applyMutation(r);
        }),
        true,
      );
    } finally {
      stop();
    }
    assert.equal(statSync(a).size, before.size);
    assert.equal(statSync(a).mtimeMs, before.mtimeMs);
    assert.equal(result.partial, true);
    assert.equal(store.has(selected), false);
    assert.equal(store.has(unrelated), true);
    assert.match((await store.scan(selected))!, /newtoken/);
    assert.doesNotMatch(
      store.project([selected], true)[0]!.info.allMessagesText,
      /oldtoken/,
    );
  }));

test("successful read-only live resume emits one no-op mutation and retains warm catalog and Full cache", async () =>
  env(async (dir) => {
    const { resume } = await import("../../src/fork/resume.ts"),
      { subscribeMutations } = await import(
        "../../src/fork/mutation-events.ts"
      ),
      { invalidateCatalog } = await import(
        "../../src/fork/catalog-invalidation.ts"
      );
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    seed(file, "id", "body-secret");
    const catalog = new SessionCatalog(),
      row = (
        await catalog.load("current", "/project", { sources: ["live"] })
      )[0]!,
      store = new FullTextStore();
    await store.scan(row);
    const events: ProbeEvent[] = [],
      readStop = setReadProbe((e) => events.push(e)),
      results: any[] = [],
      callbacks: any[] = [];
    const unsubscribe = subscribeMutations((result) => results.push(result));
    try {
      const ctx = {
        sessionManager: { getSessionFile: () => undefined },
        switchSession: async () => ({ cancelled: false }),
        ui: { notify() {} },
      };
      await resume(ctx as never, row, (result) => {
        callbacks.push(result);
        invalidateCatalog(catalog, result);
        store.applyMutation(result);
      });
      assert.equal(results.length, 1);
      assert.equal(callbacks.length, 1);
      assert.equal(results[0].operationId, callbacks[0].operationId);
      assert.equal(results[0].performed, false);
      assert.deepEqual(results[0].touched, []);
      assert.equal(store.has(row), true);
      assert.match(
        store.project([row], true)[0]!.info.allMessagesText,
        /body-secret/,
      );
      events.length = 0;
      await catalog.load("current", "/project", { sources: ["live"] });
      assert.equal(
        events.filter((e) => e.kind === "scan" || e.kind === "readdir").length,
        0,
      );
    } finally {
      unsubscribe();
      readStop();
    }
  }));

test("delete reports both successful session count and late replacement refusal", async () =>
  env(async (dir) => {
    const fs = (await import("node:fs")).default,
      { setDeleteOpsOverride } = await import("../../src/fork/delete-ops.ts"),
      { deleteSession } = await import("../../src/commands.ts");
    const base = join(dir, "sessions", cwdDirName("/project")),
      parent = join(base, "a.jsonl"),
      child = join(base, "b.jsonl"),
      saved = join(dir, "saved-child.jsonl");
    seed(parent, "parent", "parent");
    writeFileSync(
      child,
      `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: "/project", timestamp: "2025-01-01", parentSession: parent })}\n`,
    );
    const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
      }),
      record = rows.find((r) => r.rawId === "parent")!,
      notices: string[] = [];
    const restore = setDeleteOpsOverride({
      trash: () => {
        fs.rmSync(parent);
        fs.renameSync(child, saved);
        seed(child, "replacement", "new");
        return false;
      },
      remove: () => {
        throw Error("replacement must not be removed");
      },
    });
    try {
      const result = deleteSession(
        {
          sessionManager: { getSessionFile: () => undefined },
          ui: { notify: (s: string) => notices.push(s) },
        } as never,
        record,
      );
      assert.equal(result.deleted.length, 1);
      assert.equal(result.failed.length, 1);
      assert.ok(
        notices.some((n) =>
          /Deleted 1 session; Invalid session destination/.test(n),
        ),
        JSON.stringify(notices),
      );
      assert.match(fs.readFileSync(saved, "utf8"), /child/);
      assert.match(fs.readFileSync(child, "utf8"), /replacement/);
    } finally {
      restore();
    }
  }));
