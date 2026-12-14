import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { loadSessions } from "../../../src/sessions.ts";
import { cwdDirName } from "../../../src/paths.ts";
import {
  clearLiteCache,
  readFirstEntryId,
} from "../../../src/fork/lite-session-info.ts";
const baselineRoot = resolve(
  import.meta.dirname,
  "../../../.baseline/packages/pi-sessions/src",
);
const baseline = await import(
  pathToFileURL(join(baselineRoot, "sessions.ts")).href
);
const baselinePaths = await import(
  pathToFileURL(join(baselineRoot, "paths.ts")).href
);

function seed(
  file: string,
  id: string,
  entry: string,
  parent?: string,
  header?: string,
): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${header ?? JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01", ...(parent ? { parentSession: parent } : {}) })}\n${JSON.stringify({ type: "message", id: entry, message: { role: "user", content: id } })}\n`,
  );
}
function inEnv(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "relation-oracle-")),
    old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  return fn(dir).finally(() => {
    clearLiteCache();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
}

test("both loaders use the recorded archived parent when twin first entries differ", async () =>
  inEnv(async (dir) => {
    const slug = cwdDirName("/project"),
      live = join(dir, "sessions", slug, "p.jsonl"),
      archive = join(dir, "sessions-archive", slug, "p.jsonl"),
      child = join(dir, "sessions", slug, "c.jsonl");
    seed(live, "parent", "live");
    seed(archive, "parent", "archive");
    seed(child, "child", "archive", archive);
    const expected = await baseline.loadSessions("current", "/project"),
      actual = await loadSessions("current", "/project");
    assert.equal(
      expected.find((r: any) => r.info.path === child)?.relation,
      "fork",
    );
    assert.equal(actual.find((r) => r.info.path === child)?.relation, "fork");
  }));

test("multibyte 16 KiB probe boundary agrees with upstream relation", async () =>
  inEnv(async (dir) => {
    const slug = cwdDirName("/project"),
      parent = join(dir, "sessions", slug, "p.jsonl"),
      child = join(dir, "sessions", slug, "c.jsonl");
    const huge = (id: string, parentPath?: string) => {
      const prefix =
        JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd: "/project",
          timestamp: "2025-01-01",
          ...(parentPath ? { parentSession: parentPath } : {}),
        }).slice(0, -1) + ',"padding":"';
      const count = 16383 - Buffer.byteLength(prefix);
      return `${prefix}${"x".repeat(count)}é${"z".repeat(100)}"}`;
    };
    seed(parent, "p", "shared", undefined, huge("p"));
    seed(child, "c", "shared", parent, huge("c", parent));
    assert.equal(readFirstEntryId(parent), undefined);
    assert.equal(baselinePaths.firstEntryId(parent), undefined);
    assert.equal(readFirstEntryId(child), undefined);
    assert.equal(baselinePaths.firstEntryId(child), undefined);
    const expected = await baseline.loadSessions("current", "/project"),
      actual = await loadSessions("current", "/project");
    assert.equal(
      expected.find((r: any) => r.info.path === child)?.relation,
      "fork",
    );
    assert.equal(actual.find((r) => r.info.path === child)?.relation, "fork");
  }));

test("relative external parent relation matches the public upstream loader", async () =>
  inEnv(async (dir) => {
    const parent = join(dir, "external", "p.jsonl"),
      child = join(dir, "sessions", cwdDirName("/project"), "c.jsonl"),
      recorded = relative(process.cwd(), parent);
    seed(parent, "p", "shared");
    seed(child, "c", "shared", recorded);
    const expected = await baseline.loadSessions("current", "/project"),
      actual = await loadSessions("current", "/project");
    assert.equal(
      expected.find((r: any) => r.info.path === child)?.relation,
      "fork",
    );
    assert.equal(actual.find((r) => r.info.path === child)?.relation, "fork");
  }));

