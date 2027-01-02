import {fileSnapshot, observationFor, type RemoteSessionRef} from "../../src/fork/storage/file-snapshot.ts";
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
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import {
  FullTextStore,
  FullTextCapabilityError,
} from "../../src/fork/full-text.ts";
import { SessionCatalog } from "../../src/fork/session-catalog.ts";
import { clearLiteCache } from "../../src/fork/lite-session-info.ts";
import { setReadProbe, type ProbeEvent } from "../../src/fork/io-probe.ts";
import { setHostCapabilities } from "../../src/fork/host-capabilities.ts";
import {
  BrowseSummaryCache,
  markRemoteSummaryReused,
  RemoteSummaryUseError,
} from "../../src/fork/storage/browse-summary-cache.ts";
import { cwdDirName } from "../../src/paths.ts";

import type { RemoteSummary } from "../../src/fork/storage/remote.ts";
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
      const result = await deleteSession(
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


test("Full scans long multi-block local and remote bodies without repeated prefix checks", async () =>
  env(async (dir) => {
    const file = join(dir, "sessions", cwdDirName("/project"), "long.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "long-id",
      cwd: "/project",
      timestamp: "2025-01-01",
    });
    const messageStart =
      '{"type":"message","id":"m1","message":{"role":"assistant","content":"';
    const initial = "needle-body-汉字🙂-";
    const prefixBytes =
      Buffer.byteLength(`${header}\n`) +
      Buffer.byteLength(messageStart) +
      Buffer.byteLength(initial);
    const pad = 65535 - prefixBytes;
    assert.ok(pad > 0);
    const content = `${initial}${"a".repeat(pad)}汉字🙂${"b".repeat(150 * 1024)}`;
    const fileText = `${header}\n${messageStart}${content}"}}\n`;
    writeFileSync(file, fileText);
    const record = (
      await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
      })
    )[0]!;
    const store = new FullTextStore();
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((event) => events.push(event));
    let scanned: string | undefined;
    try {
      scanned = await store.scan(record);
    } finally {
      stop();
    }
    assert.equal(scanned, content);
    const localSplits = events.filter(
      (event): event is Extract<ProbeEvent, { kind: "lineSplit" }> =>
        event.kind === "lineSplit" &&
        event.source === "full-local" &&
        event.path === resolve(file),
    );
    assert.ok(localSplits.length >= 4);
    assert.ok(
      localSplits.every((event) => event.checkedChars <= event.decodedChars),
    );
    assert.equal(
      localSplits.reduce((sum, event) => sum + event.checkedChars, 0),
      localSplits.reduce((sum, event) => sum + event.decodedChars, 0),
    );

    const { remoteSessionLayout, REMOTE_SUMMARY_VERSION } = await import(
      "../../src/fork/storage/remote.ts"
    );
    const location = {
      kind: "rclone" as const,
      remote: "nas",
      directory: "long-lines",
      target: "nas:long-lines",
    };
    const layout = remoteSessionLayout(location, {
      slug: "--remote-long--",
      filename: "remote.jsonl",
    });
    const summary = {
      version: REMOTE_SUMMARY_VERSION,
      id: "long-id",
      idPresent: true,
      idNegativeZero: false,
      name: null,
      cwd: "/project",
      parentSessionPath: null,
      parentPresent: false,
      firstEntryId: null,
      firstMessage: null,
      created: "2025-01-01T00:00:00.000Z",
      modified: "2025-01-01T00:00:00.000Z",
      archivedAt: "2025-01-01T00:00:00.000Z",
      messageCount: 1,
      jsonl: { path: layout.jsonlRelative, size: Buffer.byteLength(fileText) },
      companions: [],
    };
    const remoteRecord = {
      rawId: "long-id",
      titleText: "",
      info: {
        path: layout.jsonlPath,
        id: "long-id",
        cwd: "/project",
        name: undefined,
        parentSessionPath: undefined,
        created: new Date("2025-01-01T00:00:00.000Z"),
        modified: new Date("2025-01-01T00:00:00.000Z"),
        messageCount: 1,
        firstMessage: "",
        allMessagesText: "",
      },
      archived: true,
      archiveDate: new Date("2025-01-01T00:00:00.000Z"),
      actionable: true,
      observation: observationFor({location,layout,summary} as RemoteSessionRef),
    } as never;
    const data = Buffer.from(fileText);
    for (const chunkSize of [16 * 1024, 64 * 1024, 128 * 1024]) {
      const client = {
        async catStream(
          remotePath: string,
          onChunk: (chunk: Buffer) => void,
          options: { signal?: AbortSignal } = {},
        ) {
          assert.equal(remotePath, layout.jsonlPath);
          for (let offset = 0; offset < data.length; offset += chunkSize) {
            options.signal?.throwIfAborted();
            onChunk(data.subarray(offset, offset + chunkSize));
          }
        },
      } as never;
      const remoteStore = new FullTextStore({ remoteClient: client });
      const remoteEvents: ProbeEvent[] = [];
      const stopRemote = setReadProbe((event) => remoteEvents.push(event));
      let remoteText: string | undefined;
      try {
        remoteText = await remoteStore.scan(remoteRecord);
      } finally {
        stopRemote();
      }
      assert.equal(remoteText, content);
      const splits = remoteEvents.filter(
        (event): event is Extract<ProbeEvent, { kind: "lineSplit" }> =>
          event.kind === "lineSplit" &&
          event.source === "full-remote" &&
          event.path === layout.jsonlPath,
      );
      assert.equal(splits.length, Math.ceil(data.length / chunkSize));
      assert.ok(
        splits.every((event) => event.checkedChars <= event.decodedChars),
      );
      assert.equal(
        splits.reduce((sum, event) => sum + event.checkedChars, 0),
        splits.reduce((sum, event) => sum + event.decodedChars, 0),
      );
    }
  }));

