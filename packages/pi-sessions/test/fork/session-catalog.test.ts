import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";
import { ARCHIVE_DIR_ENV, ArchiveConfigError } from "../../src/fork/storage/config.ts";
import { SessionCatalog } from "../../src/fork/session-catalog.ts";
import { clearLiteCache } from "../../src/fork/lite-session-info.ts";
import { setReadProbe, type ProbeEvent } from "../../src/fork/io-probe.ts";
import { cwdDirName } from "../../src/paths.ts";
import { matchScore, parseQuery } from "../../src/search.ts";

function fixture(file: string, id: unknown, text = "hello"): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(
    file,
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        timestamp: "2025-01-01T00:00:00.000Z",
        cwd: "/project",
      }),
      JSON.stringify({
        type: "message",
        id: "m",
        timestamp: "2025-01-02T00:00:00.000Z",
        message: { role: "user", content: text },
      }),
    ].join("\n") + "\n",
  );
}

test("catalog scopes, cache and strict raw IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const slug = cwdDirName("/project");
  try {
    fixture(join(dir, "sessions", slug, "a.jsonl"), 7);
    fixture(join(dir, "sessions", slug, "b.jsonl"), "7");
    fixture(join(dir, "sessions-archive", slug, "c.jsonl"), "archived");
    fixture(join(dir, "sessions", "other", "d.jsonl"), "other");
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const catalog = new SessionCatalog();
      const current = await catalog.load("current", "/project", {
        sources: ["live"],
      });
      assert.deepEqual(current.map((r) => r.rawId).sort(), [7, "7"].sort());
      assert.ok(current.every((r) => r.info.id === "7"));
      assert.ok(
        current.every(
          (r) => matchScore(r.info, parseQuery('"7"')) !== undefined,
        ),
      );
      assert.ok(
        current.every(
          (r) => r.titleText === "hello" && r.info.allMessagesText === "hello",
        ),
      );
      const all = await catalog.load("all", "/project", {
        sources: ["live", "archive"],
      });
      assert.equal(all.length, 4);
      events.length = 0;
      assert.equal(
        (await catalog.load("current", "/project", { sources: ["live"] }))
          .length,
        2,
      );
      assert.equal(events.filter((e) => e.kind === "readdir").length, 0);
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

test("archived filter hides matching valid twins but keeps other IDs and headerless tails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-twins-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const slug = cwdDirName("/project");
  try {
    for (const [name, id] of [
      ["equal", "same"],
      ["different", "archived"],
      ["tail", "tail-id"],
    ] as const)
      fixture(join(dir, "sessions-archive", slug, `${name}.jsonl`), id);
    fixture(join(dir, "sessions", slug, "equal.jsonl"), "same");
    fixture(join(dir, "sessions", slug, "different.jsonl"), "live");
    writeFileSync(
      join(dir, "sessions", slug, "tail.jsonl"),
      JSON.stringify({
        type: "message",
        message: { role: "user", content: "tail" },
      }) + "\n",
    );
    const catalog = new SessionCatalog();
    const records = await catalog.load("current", "/project", {
      sources: ["archive"],
      archiveFilter: "archived",
    });
    assert.deepEqual(records.map((r) => r.rawId).sort(), [
      "archived",
      "tail-id",
    ]);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file archive root warns and preserves live catalog results; an absent root stays allowed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-file-archive-root-"));
  const oldAgent = process.env.PI_CODING_AGENT_DIR;
  const oldArchive = process.env[ARCHIVE_DIR_ENV];
  process.env.PI_CODING_AGENT_DIR = dir;
  const slug = cwdDirName("/project");
  try {
    const live = join(dir, "sessions", slug, "live.jsonl");
    fixture(live, "live-id");
    const archiveFile = join(dir, "archive-file");
    writeFileSync(archiveFile, "not a directory");
    process.env[ARCHIVE_DIR_ENV] = archiveFile;
    const warnings: string[] = [];
    const records = await new SessionCatalog().load("current", "/project", {
      sources: ["live", "archive"],
      onWarning: (warning) => warnings.push(warning),
    });
    assert.deepEqual(records.map((record) => record.info.path), [live]);
    assert.ok(warnings.some((warning) => /Failed to load archive sessions/.test(warning) && /must be a directory/i.test(warning)));
    await assert.rejects(
      new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      }),
      ArchiveConfigError,
    );

    const missing = join(dir, "missing-archive");
    process.env[ARCHIVE_DIR_ENV] = missing;
    const missingWarnings: string[] = [];
    const missingRootRecords = await new SessionCatalog().load("current", "/project", {
      sources: ["live", "archive"],
      onWarning: (warning) => missingWarnings.push(warning),
    });
    assert.deepEqual(missingRootRecords.map((record) => record.info.path), [live]);
    assert.deepEqual(missingWarnings, []);
  } finally {
    clearLiteCache();
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgent;
    if (oldArchive === undefined) delete process.env[ARCHIVE_DIR_ENV];
    else process.env[ARCHIVE_DIR_ENV] = oldArchive;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("overlapping roots fail closed before enumeration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-roots-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    mkdirSync(join(dir, "sessions-archive"));
    symlinkSync(join(dir, "sessions-archive"), join(dir, "sessions"));
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      await assert.rejects(
        new SessionCatalog().load("all", "/project"),
        /overlap/,
      );
    } finally {
      stop();
    }
    assert.equal(
      events.filter((e) => e.kind === "readdir" || e.kind === "scan").length,
      0,
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same-slug duplicate IDs select physical then lexical path, with aliases isolated to their tree", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-alias-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions");
    const archive = join(dir, "sessions-archive");
    fixture(join(live, "B", "z.jsonl"), "duplicate");
    fixture(join(live, "B", "a.jsonl"), "duplicate");
    fixture(join(archive, "C", "external.jsonl"), "external");
    mkdirSync(join(live, "A"), { recursive: true });
    symlinkSync(join(live, "B", "z.jsonl"), join(live, "A", "x.jsonl"));
    symlinkSync(join(live, "B", "a.jsonl"), join(live, "A", "y.jsonl"));
    symlinkSync(join(live, "B", "a.jsonl"), join(live, "A", "w.jsonl"));
    symlinkSync(
      join(archive, "C", "external.jsonl"),
      join(live, "A", "cross.jsonl"),
    );
    symlinkSync(join(archive, "C"), join(live, "cross-slug"));
    symlinkSync(join(live, "B"), join(live, "alias"));
    const catalog = new SessionCatalog();
    for (let i = 0; i < 2; i++) {
      const records = await catalog.load("all", "/project", {
        sources: ["live"],
      });
      assert.equal(records.length, 1);
      assert.equal(records[0]?.info.path, join(live, "A", "w.jsonl"));
    }
    catalog.forget([join(live, "B", "a.jsonl")]);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("aborted catalog loads stop publishing after the progress callback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-cancel-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project");
    for (let i = 0; i < 40; i++)
      fixture(
        join(dir, "sessions", slug, `${String(i).padStart(2, "0")}.jsonl`),
        `id-${i}`,
      );
    const controller = new AbortController();
    let publications = 0;
    await assert.rejects(
      new SessionCatalog().load("current", "/project", {
        sources: ["live"],
        signal: controller.signal,
        onProgress: () => {
          publications++;
          controller.abort();
        },
      }),
      { name: "AbortError" },
    );
    assert.equal(publications, 1);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a FIFO parent is not opened and parent identity probes remain bounded", async () => {
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "catalog-fifo-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project");
    const base = join(dir, "sessions", slug);
    mkdirSync(base, { recursive: true });
    const parent = join(base, "parent.jsonl");
    assert.equal(spawnSync("mkfifo", [parent]).status, 0);
    const child = join(base, "child.jsonl");
    writeFileSync(
      child,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "child",
          timestamp: "2025-01-01",
          cwd: "/project",
          parentSession: parent,
        }),
        JSON.stringify({
          type: "message",
          id: "m",
          message: { role: "user", content: "hi" },
        }),
      ].join("\n") + "\n",
    );
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
      });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.relation, "subagent");
      assert.equal(
        events.filter(
          (e) =>
            e.path === parent &&
            (e.kind === "readStart" || e.kind === "firstEntry"),
        ).length,
        0,
      );
      assert.ok(
        events
          .filter((e) => e.kind === "firstEntry")
          .every(
            (e) =>
              e.kind !== "firstEntry" || e.offset + e.length <= 4 * 1024 * 1024,
          ),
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

test("forgetting a touched physical path invalidates all cached alias slugs", async () => {
  const { unlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "catalog-forget-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions");
    const target = join(live, "B", "target.jsonl");
    fixture(target, "id");
    mkdirSync(join(live, "A"), { recursive: true });
    symlinkSync(target, join(live, "A", "alias.jsonl"));
    const catalog = new SessionCatalog();
    const first = await catalog.load("all", "/project", { sources: ["live"] });
    assert.equal(first.length, 1);
    unlinkSync(target);
    catalog.forget([target]);
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      assert.deepEqual(
        await catalog.load("all", "/project", { sources: ["live"] }),
        [],
      );
      const dirs = events
        .filter((e) => e.kind === "readdir")
        .map((e) => e.path);
      assert.ok(dirs.includes(join(live, "A")));
      assert.ok(dirs.includes(join(live, "B")));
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

test("external parent is probed, but a cross-tree parent alias is not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-parent-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions", cwdDirName("/project"));
    const external = join(dir, "external", "parent.jsonl");
    fixture(external, "external");
    const archiveParent = join(
      dir,
      "sessions-archive",
      "other",
      "parent.jsonl",
    );
    fixture(archiveParent, "archive-parent");
    mkdirSync(base, { recursive: true });
    const unsafe = join(base, "linked.jsonl");
    symlinkSync(archiveParent, unsafe);
    for (const [name, parent] of [
      ["external", external],
      ["unsafe", unsafe],
    ]) {
      writeFileSync(
        join(base, `${name}.jsonl`),
        [
          JSON.stringify({
            type: "session",
            version: 3,
            id: name,
            timestamp: "2025-01-01",
            cwd: "/project",
            parentSession: parent,
          }),
          JSON.stringify({
            type: "message",
            id: "m",
            message: { role: "user", content: "hi" },
          }),
        ].join("\n") + "\n",
      );
    }
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
      });
      assert.equal(rows.find((r) => r.rawId === "external")?.relation, "fork");
      assert.equal(
        rows.find((r) => r.rawId === "unsafe")?.relation,
        "subagent",
      );
      assert.ok(
        events.some((e) => e.path === external && e.kind === "firstEntry"),
      );
      assert.equal(
        events.filter(
          (e) =>
            e.path === unsafe &&
            (e.kind === "readStart" || e.kind === "firstEntry"),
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

test("live rows retain direct external-parent first-entry reads with a remote archive configured", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-rclone-external-parent-"));
  const oldAgent = process.env.PI_CODING_AGENT_DIR;
  const oldArchive = process.env[ARCHIVE_DIR_ENV];
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env[ARCHIVE_DIR_ENV] = "rclone://nas/pi-sessions";
  try {
    const slug = cwdDirName("/project");
    const live = join(dir, "sessions", slug);
    const external = join(dir, "external", "ordinary-parent.jsonl");
    fixture(external, "external");
    const foreignManaged = join(
      dir,
      "other-agent",
      "sessions",
      slug,
      "foreign-parent.jsonl",
    );
    fixture(foreignManaged, "foreign");
    const child = join(live, "child.jsonl");
    const foreignChild = join(live, "foreign-child.jsonl");
    mkdirSync(live, { recursive: true });
    writeFileSync(
      child,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "child",
          timestamp: "2025-01-01",
          cwd: "/project",
          parentSession: external,
        }),
        JSON.stringify({
          type: "message",
          id: "m",
          message: { role: "user", content: "child" },
        }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      foreignChild,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "foreign-child",
          timestamp: "2025-01-01",
          cwd: "/project",
          parentSession: foreignManaged,
        }),
        JSON.stringify({
          type: "message",
          id: "m",
          message: { role: "user", content: "foreign child" },
        }),
      ].join("\n") + "\n",
    );
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((event) => events.push(event));
    const calls: string[] = [];
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
        remoteClient: {
          lsjson: async () => {
            calls.push("lsjson");
            return [];
          },
          cat: async () => {
            calls.push("cat");
            return Buffer.alloc(0);
          },
        } as never,
      });
      assert.equal(rows.find((row) => row.rawId === "child")?.relation, "fork");
      assert.ok(
        events.some((event) => event.path === external && event.kind === "firstEntry"),
      );
      assert.equal(
        events.some((event) => event.path === foreignManaged && event.kind === "firstEntry"),
        false,
      );
      assert.deepEqual(calls, []);
      for (const offline of [false, true]) {
        const mixed = await new SessionCatalog().load("current", "/project", {
          sources: ["live", "archive"],
          archiveFilter: "all",
          remoteClient: {
            lsjson: async () => {
              if (offline) throw new Error("offline");
              return [];
            },
            cat: async () => Buffer.alloc(0),
          } as never,
        });
        assert.equal(mixed.find((row) => row.rawId === "child")?.relation, "fork");
        assert.equal(mixed.find((row) => row.rawId === "foreign-child")?.relation, undefined);
      }
    } finally {
      stop();
    }
  } finally {
    clearLiteCache();
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgent;
    if (oldArchive === undefined) delete process.env[ARCHIVE_DIR_ENV];
    else process.env[ARCHIVE_DIR_ENV] = oldArchive;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("warm cache preserves a snapshot until a retargeted alias is invalidated", async () => {
  const { unlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "catalog-retarget-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions");
    fixture(join(live, "B", "x.jsonl"), "old");
    fixture(join(live, "C", "x.jsonl"), "new");
    const alias = join(live, cwdDirName("/project"));
    symlinkSync(join(live, "B"), alias);
    const catalog = new SessionCatalog();
    assert.equal(
      (await catalog.load("current", "/project", { sources: ["live"] }))[0]
        ?.rawId,
      "old",
    );
    unlinkSync(alias);
    symlinkSync(join(live, "C"), alias);
    assert.equal(
      (await catalog.load("current", "/project", { sources: ["live"] }))[0]
        ?.rawId,
      "old",
    );
    catalog.forget([join(alias, "x.jsonl")]);
    assert.equal(
      (await catalog.load("current", "/project", { sources: ["live"] }))[0]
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

test("catalog rejects headerless and malformed message records", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-invalid-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    fixture(join(base, "good.jsonl"), "good");
    writeFileSync(
      join(base, "headerless.jsonl"),
      JSON.stringify({
        type: "message",
        message: { role: "user", content: "tail" },
      }) + "\n",
    );
    writeFileSync(
      join(base, "bad.jsonl"),
      JSON.stringify({
        type: "session",
        id: "bad",
        timestamp: "2025-01-01",
        cwd: "/project",
      }) +
        "\n" +
        JSON.stringify({ type: "message" }) +
        "\n",
    );
    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["live"],
    });
    assert.deepEqual(
      rows.map((r) => r.rawId),
      ["good"],
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("all scope chooses earlier slug before realpath when duplicate IDs tie", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-slugs-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions");
    fixture(join(live, "Z", "x.jsonl"), "same");
    fixture(join(live, "Y", "x.jsonl"), "same");
    symlinkSync(join(live, "Z"), join(live, "A"));
    symlinkSync(join(live, "Y"), join(live, "B"));
    const catalog = new SessionCatalog();
    for (let i = 0; i < 2; i++)
      assert.equal(
        (await catalog.load("all", "/project", { sources: ["live"] }))[0]?.info
          .path,
        join(live, "A", "x.jsonl"),
      );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archive rows remain visible when the live slug points into archive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-cross-slug-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project");
    const archived = join(dir, "sessions-archive", slug);
    fixture(join(archived, "x.jsonl"), "same");
    mkdirSync(join(dir, "sessions"), { recursive: true });
    symlinkSync(archived, join(dir, "sessions", slug));
    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
      archiveFilter: "archived",
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.rawId, "same");
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a no-writer FIFO twin is never opened during archive filtering", async () => {
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "catalog-fifo-twin-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project");
    fixture(join(dir, "sessions-archive", slug, "x.jsonl"), "id");
    const live = join(dir, "sessions", slug);
    mkdirSync(live, { recursive: true });
    const twin = join(live, "x.jsonl");
    assert.equal(spawnSync("mkfifo", [twin]).status, 0);
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
        archiveFilter: "archived",
      });
      assert.equal(rows.length, 1);
      assert.equal(
        events.filter(
          (e) =>
            e.path === twin && (e.kind === "readStart" || e.kind === "header"),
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

test("roots nested through symlinks are refused in either direction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-nested-roots-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    mkdirSync(join(dir, "sessions", "inner"), { recursive: true });
    symlinkSync(join(dir, "sessions", "inner"), join(dir, "sessions-archive"));
    await assert.rejects(
      new SessionCatalog().load("all", "/project"),
      /overlap/,
    );
    rmSync(join(dir, "sessions-archive"));
    rmSync(join(dir, "sessions"), { recursive: true });
    mkdirSync(join(dir, "sessions-archive", "inner"), { recursive: true });
    symlinkSync(join(dir, "sessions-archive", "inner"), join(dir, "sessions"));
    await assert.rejects(
      new SessionCatalog().load("all", "/project"),
      /overlap/,
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadSessions reuses catalog snapshots across current and all scopes", async () => {
  const { loadSessions } = await import("../../src/sessions.ts");
  const dir = mkdtempSync(join(tmpdir(), "catalog-seam-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions");
    const current = join(live, cwdDirName("/project"));
    const other = join(live, "other");
    fixture(join(current, "a.jsonl"), "a");
    fixture(join(other, "b.jsonl"), "b");
    fixture(
      join(dir, "sessions-archive", cwdDirName("/project"), "c.jsonl"),
      "c",
    );
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const catalog = new SessionCatalog();
      assert.equal(
        (
          await loadSessions("current", "/project", {
            catalog,
            sources: ["live"],
          })
        ).length,
        1,
      );
      events.length = 0;
      assert.equal(
        (await loadSessions("all", "/project", { catalog, sources: ["live"] }))
          .length,
        2,
      );
      assert.equal(
        events.filter((e) => e.kind === "readdir" && e.path === current).length,
        0,
      );
      assert.equal(
        events.filter((e) => e.kind === "readdir" && e.path === other).length,
        1,
      );
      events.length = 0;
      assert.equal(
        (
          await loadSessions("current", "/project", {
            catalog,
            sources: ["live"],
          })
        ).length,
        1,
      );
      assert.equal(events.filter((e) => e.kind === "readdir").length, 0);
      assert.equal((await loadSessions("current", "/project")).length, 2);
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

test("injected mutation results invalidate affected slugs but preserve no-op snapshots", async () => {
  const { invalidateCatalog } = await import(
    "../../src/fork/catalog-invalidation.ts"
  );
  const { beginMutation } = await import("../../src/fork/mutation-log.ts");
  const dir = mkdtempSync(join(tmpdir(), "catalog-mutation-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions");
    const a = join(live, "A", "a.jsonl");
    const b = join(live, "B", "b.jsonl");
    fixture(a, "a");
    fixture(b, "b");
    const catalog = new SessionCatalog();
    await catalog.load("all", "/project", { sources: ["live"] });
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const noOp = beginMutation();
      noOp.noteWriteIntent(a);
      invalidateCatalog(catalog, noOp.endMutation());
      await catalog.load("all", "/project", { sources: ["live"] });
      assert.equal(events.filter((e) => e.kind === "readdir").length, 0);
      events.length = 0;
      const changed = beginMutation();
      changed.recordTouched(a);
      invalidateCatalog(catalog, changed.endMutation());
      await catalog.load("all", "/project", { sources: ["live"] });
      assert.equal(
        events.filter((e) => e.kind === "readdir" && e.path === join(live, "A"))
          .length,
        1,
      );
      assert.equal(
        events.filter((e) => e.kind === "readdir" && e.path === join(live, "B"))
          .length,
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

test("directory-only partial changes invalidate just the target membership", async () => {
  const { invalidateCatalog } = await import(
    "../../src/fork/catalog-invalidation.ts"
  );
  const { beginMutation } = await import("../../src/fork/mutation-log.ts");
  const dir = mkdtempSync(join(tmpdir(), "catalog-mkdir-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions");
    const archive = join(dir, "sessions-archive");
    fixture(join(live, "A", "a.jsonl"), "a");
    mkdirSync(archive, { recursive: true });
    const catalog = new SessionCatalog();
    await catalog.load("all", "/project");
    const newSlug = join(archive, "A");
    mkdirSync(newSlug);
    const mutation = beginMutation();
    mutation.recordTouched(newSlug);
    mutation.markPartial();
    invalidateCatalog(catalog, mutation.endMutation(), [
      join(live, "A", "a.jsonl"),
    ]);
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      await catalog.load("all", "/project");
      assert.equal(
        events.filter((e) => e.kind === "readdir" && e.path === live).length,
        0,
      );
      assert.equal(
        events.filter((e) => e.kind === "readdir" && e.path === join(live, "A"))
          .length,
        0,
      );
      assert.equal(
        events.filter((e) => e.kind === "readdir" && e.path === archive).length,
        1,
      );
      assert.equal(
        events.filter((e) => e.kind === "readdir" && e.path === newSlug).length,
        1,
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

test("retargeted slug retains the snapshot until invalidation", async () => {
  const { unlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "retarget-membership-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions");
    fixture(join(live, "B", "old.jsonl"), "old");
    fixture(join(live, "C", "new.jsonl"), "new");
    const alias = join(live, cwdDirName("/project"));
    symlinkSync(join(live, "B"), alias);
    const catalog = new SessionCatalog();
    assert.equal(
      (await catalog.load("current", "/project", { sources: ["live"] }))[0]
        ?.rawId,
      "old",
    );
    unlinkSync(alias);
    symlinkSync(join(live, "C"), alias);
    const rows = await catalog.load("current", "/project", {
      sources: ["live"],
    });
    assert.deepEqual(
      rows.map((r) => r.rawId),
      ["old"],
    );
    catalog.forget([join(alias, "old.jsonl")]);
    const refreshed = await catalog.load("current", "/project", {
      sources: ["live"],
    });
    assert.deepEqual(
      refreshed.map((r) => r.rawId),
      ["new"],
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a directory moved to the excluded tree after fd pinning is never enumerated", async () => {
  const { renameSync, default: fs } = await import("node:fs"),
    { syncBuiltinESMExports } = await import("node:module"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const originalReaddir = fs.readdirSync;
  let actualExcludedReads = 0;
  const dir = mkdtempSync(join(tmpdir(), "pinned-directory-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      source = join(dir, "sessions", slug),
      target = join(dir, "sessions-archive", "moved");
    fixture(join(source, "x.jsonl"), "id");
    mkdirSync(dirname(target), { recursive: true });
    let moved = false;
    const events: ProbeEvent[] = [];
    const stopRead = setReadProbe((e) => events.push(e));
    fs.readdirSync = ((
      path: import("node:fs").PathLike,
      ...args: unknown[]
    ) => {
      try {
        if (fs.realpathSync(path) === target) actualExcludedReads++;
      } catch {
        /* missing path is not the excluded directory */
      }
      return (originalReaddir as Function)(path, ...args);
    }) as typeof fs.readdirSync;
    syncBuiltinESMExports();
    const stopGuard = setGuardProbe((e) => {
      if (!moved && e.kind === "directory-before-check" && e.path === source) {
        moved = true;
        renameSync(source, target);
      }
    });
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
      });
      assert.equal(moved, true);
      assert.deepEqual(rows, []);
      assert.equal(
        events.filter((e) => e.kind === "readdir" && e.path === source).length,
        0,
      );
      assert.equal(events.filter((e) => e.kind === "scan").length, 0);
      assert.equal(actualExcludedReads, 0);
    } finally {
      fs.readdirSync = originalReaddir;
      syncBuiltinESMExports();
      stopGuard();
      stopRead();
    }
  } finally {
    fs.readdirSync = originalReaddir;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("active catalog refuses a directory moved into archive before the first file read", async () => {
  const { renameSync, symlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "scan-tree-race-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const slug = cwdDirName("/project"),
      source = join(dir, "sessions", slug),
      moved = join(dir, "sessions-archive", "moved"),
      file = join(source, "x.jsonl");
    fixture(file, "id");
    mkdirSync(dirname(moved), { recursive: true });
    let swapped = false;
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
        readBlock: async (read) => {
          if (!swapped) {
            swapped = true;
            renameSync(source, moved);
            symlinkSync(moved, source);
          }
          return read();
        },
      });
      assert.equal(swapped, true);
      assert.deepEqual(rows, []);
      assert.equal(
        events.filter((e) => e.path === file && e.kind === "readStart").length,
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

test("a parent reached via a managed slug symlink to outside is unavailable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "outside-slug-parent-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const base = join(dir, "sessions", cwdDirName("/project")),
      external = join(dir, "outside"),
      alias = join(dir, "sessions", "B"),
      parent = join(alias, "p.jsonl"),
      child = join(base, "c.jsonl");
    fixture(join(external, "p.jsonl"), "parent");
    mkdirSync(base, { recursive: true });
    symlinkSync(external, alias);
    writeFileSync(
      child,
      `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: "/project", timestamp: "2025-01-01", parentSession: parent })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: "child" } })}\n`,
    );
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
      });
      assert.equal(rows[0]?.relation, "subagent");
      assert.equal(
        events.filter(
          (e) =>
            e.path === parent &&
            (e.kind === "firstEntry" || e.kind === "readStart"),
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

test("active catalog does not actually enumerate archive after approved slug retarget", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module"),
    { setGuardProbe } = await import("../../src/fork/guard-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "readdir-retarget-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const original = fs.readdirSync;
  let excluded = 0;
  try {
    const slug = cwdDirName("/project"),
      source = join(dir, "sessions", slug),
      target = join(dir, "sessions-archive", "other");
    fixture(join(source, "x.jsonl"), "live");
    fixture(join(target, "z.jsonl"), "archive");
    let swapped = false;
    const stop = setGuardProbe((e) => {
      if (!swapped && e.kind === "directory-before-open" && e.path === source) {
        swapped = true;
        fs.renameSync(source, `${source}.old`);
        fs.symlinkSync(target, source);
      }
    });
    fs.readdirSync = ((
      path: import("node:fs").PathLike,
      ...args: unknown[]
    ) => {
      try {
        if (fs.realpathSync(path) === target) excluded++;
      } catch {
        /* absent paths are not the excluded directory */
      }
      return (original as Function)(path, ...args);
    }) as typeof fs.readdirSync;
    syncBuiltinESMExports();
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
      });
      assert.equal(swapped, true);
      assert.deepEqual(rows, []);
      assert.equal(excluded, 0);
    } finally {
      stop();
      fs.readdirSync = original;
      syncBuiltinESMExports();
    }
  } finally {
    fs.readdirSync = original;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("header without ID remains safe for words and quoted phrases in active records", async () => {
  const dir = mkdtempSync(join(tmpdir(), "missing-id-title-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      '{"type":"session","version":3,"cwd":"/project","timestamp":"2025-01-01"}\n{"type":"message","id":"m","message":{"role":"user","content":"hello world"}}\n',
    );
    const rows = await new SessionCatalog().load("current", "/project", {
      sources: ["live"],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.rawId, undefined);
    assert.doesNotThrow(() =>
      matchScore(rows[0]!.info, parseQuery('"hello world"')),
    );
    assert.notEqual(matchScore(rows[0]!.info, parseQuery("hello")), undefined);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same picker snapshot ignores external live appends without content scans", async () => {
  const { appendFileSync } = await import("node:fs");
  const { setReadProbe } = await import("../../src/fork/io-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "catalog-snapshot-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const file = join(dir, "sessions", cwdDirName("/project"), "x.jsonl");
    fixture(file, "old");
    const catalog = new SessionCatalog();
    const before = await catalog.load("current", "/project", {
      sources: ["live"],
    });
    appendFileSync(
      file,
      JSON.stringify({
        type: "message",
        id: "appended",
        message: { role: "user", content: "external" },
      }) + "\n",
    );
    const events: string[] = [];
    const stop = setReadProbe((e) => {
      if (e.kind === "scan" || e.kind === "readStart" || e.kind === "readdir")
        events.push(e.path);
    });
    try {
      const after = await catalog.load("current", "/project", {
        sources: ["live"],
      });
      assert.equal(after[0]?.info.messageCount, before[0]?.info.messageCount);
      assert.deepEqual(events, []);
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

test("duplicate winners use physical before lexical paths despite reversed enumeration and completion, cold and warm", async () => {
  const fs = (await import("node:fs")).default,
    { syncBuiltinESMExports } = await import("node:module");
  const dir = mkdtempSync(join(tmpdir(), "catalog-order-")),
    old = process.env.PI_CODING_AGENT_DIR,
    originalRead = fs.readdirSync;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions"),
      alias = join(live, cwdDirName("/project"));
    fixture(join(live, "B", "a.jsonl"), "duplicate");
    fixture(join(live, "B", "z.jsonl"), "duplicate");
    mkdirSync(alias, { recursive: true });
    symlinkSync(join(live, "B", "z.jsonl"), join(alias, "a.jsonl"));
    symlinkSync(join(live, "B", "a.jsonl"), join(alias, "z.jsonl"));
    fs.readdirSync = ((...args: unknown[]) => {
      const result = (originalRead as Function)(...args);
      return Array.isArray(result) ? result.reverse() : result;
    }) as typeof originalRead;
    syncBuiltinESMExports();
    let release!: () => void,
      calls = 0,
      completionReversed = false;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const catalog = new SessionCatalog();
    const cold = await catalog.load("current", "/project", {
      sources: ["live"],
      readBlock: async (read) => {
        const n = ++calls;
        if (n === 1) {
          await gate;
        } else if (n === 2) {
          const bytes = await read();
          completionReversed = true;
          release();
          return bytes;
        }
        return read();
      },
    });
    assert.equal(completionReversed, true);
    assert.equal(cold[0]?.info.path, join(alias, "z.jsonl"));
    const warm = await catalog.load("current", "/project", {
      sources: ["live"],
    });
    assert.equal(warm[0]?.info.path, join(alias, "z.jsonl"));
    symlinkSync(join(live, "B", "a.jsonl"), join(alias, "y.jsonl"));
    catalog.forget([join(alias, "y.jsonl")]);
    const tied = await catalog.load("current", "/project", {
      sources: ["live"],
    });
    assert.equal(tied[0]?.info.path, join(alias, "y.jsonl"));
    assert.equal(
      (await catalog.load("current", "/project", { sources: ["live"] }))[0]
        ?.info.path,
      join(alias, "y.jsonl"),
    );
  } finally {
    fs.readdirSync = originalRead;
    syncBuiltinESMExports();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each merge probes a shared excluded parent at most once including missing entry IDs", async () => {
  const { setReadProbe } = await import("../../src/fork/io-probe.ts");
  const dir = mkdtempSync(join(tmpdir(), "shared-parent-probe-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const parent = join(dir, "sessions", "other", "parent.jsonl"),
      base = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(dirname(parent), { recursive: true });
    writeFileSync(
      parent,
      JSON.stringify({
        type: "session",
        version: 3,
        id: "parent",
        cwd: "/other",
        timestamp: "2025-01-01",
      }) + "\n",
    );
    for (const id of ["a", "b"]) {
      mkdirSync(base, { recursive: true });
      writeFileSync(
        join(base, `${id}.jsonl`),
        JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd: "/project",
          timestamp: "2025-01-01",
          parentSession: parent,
        }) + "\n",
      );
    }
    let reads = 0,
      checkpoint = 0;
    const counts: number[] = [];
    const stop = setReadProbe((e) => {
      if (e.kind === "firstEntry" && e.path === parent) reads++;
    });
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["live"],
        onProgress: () => {
          counts.push(reads - checkpoint);
          checkpoint = reads;
        },
      });
      counts.push(reads - checkpoint);
      assert.equal(rows.length, 2);
      assert.ok(counts.length >= 2);
      assert.ok(
        counts.every((n) => n <= 1),
        JSON.stringify(counts),
      );
      assert.ok(counts.some((n) => n === 1));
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

test("scope load stops before the next slug when live root is redirected into archive", async () => {
  const { renameSync, symlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "root-overlap-progress-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions"),
      archive = join(dir, "sessions-archive");
    for (const [root, slug, id] of [
      [live, "A", "a"],
      [live, "B", "b"],
      [archive, "B", "secret"],
    ]) {
      mkdirSync(join(root, slug), { recursive: true });
      writeFileSync(
        join(root, slug, "x.jsonl"),
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n`,
      );
    }
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((e) => events.push(e));
    let changed = false;
    try {
      await assert.rejects(
        new SessionCatalog().load("all", "/project", {
          sources: ["live"],
          onProgress: () => {
            if (!changed) {
              changed = true;
              renameSync(live, `${live}.old`);
              symlinkSync(archive, live);
            }
          },
        }),
        /overlap/,
      );
    } finally {
      stop();
    }
    assert.equal(changed, true);
    assert.equal(
      events.filter(
        (e) =>
          e.path.includes("sessions-archive") &&
          (e.kind === "scan" || e.kind === "readStart" || e.kind === "readdir"),
      ).length,
      0,
    );
    assert.equal(
      events.filter(
        (e) =>
          e.path.includes("sessions/B/") &&
          (e.kind === "scan" || e.kind === "readStart"),
      ).length,
      0,
    );
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing parent through cross-tree alias never resolves to an unrelated live twin", async () => {
  const { descendantRecords } = await import("../../src/sessions.ts"),
    dir = mkdtempSync(join(tmpdir(), "missing-unsafe-parent-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const live = join(dir, "sessions"),
      archive = join(dir, "sessions-archive"),
      alias = join(live, "alias"),
      other = join(live, "B", "p.jsonl"),
      child = join(live, "C", "c.jsonl");
    mkdirSync(join(archive, "B"), { recursive: true });
    mkdirSync(live, { recursive: true });
    symlinkSync(join(archive, "B"), alias);
    fixture(other, "parent");
    mkdirSync(dirname(child), { recursive: true });
    writeFileSync(
      child,
      `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: "/project", timestamp: "2025-01-01", parentSession: join(alias, "p.jsonl") })}\n${JSON.stringify({ type: "message", id: "m", message: { role: "user", content: "child" } })}\n`,
    );
    const rows = await new SessionCatalog().load("all", "/project", {
      sources: ["live"],
    });
    const parent = rows.find((r) => r.info.path === other)!,
      record = rows.find((r) => r.info.path === child)!;
    assert.ok(parent && record);
    assert.equal(record.relation, "subagent");
    assert.equal(descendantRecords(rows, parent).length, 0);
  } finally {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});


function addSession(root: string, slug: string, name: string, id: string): string {
  const file = join(root, slug, name);
  fixture(file, id, `title ${id}`);
  return file;
}

test("interactive local progress publishes its first batch immediately and aggregates later batches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-progress-batches-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const fixed = Date.UTC(2025, 0, 1);
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: fixed });
  try {
    for (let slug = 0; slug < 6; slug++) {
      for (let file = 0; file < 4; file++) {
        addSession(
          join(dir, "sessions"),
          `s${slug}`,
          `${file}.jsonl`,
          `id-${slug}-${file}`,
        );
      }
    }
    const callbacks: { count: number; loaded: number; total: number; phase: string }[] = [];
    const rows = await new SessionCatalog({ interactive: true }).load(
      "all",
      "/project",
      {
        sources: ["live"],
        onProgress(records, progress) {
          callbacks.push({
            count: records.length,
            loaded: progress.loaded,
            total: progress.total,
            phase: progress.phase,
          });
        },
      },
    );
    assert.equal(rows.length, 24);
    assert.deepEqual(callbacks, [
      { count: 4, loaded: 4, total: 4, phase: "live" },
      { count: 20, loaded: 4, total: 4, phase: "live" },
    ]);
    const plain = await new SessionCatalog().load("all", "/project", {
      sources: ["live"],
    });
    assert.deepEqual(rows.map((row) => row.info.path), plain.map((row) => row.info.path));
    assert.deepEqual(rows.map((row) => row.rawId), plain.map((row) => row.rawId));
    assert.deepEqual(rows.map((row) => row.relation), plain.map((row) => row.relation));
  } finally {
    mock.timers.reset();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interactive local progress flushes a phase before archive and aggregates cached replay without a duplicate final publish", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-progress-phases-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2025, 0, 1) });
  try {
    const liveRoot = join(dir, "sessions");
    const archiveRoot = join(dir, "sessions-archive");
    for (let slug = 0; slug < 2; slug++) {
      for (let file = 0; file < 4; file++) {
        addSession(liveRoot, `l${slug}`, `${file}.jsonl`, `live-${slug}-${file}`);
        addSession(archiveRoot, `a${slug}`, `${file}.jsonl`, `archive-${slug}-${file}`);
      }
    }
    const callbacks: { count: number; phase: string }[] = [];
    const rows = await new SessionCatalog({ interactive: true }).load(
      "all",
      "/project",
      {
        sources: ["live", "archive"],
        archiveFilter: "all",
        onProgress(records, progress) {
          callbacks.push({ count: records.length, phase: progress.phase });
        },
      },
    );
    assert.equal(rows.length, 16);
    assert.deepEqual(callbacks, [
      { count: 4, phase: "live" },
      { count: 8, phase: "live" },
      { count: 12, phase: "archive" },
    ]);
    const plain = await new SessionCatalog().load("all", "/project", {
      sources: ["live", "archive"],
      archiveFilter: "all",
    });
    assert.deepEqual(rows.map((row) => row.info.path), plain.map((row) => row.info.path));
    assert.deepEqual(rows.map((row) => row.rawId), plain.map((row) => row.rawId));
    assert.deepEqual(rows.map((row) => row.relation), plain.map((row) => row.relation));
  } finally {
    mock.timers.reset();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }

  const cachedDir = mkdtempSync(join(tmpdir(), "catalog-progress-cache-"));
  const oldCached = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cachedDir;
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2025, 0, 1) });
  try {
    for (let slug = 0; slug < 4; slug++) {
      for (let file = 0; file < 4; file++) {
        addSession(join(cachedDir, "sessions"), `c${slug}`, `${file}.jsonl`, `cached-${slug}-${file}`);
      }
    }
    const catalog = new SessionCatalog({ interactive: true });
    const prewarm = await catalog.load("all", "/project", { sources: ["live"] });
    assert.equal(prewarm.length, 16);
    const callbacks: number[] = [];
    const events: ProbeEvent[] = [];
    const stop = setReadProbe((event) => events.push(event));
    try {
      const rows = await catalog.load("all", "/project", {
        sources: ["live"],
        onProgress(records) {
          callbacks.push(records.length);
        },
      });
      assert.equal(rows.length, 16);
      assert.deepEqual(callbacks, [4]);
      assert.equal(
        events.filter((event) => event.kind === "readdir" || event.kind === "scan").length,
        0,
      );
    } finally {
      stop();
    }
  } finally {
    mock.timers.reset();
    clearLiteCache();
    if (oldCached === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldCached;
    rmSync(cachedDir, { recursive: true, force: true });
  }
});

test("interactive local progress uses one slow-I/O timer and never exposes a half-scanned batch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-progress-slow-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const base = Date.UTC(2025, 0, 1);
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: base });
  try {
    for (let slug = 0; slug < 4; slug++) {
      for (let file = 0; file < 4; file++) {
        addSession(join(dir, "sessions"), `s${slug}`, `${file}.jsonl`, `id-${slug}-${file}`);
      }
    }
    let reads = 0;
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reachedGate = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const callbacks: { count: number; loaded: number; total: number }[] = [];
    const load = new SessionCatalog({ interactive: true }).load("all", "/project", {
      sources: ["live"],
      readBlock: async (read) => {
        reads++;
        if (reads === 17) {
          entered();
          await gate;
        }
        return read();
      },
      onProgress(records, progress) {
        callbacks.push({
          count: records.length,
          loaded: progress.loaded,
          total: progress.total,
        });
      },
    });
    await reachedGate;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(callbacks, [{ count: 4, loaded: 4, total: 4 }]);

    mock.timers.tick(50);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(callbacks, [
      { count: 4, loaded: 4, total: 4 },
      { count: 8, loaded: 4, total: 4 },
    ]);
    // The delayed third batch has not completed; no half-batch rows appear.
    assert.ok(
      callbacks.every((entry) => entry.count === 4 || entry.count === 8),
    );

    release();
    const rows = await load;
    assert.equal(rows.length, 16);
    assert.deepEqual(callbacks, [
      { count: 4, loaded: 4, total: 4 },
      { count: 8, loaded: 4, total: 4 },
    ]);
    mock.timers.tick(1000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(callbacks.length, 2);
  } finally {
    mock.timers.reset();
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interactive local timer failure and cancellation clean pending timers and reject the load", async () => {
  const runCase = async (mode: "fail" | "abort") => {
    const dir = mkdtempSync(join(tmpdir(), `catalog-progress-${mode}-`));
    const old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2025, 0, 1) });
    try {
      for (let slug = 0; slug < 3; slug++) {
        for (let file = 0; file < 4; file++) {
          addSession(join(dir, "sessions"), `s${slug}`, `${file}.jsonl`, `id-${slug}-${file}`);
        }
      }
      let reads = 0;
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reachedGate = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const controller = new AbortController();
      const callbacks: number[] = [];
      const load = new SessionCatalog({ interactive: true }).load("all", "/project", {
        sources: ["live"],
        signal: controller.signal,
        readBlock: async (read) => {
          reads++;
          if (reads === 17) {
            entered();
            await gate;
          }
          return read();
        },
        onProgress(records) {
          callbacks.push(records.length);
          if (mode === "fail" && callbacks.length === 2) throw new Error("progress failed");
        },
      });
      await reachedGate;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(callbacks, [4]);
      if (mode === "abort") controller.abort();
      mock.timers.tick(50);
      await new Promise<void>((resolve) => setImmediate(resolve));
      release();
      if (mode === "fail") {
        await assert.rejects(load, /progress failed/);
      } else {
        await assert.rejects(load, { name: "AbortError" });
      }
      const countAfter = callbacks.length;
      mock.timers.tick(1000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(callbacks.length, countAfter);
      assert.deepEqual(callbacks, mode === "fail" ? [4, 8] : [4]);
    } finally {
      mock.timers.reset();
      clearLiteCache();
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  };
  await runCase("fail");
  await runCase("abort");
});