test("blank lines after headers preserve first-entry relation parity", async () =>
  inEnv(async (dir) => {
    const { readFileSync } = await import("node:fs");
    const slug = cwdDirName("/project"),
      parent = join(dir, "sessions", slug, "p.jsonl"),
      child = join(dir, "sessions", slug, "c.jsonl");
    seed(parent, "p", "shared");
    seed(child, "c", "shared", parent);
    for (const file of [parent, child]) {
      const text = readFileSync(file, "utf8"),
        at = text.indexOf("\n");
      writeFileSync(
        file,
        `${text.slice(0, at + 1)}\n  \n${text.slice(at + 1)}`,
      );
    }
    assert.equal(readFirstEntryId(parent), baselinePaths.firstEntryId(parent));
    const expected = await baseline.loadSessions("current", "/project"),
      actual = await loadSessions("current", "/project");
    assert.equal(
      expected.find((r: any) => r.info.path === child)?.relation,
      "fork",
    );
    assert.equal(actual.find((r) => r.info.path === child)?.relation, "fork");
  }));

test("SDK raw ID domain, negative zero and unsupported parent fields", async () =>
  inEnv(async (dir) => {
    const { SessionManager } = await import("@earendil-works/pi-coding-agent"),
      { matchScore, parseQuery } = await import("../../../src/search.ts"),
      { SessionCatalog } = await import("../../../src/fork/session-catalog.ts");
    const base = join(dir, "sessions-archive", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    const fields: Record<string, string> = {
      missing: "",
      null: ',"id":null',
      bool: ',"id":true',
      negative: ',"id":-0',
      infinite: ',"id":1e400',
      parent: ',"id":"p","parentSession":42',
    };
    for (const [name, field] of Object.entries(fields))
      writeFileSync(
        join(base, `${name}.jsonl`),
        `{"type":"session","version":3,"cwd":"/project","timestamp":"2025-01-01"${field}}\n`,
      );
    const sdk = await SessionManager.listAll(base);
    const by = (name: string) =>
      sdk.find((i) => i.path === join(base, `${name}.jsonl`));
    assert.equal(by("missing")?.id, undefined);
    assert.equal(by("null")?.id, null);
    assert.equal(by("bool")?.id, true);
    assert.equal(Object.is(by("negative")?.id, -0), true);
    assert.equal(by("infinite")?.id, Infinity);
    assert.equal(by("parent")?.parentSessionPath, 42);
    let rows = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    assert.equal(rows.length, 4);
    for (const name of ["missing", "null", "bool", "negative"]) {
      const record = rows.find(
        (r) => r.info.path === join(base, `${name}.jsonl`),
      );
      assert.ok(record);
      assert.equal(Object.is(record.rawId, by(name)?.id), true);
      assert.doesNotThrow(() =>
        matchScore(record.info, parseQuery('"absent phrase"')),
      );
      if (name === "bool")
        assert.notEqual(matchScore(record.info, parseQuery("true")), undefined);
    }
    clearLiteCache();
    rows = await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    assert.equal(
      Object.is(
        rows.find((r) => r.info.path === join(base, "negative.jsonl"))?.rawId,
        -0,
      ),
      true,
    );
    assert.equal(rows.length, 4);
  }));

test("sidecar hydration preserves SDK invalid created and modified dates", async () =>
  inEnv(async (dir) => {
    const { SessionManager } = await import("@earendil-works/pi-coding-agent"),
      { SessionCatalog } = await import("../../../src/fork/session-catalog.ts"),
      { setReadProbe } = await import("../../../src/fork/io-probe.ts");
    const base = join(dir, "sessions-archive", cwdDirName("/project")),
      file = join(base, "date.jsonl");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      file,
      '{"type":"session","version":3,"id":"id","cwd":"/project","timestamp":"bad"}\n{"type":"message","id":"m","message":{"role":"user","content":"hi","timestamp":8640000000000001}}\n',
    );
    const sdk = (await SessionManager.listAll(base))[0]!;
    assert.ok(Number.isNaN(sdk.created.getTime()));
    assert.ok(Number.isNaN(sdk.modified.getTime()));
    await new SessionCatalog().load("current", "/project", {
      sources: ["archive"],
    });
    clearLiteCache();
    let reads = 0;
    const stop = setReadProbe((e) => {
      if (e.path === file && (e.kind === "scan" || e.kind === "readStart"))
        reads++;
    });
    try {
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.ok(Number.isNaN(rows[0]!.info.created.getTime()));
      assert.ok(Number.isNaN(rows[0]!.info.modified.getTime()));
      assert.equal(reads, 0);
    } finally {
      stop();
    }
  }));