test("long Full scans cancel across blocks and release resources after read failure", async () =>
  env(async (dir) => {
    const file = join(dir, "sessions", cwdDirName("/project"), "cancel.jsonl");
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "cancel-id",
      cwd: "/project",
      timestamp: "2025-01-01",
    });
    const content = `needle-cancel-${"x".repeat(220 * 1024)}`;
    const message = JSON.stringify({
      type: "message",
      id: "m1",
      message: { role: "assistant", content },
    });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${header}\n${message}\n`);
    const record = (
      await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
      })
    )[0]!;

    const events: ProbeEvent[] = [];
    const stop = setReadProbe((event) => events.push(event));
    try {
      const controller = new AbortController();
      const canceledStore = new FullTextStore();
      let blocks = 0;
      await assert.rejects(
        canceledStore.scan(record, {
          signal: controller.signal,
          readBlock: async (read) => {
            const n = await read();
            blocks++;
            if (blocks === 3) controller.abort();
            return n;
          },
        }),
        { name: "AbortError" },
      );
      assert.equal(blocks, 3);
      const splits = events.filter(
        (event): event is Extract<ProbeEvent, { kind: "lineSplit" }> =>
          event.kind === "lineSplit" && event.source === "full-local",
      );
      assert.equal(splits.length, 2);
      assert.ok(
        splits.every((event) => event.checkedChars <= event.decodedChars),
      );
      assert.equal(canceledStore.size, 0);

      let attempts = 0;
      const failingStore = new FullTextStore();
      const failed = await failingStore.scan(record, {
        readBlock: async (read) => {
          const n = await read();
          attempts++;
          if (attempts === 2) throw new Error("long-line read failed");
          return n;
        },
      });
      assert.equal(failed, undefined);
      assert.equal(attempts, 2);
      assert.equal(failingStore.size, 0);
      const recovered = await failingStore.scan(record);
      assert.equal(recovered, content);
      assert.equal(failingStore.size, 1);
    } finally {
      stop();
    }
  }));

test("verified projections reuse memory, verify without project opens, and enforce round boundaries", async () =>
  env(async (dir) => {
    const file = join(dir, "sessions", cwdDirName("/project"), "verified.jsonl");
    seed(file, "verified-id", "body-secret");
    const base = (
      await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
      })
    )[0]!;
    const record = {
      ...base,
      titleText: "Title Only",
      info: { ...base.info, allMessagesText: "" },
    };
    const store = new FullTextStore();
    assert.equal(await store.scan(record), "body-secret");
    assert.equal(store.size, 1);
    const round1 = store.beginVerificationRound();
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((event) => events.push(event));
    try {
      const pending = store.projectVerified([record], true)[0]!;
      assert.equal(pending.info.allMessagesText, "Title Only");
      assert.notEqual(pending, record);
      assert.equal(store.isProjectedVerified(pending), false);
      assert.equal(events.length, 0);
      assert.equal(store.isVerified(record), false);

      assert.equal(store.verifyCached(record), true);
      assert.equal(store.markVerified(record, round1), true);
      assert.equal(store.isVerified(record), true);
      // Verification alone does not make the old pending projection verified.
      assert.equal(store.isProjectedVerified(pending), false);
      const verified1 = store.projectVerified([record], true)[0]!;
      const verified2 = store.projectVerified([record], true)[0]!;
      assert.equal(verified1.info.allMessagesText, "body-secret");
      assert.notEqual(verified1, record);
      assert.equal(verified2, verified1);
      assert.equal(store.isProjectedVerified(verified1), true);
      assert.equal(
        events.filter(
          (event) =>
            event.kind === "fullTextVerifyTask" &&
            event.source === "queue" &&
            event.path === resolve(file),
        ).length,
        1,
      );
      assert.equal(
        events.filter((event) => event.kind === "fullTextProjectOpen").length,
        0,
      );

      const round2 = store.beginVerificationRound();
      assert.equal(store.isVerified(record), false);
      const pending2 = store.projectVerified([record], true)[0]!;
      assert.equal(pending2.info.allMessagesText, "Title Only");
      assert.equal(store.isProjectedVerified(pending2), false);
      assert.equal(store.isProjectedVerified(verified1), false);
      assert.equal(store.markVerified(record, round1), false);
      assert.equal(store.markVerified(record, round2), true);
      assert.equal(store.isProjectedVerified(pending2), false);
      const verified3 = store.projectVerified([record], true)[0]!;
      assert.equal(verified3.info.allMessagesText, "body-secret");
      assert.equal(store.isProjectedVerified(verified3), true);
      assert.equal(store.verifyCached(record), true);
      store.forgetText([file]);
      assert.equal(store.markVerified(record, round2), false);
      assert.equal(store.isVerified(record), false);
      assert.equal(store.size, 0);
      assert.equal(
        store.projectVerified([record], true)[0]!.info.allMessagesText,
        "Title Only",
      );
    } finally {
      stop();
    }
  }));

test("same-fingerprint alias replacement and remote snapshot changes reject stale verification", async () =>
  env(async (dir) => {
    const root = join(dir, "sessions"),
      alias = join(root, cwdDirName("/project")),
      original = join(root, "A", "x.jsonl"),
      replacement = join(root, "B", "x.jsonl");
    seed(original, "same-id", "old-body-token");
    seed(replacement, "same-id", "new-body-token");
    assert.equal(readFileSync(original).length, readFileSync(replacement).length);
    const fixed = new Date("2025-01-02T00:00:00.000Z");
    utimesSync(original, fixed, fixed);
    utimesSync(replacement, fixed, fixed);
    symlinkSync(dirname(original), alias);
    const loadAlias = async () => {
      clearLiteCache();
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
      });
      return rows[0]!;
    };
    const first = await loadAlias();
    const store = new FullTextStore();
    assert.equal(await store.scan(first), "old-body-token");
    const round1 = store.beginVerificationRound();
    assert.equal(store.verifyCached(first), true);
    assert.equal(store.markVerified(first, round1), true);
    assert.equal(
      store.projectVerified([first], true)[0]!.info.allMessagesText,
      "old-body-token",
    );

    unlinkSync(alias);
    symlinkSync(dirname(replacement), alias);
    const retargeted = await loadAlias();
    assert.equal(retargeted.physicalIdentity?.realPath, resolve(replacement));
    const round2 = store.beginVerificationRound();
    assert.equal(store.verifyCached(retargeted), false);
    assert.equal(
      store.projectVerified([retargeted], true)[0]!.info.allMessagesText,
      retargeted.titleText ?? "",
    );
    assert.equal(store.markVerified(retargeted, round2), false);
    assert.equal(await store.scan(retargeted), "new-body-token");
    assert.equal(store.markVerified(retargeted, round2), true);
    assert.equal(
      store.projectVerified([retargeted], true)[0]!.info.allMessagesText,
      "new-body-token",
    );

    const { remoteSessionLayout, REMOTE_SUMMARY_VERSION } = await import(
      "../../src/fork/storage/remote.ts"
    );
    const location = {
      kind: "rclone" as const,
      remote: "nas",
      directory: "verified-remote",
      target: "nas:verified-remote",
    };
    const layout = remoteSessionLayout(location, {
      slug: "--remote-verified--",
      filename: "remote.jsonl",
    });
    const oldText = `${JSON.stringify({ type: "session", version: 3, id: "remote-id", cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "assistant", content: "oldremote-body" } })}\n`;
    const newText = oldText.replace("oldremote-body", "newremote-body");
    const summary = {
      version: REMOTE_SUMMARY_VERSION,
      id: "remote-id",
      idPresent: true,
      idNegativeZero: false,
      name: null,
      cwd: "/project",
      parentSessionPath: null,
      parentPresent: false,
      firstEntryId: null,
      firstMessage: null,
      created: "2025-01-01T00:00:00.000Z",
      modified: "2025-01-01T00:00:00.000Z",
      archivedAt: "2025-01-01T00:00:00.000Z",
      messageCount: 1,
      jsonl: { path: layout.jsonlRelative, size: Buffer.byteLength(oldText) },
      companions: [],
    };
    const remote1 = {
      rawId: "remote-id",
      titleText: "Remote Title",
      info: {
        path: layout.jsonlPath,
        id: "remote-id",
        cwd: "/project",
        name: undefined,
        parentSessionPath: undefined,
        created: new Date("2025-01-01T00:00:00.000Z"),
        modified: new Date("2025-01-01T00:00:00.000Z"),
        messageCount: 1,
        firstMessage: "",
        allMessagesText: "Remote Title",
      },
      archived: true,
      archiveDate: new Date("2025-01-01T00:00:00.000Z"),
      actionable: true,
      observation: observationFor({location,layout,summary} as RemoteSessionRef),
    } as never;
    let remoteBody = oldText;
    const client = {
      async catStream(
        _remotePath: string,
        onChunk: (chunk: Buffer) => void,
      ) {
        onChunk(Buffer.from(remoteBody));
      },
    } as never;
    const remoteStore = new FullTextStore({ remoteClient: client });
    assert.equal(await remoteStore.scan(remote1), "oldremote-body");
    const remoteRound1 = remoteStore.beginVerificationRound();
    assert.equal(remoteStore.verifyCached(remote1), true);
    assert.equal(remoteStore.markVerified(remote1, remoteRound1), true);
    assert.equal(
      remoteStore.projectVerified([remote1], true)[0]!.info.allMessagesText,
      "oldremote-body",
    );

    const remote2 = {
      ...(remote1 as Record<string, unknown>),
      observation:observationFor({...fileSnapshot((remote1 as {observation:object}).observation)}),
    } as never;
    const remoteRound2 = remoteStore.beginVerificationRound();
    assert.equal(remoteStore.verifyCached(remote2), false);
    assert.equal(
      remoteStore.projectVerified([remote2], true)[0]!.info.allMessagesText,
      "Remote Title",
    );
    remoteBody = newText;
    assert.equal(await remoteStore.scan(remote2), "newremote-body");
    assert.equal(remoteStore.markVerified(remote2, remoteRound2), true);
    assert.equal(
      remoteStore.projectVerified([remote2], true)[0]!.info.allMessagesText,
      "newremote-body",
    );
    assert.equal(remoteStore.markVerified(remote1, remoteRound2), false);
  }));

test("verification failures and stale rounds drop passes before late completion", async () =>
  env(async (dir) => {
    const file = join(dir, "sessions", cwdDirName("/project"), "stale.jsonl");
    seed(file, "stale-id", "stale-body");
    const record = (
      await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
      })
    )[0]!;
    const store = new FullTextStore();
    assert.equal(await store.scan(record), "stale-body");
    const round1 = store.beginVerificationRound();
    assert.equal(store.verifyCached(record), true);
    assert.equal(store.markVerified(record, round1), true);
    assert.equal(store.isVerified(record), true);

    const round2 = store.beginVerificationRound();
    assert.equal(store.markVerified(record, round1), false);
    assert.equal(store.isVerified(record), false);
    unlinkSync(file);
    assert.equal(store.verifyCached(record), false);
    assert.equal(store.markVerified(record, round2), false);
    assert.equal(store.size, 0);
    assert.equal(store.isVerified(record), false);
    assert.equal(
      store.projectVerified([record], true)[0]!.info.allMessagesText,
      record.titleText ?? "",
    );
  }));


test("reused browse summaries are re-read before cached remote bodies are used", async () =>
  env(async () => {
    const { remoteSessionLayout, REMOTE_SUMMARY_VERSION } = await import(
      "../../src/fork/storage/remote.ts"
    );
    const location = {
      kind: "rclone" as const,
      remote: "nas",
      directory: "reuse-remote",
      target: "nas:reuse-remote",
    };
    const layout = remoteSessionLayout(location, {
      slug: "--reuse-remote--",
      filename: "reuse.jsonl",
    });
    const bodyText = `${JSON.stringify({ type: "session", version: 3, id: "reuse-id", cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "assistant", content: "reused-body-token" } })}\n`;
    const baseSummary: RemoteSummary = {
      version: REMOTE_SUMMARY_VERSION,
      id: "reuse-id",
      idPresent: true,
      idNegativeZero: false,
      name: null,
      cwd: "/project",
      parentSessionPath: null,
      parentPresent: false,
      firstEntryId: null,
      firstMessage: "original summary",
      created: "2025-01-01T00:00:00.000Z",
      modified: "2025-01-01T00:00:00.000Z",
      archivedAt: "2025-01-01T00:00:00.000Z",
      messageCount: 1,
      jsonl: { path: layout.jsonlRelative, size: Buffer.byteLength(bodyText) },
      companions: [],
    };
    const remote: RemoteSessionRef = {
      location,
      layout,
      summary: baseSummary,
      summaryFile: {
        size: 100,
        modTime: "2025-01-01T00:00:00.000Z",
      },
    };
    const record = {
      rawId: "reuse-id",
      titleText: "Reuse Title",
      info: {
        path: layout.jsonlPath,
        id: "reuse-id",
        cwd: "/project",
        name: undefined,
        parentSessionPath: undefined,
        created: new Date("2025-01-01T00:00:00.000Z"),
        modified: new Date("2025-01-01T00:00:00.000Z"),
        messageCount: 1,
        firstMessage: "",
        allMessagesText: "Reuse Title",
      },
      archived: true,
      archiveDate: new Date("2025-01-01T00:00:00.000Z"),
      actionable: true,
      observation:observationFor(remote as RemoteSessionRef),
    } as never;
    let freshSummary = baseSummary;
    let catSummaryCalls = 0;
    let statSummaryCalls = 0;
    let catStreamCalls = 0;
    let summaryFailure: Error | undefined;
    const client = {
      async stat(_path: string) {
        statSummaryCalls++;
        return {
          Size: Buffer.byteLength(JSON.stringify(freshSummary)),
          ModTime: "2025-01-01T00:00:00.000Z",
          IsDir: false,
        };
      },
      async cat(_path: string) {
        catSummaryCalls++;
        if (summaryFailure) throw summaryFailure;
        return JSON.stringify(freshSummary);
      },
      async catStream(
        _path: string,
        onChunk: (chunk: Buffer) => void,
      ) {
        catStreamCalls++;
        onChunk(Buffer.from(bodyText));
      },
    } as never;
    let now = 1_000;
    const cache = new BrowseSummaryCache({ now: () => now });
    const seedCache = () =>
      cache.store(location, layout, baseSummary, remote.summaryFile);
    assert.equal(seedCache(), true);
    markRemoteSummaryReused(remote, cache);
    const store = new FullTextStore({ remoteClient: client });
    assert.equal(await store.scan(record), "reused-body-token");
    assert.equal(catStreamCalls, 1);
    assert.equal(catSummaryCalls, 1);
    assert.equal(statSummaryCalls, 2);
    const round1 = store.beginVerificationRound();
    assert.equal(await store.verifyCachedRemote(record), true);
    assert.equal(store.markVerified(record, round1), true);
    assert.equal(store.isVerified(record), true);
    assert.equal(catSummaryCalls, 2);
    assert.equal(statSummaryCalls, 4);
    assert.equal(catStreamCalls, 1);

    // Same-fingerprint summary overwrite: cached body use must fail and drop
    // both the body association and the browse cache entry.
    freshSummary = { ...baseSummary, firstMessage: "changed summary" };
    now = 2_000;
    seedCache();
    assert.equal(cache.size, 1);
    await assert.rejects(
      store.verifyCachedRemote(record),
      (error: unknown) =>
        error instanceof RemoteSummaryUseError &&
        error.definite === true &&
        /changed since browsing/.test(error.message),
    );
    assert.equal(store.size, 0);
    assert.equal(store.isVerified(record), false);
    assert.equal(cache.size, 0);
    assert.equal(catStreamCalls, 1);
    // Body was cleared; a second queue verification does not read the summary
    // or body again and remains a miss until the body is re-scanned.
    assert.equal(await store.verifyCachedRemote(record), false);
    assert.equal(catSummaryCalls, 3);
    assert.equal(catStreamCalls, 1);

    // A fresh scan after failure re-reads the summary, rejects the changed
    // summary before any body stream, and succeeds only once the summary
    // matches again.
    await assert.rejects(
      store.scan(record),
      (error: unknown) =>
        error instanceof RemoteSummaryUseError && error.definite === true,
    );
    assert.equal(catStreamCalls, 1);
    assert.equal(store.size, 0);
    freshSummary = baseSummary;
    seedCache();
    assert.equal(await store.scan(record), "reused-body-token");
    assert.equal(catStreamCalls, 2);
    assert.equal(store.size, 1);

    // Transient summary read failure is retryable and also clears the cached
    // body/pass and browse entry.
    const round2 = store.beginVerificationRound();
    assert.equal(store.markVerified(record, round2), true);
    summaryFailure = new Error("network unavailable");
    seedCache();
    await assert.rejects(
      store.verifyCachedRemote(record),
      (error: unknown) =>
        error instanceof RemoteSummaryUseError &&
        error.definite === false &&
        /network unavailable/.test(error.message),
    );
    assert.equal(store.size, 0);
    assert.equal(store.isVerified(record), false);
    assert.equal(cache.size, 0);
    summaryFailure = undefined;
    seedCache();
    assert.equal(await store.scan(record), "reused-body-token");
    assert.equal(store.size, 1);
    assert.equal(catStreamCalls, 3);
  }));

test("cold remote scans compare reused summaries before reading bodies", async () =>
  env(async () => {
    const { remoteSessionLayout, REMOTE_SUMMARY_VERSION } = await import(
      "../../src/fork/storage/remote.ts"
    );
    const location = {
      kind: "rclone" as const,
      remote: "nas",
      directory: "cold-reuse-remote",
      target: "nas:cold-reuse-remote",
    };
    const layout = remoteSessionLayout(location, {
      slug: "--cold-reuse-remote--",
      filename: "cold.jsonl",
    });
    const bodyText = `${JSON.stringify({ type: "session", version: 3, id: "cold-id", cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "assistant", content: "cold-body-token" } })}\n`;
    const summary: RemoteSummary = {
      version: REMOTE_SUMMARY_VERSION,
      id: "cold-id",
      idPresent: true,
      idNegativeZero: false,
      name: null,
      cwd: "/project",
      parentSessionPath: null,
      parentPresent: false,
      firstEntryId: null,
      firstMessage: "cold summary",
      created: "2025-01-01T00:00:00.000Z",
      modified: "2025-01-01T00:00:00.000Z",
      archivedAt: "2025-01-01T00:00:00.000Z",
      messageCount: 1,
      jsonl: { path: layout.jsonlRelative, size: Buffer.byteLength(bodyText) },
      companions: [],
    };
    const remote: RemoteSessionRef = {
      location,
      layout,
      summary,
      summaryFile: {
        size: 100,
        modTime: "2025-01-01T00:00:00.000Z",
      },
    };
    const record = {
      rawId: "cold-id",
      titleText: "Cold Title",
      info: {
        path: layout.jsonlPath,
        id: "cold-id",
        cwd: "/project",
        name: undefined,
        parentSessionPath: undefined,
        created: new Date("2025-01-01T00:00:00.000Z"),
        modified: new Date("2025-01-01T00:00:00.000Z"),
        messageCount: 1,
        firstMessage: "",
        allMessagesText: "Cold Title",
      },
      archived: true,
      archiveDate: new Date("2025-01-01T00:00:00.000Z"),
      actionable: true,
      observation:observationFor(remote as RemoteSessionRef),
    } as never;
    let freshSummary: RemoteSummary = {
      ...summary,
      firstMessage: "overwritten",
    };
    let catStreamCalls = 0;
    const client = {
      async stat() {
        return {
          Size: Buffer.byteLength(JSON.stringify(freshSummary)),
          ModTime: "2025-01-01T00:00:00.000Z",
          IsDir: false,
        };
      },
      async cat() {
        return JSON.stringify(freshSummary);
      },
      async catStream(_path: string, onChunk: (chunk: Buffer) => void) {
        catStreamCalls++;
        onChunk(Buffer.from(bodyText));
      },
    } as never;
    const cache = new BrowseSummaryCache({ now: () => 1_000 });
    assert.equal(cache.store(location, layout, summary, remote.summaryFile), true);
    markRemoteSummaryReused(remote, cache);
    const store = new FullTextStore({ remoteClient: client });
    await assert.rejects(
      store.scan(record),
      (error: unknown) =>
        error instanceof RemoteSummaryUseError &&
        error.definite === true &&
        /changed since browsing/.test(error.message),
    );
    assert.equal(catStreamCalls, 0);
    assert.equal(store.size, 0);
    assert.equal(cache.size, 0);
    freshSummary = summary;
    assert.equal(await store.scan(record), "cold-body-token");
    assert.equal(catStreamCalls, 1);
    assert.equal(store.size, 1);
  }));

test("stale async verifyCachedRemote failures do not clear a newer pass for the same key", async () =>
  env(async () => {
    const { remoteSessionLayout, REMOTE_SUMMARY_VERSION } = await import(
      "../../src/fork/storage/remote.ts"
    );
    const location = {
      kind: "rclone" as const,
      remote: "nas",
      directory: "stale-verify-remote",
      target: "nas:stale-verify-remote",
    };
    const layout = remoteSessionLayout(location, {
      slug: "--stale-verify-remote--",
      filename: "stale.jsonl",
    });
    const bodyText = `${JSON.stringify({ type: "session", version: 3, id: "stale-id", cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "assistant", content: "stale-body-token" } })}\n`;
    const summary: RemoteSummary = {
      version: REMOTE_SUMMARY_VERSION,
      id: "stale-id",
      idPresent: true,
      idNegativeZero: false,
      name: null,
      cwd: "/project",
      parentSessionPath: null,
      parentPresent: false,
      firstEntryId: null,
      firstMessage: "stale summary",
      created: "2025-01-01T00:00:00.000Z",
      modified: "2025-01-01T00:00:00.000Z",
      archivedAt: "2025-01-01T00:00:00.000Z",
      messageCount: 1,
      jsonl: { path: layout.jsonlRelative, size: Buffer.byteLength(bodyText) },
      companions: [],
    };
    const summaryAttrs = {
      size: Buffer.byteLength(JSON.stringify(summary)),
      modTime: "2025-01-01T00:00:00.000Z",
    };
    const remote: RemoteSessionRef = {
      location,
      layout,
      summary,
      summaryFile: summaryAttrs,
    };
    const record = {
      rawId: "stale-id",
      titleText: "Stale Title",
      info: {
        path: layout.jsonlPath,
        id: "stale-id",
        cwd: "/project",
        name: undefined,
        parentSessionPath: undefined,
        created: new Date("2025-01-01T00:00:00.000Z"),
        modified: new Date("2025-01-01T00:00:00.000Z"),
        messageCount: 1,
        firstMessage: "",
        allMessagesText: "Stale Title",
      },
      archived: true,
      archiveDate: new Date("2025-01-01T00:00:00.000Z"),
      actionable: true,
      observation:observationFor(remote as RemoteSessionRef),
    } as never;
    let catStreamCalls = 0;
    let catCalls = 0;
    let startedFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      startedFirst = resolve;
    });
    let rejectFirst!: () => void;
    const firstGate = new Promise<void>((_resolve, reject) => {
      rejectFirst = () => reject(new Error("stale network failure"));
    });
    const client = {
      async stat() {
        return {
          Size: Buffer.byteLength(JSON.stringify(summary)),
          ModTime: "2025-01-01T00:00:00.000Z",
          IsDir: false,
        };
      },
      async cat() {
        catCalls++;
        if (catCalls === 1) {
          startedFirst();
          await firstGate;
        }
        return JSON.stringify(summary);
      },
      async catStream(_path: string, onChunk: (chunk: Buffer) => void) {
        catStreamCalls++;
        onChunk(Buffer.from(bodyText));
      },
    } as never;
    const store = new FullTextStore({ remoteClient: client });
    assert.equal(await store.scan(record), "stale-body-token");
    assert.equal(catStreamCalls, 1);
    const cache = new BrowseSummaryCache({ now: () => 1_000 });
    assert.equal(cache.store(location, layout, summary, summaryAttrs), true);
    markRemoteSummaryReused(remote, cache);

    const staleController = new AbortController();
    const stale = store.verifyCachedRemote(record, staleController.signal);
    await firstStarted;
    const fresh = store.verifyCachedRemote(record);
    assert.equal(await fresh, true);
    const round = store.beginVerificationRound();
    assert.equal(store.markVerified(record, round), true);
    assert.equal(store.isVerified(record), true);
    staleController.abort();
    rejectFirst();
    await assert.rejects(
      stale,
      (error: unknown) =>
        error instanceof Error && error.name === "AbortError",
    );
    assert.equal(store.size, 1);
    assert.equal(store.isVerified(record), true);
    assert.equal(store.verifyCached(record), true);
    assert.equal(cache.size, 1);
    assert.equal(catStreamCalls, 1);
  }));

test("late verifyCachedRemote completion does not revoke a newer same-fingerprint remote reference scan", async () =>
  env(async () => {
    const { remoteSessionLayout, REMOTE_SUMMARY_VERSION } = await import(
      "../../src/fork/storage/remote.ts"
    );
    const location = {
      kind: "rclone" as const,
      remote: "nas",
      directory: "late-verify-remote",
      target: "nas:late-verify-remote",
    };
    const layout = remoteSessionLayout(location, {
      slug: "--late-verify-remote--",
      filename: "late.jsonl",
    });
    const bodyText = `${JSON.stringify({ type: "session", version: 3, id: "late-id", cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "assistant", content: "late-body-token" } })}\n`;
    const summary: RemoteSummary = {
      version: REMOTE_SUMMARY_VERSION,
      id: "late-id",
      idPresent: true,
      idNegativeZero: false,
      name: null,
      cwd: "/project",
      parentSessionPath: null,
      parentPresent: false,
      firstEntryId: null,
      firstMessage: "late summary",
      created: "2025-01-01T00:00:00.000Z",
      modified: "2025-01-01T00:00:00.000Z",
      archivedAt: "2025-01-01T00:00:00.000Z",
      messageCount: 1,
      jsonl: { path: layout.jsonlRelative, size: Buffer.byteLength(bodyText) },
      companions: [],
    };
    const summaryText = JSON.stringify(summary);
    const summaryAttrs = {
      size: Buffer.byteLength(summaryText),
      modTime: "2025-01-01T00:00:00.000Z",
    };
    const makeRemote = (): RemoteSessionRef => ({
      location,
      layout,
      summary,
      summaryFile: summaryAttrs,
    });
    const makeRecord = (remote: RemoteSessionRef) =>
      ({
        rawId: "late-id",
        titleText: "Late Title",
        info: {
          path: layout.jsonlPath,
          id: "late-id",
          cwd: "/project",
          name: undefined,
          parentSessionPath: undefined,
          created: new Date("2025-01-01T00:00:00.000Z"),
          modified: new Date("2025-01-01T00:00:00.000Z"),
          messageCount: 1,
          firstMessage: "",
          allMessagesText: "Late Title",
        },
        archived: true,
        archiveDate: new Date("2025-01-01T00:00:00.000Z"),
        actionable: true,
        observation:observationFor(remote as RemoteSessionRef),
      }) as never;

    for (const outcome of ["success", "failure"] as const) {
      let catStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        catStarted = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let verifyCatCalls = 0;
      let catStreamCalls = 0;
      const client = {
        async stat() {
          return {
            Size: summaryAttrs.size,
            ModTime: summaryAttrs.modTime,
            IsDir: false,
          };
        },
        async cat() {
          verifyCatCalls++;
          catStarted();
          await gate;
          if (outcome === "failure") throw new Error("late summary failure");
          return summaryText;
        },
        async catStream(_path: string, onChunk: (chunk: Buffer) => void) {
          catStreamCalls++;
          onChunk(Buffer.from(bodyText));
        },
      } as never;
      const store = new FullTextStore({ remoteClient: client });
      const remoteOld = makeRemote();
      const recordOld = makeRecord(remoteOld);
      assert.equal(await store.scan(recordOld), "late-body-token");
      assert.equal(catStreamCalls, 1);
      const cache = new BrowseSummaryCache({ now: () => 1_000 });
      assert.equal(cache.store(location, layout, summary, summaryAttrs), true);
      markRemoteSummaryReused(remoteOld, cache);

      const oldVerification = store.verifyCachedRemote(recordOld);
      await started;
      const remoteNew = makeRemote();
      const recordNew = makeRecord(remoteNew);
      assert.notEqual(remoteNew, remoteOld);
      const round = store.beginVerificationRound();
      assert.equal(await store.scan(recordNew), "late-body-token");
      assert.equal(store.markVerified(recordNew, round), true);
      assert.equal(store.isVerified(recordNew), true);
      assert.equal(store.size, 1);

      release();
      if (outcome === "success") {
        assert.equal(await oldVerification, false);
      } else {
        await assert.rejects(
          oldVerification,
          (error: unknown) =>
            error instanceof RemoteSummaryUseError && error.definite === false,
        );
      }
      assert.equal(verifyCatCalls, 1);
      assert.equal(catStreamCalls, 2);
      assert.equal(store.size, 1);
      assert.equal(store.isVerified(recordNew), true);
      assert.equal(store.verifyCached(recordNew), true);
      assert.match(
        store.projectVerified([recordNew], true)[0]!.info.allMessagesText,
        /late-body-token/,
      );
      assert.equal(cache.size, 1);
    }
  }));

test("forgetting an old remote reference revokes only its in-flight scan and preserves a same-fingerprint successor", async () =>
  env(async () => {
    const { remoteSessionLayout, REMOTE_SUMMARY_VERSION } = await import(
      "../../src/fork/storage/remote.ts"
    );
    const location = {
      kind: "rclone" as const,
      remote: "nas",
      directory: "revoke-inflight-remote",
      target: "nas:revoke-inflight-remote",
    };
    const layout = remoteSessionLayout(location, {
      slug: "--revoke-inflight-remote--",
      filename: "revoke.jsonl",
    });
    const bodyText = `${JSON.stringify({ type: "session", version: 3, id: "revoke-id", cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "assistant", content: "stale-body-token" } })}\n`;
    const summary: RemoteSummary = {
      version: REMOTE_SUMMARY_VERSION,
      id: "revoke-id",
      idPresent: true,
      idNegativeZero: false,
      name: null,
      cwd: "/project",
      parentSessionPath: null,
      parentPresent: false,
      firstEntryId: null,
      firstMessage: "revoke summary",
      created: "2025-01-01T00:00:00.000Z",
      modified: "2025-01-01T00:00:00.000Z",
      archivedAt: "2025-01-01T00:00:00.000Z",
      messageCount: 1,
      jsonl: { path: layout.jsonlRelative, size: Buffer.byteLength(bodyText) },
      companions: [],
    };
    const summaryAttrs = {
      size: Buffer.byteLength(JSON.stringify(summary)),
      modTime: "2025-01-01T00:00:00.000Z",
    };
    const makeRemote = (): RemoteSessionRef => ({
      location,
      layout,
      summary,
      summaryFile: summaryAttrs,
    });
    const makeRecord = (remote: RemoteSessionRef) =>
      ({
        rawId: "revoke-id",
        titleText: "Revoke Title",
        info: {
          path: layout.jsonlPath,
          id: "revoke-id",
          cwd: "/project",
          name: undefined,
          parentSessionPath: undefined,
          created: new Date("2025-01-01T00:00:00.000Z"),
          modified: new Date("2025-01-01T00:00:00.000Z"),
          messageCount: 1,
          firstMessage: "",
          allMessagesText: "Revoke Title",
        },
        archived: true,
        archiveDate: new Date("2025-01-01T00:00:00.000Z"),
        actionable: true,
        observation:observationFor(remote as RemoteSessionRef),
      }) as never;

    let catStreamCalls = 0;
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    let secondStarted!: () => void;
    const secondStartedPromise = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const client = {
      async stat() {
        return {
          Size: summaryAttrs.size,
          ModTime: summaryAttrs.modTime,
          IsDir: false,
        };
      },
      async cat() {
        return JSON.stringify(summary);
      },
      async catStream(_path: string, onChunk: (chunk: Buffer) => void) {
        catStreamCalls++;
        if (catStreamCalls === 1) {
          firstStarted();
          await firstGate;
        } else {
          secondStarted();
          await secondGate;
        }
        onChunk(Buffer.from(bodyText));
      },
    } as never;
    const store = new FullTextStore({ remoteClient: client });

    const remoteOld = makeRemote();
    const recordOld = makeRecord(remoteOld);
    const oldScan = store.scan(recordOld);
    await firstStartedPromise;
    store.forgetRemoteBody(observationFor(remoteOld));
    releaseFirst();
    assert.equal(await oldScan, undefined);
    assert.equal(store.size, 0);

    const remoteNew = makeRemote();
    const recordNew = makeRecord(remoteNew);
    assert.notEqual(remoteNew, remoteOld);
    const newScan = store.scan(recordNew);
    await secondStartedPromise;
    // Forgetting the old reference must leave the newer same-fingerprint
    // reference's in-flight scan alive.
    store.forgetRemoteBody(observationFor(remoteOld));
    releaseSecond();
    assert.equal(await newScan, "stale-body-token");
    assert.equal(store.size, 1);
    const round = store.beginVerificationRound();
    assert.equal(store.markVerified(recordNew, round), true);
    assert.equal(store.isVerified(recordNew), true);
    assert.match(
      store.projectVerified([recordNew], true)[0]!.info.allMessagesText,
      /stale-body-token/,
    );
  }));