test("all filter raw IDs match baseline loader in current and all scopes", async () =>
  inEnv(async (dir) => {
    const { SessionCatalog } = await import(
        "../../../src/fork/session-catalog.ts"
      ),
      here = cwdDirName("/project"),
      other = cwdDirName("/other");
    const fixtures: [string, string | number | null | undefined][] = [
      [join(dir, "sessions", here, "number.jsonl"), 7],
      [join(dir, "sessions-archive", here, "string.jsonl"), "7"],
      [join(dir, "sessions", here, "missing.jsonl"), undefined],
      [join(dir, "sessions-archive", here, "null.jsonl"), null],
      [join(dir, "sessions", here, "zero-live.jsonl"), 0],
      [join(dir, "sessions-archive", here, "zero-archive.jsonl"), 0],
      [join(dir, "sessions", other, "other.jsonl"), "other"],
    ];
    for (const [file, id] of fixtures) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, cwd: "/project", timestamp: "2025-01-01" })}\n`,
      );
    }
    for (const scope of ["current", "all"] as const)
      for (let pass = 0; pass < 2; pass++) {
        clearLiteCache();
        const expected = await baseline.loadSessions(scope, "/project"),
          actual = await new SessionCatalog().load(scope, "/project", {
            sources: ["live", "archive"],
            archiveFilter: "all",
          });
        assert.deepEqual(
          actual.map((r) => r.info.path).sort(),
          expected.map((r: any) => r.info.path).sort(),
        );
        for (const row of actual) {
          const oracle = expected.find(
            (r: any) => r.info.path === row.info.path,
          );
          assert.ok(oracle);
          assert.equal(
            Object.is(row.rawId, oracle.info.id),
            true,
            `${scope} ${row.info.path}`,
          );
          for (const field of [
            "cwd",
            "name",
            "parentSessionPath",
            "messageCount",
            "firstMessage",
          ] as const)
            assert.deepEqual(
              row.info[field],
              oracle.info[field],
              `${scope} ${row.info.path} ${field}`,
            );
          assert.equal(
            row.info.created.getTime(),
            oracle.info.created.getTime(),
          );
          assert.equal(
            row.info.modified.getTime(),
            oracle.info.modified.getTime(),
          );
          assert.equal(row.relation, oracle.relation);
          assert.equal(row.archived, oracle.archived);
        }
        assert.equal(actual.filter((r) => r.rawId === 0).length, 2);
      }
  }));

test("truthy primitive before a header is rejected but malformed JSON is skipped", async () =>
  inEnv(async (dir) => {
    const slug = cwdDirName("/project");
    const root = join(dir, "sessions", slug);
    mkdirSync(root, { recursive: true });
    const header = (id: string) =>
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd: "/project",
        timestamp: "2025-01-01",
      });
    writeFileSync(
      join(root, "primitive.jsonl"),
      `42\n${header("primitive")}\n`,
    );
    writeFileSync(
      join(root, "malformed.jsonl"),
      `{broken\n${header("malformed")}\n`,
    );
    const archive = join(dir, "sessions-archive", slug);
    mkdirSync(archive, { recursive: true });
    writeFileSync(
      join(archive, "primitive-archive.jsonl"),
      `42\n${header("primitive-archive")}\n`,
    );
    writeFileSync(
      join(archive, "malformed-archive.jsonl"),
      `{broken\n${header("malformed-archive")}\n`,
    );
    const expected = await baseline.loadSessions("current", "/project");
    const actual = await loadSessions("current", "/project");
    assert.deepEqual(
      actual.map((r) => r.info.id).sort(),
      expected.map((r: any) => r.info.id).sort(),
    );
    assert.deepEqual(actual.map((r) => r.info.id).sort(), [
      "malformed",
      "malformed-archive",
    ]);
    const { existsSync } = await import("node:fs");
    assert.equal(
      existsSync(join(archive, "primitive-archive.meta.json")),
      false,
    );
    assert.equal(
      existsSync(join(archive, "malformed-archive.meta.json")),
      true,
    );
  }));

test("SDK public listAll ignores scalar content blocks but rejects null content", async () =>
  inEnv(async (dir) => {
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const root = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(root, { recursive: true });
    const header = (id: string) =>
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd: "/project",
        timestamp: "2025-01-01",
      });
    const message = (content: unknown) =>
      JSON.stringify({
        type: "message",
        id: "m",
        message: { role: "user", content },
      });
    writeFileSync(
      join(root, "valid.jsonl"),
      `${header("valid")}\n${message(["ignored", { type: "text", text: "kept" }])}\n`,
    );
    writeFileSync(
      join(root, "invalid.jsonl"),
      `${header("invalid")}\n${message(null)}\n`,
    );
    const sdk = await SessionManager.listAll(root),
      fork = await loadSessions("current", "/project", { sources: ["live"] });
    assert.deepEqual(
      sdk.map((r) => r.id),
      ["valid"],
    );
    assert.deepEqual(
      fork.map((r) => r.rawId),
      ["valid"],
    );
    assert.equal(fork[0]?.titleText, sdk[0]?.firstMessage);
  }));

test("archived legacy name preserves SDK archive tag on migration and sidecar reopen", async () =>
  inEnv(async (dir) => {
    const root = join(dir, "sessions-archive", cwdDirName("/project"));
    mkdirSync(root, { recursive: true });
    const file = join(root, "legacy.jsonl");
    writeFileSync(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: "legacy", cwd: "/project", timestamp: "2025-01-01" })}\n${JSON.stringify({ type: "session_info", id: "name", name: "  [ARCHIVE] title  " })}\n`,
    );
    const expected = await baseline.loadSessions("current", "/project");
    const first = await loadSessions("current", "/project");
    const warm = await loadSessions("current", "/project");
    assert.equal(expected[0]?.info.name, "[ARCHIVE] title");
    assert.equal(first[0]?.info.name, expected[0]?.info.name);
    assert.equal(warm[0]?.info.name, expected[0]?.info.name);
  }));

test("SDK counts scalar message payload without rejecting its session", async () =>
  inEnv(async (dir) => {
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const root = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(root, { recursive: true });
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "scalar",
      cwd: "/project",
      timestamp: "2025-01-01",
    });
    writeFileSync(
      join(root, "scalar.jsonl"),
      `${header}\n${JSON.stringify({ type: "message", id: "m", message: 7 })}\n`,
    );
    const sdk = await SessionManager.listAll(root),
      fork = await loadSessions("current", "/project", { sources: ["live"] });
    assert.equal(sdk.length, 1);
    assert.equal(fork.length, 1);
    assert.equal(fork[0]?.info.messageCount, sdk[0]?.messageCount);
    assert.equal(fork[0]?.rawId, sdk[0]?.id);
  }));

test("rejected requested parent still supplies bounded relation after its scan completes", async () =>
  inEnv(async (dir) => {
    const root = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(root, { recursive: true });
    const parent = join(root, "p.jsonl"),
      child = join(root, "c.jsonl");
    const header = (id: string, extra: object = {}) =>
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd: "/project",
        timestamp: "2025-01-01",
        ...extra,
      });
    const first = JSON.stringify({
      type: "message",
      id: "shared",
      message: { role: "user", content: "hello" },
    });
    writeFileSync(
      parent,
      `${header("parent")}\n${first}\n${JSON.stringify({ type: "message", id: "bad", message: { role: "assistant", content: null } })}\n`,
    );
    writeFileSync(
      child,
      `${header("child", { parentSession: parent })}\n${first}\n`,
    );
    const expected = await baseline.loadSessions("current", "/project"),
      actual = await loadSessions("current", "/project");
    assert.equal(expected.length, 1);
    assert.equal(actual.length, 1);
    assert.equal(expected[0]?.relation, "fork");
    assert.equal(actual[0]?.relation, expected[0]?.relation);
  }));

test("short header with multibyte first entry straddling 16 KiB matches both probes and public relations", async () =>
  inEnv(async (dir) => {
    const { setReadProbe } = await import("../../../src/fork/io-probe.ts");
    const slug = cwdDirName("/project"),
      parent = join(dir, "sessions", slug, "p.jsonl"),
      child = join(dir, "sessions", slug, "c.jsonl");
    for (const [path, id, up] of [
      [parent, "p", undefined],
      [child, "c", parent],
    ] as const) {
      mkdirSync(dirname(path), { recursive: true });
      const head =
          JSON.stringify({
            type: "session",
            version: 3,
            id,
            cwd: "/project",
            timestamp: "2025-01-01",
            ...(up ? { parentSession: up } : {}),
          }) + "\n",
        pre =
          '{"type":"message","id":"shared","message":{"role":"user","content":"';
      const pad = 16384 - Buffer.byteLength(head + pre + "é");
      writeFileSync(
        path,
        head + pre + "é" + "x".repeat(pad) + "z".repeat(100) + '"}}\n',
      );
    }
    const probes: number[] = [];
    const stop = setReadProbe((e) => {
      if (e.kind === "firstEntry") probes.push(e.offset + e.length);
    });
    try {
      for (const file of [parent, child]) {
        assert.equal(baselinePaths.firstEntryId(file), undefined);
        assert.equal(readFirstEntryId(file), undefined);
      }
    } finally {
      stop();
    }
    assert.ok(probes.length > 0);
    assert.ok(probes.every((n) => n <= 4 * 1024 * 1024));
    const expected = await baseline.loadSessions("current", "/project"),
      actual = await loadSessions("current", "/project");
    assert.equal(
      expected.find((r: any) => r.info.path === child)?.relation,
      "fork",
    );
    assert.equal(actual.find((r) => r.info.path === child)?.relation, "fork");
  }));

test("absolute external parent relation matches public upstream loader", async () =>
  inEnv(async (dir) => {
    const parent = join(dir, "external", "p.jsonl"),
      child = join(dir, "sessions", cwdDirName("/project"), "c.jsonl");
    seed(parent, "p", "shared");
    seed(child, "c", "shared", parent);
    assert.equal(readFirstEntryId(parent), baselinePaths.firstEntryId(parent));
    const expected = await baseline.loadSessions("current", "/project"),
      actual = await loadSessions("current", "/project");
    assert.equal(
      actual.find((r) => r.info.path === child)?.relation,
      expected.find((r: any) => r.info.path === child)?.relation,
    );
    assert.equal(actual.find((r) => r.info.path === child)?.relation, "fork");
  }));

test("malformed first entry and entries beyond 4 MiB match pinned baseline probes", async () =>
  inEnv(async (dir) => {
    const base = join(dir, "sessions", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    const header =
      JSON.stringify({
        type: "session",
        version: 3,
        id: "id",
        cwd: "/project",
        timestamp: "2025-01-01",
      }) + "\n";
    const bad = join(base, "bad.jsonl"),
      huge = join(base, "huge.jsonl");
    writeFileSync(bad, header + "{broken}\n");
    writeFileSync(
      huge,
      header +
        JSON.stringify({
          type: "message",
          id: "long",
          padding: "x".repeat(4 * 1024 * 1024),
        }) +
        "\n",
    );
    for (const file of [bad, huge]) {
      assert.equal(baselinePaths.firstEntryId(file), undefined);
      assert.equal(readFirstEntryId(file), undefined);
    }
  }));

test("BOM header rejection and malformed BOM prefix before a valid header match public SDK", async () =>
  inEnv(async (dir) => {
    const { SessionManager } = await import("@earendil-works/pi-coding-agent"),
      { SessionCatalog } = await import("../../../src/fork/session-catalog.ts"),
      { sidecarPath } = await import("../../../src/fork/archive-sidecar.ts"),
      { readLiteSessionInfoSync } = await import(
        "../../../src/fork/lite-session-info.ts"
      ),
      fs = (await import("node:fs")).default;
    for (const tree of ["sessions", "sessions-archive"] as const) {
      const base = join(dir, tree, cwdDirName("/project"));
      mkdirSync(base, { recursive: true });
      const header = (id: string) =>
          JSON.stringify({
            type: "session",
            version: 3,
            id,
            cwd: "/project",
            timestamp: "2025-01-01",
          }),
        message = JSON.stringify({
          type: "message",
          id: "m",
          message: { role: "user", content: "hello" },
        });
      writeFileSync(
        join(base, "rejected.jsonl"),
        `\uFEFF${header("rejected")}\n${message}\n`,
      );
      writeFileSync(
        join(base, "accepted.jsonl"),
        `\uFEFF{broken}\n${header("accepted")}\n${message}\n`,
      );
      const sdk = await SessionManager.listAll(base);
      assert.equal(
        readLiteSessionInfoSync(join(base, "rejected.jsonl"), join(dir, tree)),
        undefined,
      );
      assert.equal(
        readLiteSessionInfoSync(join(base, "accepted.jsonl"), join(dir, tree))
          ?.id,
        "accepted",
      );
      assert.deepEqual(
        sdk.map((x) => x.id),
        ["accepted"],
      );
      const catalog = await new SessionCatalog().load("current", "/project", {
        sources: [tree === "sessions" ? "live" : "archive"],
      });
      assert.deepEqual(
        catalog.map((x) => x.rawId),
        ["accepted"],
      );
      if (tree === "sessions-archive")
        assert.equal(
          fs.existsSync(sidecarPath(join(base, "rejected.jsonl"))),
          false,
        );
    }
  }));

test("public SDK field projection preserves missing and null parent in cold and sidecar reads", async () =>
  inEnv(async (dir) => {
    const { SessionManager } = await import("@earendil-works/pi-coding-agent"),
      { readLiteSessionInfo } = await import(
        "../../../src/fork/lite-session-info.ts"
      ),
      { SessionCatalog } = await import("../../../src/fork/session-catalog.ts"),
      { readSidecar } = await import("../../../src/fork/archive-sidecar.ts");
    const base = join(dir, "sessions-archive", cwdDirName("/project"));
    mkdirSync(base, { recursive: true });
    for (const [id, parent] of [
      ["missing", undefined],
      ["null", null],
      ["string", join(dir, "external", "p.jsonl")],
    ] as const) {
      const head = {
          type: "session",
          version: 3,
          id,
          cwd: "/project",
          timestamp: "2025-01-01",
          ...(parent === undefined ? {} : { parentSession: parent }),
        },
        msg = {
          type: "message",
          id: "m",
          timestamp: "2025-01-04",
          message: { role: "user", content: "preview" },
        },
        name = { type: "session_info", name: "  " };
      writeFileSync(
        join(base, `${id}.jsonl`),
        [head, msg, name].map((x) => JSON.stringify(x)).join("\n") + "\n",
      );
    }
    const sdk = await SessionManager.listAll(base);
    assert.equal(sdk.length, 3);
    for (const expected of sdk) {
      const lite = await readLiteSessionInfo(expected.path, {
        fresh: true,
        root: join(dir, "sessions-archive"),
      });
      assert.ok(lite);
      for (const key of [
        "path",
        "id",
        "cwd",
        "name",
        "parentSessionPath",
        "messageCount",
      ] as const)
        assert.equal(lite[key], expected[key], `${expected.id} ${key}`);
      assert.equal(lite.created.getTime(), expected.created.getTime());
      assert.equal(lite.modified.getTime(), expected.modified.getTime());
      assert.equal(lite.firstMessage, expected.firstMessage);
    }
    for (let pass = 0; pass < 2; pass++) {
      clearLiteCache();
      const rows = await new SessionCatalog().load("current", "/project", {
        sources: ["archive"],
      });
      assert.equal(rows.length, 3);
      for (const expected of sdk) {
        const row = rows.find((r) => r.info.path === expected.path)!;
        assert.ok(row);
        assert.ok(readSidecar(expected.path));
        assert.equal(row.rawId, expected.id);
        for (const key of [
          "path",
          "cwd",
          "name",
          "parentSessionPath",
          "messageCount",
          "firstMessage",
        ] as const)
          assert.equal(
            row.info[key],
            expected[key],
            `${pass} ${expected.id} ${key}`,
          );
        assert.equal(row.info.created.getTime(), expected.created.getTime());
        assert.equal(row.info.modified.getTime(), expected.modified.getTime());
      }
    }
  }));
